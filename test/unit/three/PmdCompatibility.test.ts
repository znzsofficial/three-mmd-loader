import { Vector3 } from "three";
import { describe, expect, it } from "vitest";

import { FallbackCore } from "../../../src/parser/index.js";
import { DefaultMmdRuntime, MmdAnimRuntime } from "../../../src/runtime/index.js";
import { disposeMmdModel, ThreeMmdLoader, type ThreeMmdModel } from "../../../src/three/index.js";
import { appendMmdTslOutlineGroups } from "../../../src/webgpu/material-assembly.js";
import { createMmdTslModelLoadOptions } from "../../../src/webgpu/pipeline.js";
import { createEmptyVmd, createPmdEdgeIkModel, createPmxIkModel } from "../../helpers/minimalIkModels.js";

const pmdEdgeScale = new Float32Array([1, 0, 1]);

describe.each([
  { name: "bundled WASM core", core: undefined, coreKind: "wasm", pmxRuntime: MmdAnimRuntime },
  { name: "TypeScript fallback core", core: new FallbackCore(), coreKind: "provided", pmxRuntime: DefaultMmdRuntime }
])("$name", ({ core, coreKind, pmxRuntime }) => {
  it("carries PMD vertex edge flags into Three geometry and uses four times the IK control weight", async () => {
    const loader = new ThreeMmdLoader({ core });
    const model = await loader.loadModel(createPmdEdgeIkModel());
    try {
      expect(model.diagnostics.core.kind).toBe(coreKind);
      expect(model.runtime).toBeInstanceOf(DefaultMmdRuntime);
      expect(model.mesh.geometry.getAttribute("mmdEdgeScale")?.array).toEqual(pmdEdgeScale);
      expect(model.outlineMeshes[0]?.geometry.getAttribute("mmdEdgeScale")?.array).toEqual(pmdEdgeScale);
      await expectIkStep(loader, model, 0.4);
    } finally {
      disposeMmdModel(model);
    }
  });

  it("keeps PMD edge scales and IK available when the WebGPU pipeline owns the outlines", async () => {
    const loader = new ThreeMmdLoader({ core, runtimeFactory: () => new DefaultMmdRuntime() });
    const model = await loader.loadModel(createPmdEdgeIkModel(), createMmdTslModelLoadOptions());
    try {
      expect(model.outlineMeshes).toHaveLength(0);
      expect(appendMmdTslOutlineGroups(model.mesh)).toBe(1);
      expect(model.mesh.geometry.getAttribute("mmdEdgeScale")?.array).toEqual(pmdEdgeScale);
      await expectIkStep(loader, model, 0.4);
    } finally {
      disposeMmdModel(model);
    }
  });

  it("uses the authored PMX IK angle without scaling", async () => {
    // The WASM solver can run beyond the authored iteration count to converge.
    const loader = new ThreeMmdLoader({ core, runtime: { ikMaxIterationsCap: 1 } });
    const model = await loader.loadModel(createPmxIkModel());
    try {
      expect(model.diagnostics.core.kind).toBe(coreKind);
      expect(model.runtime).toBeInstanceOf(pmxRuntime);
      await expectIkStep(loader, model, 0.1);
    } finally {
      disposeMmdModel(model);
    }
  });
});

async function expectIkStep(loader: ThreeMmdLoader, model: ThreeMmdModel, radians: number) {
  expect(model.bones[2]?.ik?.limitAngle).toBeCloseTo(0.1, 6);
  expect(model.mesh.userData.mmdIkChains[0]?.maxAnglePerIteration).toBeCloseTo(radians, 6);
  model.setAnimation(await loader.loadAnimation(createEmptyVmd()));
  model.update(0, { physics: false });
  const effector = model.mesh.skeleton.bones[1].getWorldPosition(new Vector3());
  expect(effector.x).toBeCloseTo(Math.cos(radians), 6);
  expect(effector.y).toBeCloseTo(Math.sin(radians), 6);
}
