import * as THREE from "three";
import { attachMmdSdefSkinning } from "./material/material-sdef.js";
import { attachMmdReferenceShadow, type MmdReferenceShadowUniforms } from "./material/material-reference-shadow.js";
import { getMmdShadowProjection } from "./mmd-shadow-projection.js";
import { MMD_SELF_SHADOW_LAYER } from "./shadow.js";
import { castsMmdReferenceShadow } from "./material/material-shadow-casting.js";
import { attachMmdSubTextureShadowCoverage, readMmdSubTexture } from "./material/material-shadow.js";

interface Entry {
  mesh: THREE.Mesh;
  sourceMaterials: THREE.Material[];
  depthMaterials: THREE.MeshDepthMaterial[];
}

/** R32F z/w color target, separate from the raster depth buffer, as in MMD. */
export class MmdWebGlReferenceShadowPass {
  readonly projection;
  readonly target: THREE.WebGLRenderTarget;
  readonly uniforms: MmdReferenceShadowUniforms;
  private readonly roots = new Map<THREE.Object3D, Entry[]>();
  private readonly clearColor = new THREE.Color();
  private disposed = false;

  get empty(): boolean { return this.roots.size === 0; }

  constructor(private readonly renderer: THREE.WebGLRenderer, readonly light: THREE.DirectionalLight) {
    this.projection = getMmdShadowProjection(light);
    this.projection.retain();
    const width = Math.max(1, Math.floor(light.shadow.mapSize.x));
    const height = Math.max(1, Math.floor(light.shadow.mapSize.y));
    this.target = new THREE.WebGLRenderTarget(width, height, {
      format: THREE.RedFormat, type: THREE.FloatType, minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter, depthBuffer: true, generateMipmaps: false
    });
    this.target.texture.name = "MMD R32F shadow z/w";
    this.uniforms = {
      mmdReferenceMap: { value: this.target.texture },
      mmdReferenceMatrix: { value: this.projection.sampleMatrix },
      mmdReferenceMode: this.projection.mode,
      mmdReferenceEnabled: { value: 0 },
      mmdReferenceSize: { value: new THREE.Vector2(width,height) }
    };
  }

