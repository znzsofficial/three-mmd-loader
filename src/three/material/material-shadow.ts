import * as THREE from "three";

import { mmdMaterialCastsShadow } from "./material-metadata.js";
import { attachMmdSdefSkinning } from "./material-sdef.js";
import { injectMmdSubTextureSample, materialHasTextureMap } from "./material-shader-hooks.js";

type ShadowCaster = THREE.Material & { map?: THREE.Texture | null; alphaMap?: THREE.Texture | null };
const installed = new WeakSet<THREE.SkinnedMesh>();

export function createMmdShadowDepthMaterial(
  sourceMaterial: THREE.Material | undefined
): THREE.MeshDepthMaterial {
  const material = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    alphaTest: sourceMaterialAlphaTest(sourceMaterial),
    side: sourceMaterial?.side ?? THREE.FrontSide
  });
  if (sourceMaterial && materialHasTextureMap(sourceMaterial)) {
    material.map = sourceMaterial.map;
  }
  attachMmdSdefSkinning(material);
  material.userData.mmdShadowDepthMaterial = {
    shaderApplied: true,
    sourceMaterialUuid: sourceMaterial?.uuid
  };
  return material;
}

export function readMmdSubTexture(material: THREE.Material): THREE.Texture | undefined {
  const sphere = material.userData.mmdSphereMap;
  return sphere?.mode === "subTexture" && sphere.texture?.isTexture ? sphere.texture : undefined;
}

/** Three copies the current base map and cutoff onto custom overrides before the shadow hook. */
export function enableMmdSubTextureShadows(mesh: THREE.SkinnedMesh, onlyMaterialIndex?: number): void {
  if (installed.has(mesh)) return;
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const single = onlyMaterialIndex !== undefined ? materials[onlyMaterialIndex]
    : materials.length === 1 ? materials[0] : undefined;
  if (!(single ? readMmdSubTexture(single) : materials.some(readMmdSubTexture))) return;
  installed.add(mesh);

  const depth = mesh.customDepthMaterial ??= createMmdShadowDepthMaterial(single);
  const distance = mesh.customDistanceMaterial ??= new THREE.MeshDistanceMaterial({
    map: single && materialHasTextureMap(single) ? single.map : null
  });
  attachMmdSdefSkinning(distance);
  const bindDepth = attachMmdSubTextureShadowCoverage(depth);
  const bindDistance = attachMmdSubTextureShadowCoverage(distance);
  const before = mesh.onBeforeShadow;
  mesh.onBeforeShadow = function (...args) {
    before.apply(this, args);
    const group = args[6] as unknown as THREE.GeometryGroup | null;
    const materials = mesh.material;
    const source = Array.isArray(materials) ? materials[group?.materialIndex ?? onlyMaterialIndex ?? 0] : materials;
    const bind = args[5] === depth ? bindDepth : args[5] === distance ? bindDistance : undefined;
    bind?.(source, args[4].hasAttribute("uv1"), onlyMaterialIndex === undefined && Array.isArray(materials) && materials.length > 1);
  };
}

export function attachMmdSubTextureShadowCoverage(caster: ShadowCaster) {
  const map: THREE.IUniform<THREE.Texture | undefined> = { value: undefined };
  const transform = { value: new THREE.Matrix3() };
  const opacity = { value: 1 };
  let variant = "base";
  let sample = false;
  let hasUv1 = false;
  let skip = false;
  let baseMapChannel = caster.map?.channel;
  let alphaMapChannel = caster.alphaMap?.channel;
  let side = caster.side;
  const compile = caster.onBeforeCompile.bind(caster);
  const key = caster.customProgramCacheKey.bind(caster);
  caster.customProgramCacheKey = () => `${key()}-yw-mmd-shadow-${variant}`;
  caster.onBeforeCompile = (shader, renderer) => {
    compile(shader, renderer);
    if (skip) {
      shader.fragmentShader = shader.fragmentShader.replace("#include <alphatest_fragment>", "discard;");
    } else if (sample) {
      injectMmdSubTextureSample(shader, map, transform, hasUv1);
      shader.uniforms.mmdSubTextureShadowOpacity = opacity;
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <alphatest_pars_fragment>", "#include <alphatest_pars_fragment>\nuniform float mmdSubTextureShadowOpacity;")
        .replace("#include <alphatest_fragment>", [
          "diffuseColor.a *= mmdSubTextureShadowOpacity;",
          "if ( diffuseColor.a <= 0.0 ) discard;",
          "#include <alphatest_fragment>"
        ].join("\n"));
    }
  };

  return (source: THREE.Material, uv1: boolean, grouped = false): void => {
    const texture = readMmdSubTexture(source);
    const flags = source.userData.mmdMaterial?.flags;
    skip = !!texture && !!flags && !mmdMaterialCastsShadow(flags);
    sample = !!texture && !skip;
    hasUv1 = uv1;
    map.value = sample ? texture : undefined;
    if (texture && sample) {
      if (texture.matrixAutoUpdate) texture.updateMatrix();
      transform.value = texture.matrix;
      // Alpha zero with PMX caster flags still writes depth, but texture holes remain holes.
      opacity.value = !source.colorWrite && source.opacity === 0 ? 1 : source.opacity;
    }
    // A grouped WebGL override otherwise reuses the last slot's uniforms
    // when two consecutive draws have the same shader and material identity.
    const next = `${skip ? "skip" : sample ? (uv1 ? "uv1" : "zeroUv") : "base"}${grouped ? `-${source.uuid}` : ""}`;
    const nextBaseMapChannel = caster.map?.channel;
    const nextAlphaMapChannel = caster.alphaMap?.channel;
    // Three copies these fields without advancing the caster's version, even
    // though they select the generated shader's defines and UV attributes.
    if (next !== variant || baseMapChannel !== nextBaseMapChannel ||
        alphaMapChannel !== nextAlphaMapChannel || side !== caster.side) {
      variant = next;
      baseMapChannel = nextBaseMapChannel;
      alphaMapChannel = nextAlphaMapChannel;
      side = caster.side;
      caster.needsUpdate = true;
    }
  };
}

function sourceMaterialAlphaTest(sourceMaterial: THREE.Material | undefined): number {
  if (
    sourceMaterial &&
    "alphaTest" in sourceMaterial &&
    typeof sourceMaterial.alphaTest === "number"
  ) {
    return sourceMaterial.alphaTest;
  }
  return 0;
}
