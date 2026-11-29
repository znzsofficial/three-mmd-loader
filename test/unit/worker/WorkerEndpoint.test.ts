import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { ThreeMmdLoader } from "../../../src/index.js";
import {
  createMmdRuntimeSharedPoseReadBuffer,
  createMmdRuntimeSharedPoseSlots,
  readMmdRuntimeSharedPoseInto,
  releaseMmdRuntimeSharedPoseReadSlot
} from "../../../src/worker/sharedPose.js";
import { MmdRuntimeWorkerEndpoint } from "../../../src/worker/endpoint.js";
import { serializeMmdRuntimeModelDescriptor, type MmdRuntimeModelDescriptor } from "../../../src/worker/modelDescriptor.js";
import type { MmdRuntimeWorkerEvent } from "../../../src/worker/index.js";
import type { MmdRuntimeWorkerCommand, MmdRuntimeWorkerMessagePort } from "../../../src/worker/messages.js";
import type {
  MmdPhysicsBackend,
  MmdPhysicsResetContext,
  MmdPhysicsStepContext,
  MmdPhysicsStepResult
} from "../../../src/physics/index.js";

describe("MMD runtime worker endpoint", () => {
  it("queues before ready, coalesces ticks, recycles buffers, and disposes", async () => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_append_bone.pmx"))
    );
    const animation = await loader.loadAnimation(
      await readFile(resolve("test/fixtures/test_append_bone.vmd"))
    );
    const port = new TransferEmulatingPort();
    const endpoint = new MmdRuntimeWorkerEndpoint(port);

    endpoint.handle({ type: "setAnimation", epoch: 1, animation: animation.animation });
    endpoint.handle({
      type: "init",
      descriptor: serializeMmdRuntimeModelDescriptor(model.mesh)
    });
    expect(port.events[0]).toEqual({ type: "ready", epoch: 0 });

    endpoint.handle({ type: "tick", epoch: 1, seconds: 0 });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 0.1 });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 0.2 });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 0.3 });
    const initialPoseEvents = port.poseEvents();
    expect(initialPoseEvents.map((event) => event.pose.seconds)).toEqual([0, 0.1, 0.2]);

    const recycled = initialPoseEvents[0]?.pose;
    if (!recycled) {
      throw new Error("Expected transferable pose event");
    }
    endpoint.handle({ type: "recycle", pose: recycled });
    expect(port.poseEvents()).toHaveLength(4);
    expect(port.poseEvents().at(-1)?.pose.seconds).toBe(0.3);

    const eventCount = port.events.length;
    endpoint.handle({ type: "tick", epoch: 0, seconds: 99 });
    expect(port.events).toHaveLength(eventCount);
    endpoint.handle({ type: "dispose" });
    expect(port.events.at(-1)).toEqual({ type: "disposed" });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 1 });
    expect(port.events.at(-1)).toEqual({ type: "disposed" });
  });

  it("reports invalid epoch command ordering", async () => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const port = new TransferEmulatingPort();
    const endpoint = new MmdRuntimeWorkerEndpoint(port);
    endpoint.handle({
      type: "init",
      descriptor: serializeMmdRuntimeModelDescriptor(model.mesh)
    });
    endpoint.handle({ type: "resetPose", epoch: 9 });
    expect(port.events.at(-1)).toEqual({
      type: "error",
      message: "MMD runtime worker epoch mismatch: expected 9, actual 1"
    });
  });

  it.each(["transfer", "SAB"] as const)("coalesces previews only within exact tick boundaries (%s)", async (transport) => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const descriptor = serializeMmdRuntimeModelDescriptor(model.mesh);
    const { port, sharedPoseSlots, take } = createPoseTransport(transport, descriptor);
    const endpoint = new MmdRuntimeWorkerEndpoint(port);
    endpoint.handle({ type: "init", descriptor, sharedPoseSlots });
    const tick = (seconds: number, requestId?: number) =>
      endpoint.handle({ type: "tick", epoch: 0, seconds, requestId });
    for (const seconds of [0, 1, 2, 3, 4]) tick(seconds);
    tick(5, 1);
    tick(6);
    tick(7);
    tick(8, 2);
    tick(9);
    tick(10);
    expect(port.events).toHaveLength(4); // ready plus three occupied output slots

    const first = take(1);
    // The SAB slot is already free, but the tick was on the port before the release message.
    tick(11);
    endpoint.handle(first.release);
    const frames = [first.frame];
    for (let index = 2; index < port.events.length; index += 1) {
      const { frame, release } = take(index);
      frames.push(frame);
      endpoint.handle(release);
    }

    expect(frames.map(({ seconds, requestId }) => [seconds, requestId])).toEqual([
      [0, undefined], [1, undefined], [2, undefined], [4, undefined],
      [5, 1], [7, undefined], [8, 2], [11, undefined]
    ]);
    expect(frames.map(({ sequence }) => sequence)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    endpoint.handle({ type: "dispose" });
  });

  it.each(["transfer", "SAB"] as const)("discards old queued ticks on seek and dispose (%s)", async (transport) => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const descriptor = serializeMmdRuntimeModelDescriptor(model.mesh);
    const { port, sharedPoseSlots, take } = createPoseTransport(transport, descriptor);
    const endpoint = new MmdRuntimeWorkerEndpoint(port);
    endpoint.handle({ type: "init", descriptor, sharedPoseSlots });
    for (const seconds of [0, 1, 2]) endpoint.handle({ type: "tick", epoch: 0, seconds });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 3, requestId: 1 });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 4 });
    endpoint.handle({ type: "seek", epoch: 1, seconds: 5 });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 4.5 });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 5, requestId: 2 });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 6, requestId: 3 });

    endpoint.handle(take(1).release);
    expect(take(4).frame).toMatchObject({ epoch: 1, sequence: 5, seconds: 5, requestId: 2 });
    endpoint.handle({ type: "dispose" });
    endpoint.handle(take(2).release);
    expect(port.events).toHaveLength(6);
    expect(port.events.at(-1)).toEqual({ type: "disposed" });
  });

  it.each(["transfer", "SAB"] as const)("releases the output slot after a queued tick fails (%s)", async (transport) => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const descriptor = serializeMmdRuntimeModelDescriptor(model.mesh);
    const { port, sharedPoseSlots, take } = createPoseTransport(transport, descriptor);
    const endpoint = new MmdRuntimeWorkerEndpoint(port);
    endpoint.handle({ type: "init", descriptor, sharedPoseSlots });
    for (const seconds of [0, 1, 2]) endpoint.handle({ type: "tick", epoch: 0, seconds });
    endpoint.handle({
      type: "tick", epoch: 0, seconds: 3, requestId: 1,
      options: { morphOverrides: { indices: Uint32Array.of(0), weights: Float32Array.of(1) } }
    });
    endpoint.handle(take(1).release);
    expect(port.events.at(-1)?.type).toBe("error");

    endpoint.handle({ type: "tick", epoch: 0, seconds: 4, requestId: 2 });
    expect(take(5).frame).toMatchObject({ seconds: 4, requestId: 2 });
    endpoint.handle({ type: "dispose" });
  });

  it.each(["none", "stateful-spring"] as const)("bounds queued ordered ticks (physics: %s)", async (physics) => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const port = new TransferEmulatingPort();
    const endpoint = new MmdRuntimeWorkerEndpoint(port);
    endpoint.handle({
      type: "init",
      descriptor: serializeMmdRuntimeModelDescriptor(model.mesh),
      runtimeOptions: { physics }
    });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 0 });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 0.1 });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 0.2 });
    for (let tick = 1; tick <= 32; tick += 1) {
      if (physics === "none") endpoint.handle({ type: "tick", epoch: 0, seconds: tick });
      endpoint.handle({ type: "tick", epoch: 0, seconds: tick + 0.5, requestId: physics === "none" ? tick : undefined });
    }
    expect(port.events).toHaveLength(4);
    endpoint.handle({ type: "tick", epoch: 0, seconds: 33, requestId: physics === "none" ? 33 : undefined });
    expect(port.events.at(-1)).toEqual({
      type: "error",
      message: "MMD runtime worker ordered tick queue overflow"
    });
    endpoint.handle({ type: "dispose" });
  });

  it("publishes through shared slots and resumes the latest tick after release", async () => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_append_bone.pmx"))
    );
    const animation = await loader.loadAnimation(
      await readFile(resolve("test/fixtures/test_append_bone.vmd"))
    );
    const port = new TransferEmulatingPort();
    const endpoint = new MmdRuntimeWorkerEndpoint(port);
    const slots = createMmdRuntimeSharedPoseSlots(model.mesh.skeleton.bones.length, 0);
    endpoint.handle({
      type: "init",
      descriptor: serializeMmdRuntimeModelDescriptor(model.mesh),
      sharedPoseSlots: structuredClone(slots)
    });
    endpoint.handle({ type: "setAnimation", epoch: 1, animation: animation.animation });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 0 });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 0.1 });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 0.2 });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 0.3 });

    const sharedEvents = port.events.filter(
      (event): event is Extract<MmdRuntimeWorkerEvent, { readonly type: "sharedPose" }> =>
        event.type === "sharedPose"
    );
    expect(sharedEvents.map((event) => event.slot)).toEqual([0, 1, 2]);
    const firstSlot = slots[0];
    if (!firstSlot) {
      throw new Error("Expected a shared pose slot");
    }
    const pose = createMmdRuntimeSharedPoseReadBuffer(model.mesh.skeleton.bones.length, 0);
    expect(readMmdRuntimeSharedPoseInto(firstSlot, pose)?.seconds).toBe(0);
    releaseMmdRuntimeSharedPoseReadSlot(firstSlot);
    endpoint.handle({ type: "sharedRelease" });
    expect(port.events.at(-1)).toEqual({ type: "sharedPose", slot: 0 });
    expect(readMmdRuntimeSharedPoseInto(firstSlot, pose)?.seconds).toBe(0.3);
  });

  it("carries settled request ids through shared pose events", async () => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const port = new TransferEmulatingPort();
    const endpoint = new MmdRuntimeWorkerEndpoint(port);
    const slots = createMmdRuntimeSharedPoseSlots(model.mesh.skeleton.bones.length, 0);
    endpoint.handle({
      type: "init",
      descriptor: serializeMmdRuntimeModelDescriptor(model.mesh),
      sharedPoseSlots: structuredClone(slots)
    });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 0 });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 0.1 });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 0.2 });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 0.3, requestId: 7 });

    const firstSlot = slots[0];
    if (!firstSlot) {
      throw new Error("Expected a shared pose slot");
    }
    const pose = createMmdRuntimeSharedPoseReadBuffer(model.mesh.skeleton.bones.length, 0);
    expect(readMmdRuntimeSharedPoseInto(firstSlot, pose)?.seconds).toBe(0);
    releaseMmdRuntimeSharedPoseReadSlot(firstSlot);
    endpoint.handle({ type: "sharedRelease" });
    expect(port.events.at(-1)).toEqual({ type: "sharedPose", slot: 0, requestId: 7 });
  });

  it("initializes and disposes an external backend owned by the worker", async () => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const port = new TransferEmulatingPort();
    const backend = new RecordingPhysicsBackend();
    const endpoint = new MmdRuntimeWorkerEndpoint(port, {
      createExternalPhysicsBackend: async () => backend
    });
    endpoint.handle({
      type: "init",
      descriptor: serializeMmdRuntimeModelDescriptor(model.mesh),
      runtimeOptions: { physics: "external" },
      externalPhysics: { kind: "custom-bullet-mmd" }
    });
    endpoint.handle({ type: "tick", epoch: 0, seconds: 0.25 });
    await Promise.resolve();
    expect(port.events[0]).toEqual({ type: "ready", epoch: 0 });
    expect(port.poseEvents().at(-1)?.pose.seconds).toBe(0.25);
    endpoint.handle({ type: "dispose" });
    expect(backend.disposeCount).toBe(1);
  });

  it.each(["transfer", "SAB"] as const)("preserves each physics step under mixed tick pressure (%s)", async (transport) => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const { animation } = await loader.loadAnimation(
      await readFile(resolve("test/fixtures/test_1bone_cube_motion.vmd"))
    );
    model.mesh.morphTargetInfluences = [0];
    model.mesh.userData.mmdMorphs = [{
      type: "bone",
      groupOffsets: [],
      boneOffsets: [{ boneIndex: 0, translation: [0, 1, 0], rotation: [0, 0, 0, 1] }]
    }];
    const descriptor = serializeMmdRuntimeModelDescriptor(model.mesh);
    const { port, sharedPoseSlots, take } = createPoseTransport(transport, descriptor);
    const backend = new RecordingPhysicsBackend();
    const endpoint = new MmdRuntimeWorkerEndpoint(port, {
      createExternalPhysicsBackend: async () => backend
    });
    endpoint.handle({
      type: "init",
      descriptor,
      runtimeOptions: { physics: "external" },
      externalPhysics: { kind: "custom-bullet-mmd" },
      sharedPoseSlots
    });
    await Promise.resolve();
    endpoint.handle({ type: "setAnimation", epoch: 1, animation });
    const morphOverrides = { indices: Uint32Array.of(0), weights: new Float32Array(1) };
    function tick(seconds: number, requestId?: number): void {
      morphOverrides.weights[0] = seconds / 8;
      endpoint.handle(structuredClone({ type: "tick", epoch: 1, seconds, requestId, options: { morphOverrides } }));
    }

    for (const seconds of [0, 1, 2]) tick(seconds);
    tick(3, 1);
    expect(backend.steps).toHaveLength(3);
    const first = take(1);
    tick(4);
    endpoint.handle(first.release);
    const second = take(2);
    tick(5);
    tick(6);
    endpoint.handle(second.release);
    const frames = [first.frame, second.frame];
    for (let index = 3; index < port.events.length; index += 1) {
      const { frame, release } = take(index);
      frames.push(frame);
      endpoint.handle(release);
    }

    const times = [0, 1, 2, 3, 4, 5, 6];
    expect(backend.steps).toEqual(times.map((seconds) => ({
      seconds, deltaSeconds: seconds === 0 ? 0 : 1, seeking: seconds === 0, inputY: seconds / 8
    })));
    expect(frames.map(({ seconds, requestId, morphWeight }) => [seconds, requestId, morphWeight])).toEqual(
      times.map((seconds) => [seconds, seconds === 3 ? 1 : undefined, seconds / 8])
    );
    endpoint.handle({ type: "dispose" });
  });

  it("preserves startup order and the first physics-off reset", async () => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const { animation } = await loader.loadAnimation(
      await readFile(resolve("test/fixtures/test_1bone_cube_motion.vmd"))
    );
    const descriptor = serializeMmdRuntimeModelDescriptor(model.mesh);
    const { port, take } = createPoseTransport("transfer", descriptor);
    const backend = new RecordingPhysicsBackend();
    let resolveBackend: ((backend: MmdPhysicsBackend) => void) | undefined;
    const endpoint = new MmdRuntimeWorkerEndpoint(port, {
      createExternalPhysicsBackend: () => new Promise((resolvePromise) => {
        resolveBackend = resolvePromise;
      })
    });
    endpoint.handle({
      type: "init",
      descriptor,
      runtimeOptions: { physics: "external" },
      externalPhysics: { kind: "custom-bullet-mmd" }
    });
    endpoint.handle({ type: "setAnimation", epoch: 1, animation });
    endpoint.handle({ type: "tick", epoch: 1, seconds: 10, requestId: 1 });
    endpoint.handle({ type: "seek", epoch: 2, seconds: 0 });
    endpoint.handle({ type: "tick", epoch: 2, seconds: 0 });
    endpoint.handle({ type: "tick", epoch: 2, seconds: 1, requestId: 2 });
    endpoint.handle({ type: "tick", epoch: 2, seconds: 2, options: { physics: false } });
    endpoint.handle({ type: "tick", epoch: 2, seconds: 3, options: { physics: false } });
    endpoint.handle({ type: "tick", epoch: 2, seconds: 4, requestId: 3 });
    endpoint.handle({ type: "tick", epoch: 2, seconds: 5 });

    expect(port.events).toEqual([]);
    resolveBackend?.(backend);
    await Promise.resolve();

    const frames = [];
    for (let index = 1; index < port.events.length; index += 1) {
      const { frame, release } = take(index);
      frames.push(frame);
      endpoint.handle(release);
    }
    expect(frames.map(({ epoch, seconds, requestId }) => [epoch, seconds, requestId])).toEqual([
      [2, 0, undefined], [2, 1, 2], [2, 2, undefined], [2, 3, undefined], [2, 4, 3], [2, 5, undefined]
    ]);
    expect(backend.resets).toEqual([0, 2]);
    expect(backend.steps.map(({ seconds, deltaSeconds, seeking }) => [seconds, deltaSeconds, seeking])).toEqual([
      [0, 0, true], [1, 1, false], [4, 1, true], [5, 1, false]
    ]);
    endpoint.handle({ type: "dispose" });
  });

  it.each(["dispose", "overflow"] as const)("releases an external backend that resolves after startup %s", async (stop) => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const port = new TransferEmulatingPort();
    const backend = new RecordingPhysicsBackend();
    let resolveBackend: ((backend: MmdPhysicsBackend) => void) | undefined;
    const endpoint = new MmdRuntimeWorkerEndpoint(port, {
      createExternalPhysicsBackend: () => new Promise((resolvePromise) => {
        resolveBackend = resolvePromise;
      })
    });
    endpoint.handle({
      type: "init",
      descriptor: serializeMmdRuntimeModelDescriptor(model.mesh),
      runtimeOptions: { physics: "external" },
      externalPhysics: { kind: "custom-bullet-mmd" }
    });
    if (stop === "dispose") {
      endpoint.handle({ type: "dispose" });
    } else {
      for (let seconds = 0; seconds <= 32; seconds += 1) {
        endpoint.handle({ type: "tick", epoch: 0, seconds });
      }
    }
    resolveBackend?.(backend);
    await Promise.resolve();
    expect(backend.disposeCount).toBe(1);
    expect(port.events).toEqual([stop === "dispose"
      ? { type: "disposed" }
      : { type: "error", message: "MMD runtime worker ready queue overflow" }]);
  });
});

