import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import vm from "node:vm";
import { Vector3 } from "three";
import { beforeAll, expect, it } from "vitest";

// @ts-expect-error -- plain ESM fixture generators without declarations
import { generateRestPosePmx } from "../../../scripts/fixtures/generate-minimal-pmx.mjs";
// @ts-expect-error -- plain ESM fixture generator without declarations
import { generateMinimalVmd } from "../../../scripts/fixtures/generate-minimal-vmd.mjs";
import * as wasm from "../../../src/parser/wasm/generated/mmd_anim_wasm.js";
import {
  createCustomBulletMmdPhysicsBackend,
  type CustomBulletMmdModule,
  type CustomBulletMmdPhysicsBackend,
  type CustomBulletMmdPhysicsBackendOptions
} from "../../../src/physics/customBulletMmd.js";
import type { MmdPhysicsBackend, MmdPhysicsStepContext } from "../../../src/physics/index.js";
import { DefaultMmdRuntime, MmdAnimRuntime, type MmdAnimRuntimeWasmModule } from "../../../src/runtime/index.js";
import { disposeMmdModel } from "../../../src/three/dispose.js";
import { ThreeMmdLoader } from "../../../src/three/loader.js";
import { createWorkerExternalPhysicsBackend } from "../../../src/worker/externalPhysics.js";

const dt = 1 / 120;
const pmx = generateRestPosePmx("after-physics-type0-contact");
const vmd = generateMinimalVmd({ boneFrames: [
  ...["follower", "control"].flatMap(boneName => [0, 1.2, 0.6].map((y, frame) => ({
    boneName, frame, translation: [0, y, 0], quaternion: [0, 0, 0, 1]
  }))),
  { boneName: "type1", frame: 1, translation: [0, 0.2, 0], quaternion: [0, 0, 0, 1] },
  { boneName: "type2", frame: 1, translation: [0.25, 0.12, 0], quaternion: [0, 0.2, 0, Math.sqrt(0.96)] }
] });

let classicBullet: CustomBulletMmdModule;
beforeAll(async () => {
  wasm.initSync({
    module: readFileSync(new URL("../../../artifacts/mmd-anim/runtime/mmd_anim_wasm_bg.wasm", import.meta.url))
  });
  const script = resolve("artifacts/mmd-anim/bullet/mmd_bullet.js");
  const record = { exports: {} as (options: unknown) => Promise<CustomBulletMmdModule> };
  vm.runInNewContext(readFileSync(script, "utf8"), {
    module: record, exports: record.exports, require: createRequire(import.meta.url),
    __dirname: dirname(script), __filename: script, console, process, WebAssembly
  });
  classicBullet = await record.exports({ locateFile: (path: string) => resolve(dirname(script), path) });
});

type BulletVariant = "classic" | "module-worker";
type Evaluator = "js" | "mmd-anim";

async function createBullet(variant: BulletVariant, options: CustomBulletMmdPhysicsBackendOptions) {
  if (variant === "classic") return createCustomBulletMmdPhysicsBackend(classicBullet, options);
  const moduleUrl = new URL("../../../artifacts/mmd-anim/bullet/mmd_bullet.worker.mjs", import.meta.url).href;
  // Use the worker's actual module adapter, independently of queue transport.
  const backend = await createWorkerExternalPhysicsBackend({ kind: "custom-bullet-mmd", moduleUrl, options });
  return backend as CustomBulletMmdPhysicsBackend;
}

