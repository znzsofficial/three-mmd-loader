import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import {
  createMmdBuiltInToonTextureMap,
  createTextureResolver,
  resolveMappedTexture
} from "../../../src/three/index.js";
import {
  defaultSharedToonTexturePath,
  getDefaultToonGradientMap,
  isMmdDdsTexturePath,
  normalizeMmdTexturePath,
  resolveMmdToonTextureReference
} from "../../../src/three/textures.js";
import { resolveAdjacentTexture } from "../../../src/three/texture-source.js";
import {
  createFallbackMmdMaterial,
  configureMmdTexture,
  isMmdBmpLikeTexturePath,
  isMmdTgaLikeTexturePath,
  evaluateMmdTextureAlphaGeometry,
  evaluateMmdTextureAlphaRgba,
  evaluateMmdTextureTransparencySamples,
  rotateMmdToonTexture
} from "../../../src/three/textures.js";

function createAlphaEvaluationGeometry(materialIndex = 0): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute([0, 0, 0.25, 0, 0, 0.25], 2));
  geometry.setIndex([0, 1, 2]);
  geometry.addGroup(0, 3, materialIndex);
  return geometry;
}

function createFullWidthAlphaEvaluationGeometry(materialIndex = 0): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "uv",
    new THREE.Float32BufferAttribute([
      0, 0,
      1, 0,
      0, 0.25,
      1, 0.25
    ], 2)
  );
  geometry.setIndex([0, 1, 2, 1, 3, 2]);
  geometry.addGroup(0, 6, materialIndex);
  return geometry;
}

function createRgbaTexture(data: Uint8Array, width: number, height: number): THREE.DataTexture {
  return new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
}

