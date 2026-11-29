import { MmdRuntimeWorkerHost } from "./host.js";
import type {
  MmdRuntimeWorkerCommand,
  MmdRuntimeWorkerEvent,
  MmdRuntimeWorkerMessagePort
} from "./messages.js";
import { copyMmdRuntimePoseInto, type MmdRuntimePoseBuffer } from "./protocol.js";
import { MmdRuntimeTransferablePosePool } from "./transferablePool.js";
import {
  acquireMmdRuntimeSharedPoseWriteSlot,
  publishMmdRuntimeSharedPose,
  resetMmdRuntimeSharedPoseSlot,
  type MmdRuntimeSharedPoseSlot
} from "./sharedPose.js";
import {
  createWorkerExternalPhysicsBackend,
  type CustomBulletWorkerPhysicsConfig
} from "./externalPhysics.js";
import type { MmdPhysicsBackend } from "../physics/index.js";

const maxQueuedOrderedCommands = 32;
type ReadyCommand = Exclude<MmdRuntimeWorkerCommand, { readonly type: "init" }>;
type TickCommand = Extract<MmdRuntimeWorkerCommand, { readonly type: "tick" }>;

export interface MmdRuntimeWorkerEndpointOptions {
  readonly createExternalPhysicsBackend?: (
    config: CustomBulletWorkerPhysicsConfig
  ) => Promise<MmdPhysicsBackend>;
}

/** Owns one logical character runtime behind any Worker-like message port. */
export class MmdRuntimeWorkerEndpoint {
  private readonly port: MmdRuntimeWorkerMessagePort;
  private readonly createExternalPhysicsBackend: NonNullable<
    MmdRuntimeWorkerEndpointOptions["createExternalPhysicsBackend"]
  >;
  private preReadyCommands: ReadyCommand[] = [];
  private readonly pendingTicks: TickCommand[] = [];
  private readonly poseEvent: Extract<MmdRuntimeWorkerEvent, { readonly type: "pose" }> = {
    type: "pose",
    pose: undefined as unknown as MmdRuntimePoseBuffer
  };
  private readonly settledPoseEvent: Extract<MmdRuntimeWorkerEvent, { readonly type: "pose" }> = {
    type: "pose",
    pose: undefined as unknown as MmdRuntimePoseBuffer,
    requestId: 0
  };
  private readonly poseTransferList: Transferable[] = new Array<Transferable>(2);
  private sharedPoseSlots: readonly MmdRuntimeSharedPoseSlot[] | undefined;
  private sharedPoseEvents: readonly Extract<MmdRuntimeWorkerEvent, { readonly type: "sharedPose" }>[] = [];
  private host: MmdRuntimeWorkerHost | undefined;
  private pool: MmdRuntimeTransferablePosePool | undefined;
  private coalescePreviews = false;
  private disposed = false;
  private initializing = false;
  private ownedPhysicsBackend: MmdPhysicsBackend | undefined;

  constructor(
    port: MmdRuntimeWorkerMessagePort,
    options: MmdRuntimeWorkerEndpointOptions = {}
  ) {
    this.port = port;
    this.createExternalPhysicsBackend =
      options.createExternalPhysicsBackend ?? createWorkerExternalPhysicsBackend;
  }