async function runTrace(variant: BulletVariant, evaluator: Evaluator, stock: boolean, placed: boolean) {
  const steps: { seconds: number; timelineDelta: number; seed: boolean; updated: number }[] = [];
  let seed = false;
  const bullet = await createBullet(variant, {
    fixedTimeStep: dt, maxSubSteps: 1,
    onStepWork: (_feed, _physics, _writeback, seedOnly) => { seed = seedOnly; }
  });
  let skeleton: MmdPhysicsStepContext["skeleton"];
  let rigidBodies: MmdPhysicsStepContext["rigidBodies"];
  const input = new Float32Array(7 * 16);
  const userTarget = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 12, -1000, 0, 1]);
  const backend: MmdPhysicsBackend = {
    name: bullet.name, disabled: false, disposed: false,
    reset: () => bullet.reset?.(),
    dispose: () => bullet.dispose?.(),
    step(context) {
      expect(context.inputWorldMatrixSpace).toBe("model");
      // Mimic the host's immutable append of collider definitions and the
      // XR clock override. The collider has no slot in the late-target array.
      const sourceWorld = context.inputWorldMatricesColumnMajor;
      if (!context.skeleton || !context.rigidBodies || !sourceWorld) {
        throw new Error("Expected a populated external physics step");
      }
      skeleton ??= { bones: [...context.skeleton.bones, { index: 6, restTranslation: [0, 0, 0] }] };
      rigidBodies ??= [...context.rigidBodies, {
        index: 6, boneIndex: 6, motionType: "static", shape: { type: "sphere", size: [0.18, 0, 0] }
      }];
      input.set(sourceWorld);
      input.set(userTarget, 6 * 16);
      const stockInput = stock ? undefined : context.inputKinematicBoneWorldMatrices;
      const result = bullet.step({
        ...context, deltaSeconds: dt, skeleton, rigidBodies,
        inputWorldMatricesColumnMajor: input, inputKinematicBoneWorldMatrices: stockInput
      });
      steps.push({
        seconds: context.seconds, timelineDelta: context.deltaSeconds, seed, updated: result.updatedBoneCount ?? 0
      });
      return result;
    }
  };
  const runtimeOptions = { physics: "external", physicsBackend: backend } as const;
  const loader = new ThreeMmdLoader({
    runtimeFactory: ({ modelBytes }) => evaluator === "js"
      ? new DefaultMmdRuntime(runtimeOptions)
      : MmdAnimRuntime.fromPmxBytes(wasm as unknown as MmdAnimRuntimeWasmModule, modelBytes, runtimeOptions)
  });
  const loaded = await loader.loadModel(pmx);
  try {
    if (placed) {
      loaded.root.position.set(3, 7, -2);
      loaded.root.rotation.y = 0.5;
      loaded.root.scale.setScalar(2.5);
      loaded.root.updateMatrixWorld(true);
    }
    loaded.setAnimation(await loader.loadAnimation(vmd));
    const bones = loaded.mesh.skeleton.bones;
    const sample = (seconds: number) => {
      loaded.update(seconds);
      const buffer = new Float32Array(7 * 3);
      expect(bullet.readRigidBodyCenters([0, 1, 2, 3, 4, 5, 6], buffer)).toBe(true);
      return {
        centers: Array.from({ length: 7 }, (_, index) => Array.from(buffer.subarray(index * 3, index * 3 + 3))),
        pairs: bullet.debugPhysicsContacts().filter(point => point.distance < 0)
          .map(point => [point.rigidBodyIndexA, point.rigidBodyIndexB].sort((a, b) => a - b)),
        type1: [...bones[3].position, ...bones[3].quaternion],
        type2: [...bones[4].position, ...bones[4].quaternion],
        followerY: bones[0].position.y,
        followerWorld: bones[0].getWorldPosition(new Vector3()).toArray()
      };
    };
    const initial = sample(0);
    const forward = sample(1 / 30);
    userTarget[13] = 2.08;
    const held = sample(1 / 30);
    userTarget[13] = -1000;
    // Explicit reset for a forward scrub (also what the stage does).
    backend.reset?.();
    loaded.runtime.seek(2 / 30);
    const sought = sample(2 / 30);
    return { initial, forward, held, sought, steps };
  } finally {
    disposeMmdModel(loaded);
    bullet.dispose();
  }
}

it.each([
  ["classic", "mmd-anim"],
  ["module-worker", "js"]
] as const)("feeds Type 0 before same-frame free contact through %s Bullet and %s evaluation", async (variant, evaluator) => {
  const stock = await runTrace(variant, evaluator, true, false);
  const fixed = await runTrace(variant, evaluator, false, false);
  const placed = await runTrace(variant, evaluator, false, true);

  expect(stock.forward.centers[0][1]).toBeCloseTo(0.45, 6);
  expect(stock.forward.centers[2][1]).toBeCloseTo(1.65, 6);
  expect(stock.forward.pairs).toEqual([]);
  expect(fixed.initial.centers[0][1]).toBeCloseTo(0.45, 6);
  expect(fixed.initial.centers[1][1]).toBeCloseTo(1.86, 6);
  expect(fixed.initial.pairs).toEqual([]);
  expect(fixed.forward.centers[0][1]).toBeCloseTo(1.65, 6);
  expect(fixed.forward.centers[3][1]).toBeCloseTo(1.85, 6);
  expect(fixed.forward.pairs).toContainEqual([0, 1]);
  expect(fixed.forward.centers[1][1]).toBeGreaterThan(fixed.initial.centers[1][1]);
  expect(fixed.held.centers[0]).toEqual(fixed.forward.centers[0]);
  expect(fixed.held.centers[3]).toEqual(fixed.forward.centers[3]);
  expect(fixed.held.centers[1][1]).toBeGreaterThan(fixed.forward.centers[1][1]);
  expect(fixed.held.centers[6][1]).toBeCloseTo(2.08, 6);
  expect(fixed.held.pairs).toContainEqual([4, 6]);
  expect(fixed.sought.centers[0][1]).toBeCloseTo(1.05, 6);
  expect(fixed.sought.centers[1]).toEqual(fixed.initial.centers[1]);
  expect(fixed.sought.pairs).toEqual([]);
  expect(fixed.steps).toEqual([
    { seconds: 0, timelineDelta: 0, seed: true, updated: 3 },
    { seconds: 1 / 30, timelineDelta: 1 / 30, seed: false, updated: 3 },
    { seconds: 1 / 30, timelineDelta: 0, seed: false, updated: 3 },
    { seconds: 2 / 30, timelineDelta: 0, seed: true, updated: 3 }
  ]);

  for (const key of ["initial", "forward", "held", "sought"] as const) {
    // Untouched modes/inputs and the same phase evaluation for rendering.
    expect(fixed[key].centers[2]).toEqual(stock[key].centers[2]);
    expect(fixed[key].centers.slice(4)).toEqual(stock[key].centers.slice(4));
    expect(fixed[key].type1).toEqual(stock[key].type1);
    expect(fixed[key].type2).toEqual(stock[key].type2);
    expect(fixed[key].followerY).toEqual(stock[key].followerY);
    // Unit and non-unit scene roots share the late-bone rest projection's
    // model-space Bullet inputs, including the unrelated ordinary body.
    for (const [index, center] of placed[key].centers.entries()) {
      expect(center).toEqual(fixed[key].centers[index].map(value => expect.closeTo(value, 5)));
    }
    expect(placed[key].pairs).toEqual(fixed[key].pairs);
    expect(placed[key].followerWorld[1]).toBeCloseTo(7 + fixed[key].followerY * 2.5, 6);
  }
});