describe("MMD texture path utilities", () => {
  it("uses opaque RGBA for the fallback toon on both GPU backends", () => {
    const material = createFallbackMmdMaterial();
    const texture = material.gradientMap as THREE.DataTexture;
    expect(texture.format).toBe(THREE.RGBAFormat);
    expect(Array.from(texture.image.data)).toEqual(new Array(16).fill(255));
    material.dispose();
  });
  it("normalizes Windows separators and leading current-directory segments", () => {
    expect(normalizeMmdTexturePath("textures\\body.bmp")).toBe("textures/body.bmp");
    expect(normalizeMmdTexturePath("./textures\\face.bmp")).toBe("textures/face.bmp");
    expect(normalizeMmdTexturePath(".//textures\\toon\\toon01.bmp")).toBe("textures/toon/toon01.bmp");
  });

  it("detects DDS texture paths case-insensitively", () => {
    expect(isMmdDdsTexturePath("skin.DDS")).toBe(true);
    expect(isMmdDdsTexturePath("skin.dds")).toBe(true);
    expect(isMmdDdsTexturePath("skin.png")).toBe(false);
  });

  it("resolves Windows-authored trailing spaces without losing exact map overrides", async () => {
    const path = "spa\\spa-2.bmp  ";
    const textureMap = { "spa/spa-2.bmp": "hair-sphere" };
    expect(normalizeMmdTexturePath(path)).toBe("spa/spa-2.bmp");
    expect(isMmdBmpLikeTexturePath(path)).toBe(true);
    expect(isMmdTgaLikeTexturePath("tex/hair.tga  ")).toBe(true);
    expect(isMmdDdsTexturePath("tex/hair.dds  ")).toBe(true);
    expect(resolveMappedTexture(path, textureMap)).toBe("hair-sphere");
    expect(resolveMappedTexture("SPA\\SPA-2.BMP  ", textureMap)).toBe("hair-sphere");
    expect(resolveMappedTexture(path, { ...textureMap, [path]: "explicit" })).toBe("explicit");
    expect(normalizeMmdTexturePath("tex/ hair color.png  ")).toBe("tex/ hair color.png");
    await expect(createTextureResolver(undefined, textureMap)?.resolve(path)).resolves.toBe("hair-sphere");
    await expect(createTextureResolver(undefined, {})?.resolve(path, "models/model.pmx"))
      .resolves.toBe("models/spa/spa-2.bmp");
  });

  it("resolves texture maps with normalized case-insensitive paths", () => {
    const textureMap = {
      "Textures/Body.BMP": "mapped-body",
      "./toon/toon01.bmp": new URL("https://example.test/toon01.png")
    };

    expect(resolveMappedTexture("textures\\body.bmp", textureMap)).toBe("mapped-body");
    expect(resolveMappedTexture("toon\\TOON01.BMP", textureMap)).toEqual(
      new URL("https://example.test/toon01.png")
    );
    expect(resolveMappedTexture("missing.bmp", textureMap)).toBeUndefined();
  });

  it("creates a resolver that prefers explicit maps before custom and adjacent fallbacks", async () => {
    const resolver = createTextureResolver(
      {
        async resolve(path) {
          return path === "custom.bmp" ? "custom-resolved" : undefined;
        }
      },
      {
        "mapped.bmp": "map-resolved"
      }
    );

    await expect(resolver?.resolve("mapped.bmp", "models/model.pmx")).resolves.toBe("map-resolved");
    await expect(resolver?.resolve("custom.bmp", "models/model.pmx")).resolves.toBe("custom-resolved");
    await expect(resolver?.resolve("textures\\face.bmp", "models/character/model.pmx")).resolves.toBe(
      "models/character/textures/face.bmp"
    );
    await expect(
      resolver?.resolve("textures\\face.bmp", "https://example.test/models/character/model.pmx")
    ).resolves.toBe("https://example.test/models/character/textures/face.bmp");
    expect(createTextureResolver()).toBeUndefined();
  });

  it("encodes relative filenames once while retaining explicit URL syntax", () => {
    const modelUrl = "https://example.test/pack/models/model.pmx?revision=2";
    expect(resolveAdjacentTexture("..\\tex//顔/a b#c?.tga", modelUrl)).toBe(
      "https://example.test/pack/tex/%E9%A1%94/a%20b%23c%3F.tga"
    );
    expect(resolveAdjacentTexture("../tex/%e9%a1%94/a%20b%23c%3f.tga", modelUrl)).toBe(
      "https://example.test/pack/tex/%E9%A1%94/a%20b%23c%3F.tga"
    );
    expect(resolveAdjacentTexture("tex\\100% paint.tga", "models/model.pmx")).toBe("models/tex/100%25%20paint.tga");
    expect(resolveAdjacentTexture("tex/%25FF.tga", modelUrl)).toBe("https://example.test/pack/models/tex/%25FF.tga");
    expect(resolveAdjacentTexture("/images/a#b.tga", modelUrl)).toBe("https://example.test/images/a%23b.tga");

    for (const url of [
      "https://cdn.example.test/a%23b.png?v=2#crop",
      "data:image/png;base64,YQ==",
      "blob:https://example.test/image",
    ]) {
      expect(resolveAdjacentTexture(url, modelUrl)).toBe(url);
    }
    expect(resolveAdjacentTexture("//cdn.example.test/a.png?v=2#crop", modelUrl)).toBe("https://cdn.example.test/a.png?v=2#crop");
  });

  it("does not give escaped relative filenames a different directory or URL authority", () => {
    const modelUrl = "https://example.test/models/model.pmx";
    for (const path of [
      "%2e%2E/tile.tga", "%252e%252e/tile.tga", "tex%2ftile.tga", "tex%255ctile.tga",
      "tex/tile%00.tga", "%2f%2fcdn.example.test/tile.tga", "\\\\cdn.example.test\\tile.tga",
    ]) {
      expect(resolveAdjacentTexture(path, modelUrl), path).toBeUndefined();
    }
    expect(resolveAdjacentTexture("https%3Aother.tga", modelUrl)).toBe("https://example.test/models/https%3Aother.tga");
  });

  it("generates shared toon texture paths and built-in toon maps", () => {
    expect(defaultSharedToonTexturePath(undefined)).toBe("");
    expect(defaultSharedToonTexturePath(0)).toBe("toon01.bmp");
    expect(defaultSharedToonTexturePath(9)).toBe("toon10.bmp");

    expect(createMmdBuiltInToonTextureMap("textures/toon")).toMatchObject({
      "toon01.bmp": "textures/toon/toon01.bmp",
      "toon10.bmp": "textures/toon/toon10.bmp"
    });
    expect(createMmdBuiltInToonTextureMap("textures/toon")).not.toHaveProperty("toon00.bmp");
    expect(createMmdBuiltInToonTextureMap(new URL("https://example.test/mmd/toon/"))).toMatchObject({
      "toon01.bmp": "https://example.test/mmd/toon/toon01.bmp",
      "toon10.bmp": "https://example.test/mmd/toon/toon10.bmp"
    });
    expect(createMmdBuiltInToonTextureMap(new URL("https://example.test/mmd/toon/"))).not.toHaveProperty(
      "toon00.bmp"
    );
  });

  it("resolves explicit and shared toon references without renderer dependencies", () => {
    expect(
      resolveMmdToonTextureReference({
        toonTexturePath: "custom/toon.bmp",
        toonTextureInfo: { index: 1 },
        sharedToonIndex: 0
      })
    ).toEqual({
      path: "custom/toon.bmp",
      textureInfo: { index: 1 },
      shared: false
    });

    expect(resolveMmdToonTextureReference({ sharedToonIndex: 2 })).toEqual({
      path: "toon03.bmp",
      textureInfo: undefined,
      shared: true
    });

    expect(resolveMmdToonTextureReference({})).toEqual({
      path: "",
      textureInfo: undefined,
      shared: false
    });
  });

  it("creates the default toon gradient map as a singleton white data texture", () => {
    const texture = getDefaultToonGradientMap();
    const secondTexture = getDefaultToonGradientMap();
    const image = texture.image as { data: Uint8Array; width: number; height: number };

    expect(texture).toBe(secondTexture);
    expect(texture).toBeInstanceOf(THREE.DataTexture);
    expect(image.width).toBe(1);
    expect(image.height).toBe(1);
    expect(texture.format).toBe(THREE.RGBAFormat);
    expect(Array.from(image.data)).toEqual([255, 255, 255, 255]);
    expect(texture.name).toBe("mmd-default-toon");
    expect(texture.wrapS).toBe(THREE.ClampToEdgeWrapping);
    expect(texture.wrapT).toBe(THREE.ClampToEdgeWrapping);
  });

  it("configures MMD material textures to repeat for wrapped UVs", () => {
    const texture = new THREE.Texture();

    configureMmdTexture(texture, { invertY: true, noMipmap: true });

    expect(texture.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(texture.wrapS).toBe(THREE.RepeatWrapping);
    expect(texture.wrapT).toBe(THREE.RepeatWrapping);
    expect(texture.flipY).toBe(true);
    expect(texture.generateMipmaps).toBe(false);
    expect(texture.userData.mmdTextureInfo).toEqual({ invertY: true, noMipmap: true });
    expect(texture.version).toBeGreaterThan(0);
  });

  it("keeps fully opaque RGBA texture alpha samples opaque", () => {
    const rgba = new Uint8Array([
      255, 255, 255, 255,
      0, 0, 0, 255,
      128, 128, 128, 255,
      255, 0, 0, 255
    ]);

    expect(evaluateMmdTextureAlphaRgba(rgba)).toBe("opaque");
  });

  it("keeps RGBA and geometry-aware alpha evaluation in the same alpha direction", () => {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let index = 0; index < 4 * 4; index += 1) {
      rgba[index * 4] = 255;
      rgba[index * 4 + 1] = 255;
      rgba[index * 4 + 2] = 255;
      rgba[index * 4 + 3] = 100;
    }
    const texture = createRgbaTexture(rgba, 4, 4);

    expect(evaluateMmdTextureAlphaRgba(rgba)).toBe("alphaBlend");
    expect(evaluateMmdTextureAlphaGeometry(texture, createAlphaEvaluationGeometry(), 0)).toBe(
      "alphaBlend"
    );
  });

  it("does not classify transparent UV samples as opaque in geometry-aware alpha evaluation", () => {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let index = 0; index < 4 * 4; index += 1) {
      rgba[index * 4] = 255;
      rgba[index * 4 + 1] = 255;
      rgba[index * 4 + 2] = 255;
      rgba[index * 4 + 3] = 255;
    }
    rgba[3] = 0;
    rgba[7] = 0;
    rgba[19] = 0;
    rgba[23] = 0;
    const texture = createRgbaTexture(rgba, 4, 4);

    expect(evaluateMmdTextureAlphaGeometry(texture, createAlphaEvaluationGeometry(), 0)).not.toBe(
      "opaque"
    );
  });

  it("classifies alpha on full-width wrapped UV rectangles instead of dropping degenerate samples", () => {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let index = 0; index < 4 * 4; index += 1) {
      rgba[index * 4] = 255;
      rgba[index * 4 + 1] = 255;
      rgba[index * 4 + 2] = 255;
      rgba[index * 4 + 3] = 100;
    }
    const texture = createRgbaTexture(rgba, 4, 4);

    expect(evaluateMmdTextureAlphaGeometry(texture, createFullWidthAlphaEvaluationGeometry(), 0)).toBe(
      "alphaBlend"
    );
  });

  it("ignores transparent atlas padding outside rasterized material UVs", () => {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let index = 0; index < 4 * 4; index += 1) {
      rgba[index * 4] = 255;
      rgba[index * 4 + 1] = 255;
      rgba[index * 4 + 2] = 255;
      rgba[index * 4 + 3] = 255;
    }
    rgba[(3 * 4 + 3) * 4 + 3] = 0;
    const texture = createRgbaTexture(rgba, 4, 4);

    expect(evaluateMmdTextureAlphaRgba(rgba)).toBe("alphaTest");
    expect(evaluateMmdTextureAlphaGeometry(texture, createAlphaEvaluationGeometry(), 0)).toBe(
      "opaque"
    );
  });

  it("classifies soft transparency ramps as alpha blending", () => {
    const transparency = new Uint8Array([
      3, 4, 5, 6, 7, 8, 10, 12,
      20, 32, 45, 60, 81, 101, 127, 151,
      178, 199, 226, 240, 254, 255
    ]);

    expect(evaluateMmdTextureTransparencySamples(transparency)).toBe("alphaBlend");
  });

  it("rotates non-square CanvasImageSource toon textures without clipping dimensions", () => {
    const originalDocument = globalThis.document;
    const calls: Array<readonly [string, ...number[]]> = [];
    vi.stubGlobal("document", {
      createElement(tagName: string) {
        expect(tagName).toBe("canvas");
        return {
          width: 0,
          height: 0,
          getContext(kind: string) {
            expect(kind).toBe("2d");
            return {
              clearRect: (...args: number[]) => calls.push(["clearRect", ...args]),
              translate: (...args: number[]) => calls.push(["translate", ...args]),
              rotate: (...args: number[]) => calls.push(["rotate", ...args]),
              drawImage: () => calls.push(["drawImage"]),
              getImageData: (_x: number, _y: number, width: number, height: number) => ({
                data: new Uint8ClampedArray(width * height * 4),
                width,
                height
              })
            };
          }
        };
      }
    });
    const texture = new THREE.Texture({
      width: 2,
      height: 4
    } as CanvasImageSource);

    rotateMmdToonTexture(texture);

    expect(texture.image).toMatchObject({ width: 4, height: 2 });
    expect(calls).toContainEqual(["clearRect", 0, 0, 4, 2]);
    expect(texture.userData.mmdToonTextureRotated).toBe(true);
    vi.stubGlobal("document", originalDocument);
  });
});
