import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { describe, expect, it, vi } from "vitest";

import { MMD_SELF_SHADOW_LAYER } from "../../../src/three/index.js";
import { replaceMmdModelMaterialsWithTsl } from "../../../src/webgpu/material-assembly.js";
import {
  createMmdTslShadowCaster,
  disposeMmdTslShadowCaster
} from "../../../src/webgpu/shadow-caster.js";
import { readMmdTslSubTextureShadowMask } from "../../../src/webgpu/subtexture-shadow.js";

describe("TSL shadow caster", () => {
  it("keeps reference casters per source material so later morphs can change eligibility", () => {
    const geometry = createGeometry();
    const texture = new THREE.Texture();
    const a = createMaterial("alphaTest", true, texture);
    const b = createMaterial("alphaTest", true, texture);
    const ground = createMaterial("opaque", true);
    ground.userData.mmdMaterial.flags = {groundShadow: true, selfShadowMap: false};
    a.opacity = 0.98;
    b.userData.mmdMaterial.edgeColor = [0, 0, 0, 0];
    const mesh = createSkinnedMesh(geometry, [a, ground, b, ground]);
    mesh.castShadow = true;
    const proxy = createMmdTslShadowCaster(mesh, {alphaTest:false, referenceShadow:true});
    if (!proxy) throw new Error("Expected a reference caster");
    const materials = proxy.material as THREE.Material[];
    expect(materials).toHaveLength(2);
    expect(materials[0].userData.mmdReferenceShadowSource).toBe(a);
    expect(materials[1].userData.mmdReferenceShadowSource).toBe(b);
    expect(proxy.geometry.groups).toHaveLength(2);
    expect(mesh.castShadow).toBe(false);
    disposeMmdTslShadowCaster(mesh);
    expect(mesh.castShadow).toBe(true);

    // A shared texture cannot merge slots whose edge alpha and opacity differ.
    const cutoutProxy = createMmdTslShadowCaster(mesh, { referenceShadow: true });
    expect((cutoutProxy?.material as THREE.Material[]).map(({ userData }) => userData.mmdReferenceShadowSource))
      .toEqual([a, b]);
    disposeMmdTslShadowCaster(mesh);
  });

  it("isolates mode 3 overrides per slot and uses the current position in the reference caster", () => {
    const geometry = createGeometry();
    geometry.setAttribute("uv1", new THREE.Float32BufferAttribute(new Float32Array(16), 4));
    const source = Array.from({ length: 4 }, (_, index) => {
      const material = new THREE.MeshToonMaterial({ map: new THREE.Texture(), alphaTest: 0.5 });
      material.userData.mmdMaterial = {
        sphereMode: index < 2 ? "subTexture" : "multiply",
        flags: { groundShadow: true, selfShadowMap: true }
      };
      material.userData.mmdSphereMap = { texture: new THREE.Texture() };
      return material;
    });
    const mesh = createSkinnedMesh(geometry, source);
    replaceMmdModelMaterialsWithTsl(mesh);
    const surfaces = mesh.material as THREE.NodeMaterial[];
    const proxy = createMmdTslShadowCaster(mesh, { alphaTest: false, referenceShadow: true });
    if (!proxy) throw new Error("Expected a reference caster");
    const casters = proxy.material as THREE.NodeMaterial[];
    const referenceCaster = casters.find(material => material.userData.mmdReferenceShadowSource === surfaces[0]);
    if (!referenceCaster) throw new Error("Expected the SubTexture reference slot");
    expect(readMmdTslSubTextureShadowMask(referenceCaster)).toBe(surfaces[0].maskShadowNode);
    expect(proxy.geometry.getAttribute("uv1")).toBe(geometry.getAttribute("uv1"));

    const renderer = new THREE.WebGPURenderer({ canvas: { width: 1, height: 1 } as HTMLCanvasElement });
    renderer.hasFeature = () => false;
    const backend = renderer.backend as unknown as {
      capabilities: { getUniformBufferLimit(): number };
      createNodeBuilder(object: THREE.Object3D, renderer: THREE.WebGPURenderer):
        THREE.NodeBuilder & { camera: THREE.Camera; scene: THREE.Scene };
    };
    backend.capabilities.getUniformBufferLimit = () => 65536;
    const camera = new THREE.PerspectiveCamera();
    const scene = new THREE.Scene();
    const override = Object.assign(new THREE.NodeMaterial(), { isShadowPassMaterial: true });
    override.fragmentNode = TSL.vec4(0.37, 0, 0, 1);
    scene.overrideMaterial = override;
    const inspect = (draw: THREE.SkinnedMesh, source: THREE.NodeMaterial) => {
      const stub = {} as Parameters<THREE.SkinnedMesh["onBeforeRender"]>[0];
      const group = new THREE.Group();
      draw.onBeforeRender(stub, scene, camera, draw.geometry, source, group);
      const material = scene.overrideMaterial as THREE.NodeMaterial;
      const builder = backend.createNodeBuilder(draw, renderer);
      builder.material = material;
      builder.camera = camera;
      builder.scene = scene;
      builder.build();
      draw.onAfterRender(stub, scene, camera, draw.geometry, material, group);
      expect(scene.overrideMaterial).toBe(override);
      const { fragmentShader: fragment, vertexShader: vertex } = builder;
      if (!fragment || !vertex) throw new Error("Expected both shadow shader stages");
      return { material, fragment, vertex };
    };
    const first = inspect(mesh, surfaces[0]);
    expect(first.fragment).toContain("discard");
    expect(first.fragment).toContain("0.37");
    expect(first.fragment.match(/\btexture(?:Sample(?:Level)?|Load)\(/g)).toHaveLength(2);
    expect(first.vertex).toContain("vMmdSubTextureUv");
    expect(inspect(mesh, surfaces[1]).material).not.toBe(first.material);
    expect(inspect(mesh, surfaces[2]).material).toBe(override);

    const key = first.material.customProgramCacheKey();
    const initialVersion = first.material.version;
    const surface = surfaces[0] as THREE.MeshToonNodeMaterial;
    surface.alphaMap = new THREE.Texture();
    const masked = inspect(mesh, surface);
    expect(masked.material).toBe(first.material);
    expect(masked.material.version).toBeGreaterThan(initialVersion);
    expect(masked.material.customProgramCacheKey()).not.toBe(key);
    expect(masked.fragment.match(/\btexture(?:Sample(?:Level)?|Load)\(/g)).toHaveLength(3);
    expect(inspect(proxy, referenceCaster).fragment.match(/\btexture(?:Sample(?:Level)?|Load)\(/g)).toHaveLength(3);
    surface.alphaMap = null;
    const unmasked = inspect(mesh, surface);
    expect(unmasked.fragment.match(/\btexture(?:Sample(?:Level)?|Load)\(/g)).toHaveLength(2);

    const beforePositionKey = unmasked.material.customProgramCacheKey();
    surfaces[0].positionNode = TSL.positionLocal.add(TSL.vec3(0.125, 0, 0));
    const moved = inspect(mesh, surfaces[0]);
    expect(moved.material).toBe(first.material);
    expect(moved.material.customProgramCacheKey()).not.toBe(beforePositionKey);
    expect(moved.vertex).toContain("0.125");
    const reference = inspect(proxy, referenceCaster);
    expect(reference.vertex).toContain("0.125");
    const disposeReference = vi.spyOn(reference.material, "dispose");
    const dispose = vi.spyOn(first.material, "dispose");
    surface.dispose();
    expect(disposeReference).toHaveBeenCalledOnce();
    override.dispose();
    expect(dispose).toHaveBeenCalledOnce();
    disposeMmdTslShadowCaster(mesh);
  });
  it("combines opaque caster groups into one shadow-only draw", () => {
    const geometry = createGeometry();
    const casterA = createMaterial("opaque", true);
    const excluded = createMaterial("opaque", false);
    const casterB = createMaterial("alphaBlend", true);
    const outline = createMaterial("opaque", true);
    outline.userData.mmdTslOutlineMaterial = { sourceMaterialIndex: 0 };
    const mesh = createSkinnedMesh(geometry, [casterA, excluded, casterB, outline]);
    mesh.castShadow = true;
    mesh.layers.enable(MMD_SELF_SHADOW_LAYER);

    const proxy = createMmdTslShadowCaster(mesh);

    expect(proxy).not.toBeNull();
    expect(proxy?.geometry.groups).toEqual([{ start: 0, count: 6, materialIndex: 0 }]);
    expect(Array.from(proxy?.geometry.index?.array ?? [])).toEqual([0, 1, 2, 2, 1, 3]);
    expect(proxy?.geometry.getAttribute("position")).toBe(geometry.getAttribute("position"));
    expect(proxy?.geometry.getAttribute("skinIndex")).toBe(geometry.getAttribute("skinIndex"));
    expect(proxy?.skeleton).toBe(mesh.skeleton);
    expect(proxy?.morphTargetInfluences).toBe(mesh.morphTargetInfluences);
    expect(proxy?.layers.mask).toBe(1 << MMD_SELF_SHADOW_LAYER);
    expect(proxy?.castShadow).toBe(true);
    expect(proxy?.receiveShadow).toBe(false);
    expect(proxy?.parent).toBe(mesh);
    expect(mesh.castShadow).toBe(false);
    expect(mesh.layers.mask & (1 << MMD_SELF_SHADOW_LAYER)).toBe(0);
    expect(proxy?.userData.mmdTslShadowCaster).toEqual({
      opaqueDraws: 1,
      alphaTestDraws: 0,
      sourceGroupCount: 4
    });
  });

  it("allows the fast opaque path without changing the default alpha cutouts", () => {
    const geometry = createGeometry();
    const texture = new THREE.Texture();
    const alphaA = createMaterial("alphaTest", true, texture);
    const opaque = createMaterial("opaque", true);
    const alphaB = createMaterial("alphaBlend", true, texture);
    alphaB.alphaTest = alphaA.alphaTest;
    const excluded = createMaterial("opaque", false);
    const mesh = createSkinnedMesh(geometry, [alphaA, opaque, alphaB, excluded]);

    const opaqueProxy = createMmdTslShadowCaster(mesh, { alphaTest: false });

    expect(opaqueProxy?.geometry.groups).toEqual([{ start: 0, count: 9, materialIndex: 0 }]);
    expect(opaqueProxy?.userData.mmdTslShadowCaster).toMatchObject({
      opaqueDraws: 1,
      alphaTestDraws: 0
    });

    disposeMmdTslShadowCaster(mesh);
    const proxy = createMmdTslShadowCaster(mesh);
    const materials = Array.isArray(proxy?.material) ? proxy.material : [proxy?.material];

    expect(proxy?.geometry.groups).toEqual([
      { start: 0, count: 3, materialIndex: 0 },
      { start: 3, count: 6, materialIndex: 1 }
    ]);
    expect(Array.from(proxy?.geometry.index?.array ?? [])).toEqual([1, 3, 2, 0, 1, 2, 2, 1, 3]);
    expect(materials).toHaveLength(2);
    expect(materials[0]?.userData.mmdTslShadowCasterMaterial).toEqual({ alphaTest: false });
    expect(materials[1]?.userData.mmdTslShadowCasterMaterial).toMatchObject({ alphaTest: true });
    expect((materials[1] as THREE.MeshBasicNodeMaterial | undefined)?.map).toBe(texture);
    expect(proxy?.userData.mmdTslShadowCaster).toMatchObject({ opaqueDraws: 1, alphaTestDraws: 1 });
  });

  it("preserves opaque culling buckets and detached skeleton binding", () => {
    const geometry = createGeometry();
    geometry.clearGroups();
    geometry.setDrawRange(3, 6);
    const front = createMaterial("opaque", true);
    const mesh = createSkinnedMesh(geometry, [front]);
    mesh.bindMode = THREE.DetachedBindMode;

    const proxy = createMmdTslShadowCaster(mesh);

    expect(proxy?.bindMode).toBe(THREE.DetachedBindMode);
    expect(proxy?.geometry.groups).toEqual([{ start: 0, count: 6, materialIndex: 0 }]);
    expect(Array.from(proxy?.geometry.index?.array ?? [])).toEqual([1, 3, 2, 2, 1, 3]);
    expect(proxy?.userData.mmdTslShadowCaster).toMatchObject({
      opaqueDraws: 1,
      sourceGroupCount: 1
    });

    disposeMmdTslShadowCaster(mesh);
    geometry.clearGroups();
    geometry.setDrawRange(0, Infinity);
    const doubleSided = createMaterial("opaque", true);
    doubleSided.side = THREE.DoubleSide;
    mesh.material = [front, doubleSided];
    geometry.addGroup(0, 3, 0);
    geometry.addGroup(3, 3, 1);

    const splitProxy = createMmdTslShadowCaster(mesh);

    expect(splitProxy?.geometry.groups).toHaveLength(2);
    expect(splitProxy?.userData.mmdTslShadowCaster).toMatchObject({ opaqueDraws: 2 });
  });

  it("disposes owned proxy resources and restores source shadow state", () => {
    const geometry = createGeometry();
    const mesh = createSkinnedMesh(geometry, [
      createMaterial("opaque", true),
      createMaterial("opaque", false),
      createMaterial("opaque", true),
      createMaterial("opaque", false)
    ]);
    mesh.castShadow = true;
    mesh.layers.enable(MMD_SELF_SHADOW_LAYER);
    const proxy = createMmdTslShadowCaster(mesh);
    if (!proxy) throw new Error("Expected a TSL shadow caster proxy");
    const geometryDispose = vi.spyOn(proxy.geometry, "dispose");
    const material = Array.isArray(proxy.material) ? proxy.material[0] : proxy.material;
    if (!material) throw new Error("Expected a TSL shadow caster material");
    const materialDispose = vi.spyOn(material, "dispose");

    expect(disposeMmdTslShadowCaster(mesh)).toBe(true);

    expect(geometryDispose).toHaveBeenCalledOnce();
    expect(materialDispose).toHaveBeenCalledOnce();
    expect(proxy?.parent).toBeNull();
    expect(mesh.castShadow).toBe(true);
    expect(mesh.layers.mask & (1 << MMD_SELF_SHADOW_LAYER)).toBe(1 << MMD_SELF_SHADOW_LAYER);
    expect(disposeMmdTslShadowCaster(mesh)).toBe(false);
  });
});

function createGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], 3)
  );
  geometry.setAttribute(
    "skinIndex",
    new THREE.Uint16BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 4)
  );
  geometry.setAttribute(
    "skinWeight",
    new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4)
  );
  geometry.setIndex([0, 1, 2, 1, 3, 2, 2, 1, 3, 0, 2, 3]);
  geometry.addGroup(0, 3, 0);
  geometry.addGroup(3, 3, 1);
  geometry.addGroup(6, 3, 2);
  geometry.addGroup(9, 3, 3);
  return geometry;
}

function createSkinnedMesh(
  geometry: THREE.BufferGeometry,
  materials: THREE.Material[]
): THREE.SkinnedMesh {
  const mesh = new THREE.SkinnedMesh(geometry, materials);
  const bone = new THREE.Bone();
  mesh.add(bone);
  mesh.bind(new THREE.Skeleton([bone]));
  mesh.morphTargetDictionary = { test: 0 };
  mesh.morphTargetInfluences = [0];
  return mesh;
}

function createMaterial(
  transparencyMode: "opaque" | "alphaTest" | "alphaBlend",
  castsShadow: boolean,
  diffuseMap?: THREE.Texture
): THREE.MeshBasicNodeMaterial {
  const material = new THREE.MeshBasicNodeMaterial({
    alphaTest: transparencyMode === "alphaTest" ? 0.01 : 0
  });
  material.userData.mmdMaterial = {
    transparencyMode,
    flags: {
      groundShadow: castsShadow,
      selfShadowMap: castsShadow
    }
  };
  material.userData.mmdTslTextureReferences = { diffuseMap };
  return material;
}
