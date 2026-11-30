import * as THREE from "three";

import type { MaterialInfo, MorphData } from "../parser/model/modelTypes.js";
import {
  attachMmdMaterialMetadata,
  mmdMaterialAlphaTest,
  mmdMaterialDepthWrite,
  mmdMaterialSuppressesColorAtAlpha,
  mmdMaterialTransparencyMode,
  mmdTransparencyModeAlphaTest
} from "./material/material-metadata.js";
import { attachMmdMaterialFactors, attachMmdSphereTexture } from "./material/material-shader-hooks.js";
import {
  evaluateMmdDefaultMaterialTransparency,
  loadMmdDefaultMaterialTextureSet
} from "./material/material-texture-set.js";
import type { MmdDefaultMaterialTransparencyDiagnostic } from "./material/material-texture-set.js";
import { prepareLocalPngAlphaTile } from "./texture-alpha.js";
import { createFallbackMmdMaterial, createTextureResolver } from "./textures.js";
import type { LocalPngAlphaTiles, TextureMap, TextureResolver } from "./textures.js";

export interface TextureLoadDiagnostic {
  readonly level: "warning";
  readonly code:
    | "TEXTURE_FORMAT_UNSUPPORTED"
    | "TEXTURE_RESOLVE_FAILED"
    | "SPHERE_MAP_NOT_SUPPORTED";
  readonly materialIndex: number;
  readonly textureKind: "diffuse" | "sphere" | "toon";
  readonly path: string;
  readonly sphereMode?: MaterialInfo["sphereMode"];
}

export type MaterialTransparencyDiagnostic = MmdDefaultMaterialTransparencyDiagnostic;

export interface ThreeMmdTextureLoader {
  load(
    url: string,
    onLoad?: (texture: THREE.Texture) => void,
    onProgress?: (event: ProgressEvent) => void,
    onError?: (error: unknown) => void
  ): THREE.Texture;
}

export interface ThreeMmdMaterialTextureOptions {
  readonly textureResolver?: TextureResolver;
  readonly textureMap?: TextureMap;
  readonly textureLoader?: ThreeMmdTextureLoader;
  readonly ddsLoader?: ThreeMmdTextureLoader;
  readonly textureCache?: Map<string, Promise<THREE.Texture | undefined>>;
  readonly modelUrl?: string;
  readonly geometry?: THREE.BufferGeometry;
  readonly morphs?: readonly MorphData[];
  readonly geometryAwareAlpha?: boolean;
  readonly localPngAlphaTiles?: LocalPngAlphaTiles;
  readonly materialDiagnostics?: MaterialTransparencyDiagnostic[];
}

export type ThreeMmdSphereMappedToonMaterial = THREE.MeshToonMaterial & {
  envMap?: THREE.Texture | null;
  combine?: THREE.Combine;
};

export function createThreeMmdMaterials(
  materials: readonly MaterialInfo[]
): THREE.MeshToonMaterial[] {
  if (materials.length === 0) {
    return [createFallbackMmdMaterial()];
  }

  return materials.map((material, materialIndex) => {
    const transparencyMode = mmdMaterialTransparencyMode(material, false);
    const transparent = transparencyMode === "alphaBlend";
    const threeMaterial = new THREE.MeshToonMaterial({
      color: new THREE.Color(material.diffuse[0], material.diffuse[1], material.diffuse[2]),
      emissive: new THREE.Color(0, 0, 0),
      opacity: material.diffuse[3],
      transparent,
      depthWrite: mmdMaterialDepthWrite(transparencyMode),
      colorWrite: !mmdMaterialSuppressesColorAtAlpha(material.diffuse[3], material.flags),
      alphaTest: mmdMaterialAlphaTest(material, false),
      side: material.flags.doubleSided ? THREE.DoubleSide : THREE.FrontSide
    });
    threeMaterial.name = material.englishName || material.name || `material_${materialIndex}`;
    threeMaterial.visible =
      material.diffuse[3] > 0 ||
      mmdMaterialSuppressesColorAtAlpha(material.diffuse[3], material.flags);
    attachMmdMaterialMetadata(threeMaterial, material, materialIndex, transparencyMode);
    return threeMaterial;
  });
}

