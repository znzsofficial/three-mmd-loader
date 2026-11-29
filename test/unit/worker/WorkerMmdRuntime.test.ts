import { readFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ThreeMmdLoader } from "../../../src/index.js";
import type { MmdAnimation } from "../../../src/parser/index.js";
import { DefaultMmdRuntime } from "../../../src/runtime/index.js";
import { captureMmdRuntimePoseInto, createMmdRuntimePoseBuffer } from "../../../src/worker/protocol.js";
import type { ThreeMmdModel, ThreeMmdRuntimeFactoryContext } from "../../../src/three/index.js";
import {
  acquireMmdRuntimeSharedPoseWriteSlot,
  publishMmdRuntimeSharedPose
} from "../../../src/worker/sharedPose.js";
import {
  createWorkerMmdRuntimeFactory,
  MmdRuntimeWorkerPool,
  WorkerMmdRuntime,
  type MmdRuntimeWorkerEvent,
  type MmdRuntimeWorkerCommand,
  type MmdRuntimeWorkerLike
} from "../../../src/worker/index.js";

describe("WorkerMmdRuntime", () => {
  it("crosses a real worker_threads boundary and applies asynchronous poses", async () => {
    const workerUrl = resolve("dist/worker/node-entry.js");
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        runtimeOptions: { physics: "none" },
        workerFactory: () => new Worker(workerUrl, { type: "module" }) as unknown as MmdRuntimeWorkerLike
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const animation = await loader.loadAnimation(
      await readFile(resolve("test/fixtures/test_1bone_cube_motion.vmd"))
    );
    const runtime = model.runtime as WorkerMmdRuntime;
    model.setAnimation(animation.animation);
    await runtime.whenReady();
    const settled = await model.updateAsync(0.2, { physics: false });
    expect(settled.seconds).toBe(0.2);
    expect(runtime.workerReady()).toBe(true);
    expect(runtime.poseAgeSeconds()).toBeGreaterThanOrEqual(0);
    expect(runtime.poseAgeFrames()).toBeGreaterThanOrEqual(0);
    expect(model.mesh.skeleton.bones[0]?.matrixWorld.elements.every(Number.isFinite)).toBe(true);
    runtime.dispose();
    expect(() => runtime.tick(0.3, { physics: false })).toThrow("disposed");
  });

  it("provides updateAsync for synchronous runtimes", async () => {
    const loader = new ThreeMmdLoader();
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const state = await model.updateAsync(0.25, { physics: false });
    expect(state).toEqual({ seconds: 0.25, frame: 7.5, frameRate: 30 });
    expect(model.runtime.tickAsync).toBeUndefined();
    model.update(0.5, { physics: false });
    expect(state.seconds).toBe(0.25);
  });

  it("resolves a settled request only after its transferable pose is applied", async () => {
    let transport: ManualWorker | undefined;
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        workerFactory: () => {
          transport = new ManualWorker();
          return transport;
        }
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const runtime = model.runtime as WorkerMmdRuntime;
    await runtime.whenReady();
    const pending = model.updateAsync(0.25, { physics: false });
    const tick = transport?.lastSettledTick();
    if (!tick?.requestId || !transport?.descriptor) {
      throw new Error("Expected a settled worker tick");
    }
    expect(runtime.frameState().seconds).toBe(0);
    const pose = createMmdRuntimePoseBuffer(
      transport.descriptor.bones.length,
      transport.descriptor.morphCount
    );
    pose.worldMatricesColumnMajor[0] = 1;
    pose.worldMatricesColumnMajor[5] = 1;
    pose.worldMatricesColumnMajor[10] = 1;
    pose.worldMatricesColumnMajor[12] = 2;
    pose.worldMatricesColumnMajor[15] = 1;
    Object.assign(pose, { epoch: 0, sequence: 1, seconds: 0.25, frame: 7.5 });
    transport.emit({ type: "pose", pose, requestId: tick.requestId });

    await expect(pending).resolves.toEqual({ seconds: 0.25, frame: 7.5, frameRate: 30 });
    expect(runtime.frameState().seconds).toBe(0.25);
    expect(model.mesh.skeleton.bones[0]?.matrixWorld.elements[12]).toBeCloseTo(2);
    expect(transport.recycleCount).toBe(1);
    runtime.dispose();
  });

  it("snapshots shared morph inputs for each submitted tick", async () => {
    const transport = new ManualWorker();
    const factory = createWorkerMmdRuntimeFactory({ workerFactory: () => transport });
    const model = await new ThreeMmdLoader({ runtimeFactory: factory }).loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx"))
    );
    const morphOverrides = {
      indices: new Uint32Array(new SharedArrayBuffer(4)),
      weights: new Float32Array(new SharedArrayBuffer(4))
    };
    morphOverrides.weights[0] = 0.25;
    model.update(0.25, { morphOverrides });
    morphOverrides.weights[0] = 0.5;
    const pending = model.updateAsync(0.5, { morphOverrides });
    morphOverrides.indices[0] = 1;
    morphOverrides.weights[0] = 0.75;

    const inputs = transport.commands.flatMap((command) => {
      const overrides = command.type === "tick" ? command.options?.morphOverrides : undefined;
      return overrides ? [[overrides.indices[0], overrides.weights[0]]] : [];
    });
    expect(inputs).toEqual([[0, 0.25], [0, 0.5]]);
    (model.runtime as WorkerMmdRuntime).dispose();
    await expect(pending).rejects.toThrow("disposed");
    factory.dispose();
  });

  it.each(["disabled", "required"] as const)(
    "returns an aborted pose without applying it or invalidating another request (%s shared memory)",
    async (sharedMemory) => {
      vi.stubGlobal("crossOriginIsolated", true);
      const transport = new ManualWorker();
      const factory = createWorkerMmdRuntimeFactory({ workerFactory: () => transport, sharedMemory });
      try {
        const model = await new ThreeMmdLoader({ runtimeFactory: factory }).loadModel(
          await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
          { outline: false, materialRenderOrder: false }
        );
        const runtime = model.runtime as WorkerMmdRuntime;
        const bone = model.mesh.skeleton.bones[0];
        const startX = bone.position.x;
        const controller = new AbortController();
        const aborted = model.updateAsync(0.25, { signal: controller.signal });
        const abortedTick = transport.lastSettledTick();
        const current = model.updateAsync(0.5);
        const currentTick = transport.lastSettledTick();
        if (!abortedTick?.requestId || !currentTick?.requestId) {
          throw new Error("Expected two settled worker ticks");
        }
        controller.abort();
        await expect(aborted).rejects.toMatchObject({ name: "AbortError" });

        function deliver(tick: NonNullable<typeof abortedTick>, sequence: number): void {
          const pose = createMmdRuntimePoseBuffer(
            model.mesh.skeleton.bones.length, model.mesh.morphTargetInfluences?.length ?? 0
          );
          pose.worldMatricesColumnMajor.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, sequence, 0, 0, 1]);
          Object.assign(pose, { epoch: tick.epoch, sequence, seconds: tick.seconds, frame: tick.seconds * 30 });
          if (sharedMemory === "required") {
            const slots = transport.sharedPoseSlots ?? [];
            const slot = acquireMmdRuntimeSharedPoseWriteSlot(slots);
            if (!slot) {
              throw new Error("Expected a writable shared pose slot");
            }
            publishMmdRuntimeSharedPose(slot, pose);
            transport.emit({ type: "sharedPose", slot: slots.indexOf(slot), requestId: tick.requestId });
            expect(Atomics.load(slot.control, 0)).toBe(0);
          } else {
            transport.emit({ type: "pose", pose, requestId: tick.requestId });
          }
        }

        deliver(abortedTick, 1);
        expect(runtime.frameState().seconds).toBe(0);
        expect(bone.position.x).toBe(startX);
        deliver(currentTick, 2);
        await expect(current).resolves.toEqual({ seconds: 0.5, frame: 15, frameRate: 30 });
        expect(bone.position.x).toBe(2);
        expect(transport.recycleCount + transport.sharedReleaseCount).toBe(2);

        const overtaken = model.updateAsync(0.6);
        const overtakenTick = transport.lastSettledTick();
        const latest = model.updateAsync(0.7);
        const latestTick = transport.lastSettledTick();
        if (!overtakenTick?.requestId || !latestTick?.requestId) {
          throw new Error("Expected two concurrent settled worker ticks");
        }
        deliver(latestTick, 4);
        await expect(latest).resolves.toMatchObject({ seconds: 0.7 });
        const rejected = expect(overtaken).rejects.toThrow("superseded");
        deliver(overtakenTick, 3);
        await rejected;
        expect(runtime.frameState().seconds).toBe(0.7);
        expect(bone.position.x).toBe(4);
        expect(transport.recycleCount + transport.sharedReleaseCount).toBe(4);
        runtime.dispose();
      } finally {
        factory.dispose();
        vi.unstubAllGlobals();
      }
    }
  );

  it("rejects settled requests on abort, epoch change, and crash", async () => {
    let transport: ManualWorker | undefined;
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        fallback: false,
        workerFactory: () => {
          transport = new ManualWorker();
          return transport;
        }
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const animation = await loader.loadAnimation(
      await readFile(resolve("test/fixtures/test_1bone_cube_motion.vmd"))
    );
    const runtime = model.runtime as WorkerMmdRuntime;

    const controller = new AbortController();
    const aborted = model.updateAsync(0.1, { signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });

    const invalidated = model.updateAsync(0.2);
    model.setAnimation(animation.animation);
    await expect(invalidated).rejects.toThrow("epoch change");

    const crashed = model.updateAsync(0.3);
    transport?.crash(new Error("worker crashed"));
    await expect(crashed).rejects.toThrow("worker crashed");

    runtime.dispose();
    expect(() => runtime.tickAsync(0.4)).toThrow("disposed");
  });

  it("rejects a pending settled request on dispose", async () => {
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        fallback: false,
        workerFactory: () => new ManualWorker()
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const runtime = model.runtime as WorkerMmdRuntime;
    const pending = model.updateAsync(0.25);
    runtime.dispose();
    await expect(pending).rejects.toThrow("disposed");
  });

  it("rejects readiness when a worker fails before becoming ready", async () => {
    let transport: CrashableWorker | undefined;
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        fallback: false,
        workerFactory: () => {
          transport = new CrashableWorker();
          return transport;
        }
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const runtime = model.runtime as WorkerMmdRuntime;
    const ready = runtime.whenReady();
    transport?.crash(new Error("worker init failed"));
    await expect(ready).rejects.toThrow("worker init failed");
  });

  it("falls back to DefaultMmdRuntime when the worker cannot be created", async () => {
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        workerFactory: () => {
          throw new Error("worker unavailable");
        }
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    expect(model.runtime).toBeInstanceOf(DefaultMmdRuntime);
  });

  it.each(["isolation check", "init clone"])("releases startup ownership after a failed %s", async (failure) => {
    vi.stubGlobal("crossOriginIsolated", false);
    const transport = new ManualWorker();
    const workerFactory = vi.fn(() => transport);
    const pool = new MmdRuntimeWorkerPool({ size: 1, workerFactory });
    const invalidConfig = { kind: "custom-bullet-mmd" as const, unclonable: () => {} };
    const observedLeases: number[] = [];
    const failing = createWorkerMmdRuntimeFactory({
      pool,
      sharedMemory: failure === "isolation check" ? "required" : "disabled",
      externalPhysics: failure === "init clone" ? invalidConfig : undefined,
      onFallback: () => observedLeases.push(pool.activeLeaseCount())
    });
    try {
      const bytes = await readFile(resolve("test/fixtures/test_1bone_cube.pmx"));
      const model = await new ThreeMmdLoader({ runtimeFactory: failing }).loadModel(bytes);
      expect(model.runtime).toBeInstanceOf(DefaultMmdRuntime);
      expect(observedLeases).toEqual([0]);
      expect(workerFactory).toHaveBeenCalledTimes(failure === "isolation check" ? 0 : 1);

      const working = createWorkerMmdRuntimeFactory({ pool, sharedMemory: "disabled", fallback: false });
      const replacement = await new ThreeMmdLoader({ runtimeFactory: working }).loadModel(bytes);
      expect((replacement.runtime as WorkerMmdRuntime).workerReady()).toBe(true);
      expect(pool.activeLeaseCount()).toBe(1);
      expect(workerFactory).toHaveBeenCalledTimes(1);
      (replacement.runtime as WorkerMmdRuntime).dispose();
    } finally {
      pool.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("removes direct Worker listeners when posting init throws", async () => {
    const transport = new class extends EventEmitter implements MmdRuntimeWorkerLike {
      terminate = vi.fn();
      postMessage(): never {
        throw new Error("init could not be sent");
      }
    }();
    const loader = new ThreeMmdLoader({ runtimeFactory: (context) => {
      expect(() => new WorkerMmdRuntime(context, { workerFactory: () => transport })).toThrow("init could not be sent");
      return new DefaultMmdRuntime();
    } });
    await loader.loadModel(await readFile(resolve("test/fixtures/test_1bone_cube.pmx")));
    expect(transport.listenerCount("message")).toBe(0);
    expect(transport.listenerCount("error")).toBe(0);
    expect(transport.terminate).toHaveBeenCalledOnce();
  });

  it("switches to inline runtime after a worker crash and preserves animation binding", async () => {
    let transport: CrashableWorker | undefined;
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        workerFactory: () => {
          transport = new CrashableWorker();
          return transport;
        }
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const animation = await loader.loadAnimation(
      await readFile(resolve("test/fixtures/test_1bone_cube_motion.vmd"))
    );
    const runtime = model.runtime as WorkerMmdRuntime;
    model.setAnimation(animation.animation);
    transport?.crash(new Error("worker crashed"));
    model.update(0.15, { physics: false });
    expect(runtime.workerReady()).toBe(false);
    expect(runtime.poseAgeSeconds()).toBe(0);
    runtime.dispose();
  });

  it("preserves the displayed frame and rebinds from the original rest pose on inline fallback", async () => {
    const transport = new ManualWorker();
    const workerFactory = vi.fn(() => transport);
    const pool = new MmdRuntimeWorkerPool({ size: 1, workerFactory });
    const worker = createWorkerMmdRuntimeFactory({ pool, sharedMemory: "disabled" });
    const loader = new ThreeMmdLoader({ runtimeFactory: (context) => worker(addBoneMorph(context)) });
    try {
      const bytes = await readFile(resolve("test/fixtures/test_append_bone.pmx"));
      const motion = await loader.loadAnimation(await readFile(resolve("test/fixtures/test_append_bone.vmd")));
      const actor = await loader.loadModel(bytes);
      const control = await new ThreeMmdLoader({ runtimeFactory: (context) => {
        addBoneMorph(context);
        return new DefaultMmdRuntime();
      } }).loadModel(bytes);
      const animation: MmdAnimation = {
        ...motion.animation,
        lightFrames: [
          { frame: 0, color: [0, 0, 0], direction: [0, -1, 0] },
          { frame: 18, color: [1, 0, 0], direction: [0, -1, 0] }
        ]
      };
      actor.setAnimation(animation);
      control.setAnimation(animation);
      const options = { physics: false, morphOverrides: { indices: Uint32Array.of(0), weights: Float32Array.of(0.75) } };
      const controlState = control.update(0.6, options);
      const original = actor.updateAsync(0.6, options);
      const tick = transport.lastSettledTick();
      if (!tick?.requestId) {
        throw new Error("Expected an exact worker tick before fallback");
      }
      const pose = createMmdRuntimePoseBuffer(control.mesh.skeleton.bones.length, 1);
      captureMmdRuntimePoseInto(control.mesh, controlState, 1, 3, pose);
      transport.emit({ type: "pose", pose, requestId: tick.requestId });
      const displayedState = await original;
      const displayedPose = displayedValues(actor);
      expect(actor.mesh.morphTargetInfluences?.[0]).toBe(0.75);

      transport.emit({ type: "error", message: "logical runtime failed" });
      expect(pool.activeLeaseCount()).toBe(0);
      expect(actor.runtime.frameState()).toEqual(displayedState);
      expect(actor.runtime.lightState()?.color).toEqual([1, 0, 0]);
      expect(displayedValues(actor)).toEqual(displayedPose);
      await expect(actor.updateAsync(0.6, options)).resolves.toEqual(displayedState);
      expectPoseCloseTo(actor, control);
      actor.update(0.9, { physics: false });
      control.update(0.9, { physics: false });
      expectPoseCloseTo(actor, control);
      expect(actor.mesh.morphTargetInfluences?.[0]).toBe(0);

      const replacement = await loader.loadModel(bytes);
      expect(pool.activeLeaseCount()).toBe(1);
      expect(workerFactory).toHaveBeenCalledOnce();
      expect((replacement.runtime as WorkerMmdRuntime).workerReady()).toBe(true);
      (actor.runtime as WorkerMmdRuntime).dispose();
      expect(pool.activeLeaseCount()).toBe(1);
      (replacement.runtime as WorkerMmdRuntime).dispose();
    } finally {
      pool.dispose();
    }
  });

  it("does not inline-fallback after a worker crash when fallback is disabled", async () => {
    let transport: CrashableWorker | undefined;
    const fallbackErrors: unknown[] = [];
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        fallback: false,
        onFallback: (error) => fallbackErrors.push(error),
        workerFactory: () => {
          transport = new CrashableWorker();
          return transport;
        }
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const runtime = model.runtime as WorkerMmdRuntime;

    transport?.crash(new Error("worker crashed"));
    model.update(0.15, { physics: false });

    expect(fallbackErrors).toEqual([expect.objectContaining({ message: "worker crashed" })]);
    expect(runtime.frameState().seconds).toBe(0);
    expect(runtime.poseAgeSeconds()).toBe(0.15);
    runtime.dispose();
  });

  it("does not continue external physics without an inline backend after a crash", async () => {
    let transport: CrashableWorker | undefined;
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        runtimeOptions: { physics: "external" },
        externalPhysics: { kind: "custom-bullet-mmd" },
        workerFactory: () => {
          transport = new CrashableWorker();
          return transport;
        }
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const runtime = model.runtime as WorkerMmdRuntime;

    transport?.crash(new Error("worker crashed"));
    model.update(0.2);

    expect(runtime.frameState().seconds).toBe(0);
    expect(runtime.poseAgeSeconds()).toBe(0.2);
    runtime.dispose();
  });

  it("rejects a pose from an older epoch before applying the current pose", async () => {
    let transport: ManualWorker | undefined;
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        workerFactory: () => {
          transport = new ManualWorker();
          return transport;
        }
      })
    });
    const model = await loader.loadModel(
      await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
      { outline: false, materialRenderOrder: false }
    );
    const animation = await loader.loadAnimation(
      await readFile(resolve("test/fixtures/test_1bone_cube_motion.vmd"))
    );
    const runtime = model.runtime as WorkerMmdRuntime;
    model.setAnimation(animation.animation);
    const descriptor = transport?.descriptor;
    if (!descriptor) {
      throw new Error("Expected worker init descriptor");
    }
    const stale = createMmdRuntimePoseBuffer(descriptor.bones.length, descriptor.morphCount);
    Object.assign(stale, { epoch: 0, sequence: 99, seconds: 0.9 });
    transport?.emit({ type: "pose", pose: stale });
    expect(runtime.frameState().seconds).toBe(0);
    const current = createMmdRuntimePoseBuffer(descriptor.bones.length, descriptor.morphCount);
    Object.assign(current, { epoch: 1, sequence: 1, seconds: 0.25, frame: 7.5 });
    transport?.emit({ type: "pose", pose: current });
    expect(runtime.frameState().seconds).toBe(0.25);
    runtime.dispose();
  });

  it("uses shared pose slots when cross-origin isolation is available", async () => {
    let transport: ManualWorker | undefined;
    const loader = new ThreeMmdLoader({
      runtimeFactory: createWorkerMmdRuntimeFactory({
        sharedMemory: "required",
        workerFactory: () => {
          transport = new ManualWorker();
          return transport;
        }
      })
    });
    const originalIsolation = globalThis.crossOriginIsolated;
    Object.defineProperty(globalThis, "crossOriginIsolated", {
      value: true,
      configurable: true
    });
    try {
      const model = await loader.loadModel(
        await readFile(resolve("test/fixtures/test_1bone_cube.pmx")),
        { outline: false, materialRenderOrder: false }
      );
      const runtime = model.runtime as WorkerMmdRuntime;
      expect(runtime.sharedMemoryEnabled()).toBe(true);
      const pending = model.updateAsync(0.5);
      const tick = transport?.lastSettledTick();
      if (!tick?.requestId) {
        throw new Error("Expected a settled shared-memory tick");
      }
      const slot = acquireMmdRuntimeSharedPoseWriteSlot(transport?.sharedPoseSlots ?? []);
      if (!slot) {
        throw new Error("Expected a writable shared pose slot");
      }
      const source = createMmdRuntimePoseBuffer(model.mesh.skeleton.bones.length, 0);
      Object.assign(source, { epoch: 0, sequence: 2, seconds: 0.5, frame: 15 });
      publishMmdRuntimeSharedPose(slot, source);
      transport?.emit({ type: "sharedPose", slot: 0, requestId: tick.requestId });
      await expect(pending).resolves.toEqual({ seconds: 0.5, frame: 15, frameRate: 30 });
      expect(runtime.frameState().seconds).toBe(0.5);
      expect(transport?.sharedReleaseCount).toBe(1);
      runtime.dispose();
    } finally {
      Object.defineProperty(globalThis, "crossOriginIsolated", {
        value: originalIsolation,
        configurable: true
      });
    }
  });
});