class RecordingPhysicsBackend implements MmdPhysicsBackend {
  readonly name = "recording";
  readonly disabled = false;
  readonly steps: Array<{ seconds: number; deltaSeconds: number; seeking?: boolean; inputY?: number }> = [];
  readonly resets: number[] = [];
  disposeCount = 0;

  get disposed(): boolean {
    return this.disposeCount > 0;
  }

  step({ seconds, deltaSeconds, seeking, inputWorldMatricesColumnMajor }: MmdPhysicsStepContext): MmdPhysicsStepResult {
    this.steps.push({ seconds, deltaSeconds, seeking, inputY: inputWorldMatricesColumnMajor?.[13] });
    return { simulated: true };
  }

  reset(context?: MmdPhysicsResetContext): void {
    if (context) this.resets.push(context.seconds);
  }

  dispose(): void {
    this.disposeCount += 1;
  }
}

function createPoseTransport(transport: "transfer" | "SAB", descriptor: MmdRuntimeModelDescriptor) {
  const port = new TransferEmulatingPort();
  const sharedPoseSlots = transport === "SAB"
    ? createMmdRuntimeSharedPoseSlots(descriptor.bones.length, descriptor.morphCount)
    : undefined;
  const readBuffer = createMmdRuntimeSharedPoseReadBuffer(descriptor.bones.length, descriptor.morphCount);

  function take(index: number) {
    const event = port.events[index];
    const slot = event?.type === "sharedPose" ? sharedPoseSlots?.[event.slot] : undefined;
    const pose = event?.type === "pose" ? event.pose : slot && readMmdRuntimeSharedPoseInto(slot, readBuffer);
    if (!pose || (event?.type !== "pose" && event?.type !== "sharedPose")) {
      throw new Error(`Expected ready ${transport} pose event at ${index}, got ${JSON.stringify(event)}`);
    }
    const frame = {
      epoch: pose.epoch, sequence: pose.sequence, seconds: pose.seconds,
      requestId: event.requestId, morphWeight: pose.morphWeights[0]
    };
    let release: MmdRuntimeWorkerCommand;
    if (slot) {
      releaseMmdRuntimeSharedPoseReadSlot(slot);
      release = { type: "sharedRelease" };
    } else {
      release = { type: "recycle", pose: structuredClone(pose, {
        transfer: [pose.worldMatricesColumnMajor.buffer, pose.morphWeights.buffer]
      }) };
    }
    return { frame, release };
  }

  return { port, sharedPoseSlots, take };
}

class TransferEmulatingPort implements MmdRuntimeWorkerMessagePort {
  readonly events: MmdRuntimeWorkerEvent[] = [];

  postMessage(message: MmdRuntimeWorkerEvent, transfer: Transferable[] = []): void {
    this.events.push(structuredClone(message, { transfer }));
  }

  poseEvents(): Array<Extract<MmdRuntimeWorkerEvent, { readonly type: "pose" }>> {
    return this.events.filter(
      (event): event is Extract<MmdRuntimeWorkerEvent, { readonly type: "pose" }> =>
        event.type === "pose"
    );
  }
}
