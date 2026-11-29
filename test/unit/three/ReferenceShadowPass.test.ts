import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { MmdWebGlReferenceShadowPass } from "../../../src/three/reference-shadow-pass.js";

describe("WebGL MMD reference shadow pass", () => {
  it("uses the current slot's alpha map and restores the host draw after an interrupted caster", () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setDrawRange(0, 0);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const light = new THREE.DirectionalLight();
    const mesh = new THREE.Mesh(geometry, [new THREE.MeshToonMaterial()]);
    mesh.castShadow = true;
    mesh.userData.mmdMaterialRenderProxy = true;
    scene.add(mesh);

    const hostTarget = new THREE.WebGLCubeRenderTarget();
    const render = vi.fn();
    const setRenderTarget = vi.fn();
    const renderer = {
      shadowMap: { enabled: true },
      autoClear: false,
      autoClearColor: false,
      autoClearDepth: false,
      getRenderTarget: () => hostTarget,
      getActiveCubeFace: () => 2,
      getActiveMipmapLevel: () => 1,
      getClearColor: (color: THREE.Color) => color.set(0x123456),
      getClearAlpha: () => 0.5,
      setRenderTarget,
      setClearColor: vi.fn(),
      render
    } as unknown as THREE.WebGLRenderer;
    const pass = new MmdWebGlReferenceShadowPass(renderer, light);
    const cameraLayerMask = light.shadow.camera.layers.mask;
    pass.add(scene);

    const source = new THREE.MeshToonMaterial({ alphaTest: 0.5 });
    source.userData.mmdSphereMap = { mode: "subTexture", texture: new THREE.Texture() };
    const replacement = [source];
    mesh.material = replacement;
    pass.render(scene, camera, false, 1);
    expect(mesh.material).toBe(replacement);

    const casters: THREE.MeshDepthMaterial[] = [];
    let fail = false;
    render.mockImplementation((_scene, drawCamera) => {
      if (drawCamera === camera) {
        expect(mesh.material).toBe(replacement);
        return;
      }
      const caster = (mesh.material as unknown as THREE.MeshDepthMaterial[])[0];
      expect(renderer.autoClear && renderer.autoClearColor && renderer.autoClearDepth).toBe(true);
      casters.push(caster);
      caster.onBeforeRender(renderer, scene, drawCamera, geometry, mesh, new THREE.Group());
      expect(caster.alphaMap).toBe(source.alphaMap);
      if (fail) {
        // Render-order proxies temporarily narrow their shared geometry in onBeforeRender.
        geometry.setDrawRange(3, 6);
        throw new Error("caster failed");
      }
    });
    pass.render(scene, camera, true, 1);
    const initialVersion = casters[0].version;
    source.alphaMap = new THREE.Texture();
    fail = true;
    expect(() => pass.render(scene, camera, true, 1)).toThrow("caster failed");
    expect(casters[1]).toBe(casters[0]);
    expect(casters[1].version).toBeGreaterThan(initialVersion);
    expect(mesh.material).toBe(replacement);
    expect(geometry.drawRange).toEqual({ start: 0, count: 0 });
    expect(light.shadow.camera.layers.mask).toBe(cameraLayerMask);
    expect(setRenderTarget).toHaveBeenLastCalledWith(hostTarget, 2, 1);
    expect(renderer.shadowMap.enabled).toBe(true);
    expect(renderer.autoClear || renderer.autoClearColor || renderer.autoClearDepth).toBe(false);
    expect(pass.uniforms.mmdReferenceEnabled.value).toBe(0);
    pass.dispose();
  });
});