function addBoneMorph(context: ThreeMmdRuntimeFactoryContext): ThreeMmdRuntimeFactoryContext {
  context.mesh.morphTargetDictionary = { shape: 0 };
  context.mesh.morphTargetInfluences = [0];
  context.mesh.userData.mmdMorphs = [{
    type: "bone",
    boneOffsets: [{ boneIndex: 0, translation: [0, 1, 0], rotation: [0, 0, 0, 1] }]
  }];
  return context;
}

function displayedValues(model: ThreeMmdModel): number[] {
  return [
    ...model.mesh.skeleton.bones.flatMap((bone) => [
      ...bone.position.toArray(), ...bone.quaternion.toArray(), ...bone.matrixWorld.elements
    ]),
    ...(model.mesh.morphTargetInfluences ?? [])
  ];
}

function expectPoseCloseTo(actualModel: ThreeMmdModel, expectedModel: ThreeMmdModel): void {
  const actual = displayedValues(actualModel);
  const expected = displayedValues(expectedModel);
  expect(actual).toHaveLength(expected.length);
  for (let index = 0; index < actual.length; index += 1) {
    expect(actual[index]).toBeCloseTo(expected[index], 6);
  }
}

class CrashableWorker implements MmdRuntimeWorkerLike {
  private errorListener: ((error: unknown) => void) | undefined;

