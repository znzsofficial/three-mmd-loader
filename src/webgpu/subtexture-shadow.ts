import type * as THREE from "three/webgpu";
import * as TSL from "three/tsl";

type ShadowOverride = THREE.NodeMaterial & { isShadowPassMaterial: true };
type SubTextureSurface = THREE.NodeMaterial & { alphaMap?: THREE.Texture | null };
type ShadowVariant = ReturnType<typeof createShadowVariant> & {
  surface: SubTextureSurface;
  release: () => void;
};

const installed = new WeakSet<THREE.Mesh>();

function readSubTextureSurface(material: THREE.Material): SubTextureSurface | undefined {
  const source = material.userData.mmdTslSubTextureShadowSource ?? material;
  return source.userData.mmdTslHasSubTexture === true ? source : undefined;
}

export function readMmdTslSubTextureShadowMask(material: THREE.Material): THREE.Node<"bool"> | null {
  return (readSubTextureSurface(material)?.maskShadowNode ?? null) as THREE.Node<"bool"> | null;
}

/** Use the surface's binary mask in both Three's depth pass and the R32F reference pass. */
export function enableMmdTslSubTextureShadows(mesh: THREE.Mesh): void {
  if (installed.has(mesh)) return;
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  if (!materials.some(readMmdTslSubTextureShadowMask)) return;
  installed.add(mesh);

  const variants = new WeakMap<ShadowOverride, WeakMap<THREE.Material, ShadowVariant>>();
  const releases = new Set<() => void>();
  let geometry: THREE.BufferGeometry | undefined;
  function releaseGeometry(): void {
    geometry?.removeEventListener("dispose", releaseGeometry);
    geometry = undefined;
    for (const release of releases) release();
  }

  const before = mesh.onBeforeRender;
  const after = mesh.onAfterRender;
  let active: { scene: THREE.Scene; previous: ShadowOverride; current: ShadowOverride } | undefined;
  function restore(): void {
    if (active && active.scene.overrideMaterial === active.current) active.scene.overrideMaterial = active.previous;
    active = undefined;
  }
  mesh.onBeforeRender = function (...args) {
    restore();
    before.apply(this, args);
    const [, scene, , , source] = args;
    const override = scene.overrideMaterial as ShadowOverride | null;
    if (!override?.isShadowPassMaterial || !source.allowOverride) return;
    const surface = readSubTextureSurface(source);
    if (!surface?.maskShadowNode) return;

    if (geometry !== args[3]) {
      releaseGeometry();
      geometry = args[3];
      geometry.addEventListener("dispose", releaseGeometry);
    }
    let bySource = variants.get(override);
    if (!bySource) variants.set(override, bySource = new WeakMap());
    let variant = bySource.get(source);
    if (variant?.surface !== surface) {
      variant?.release();
      // r184 caches overrides by object and override identity, not source slot.
      // Keep one identity per slot and light. A fragment override also bypasses
      // Three's separate map/alphaTest path and preserves the reference z/w output.
      const created = createShadowVariant(override, surface);
      const record = bySource;
      const release = () => {
        if (!releases.delete(release)) return;
        override.removeEventListener("dispose", release);
        source.removeEventListener("dispose", release);
        if (source !== surface) surface.removeEventListener("dispose", release);
        record.delete(source);
        if (active?.current === created.material) restore();
        created.material.dispose();
      };
      override.addEventListener("dispose", release);
      source.addEventListener("dispose", release);
      if (source !== surface) surface.addEventListener("dispose", release);
      releases.add(release);
      variant = { ...created, surface, release };
      bySource.set(source, variant);
    }
    variant.sync();
    active = { scene, previous: override, current: variant.material };
    scene.overrideMaterial = variant.material;
  };
  mesh.onAfterRender = function (...args) {
    if (active?.scene === args[1]) restore();
    after.apply(this, args);
  };
}

function createShadowVariant(override: ShadowOverride, surface: SubTextureSurface) {
  const material = override.clone();
  material.isShadowPassMaterial = true;
  material.forceSinglePass = true;
  const output = override.fragmentNode ?? TSL.vec4(0, 0, 0, 1);
  let mask = surface.maskShadowNode as THREE.Node<"bool">;
  material.fragmentNode = TSL.Fn(() => {
    mask.not().discard();
    return output;
  })();
  let position = surface.castShadowPositionNode ?? surface.positionNode;
  let setupPosition = surface.setupPosition;
  let sourceVersion = surface.version;
  let alphaMapChannel = surface.alphaMap?.channel;
  let revision = 0;
  const key = material.customProgramCacheKey.bind(material);
  material.customProgramCacheKey = () => `${key()}-mmd-subtexture-${revision}`;
  material.setupPosition = function (builder) {
    // Three may copy a cached position node or the proxy's position. Run the
    // actual source setup (including SDEF) with its current local deformation.
    const previous = this.positionNode;
    this.positionNode = position;
    try {
      return setupPosition.call(this, builder);
    } finally {
      this.positionNode = previous;
    }
  };
  return {
    material,
    sync() {
      const nextMask = surface.maskShadowNode as THREE.Node<"bool">;
      const nextPosition = surface.castShadowPositionNode ?? surface.positionNode;
      const nextAlphaMapChannel = surface.alphaMap?.channel;
      // alphaMap presence and its UV set are baked into the mask at compile
      // time, even when a caller edits the texture without bumping the source version.
      if (mask !== nextMask || position !== nextPosition || setupPosition !== surface.setupPosition ||
          sourceVersion !== surface.version || alphaMapChannel !== nextAlphaMapChannel) {
        mask = nextMask;
        position = nextPosition;
        setupPosition = surface.setupPosition;
        sourceVersion = surface.version;
        alphaMapChannel = nextAlphaMapChannel;
        revision++;
        material.needsUpdate = true;
      }
    }
  };
}
