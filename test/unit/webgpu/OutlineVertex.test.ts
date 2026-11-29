import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { describe, expect, it } from "vitest";
import { replaceMmdModelMaterialsWithTsl } from "../../../src/webgpu/material-assembly.js";

describe("TSL outline vertex scale", () => {
  it("scales the post-cloth clip offset with the authored attribute within the WebGPU vertex-buffer limit", () => {
    const mesh = makeOutlineFixture([0, 0.5, 1]);
    const [surface, , outline] = mesh.material as THREE.NodeMaterial[];
    // A cloth position node reuses the skin inputs and reads its offsets from storage.
    const offsets = TSL.attributeArray(2, "vec4").toReadOnly();
    const index = TSL.attribute<"uvec4">("skinIndex", "uvec4").x;
    const weight = TSL.attribute<"vec4">("skinWeight", "vec4").x;
    outline.positionNode = TSL.positionLocal.add(offsets.element(index).xyz.mul(weight));

    const { shader, buffers } = buildVertexStage(mesh, outline);
    const sdef = shader.indexOf("mmdTslSdefCenter.w");
    const cloth = shader.indexOf("positionLocal = ( positionLocal + ", sdef);
    const extrusion = shader.search(/\*\s*mmdEdgeScale\b/);
    expect(sdef).toBeGreaterThanOrEqual(0);
    expect(shader).toContain("var<storage, read>");
    expect(cloth).toBeGreaterThan(sdef);
    expect(extrusion).toBeGreaterThan(cloth);
    // Position, normal, two skin inputs, packed SDEF, and the authored edge scalar.
    expect(buffers).toBe(6); // WebGPU guarantees 8 vertex buffers.
    expect(buildVertexStage(mesh, surface).shader).not.toContain("mmdEdgeScale");
  });

  it("uses unit scale without allocating an input when the attribute is absent", () => {
    const mesh = makeOutlineFixture();
    const [, , outline] = mesh.material as THREE.NodeMaterial[];
    const { shader, buffers } = buildVertexStage(mesh, outline);
    expect(buffers).toBe(5);
    expect(shader).not.toContain("mmdEdgeScale");
    const clipOffset = shader.split("\n").find((line) => line.includes("0.000001"));
    expect(clipOffset).toMatch(/\*\s*1\.0\b/);
  });

  it("keeps the authored hull admission even when every vertex has zero extrusion", () => {
    const mesh = makeOutlineFixture([0, 0, 0]);
    const [, authoredEdgeOff, outline] = mesh.material as THREE.NodeMaterial[];
    expect(authoredEdgeOff.vertexNode).toBeNull();
    expect(outline.visible).toBe(true);
    expect(outline.userData.mmdTslOutlineMaterial.sourceMaterialIndex).toBe(0);
    expect(mesh.geometry.groups).toHaveLength(3);
  });
});

function makeOutlineFixture(edgeScale?: number[]): THREE.SkinnedMesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute([1, 0, 0, 1, 0, 0, 1, 0, 0], 3));
  geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute([0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0], 4));
  geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute([0.5, 0.5, 0, 0, 0.5, 0.5, 0, 0, 1, 0, 0, 0], 4));
  geometry.setAttribute("matricesSdefEnabled", new THREE.Float32BufferAttribute([1, 0, 0], 1));
  for (const name of ["matricesSdefC", "matricesSdefRW0", "matricesSdefRW1"]) {
    geometry.setAttribute(name, new THREE.Float32BufferAttribute(new Float32Array(9), 3));
  }
  if (edgeScale) geometry.setAttribute("mmdEdgeScale", new THREE.Float32BufferAttribute(edgeScale, 1));
  geometry.setIndex([0, 1, 2, 0, 2, 1]);
  geometry.addGroup(0, 3, 0);
  geometry.addGroup(3, 3, 1);

  const materials = [true, false].map((edge) => {
    const material = new THREE.MeshToonMaterial();
    material.userData.mmdMaterial = { flags: { edge }, edgeSize: 2 };
    return material;
  });
  const mesh = new THREE.SkinnedMesh(geometry, materials);
  const bones = [new THREE.Bone(), new THREE.Bone()];
  mesh.add(...bones);
  mesh.bind(new THREE.Skeleton(bones));
  replaceMmdModelMaterialsWithTsl(mesh, { appendOutlineGroups: true });
  return mesh;
}

function buildVertexStage(mesh: THREE.SkinnedMesh, material: THREE.NodeMaterial) {
  // Compile the TSL graph on CPU; no renderer initialization or GPU device.
  const renderer = new THREE.WebGPURenderer({ canvas: { width: 1, height: 1 } as HTMLCanvasElement });
  renderer.hasFeature = () => false;
  const backend = renderer.backend as unknown as {
    capabilities: { getUniformBufferLimit(): number };
    createNodeBuilder(object: THREE.Object3D, renderer: THREE.WebGPURenderer): THREE.NodeBuilder & {
      camera: THREE.Camera;
      scene: THREE.Scene;
      getAttributesArray(): { name: string }[];
    };
  };
  backend.capabilities.getUniformBufferLimit = () => 65536;
  const builder = backend.createNodeBuilder(mesh, renderer);
  builder.material = material;
  builder.camera = new THREE.PerspectiveCamera();
  builder.scene = new THREE.Scene();
  builder.build();
  const buffers = new Set(builder.getAttributesArray().map(({ name }) => {
    const attribute = mesh.geometry.getAttribute(name);
    return "data" in attribute ? attribute.data : attribute;
  }));
  return { shader: builder.vertexShader, buffers: buffers.size };
}