  on(type: string, listener: (event: MmdRuntimeWorkerEvent) => void): void {
    if (type === "error") {
      this.errorListener = listener as unknown as (error: unknown) => void;
    }
  }

  off(): void {
    this.errorListener = undefined;
  }

  postMessage(): void {
    // The test only exercises crash fallback; endpoint behavior is covered by
    // WorkerEndpoint.test.ts and the worker_threads case above.
  }

  terminate(): void {
    // No real worker to terminate.
  }

  crash(error: unknown): void {
    this.errorListener?.(error);
  }
}

class ManualWorker implements MmdRuntimeWorkerLike {
  descriptor: Extract<MmdRuntimeWorkerCommand, { type: "init" }>["descriptor"] | undefined;
  sharedPoseSlots: Extract<MmdRuntimeWorkerCommand, { type: "init" }>["sharedPoseSlots"];
  sharedReleaseCount = 0;
  recycleCount = 0;
  readonly commands: MmdRuntimeWorkerCommand[] = [];
  private messageListener: ((event: MmdRuntimeWorkerEvent) => void) | undefined;
  private errorListener: ((error: unknown) => void) | undefined;

  on(type: string, listener: (event: MmdRuntimeWorkerEvent) => void): void {
    if (type === "message") {
      this.messageListener = listener;
    } else if (type === "error") {
      this.errorListener = listener as unknown as (error: unknown) => void;
    }
  }

  off(): void {
    this.messageListener = undefined;
    this.errorListener = undefined;
  }

  postMessage(message: MmdRuntimeWorkerCommand): void {
    const command = "command" in message
      ? (message as unknown as { command: MmdRuntimeWorkerCommand }).command
      : message;
    this.commands.push(structuredClone(command));
    if (command.type === "init") {
      this.descriptor = command.descriptor;
      this.sharedPoseSlots = command.sharedPoseSlots;
      this.messageListener?.({ type: "ready", epoch: 0 });
    } else if (command.type === "sharedRelease") {
      this.sharedReleaseCount += 1;
    } else if (command.type === "recycle") {
      this.recycleCount += 1;
    }
  }

  terminate(): void {
    this.messageListener = undefined;
  }

  emit(event: MmdRuntimeWorkerEvent): void {
    this.messageListener?.(event);
  }

  crash(error: unknown): void {
    this.errorListener?.(error);
  }

  lastSettledTick(): Extract<MmdRuntimeWorkerCommand, { type: "tick" }> | undefined {
    for (let index = this.commands.length - 1; index >= 0; index -= 1) {
      const command = this.commands[index];
      if (command?.type === "tick" && command.requestId !== undefined) {
        return command;
      }
    }
    return undefined;
  }
}