  add(root: THREE.Object3D): void {
    if (this.disposed || this.roots.has(root)) return;
    const entries: Entry[] = [];
    root.traverse(object => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      const entry: Entry = { mesh, sourceMaterials: [], depthMaterials: [] };
      this.syncSources(entry, mesh.material);
      entries.push(entry);
    });
    this.roots.set(root, entries);
  }

  private syncSources(entry: Entry, source: THREE.Material | THREE.Material[]): void {
    const materials = Array.isArray(source) ? source : [source];
    for (let i = 0; i < materials.length; i++) {
      const material = materials[i];
      if (material.userData.mmdMaterial && material.userData.mmdReferenceShadow !== this.uniforms) {
        attachMmdReferenceShadow(material, this.uniforms);
      }
      if (entry.sourceMaterials[i] === material) continue;
      entry.depthMaterials[i]?.dispose();
      entry.depthMaterials[i] = this.createCaster(material);
      entry.sourceMaterials[i] = material;
    }
    while (entry.depthMaterials.length > materials.length) entry.depthMaterials.pop()?.dispose();
    entry.sourceMaterials.length = materials.length;
  }

  private createCaster(source: THREE.Material & { map?: THREE.Texture | null; alphaMap?: THREE.Texture | null }): THREE.MeshDepthMaterial {
    const caster = new THREE.MeshDepthMaterial({ side: source.side, blending: THREE.NoBlending });
    attachMmdSdefSkinning(caster);
    const compile = caster.onBeforeCompile.bind(caster);
    caster.onBeforeCompile = (shader, renderer) => {
      compile(shader, renderer);
      shader.uniforms.mmdReferenceMatrix = this.uniforms.mmdReferenceMatrix;
      shader.vertexShader = shader.vertexShader.replace("#include <common>", `#include <common>
uniform mat4 mmdReferenceMatrix; varying vec4 vMmdDepth;`)
        .replace("#include <project_vertex>", `#include <project_vertex>
vMmdDepth = mmdReferenceMatrix * modelMatrix * vec4(transformed, 1.0);`);
      shader.fragmentShader = `
#include <common>
#include <uv_pars_fragment>
#include <map_pars_fragment>
#include <alphamap_pars_fragment>
#include <alphatest_pars_fragment>
varying vec4 vMmdDepth;
void main() {
  vec4 diffuseColor = vec4(1.0);
  #include <map_fragment>
  #include <alphamap_fragment>
  #include <alphatest_fragment>
  gl_FragColor = vec4(vMmdDepth.z / vMmdDepth.w, 0.0, 0.0, 1.0);
}`;
    };
    caster.customProgramCacheKey = () => "mmd-reference-depth-sdef";
    const bind = attachMmdSubTextureShadowCoverage(caster);
    caster.onBeforeRender = (_renderer, _scene, _camera, geometry) => {
      const hasSubTexture = readMmdSubTexture(source) !== undefined;
      caster.map = hasSubTexture ? source.map ?? null : null;
      caster.alphaMap = hasSubTexture ? source.alphaMap ?? null : null;
      caster.alphaTest = hasSubTexture ? source.alphaTest : 0;
      caster.side = source.side;
      bind(source, geometry.hasAttribute("uv1"));
    };
    return caster;
  }

  remove(root: THREE.Object3D): void {
    const entries = this.roots.get(root);
    if (!entries) return;
    this.roots.delete(root);
    for (const entry of entries) {
      for (const material of entry.depthMaterials) material.dispose();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.uniforms.mmdReferenceEnabled.value = 0;
    try {
      for (const root of this.roots.keys()) this.remove(root);
    } finally {
      try { this.target.dispose(); }
      finally { this.projection.release(); }
    }
  }

  render(scene: THREE.Scene, camera: THREE.Camera, enabled: boolean, mode: number): void {
    const renderer = this.renderer;
    if (this.disposed) {
      renderer.render(scene, camera);
      return;
    }
    this.uniforms.mmdReferenceEnabled.value = 0;
    this.projection.update(mode);
    const oldShadow = renderer.shadowMap.enabled;
    renderer.shadowMap.enabled = false;
    try {
      if (enabled) {
        this.renderShadowMap(scene);
        this.uniforms.mmdReferenceEnabled.value = 1;
      }
      renderer.render(scene, camera);
    } finally {
      renderer.shadowMap.enabled = oldShadow;
    }
  }

  private renderShadowMap(scene: THREE.Scene): void {
    const renderer = this.renderer;
    const oldTarget = renderer.getRenderTarget();
    const cubeFace = renderer.getActiveCubeFace();
    const mipLevel = renderer.getActiveMipmapLevel();
    const background = scene.background;
    const override = scene.overrideMaterial;
    const shadowCamera = this.light.shadow.camera;
    const layerMask = shadowCamera.layers.mask;
    const { autoClear, autoClearColor, autoClearDepth } = renderer;
    const originalMaterials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
    const drawRanges = new Map<THREE.BufferGeometry, { start: number; count: number }>();
    renderer.getClearColor(this.clearColor);
    const alpha = renderer.getClearAlpha();
    try {
      for (const entries of this.roots.values()) for (const entry of entries) {
        const { mesh, sourceMaterials, depthMaterials } = entry;
        if (originalMaterials.has(mesh)) continue;
        const source = mesh.material;
        this.syncSources(entry, source);
        for (let i = 0; i < depthMaterials.length; i++) {
          depthMaterials[i].visible = mesh.castShadow && castsMmdReferenceShadow(sourceMaterials[i]);
        }
        originalMaterials.set(mesh, source);
        if (mesh.userData.mmdMaterialRenderProxy && !drawRanges.has(mesh.geometry)) {
          drawRanges.set(mesh.geometry, { ...mesh.geometry.drawRange });
        }
        mesh.material = Array.isArray(source) ? depthMaterials : depthMaterials[0];
      }
      scene.background = null;
      scene.overrideMaterial = null;
      renderer.setRenderTarget(this.target);
      renderer.setClearColor(0xffffff, 1);
      renderer.autoClear = true;
      renderer.autoClearColor = true;
      renderer.autoClearDepth = true;
      shadowCamera.layers.set(MMD_SELF_SHADOW_LAYER);
      renderer.render(scene, shadowCamera);
    } finally {
      for (const [mesh, material] of originalMaterials) mesh.material = material;
      // Three omits onAfterRender when a draw throws. Shared proxy geometry
      // must retain its regular draw range even then.
      for (const [geometry, { start, count }] of drawRanges) geometry.setDrawRange(start, count);
      scene.background = background;
      scene.overrideMaterial = override;
      shadowCamera.layers.mask = layerMask;
      renderer.autoClear = autoClear;
      renderer.autoClearColor = autoClearColor;
      renderer.autoClearDepth = autoClearDepth;
      try { renderer.setRenderTarget(oldTarget, cubeFace, mipLevel); }
      finally { renderer.setClearColor(this.clearColor, alpha); }
    }
  }
}