  handle(command: MmdRuntimeWorkerCommand): void {
    if (this.disposed) {
      return;
    }
    try {
      if (command.type === "init") {
        this.initialize(command);
        return;
      }
      if (!this.host || !this.pool) {
        this.queueBeforeReady(command);
        return;
      }
      this.handleReadyCommand(command);
    } catch (error) {
      if (this.initializing && !this.host) {
        // The dispatcher removes this endpoint on a pre-ready error. Retire its pending backend too.
        this.disposed = true;
        this.preReadyCommands.length = 0;
      }
      this.port.postMessage({
        type: "error",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  private initialize(command: Extract<MmdRuntimeWorkerCommand, { readonly type: "init" }>): void {
    if (this.host || this.initializing) {
      throw new Error("MMD runtime worker endpoint is already initialized");
    }
    this.coalescePreviews = (command.runtimeOptions?.physics ?? "none") === "none";
    if (command.runtimeOptions?.physics === "external") {
      if (!command.externalPhysics) {
        throw new Error("External MMD physics worker configuration is required");
      }
      this.initializing = true;
      void this.initializeExternal(command);
      return;
    }
    if (command.externalPhysics) {
      throw new Error("External MMD physics worker configuration requires physics mode external");
    }
    this.finishInitialize(command);
  }

  private async initializeExternal(
    command: Extract<MmdRuntimeWorkerCommand, { readonly type: "init" }>
  ): Promise<void> {
    let backend: MmdPhysicsBackend | undefined;
    try {
      const config = command.externalPhysics;
      if (!config) {
        throw new Error("External MMD physics worker configuration is required");
      }
      backend = await this.createExternalPhysicsBackend(config);
      if (this.disposed) {
        backend.dispose?.();
        return;
      }
      this.ownedPhysicsBackend = backend;
      this.finishInitialize(command, backend);
    } catch (error) {
      backend?.dispose?.();
      if (this.ownedPhysicsBackend === backend) {
        this.ownedPhysicsBackend = undefined;
      }
      this.host?.dispose();
      this.host = undefined;
      this.pool = undefined;
      this.preReadyCommands.length = 0;
      this.pendingTicks.length = 0;
      this.sharedPoseSlots = undefined;
      this.sharedPoseEvents = [];
      if (!this.disposed) {
        this.port.postMessage({
          type: "error",
          message: error instanceof Error ? error.message : String(error)
        });
      }
    } finally {
      this.initializing = false;
    }
  }

  private finishInitialize(
    command: Extract<MmdRuntimeWorkerCommand, { readonly type: "init" }>,
    physicsBackend?: MmdPhysicsBackend
  ): void {
    this.host = new MmdRuntimeWorkerHost(command.descriptor, {
      runtimeOptions: physicsBackend
        ? { ...command.runtimeOptions, physicsBackend }
        : command.runtimeOptions
    });
    this.pool = new MmdRuntimeTransferablePosePool(
      command.descriptor.bones.length,
      command.descriptor.morphCount
    );
    if (command.sharedPoseSlots) {
      validateSharedPoseSlots(
        command.sharedPoseSlots,
        command.descriptor.bones.length,
        command.descriptor.morphCount
      );
      this.sharedPoseSlots = command.sharedPoseSlots;
      this.sharedPoseEvents = command.sharedPoseSlots.map((_, slot) => ({
        type: "sharedPose" as const,
        slot
      }));
    }
    const preReadyCommands = this.preReadyCommands;
    this.preReadyCommands = [];
    this.port.postMessage({ type: "ready", epoch: this.host.epoch() });
    for (const queued of preReadyCommands) {
      this.handleReadyCommand(queued);
    }
  }

  private queueBeforeReady(command: ReadyCommand): void {
    if (command.type === "dispose") {
      this.dispose();
      return;
    }
    if (command.type === "tick") {
      this.assertRequestId(command.requestId);
    } else if ("epoch" in command) {
      // Replay timeline changes in order, but never start evaluations superseded during startup.
      this.preReadyCommands = this.preReadyCommands.filter((queued) => queued.type !== "tick");
    }
    this.enqueueCommand(this.preReadyCommands, command, "MMD runtime worker ready queue overflow");
  }

  private enqueueCommand<T extends ReadyCommand>(queue: T[], command: T, overflowMessage: string): void {
    if (command.type === "tick" && this.isPreview(command)) {
      const last = queue.at(-1);
      if (last?.type === "tick" && this.isPreview(last) && last.epoch === command.epoch) {
        queue[queue.length - 1] = command;
        return;
      }
    } else if (
      queue.length >= maxQueuedOrderedCommands &&
      queue.filter((queued) => queued.type !== "tick" || !this.isPreview(queued)).length >= maxQueuedOrderedCommands
    ) {
      throw new Error(overflowMessage);
    }
    queue.push(command);
  }

  private isPreview(command: TickCommand): boolean {
    // Even physics:false can reset a physics-enabled runtime and change its next step.
    return this.coalescePreviews && command.requestId === undefined;
  }

  private handleReadyCommand(command: ReadyCommand): void {
    const host = this.host;
    const pool = this.pool;
    if (!host || !pool) {
      return;
    }
    if ("epoch" in command && command.type !== "tick") {
      // A timeline command supersedes every tick still waiting in the old epoch.
      this.pendingTicks.length = 0;
    }
    switch (command.type) {
      case "setAnimation":
        host.setAnimation(command.animation);
        break;
      case "seek":
        host.seek(command.seconds);
        break;
      case "resetPose":
        host.resetPose();
        break;
      case "clearAnimation":
        host.clearAnimation();
        break;
      case "tick":
        this.assertRequestId(command.requestId);
        if (command.epoch !== host.epoch()) {
          return;
        }
        if (this.pendingTicks.length >= maxQueuedOrderedCommands) {
          // A reader can free an SAB slot before its sharedRelease message arrives.
          this.publishPendingTicks();
        }
        this.enqueueCommand(this.pendingTicks, command, "MMD runtime worker ordered tick queue overflow");
        this.publishPendingTicks();
        return;
      case "recycle":
        if (!this.sharedPoseSlots && pool.release(command.pose)) {
          this.publishPendingTicks();
        }
        return;
      case "sharedRelease":
        this.publishPendingTicks();
        return;
      case "dispose":
        this.dispose();
        return;
    }
    this.assertEpoch(command.epoch);
  }

  private publishPendingTicks(): void {
    const host = this.host;
    const pool = this.pool;
    if (!host || !pool) {
      return;
    }
    const sharedPoseSlots = this.sharedPoseSlots;
    while (this.pendingTicks[0]) {
      const command = this.pendingTicks[0];
      const target = sharedPoseSlots
        ? acquireMmdRuntimeSharedPoseWriteSlot(sharedPoseSlots)
        : pool.acquire();
      if (!target) {
        return;
      }
      this.pendingTicks.shift();
      try {
        const pose = host.evaluate(command.seconds, command.options);
        if ("control" in target) {
          this.postSharedPose(target, pose, command.requestId);
        } else {
          this.postTransferablePose(copyMmdRuntimePoseInto(pose, target), command.requestId);
        }
      } catch (error) {
        // The pose was not sent; make its output capacity available again without retrying the tick.
        if ("control" in target) {
          resetMmdRuntimeSharedPoseSlot(target);
        } else {
          pool.release(target);
        }
        throw error;
      }
    }
  }

  private postSharedPose(
    target: MmdRuntimeSharedPoseSlot,
    pose: MmdRuntimePoseBuffer,
    requestId: number | undefined
  ): void {
    const slot = this.sharedPoseSlots?.indexOf(target) ?? -1;
    const event = this.sharedPoseEvents[slot];
    if (!event) {
      throw new Error(`MMD runtime shared pose slot index is invalid: ${slot}`);
    }
    publishMmdRuntimeSharedPose(target, pose);
    this.port.postMessage(requestId === undefined ? event : { type: "sharedPose", slot, requestId });
  }

  private postTransferablePose(pose: MmdRuntimePoseBuffer, requestId: number | undefined): void {
    const event = requestId === undefined ? this.poseEvent : this.settledPoseEvent;
    (event as { pose: MmdRuntimePoseBuffer }).pose = pose;
    if (requestId !== undefined) {
      (this.settledPoseEvent as { requestId: number }).requestId = requestId;
    }
    this.poseTransferList[0] = pose.worldMatricesColumnMajor.buffer;
    this.poseTransferList[1] = pose.morphWeights.buffer;
    this.port.postMessage(event, this.poseTransferList);
  }

  private assertRequestId(requestId: number | undefined): void {
    if (requestId !== undefined && (!Number.isSafeInteger(requestId) || requestId <= 0)) {
      throw new RangeError("MMD runtime worker request id must be a positive safe integer");
    }
  }

  private assertEpoch(expected: number): void {
    if (this.host?.epoch() !== expected) {
      throw new Error(
        `MMD runtime worker epoch mismatch: expected ${expected}, actual ${this.host?.epoch()}`
      );
    }
  }

  private dispose(): void {
    this.disposed = true;
    this.preReadyCommands.length = 0;
    this.pendingTicks.length = 0;
    this.host?.dispose();
    this.host = undefined;
    this.pool = undefined;
    this.sharedPoseSlots = undefined;
    this.sharedPoseEvents = [];
    this.ownedPhysicsBackend?.dispose?.();
    this.ownedPhysicsBackend = undefined;
    this.port.postMessage({ type: "disposed" });
  }
}

function validateSharedPoseSlots(
  slots: readonly MmdRuntimeSharedPoseSlot[],
  boneCount: number,
  morphCount: number
): void {
  if (slots.length < 3) {
    throw new RangeError("MMD runtime worker shared pose transport requires at least 3 slots");
  }
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (
      !slot ||
      slot.control.length !== 3 ||
      slot.timing.length !== 3 ||
      slot.worldMatricesColumnMajor.length !== boneCount * 16 ||
      slot.morphWeights.length !== morphCount
    ) {
      throw new RangeError(`MMD runtime worker shared pose slot ${index} has an invalid layout`);
    }
  }
}