export async function applyThreeMmdMaterialTextures(
  threeMaterials: readonly THREE.MeshToonMaterial[],
  mmdMaterials: readonly MaterialInfo[],
  options: ThreeMmdMaterialTextureOptions = {}
): Promise<TextureLoadDiagnostic[]> {
  const textureDiagnostics: TextureLoadDiagnostic[] = [];
  const materialDiagnostics = options.materialDiagnostics;
  const resolver = createTextureResolver(
    options.textureResolver,
    options.textureMap ?? (options.modelUrl ? {} : undefined)
  );
  const textureLoader = options.textureLoader;
  const alphaTiles = options.geometryAwareAlpha && !textureLoader ? new Map<HTMLImageElement, Uint8Array | null>() : undefined;
  const localPngAlphaTiles = options.localPngAlphaTiles;

  await Promise.all(
    mmdMaterials.map(async (mmdMaterial, materialIndex) => {
      const material = threeMaterials[materialIndex];
      if (!material) {
        return;
      }

      const { texture, gradientMap, sphereTexture } = await loadMmdDefaultMaterialTextureSet(
        mmdMaterial,
        materialIndex,
        options.modelUrl,
        resolver,
        textureDiagnostics,
        textureLoader,
        options.textureCache,
        options.ddsLoader
      );
      if (texture) {
        material.map = texture;
      }
      if (gradientMap) {
        material.gradientMap = gradientMap;
      }
      const hasSubTexture = mmdMaterial.sphereMode === "subTexture" && sphereTexture !== undefined;
      if (options.geometry || hasSubTexture) {
        if (alphaTiles && localPngAlphaTiles?.read && texture && !texture.userData.mmdTextureAlphaMode &&
            mmdMaterialTransparencyMode(mmdMaterial, true) === "opaque" && options.geometry?.hasAttribute("uv") &&
            options.geometry.groups.some(group => group.materialIndex === materialIndex)) {
          await prepareLocalPngAlphaTile(texture, alphaTiles, localPngAlphaTiles);
        }
        const evaluated = options.geometry
          ? evaluateMmdDefaultMaterialTransparency(
            mmdMaterial,
            options.morphs ?? [],
            options.geometry,
            materialIndex,
            texture,
            { geometryAwareAlpha: options.geometryAwareAlpha, alphaTiles, localPngAlphaTiles }
          )
          : undefined;
        // UV1 animation can visit any alpha texel, regardless of the diffuse UV0 scan.
        const baseMode = evaluated?.transparencyMode ?? mmdMaterialTransparencyMode(mmdMaterial, !!texture);
        const transparencyMode = hasSubTexture ? "alphaBlend" : baseMode;
        const cutoffMode = baseMode === "alphaTest" ? baseMode : transparencyMode;
        material.transparent = transparencyMode === "alphaBlend";
        material.depthWrite = mmdMaterialDepthWrite(transparencyMode);
        const suppressesColor = mmdMaterialSuppressesColorAtAlpha(
          mmdMaterial.diffuse[3],
          mmdMaterial.flags
        );
        material.colorWrite = !suppressesColor;
        // Color-suppressed materials (alpha 0 + shadow flags) must keep writing depth,
        // so they never get the zero-alpha discard.
        material.alphaTest = suppressesColor ? 0 : mmdTransparencyModeAlphaTest(cutoffMode);
        attachMmdMaterialMetadata(material, mmdMaterial, materialIndex, transparencyMode);
        material.userData.mmdMaterial.textureTransparencyMode = evaluated?.textureTransparencyMode;
        if (evaluated?.morphAlphaTransparent) {
          material.userData.mmdMaterial.morphAlphaTransparent = true;
        }
        if (materialDiagnostics && evaluated) {
          materialDiagnostics[materialIndex] = { ...evaluated.diagnostic, finalTransparencyMode: transparencyMode };
        }
      }
      if (sphereTexture) {
        if (hasSubTexture) material.userData.mmdSubTextureHasUv1 = options.geometry?.hasAttribute("uv1") === true;
        material.userData.mmdSphereTexture = sphereTexture;
        attachMmdSphereTexture(material, mmdMaterial.sphereMode, sphereTexture);
      }

      attachMmdMaterialFactors(material);
      if (texture || gradientMap || sphereTexture) {
        material.needsUpdate = true;
      }
    })
  );

  return textureDiagnostics;
}
