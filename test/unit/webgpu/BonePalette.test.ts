import * as THREE from "three/webgpu";
import { describe, expect, it, vi } from "vitest";
import { sharedMmdTslBonePalette } from "../../../src/webgpu/bone-palette.js";

function makeMesh(): THREE.SkinnedMesh {
  const mesh = new THREE.SkinnedMesh();
  const bone = new THREE.Bone();
  mesh.add(bone);
  mesh.bind(new THREE.Skeleton([bone]));
  return mesh;
}

function builder() {
  return { objectSpecific: false } as THREE.NodeBuilder & { objectSpecific: boolean };
}

describe("shared TSL bone palette", () => {
  it("shares the binding node within a mesh and keeps equal-sized actors isolated", () => {
    const mesh = makeMesh(), other = makeMesh();
    const body = builder(), outline = builder(), neighbor = builder();
    const palette = sharedMmdTslBonePalette(body, mesh);
    expect(sharedMmdTslBonePalette(outline, mesh)).toBe(palette);
    expect(sharedMmdTslBonePalette(neighbor, other)).not.toBe(palette);
    expect(body.objectSpecific && outline.objectSpecific && neighbor.objectSpecific).toBe(true);
    expect(palette.getGroup().shared).toBe(true);
  });

  it("updates once per node frame and follows a recycled, padded matrix array", () => {
    const mesh = makeMesh();
    const palette = sharedMmdTslBonePalette(builder(), mesh);
    const group = palette.getGroup();
    const frame = new THREE.NodeFrame();
    const updated = vi.spyOn(mesh.skeleton, "update");
    const version = group.version;
    frame.update();
    frame.updateNode(palette);
    frame.updateNode(palette);
    expect(updated).toHaveBeenCalledTimes(1);
    expect(group.version).toBe(version + 1);

    mesh.skeleton.computeBoneTexture();
    mesh.skeleton.bones[0].position.x = 2;
    mesh.updateMatrixWorld(true);
    frame.update();
    frame.updateNode(palette);
    expect(palette.value).toHaveLength(16);
    expect(palette.value.buffer).toBe(mesh.skeleton.boneMatrices.buffer);
    expect(palette.value[12]).toBe(2);
    expect(group.version).toBe(version + 2);
    mesh.skeleton.dispose();
  });
});
