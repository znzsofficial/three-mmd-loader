import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { describe, expect, it, vi } from "vitest";
import { replaceMmdModelMaterialsWithTsl } from "../../../src/webgpu/material-assembly.js";
import { createMmdTslShadowCaster, disposeMmdTslShadowCaster } from "../../../src/webgpu/shadow-caster.js";

describe("TSL SDEF vertex setup", () => {
  it("shares packed inputs and runs before the current position node on another material", () => {
    const mesh = createMesh(true);
    const geometry = mesh.geometry;
    geometry.morphAttributes.position = [new THREE.Float32BufferAttribute([0, 0, 0.5, 0, 0, 0, 0, 0, 0], 3)];
    geometry.morphTargetsRelative = true;
    mesh.updateMorphTargets();
    const authoredCenter = geometry.getAttribute("matricesSdefC");
    replaceMmdModelMaterialsWithTsl(mesh, { appendOutlineGroups: true });
    const [body, outline] = mesh.material as THREE.NodeMaterial[];
    expect(body.positionNode).toBe(TSL.positionLocal);
    expect(outline.positionNode).toBeNull();
    expect(outline.setupPosition).toBe(body.setupPosition);
    expect(outline.setupPosition).not.toBe(THREE.NodeMaterial.prototype.setupPosition);
    expect(geometry.getAttribute("matricesSdefC")).toBe(authoredCenter);

    const center = geometry.getAttribute("mmdTslSdefCenter") as THREE.InterleavedBufferAttribute;
    const rw0 = geometry.getAttribute("mmdTslSdefRW0") as THREE.InterleavedBufferAttribute;
    const rw1 = geometry.getAttribute("mmdTslSdefRW1") as THREE.InterleavedBufferAttribute;
    expect(rw0.data).toBe(center.data);
    expect(rw1.data).toBe(center.data);
    expect([center.getX(0), center.getW(0), center.getW(1), rw0.getY(0), rw1.getZ(0)])
      .toEqual([1, 1, 0, 5, 9]);

    const auxiliary = new THREE.MeshBasicNodeMaterial();
    auxiliary.setupPosition = body.setupPosition;
    auxiliary.positionNode = TSL.positionLocal.add(TSL.vec3(0.125, 0, 0));
    const shader = emitVertexShader(mesh, auxiliary);
    const entry = shader.indexOf("@vertex");
    expect(entry).toBeGreaterThanOrEqual(0);
    const vertex = shader.slice(entry);
    const morph = vertex.indexOf("textureLoad(");
    const skin = vertex.indexOf("mmdTslSdefCenter.w");
    expect(morph).toBeGreaterThanOrEqual(0);
    expect(skin).toBeGreaterThan(morph);
    expect(shader).toContain("mmdTslSdefRW0");
    expect(shader).toContain("mmdTslSdefRW1");
    expect(vertex.indexOf("0.125")).toBeGreaterThan(skin);
  });

  it("uses one setup on body and compact casters and restores Three's shadow override", () => {
    const mesh = createMesh(true);
    const before = vi.fn();
    const after = vi.fn();
    mesh.onBeforeShadow = before;
    mesh.onAfterShadow = after;
    replaceMmdModelMaterialsWithTsl(mesh);
    const body = mesh.material as THREE.NodeMaterial;
    const proxy = createMmdTslShadowCaster(mesh, { alphaTest: false, referenceShadow: true });
    if (!proxy) throw new Error("Expected a reference shadow caster");
    expect(proxy.skeleton).toBe(mesh.skeleton);
    expect(proxy.geometry.getAttribute("mmdTslSdefCenter")).toBe(mesh.geometry.getAttribute("mmdTslSdefCenter"));
    expect((proxy.material as THREE.NodeMaterial).setupPosition).toBe(body.setupPosition);

    const override = new THREE.NodeMaterial();
    const camera = new THREE.PerspectiveCamera();
    const renderer = {} as Parameters<THREE.SkinnedMesh["onBeforeShadow"]>[0];
    const args = [renderer, new THREE.Scene(), camera, camera, mesh.geometry, override, new THREE.Group()] as const;
    mesh.onBeforeShadow(...args);
    expect(override.setupPosition).toBe(body.setupPosition);
    mesh.onAfterShadow(...args);
    expect(Object.hasOwn(override, "setupPosition")).toBe(false);
    expect(before).toHaveBeenCalledOnce();
    expect(after).toHaveBeenCalledOnce();
    disposeMmdTslShadowCaster(mesh);
  });

  it("leaves the default vertex setup on geometry without SDEF", () => {
    const mesh = createMesh(false);
    mesh.geometry.setAttribute("matricesQdefEnabled", new THREE.Float32BufferAttribute([1, 0, 0], 1));
    replaceMmdModelMaterialsWithTsl(mesh, { appendOutlineGroups: true });
    const [body, outline] = mesh.material as THREE.NodeMaterial[];
    expect(body.setupPosition).toBe(THREE.NodeMaterial.prototype.setupPosition);
    expect(outline.setupPosition).toBe(THREE.NodeMaterial.prototype.setupPosition);
    expect(mesh.geometry.hasAttribute("mmdTslSdefCenter")).toBe(false);
  });
});

function createMesh(sdef: boolean): THREE.SkinnedMesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute([0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0], 4));
  geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute([0.5, 0.5, 0, 0, 0.5, 0.5, 0, 0, 1, 0, 0, 0], 4));
  if (sdef) {
    geometry.setAttribute("matricesSdefEnabled", new THREE.Float32BufferAttribute([1, 0, 0], 1));
    geometry.setAttribute("matricesSdefC", new THREE.Float32BufferAttribute([1, 2, 3, 0, 0, 0, 0, 0, 0], 3));
    geometry.setAttribute("matricesSdefRW0", new THREE.Float32BufferAttribute([4, 5, 6, 0, 0, 0, 0, 0, 0], 3));
    geometry.setAttribute("matricesSdefRW1", new THREE.Float32BufferAttribute([7, 8, 9, 0, 0, 0, 0, 0, 0], 3));
  }
  geometry.addGroup(0, 3, 0);
  const source = new THREE.MeshToonMaterial();
  source.userData.mmdMaterial = { flags: { edge: true, selfShadowMap: true }, edgeSize: 1 };
  const mesh = new THREE.SkinnedMesh(geometry, source);
  const bones = [new THREE.Bone(), new THREE.Bone()];
  mesh.add(...bones);
  mesh.bind(new THREE.Skeleton(bones));
  return mesh;
}

function emitVertexShader(mesh: THREE.SkinnedMesh, material: THREE.NodeMaterial): string {
  // Shader graph compilation is CPU-only; no renderer init, DOM or GPU device.
  const renderer = new THREE.WebGPURenderer({ canvas: { width: 1, height: 1 } as HTMLCanvasElement });
  renderer.hasFeature = () => false;
  const backend = renderer.backend as unknown as {
    capabilities: { getUniformBufferLimit(): number };
    createNodeBuilder(object: THREE.Object3D, renderer: THREE.WebGPURenderer):
      THREE.NodeBuilder & { camera: THREE.Camera; scene: THREE.Scene };
  };
  backend.capabilities.getUniformBufferLimit = () => 65536;
  const builder = backend.createNodeBuilder(mesh, renderer);
  builder.material = material;
  builder.camera = new THREE.PerspectiveCamera();
  builder.scene = new THREE.Scene();
  return builder.build().vertexShader;
}
