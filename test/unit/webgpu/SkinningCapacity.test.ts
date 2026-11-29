import * as THREE from "three/webgpu";
import { describe, expect, it, vi } from "vitest";
import { validateMmdTslSkinningCapacity } from "../../../src/webgpu/skinning-capacity.js";

function meshWithBones(count: number): THREE.SkinnedMesh {
  const mesh = new THREE.SkinnedMesh();
  mesh.skeleton = new THREE.Skeleton(Array.from({ length: count }, () => new THREE.Bone()));
  return mesh;
}

function rendererWithLimit(bytes: number, webgpu: boolean, maxTextureDimension2D = 8192): THREE.WebGPURenderer {
  return {
    backend: { isWebGPUBackend: webgpu, device: { limits: { maxUniformBufferBindingSize: bytes, maxTextureDimension2D } } },
    getContext: () => ({ MAX_UNIFORM_BLOCK_SIZE: 35376, getParameter: () => bytes })
  } as unknown as THREE.WebGPURenderer;
}

describe("TSL skinning capacity", () => {
  it.each([true, false])("checks the actual device limit (WebGPU: %s)", (webgpu) => {
    const renderer = rendererWithLimit(65536, webgpu);
    expect(() => validateMmdTslSkinningCapacity(meshWithBones(1024), renderer)).not.toThrow();
    expect(() => validateMmdTslSkinningCapacity(meshWithBones(1116), renderer))
      .toThrow(/1116 bones.*1024.*non-TSL WebGL/);
    const smallerDevice = rendererWithLimit(16384, webgpu);
    expect(() => validateMmdTslSkinningCapacity(meshWithBones(256), smallerDevice)).not.toThrow();
    expect(() => validateMmdTslSkinningCapacity(meshWithBones(257), smallerDevice)).toThrow(/257 bones.*256/);
  });

  it("uses the configured WebGPU device limit rather than a fixed 1024-bone cap", () => {
    expect(() => validateMmdTslSkinningCapacity(meshWithBones(1116), rendererWithLimit(131072, true)))
      .not.toThrow();
  });

  it("reports an unavailable device limit before attempting shader compilation", () => {
    expect(() => validateMmdTslSkinningCapacity(meshWithBones(1), rendererWithLimit(0, true)))
      .toThrow(/Initialize the renderer/);
  });

  it("admits r187 WebGPU bone textures that fit without allocating them at attach time", async () => {
    vi.resetModules();
    vi.doMock("three/webgpu", () => ({ REVISION: "187" }));
    try {
      const { validateMmdTslSkinningCapacity: validate } = await import("../../../src/webgpu/skinning-capacity.js");
      const mesh = meshWithBones(1182);
      expect(() => validate(mesh, rendererWithLimit(65536, true, 72))).not.toThrow();
      expect(mesh.skeleton.boneTexture).toBeNull();
      expect(() => validate(mesh, rendererWithLimit(65536, true, 71))).toThrow(/1182 bones.*1156/);
      expect(() => validate(mesh, rendererWithLimit(65536, true, NaN))).toThrow(/1182 bones.*1024/);
      expect(() => validate(mesh, rendererWithLimit(65536, false, 72))).toThrow(/1182 bones.*1024/);
    } finally {
      vi.doUnmock("three/webgpu");
      vi.resetModules();
    }
  });
});
