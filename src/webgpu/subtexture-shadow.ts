import type * as THREE from "three/webgpu";
import * as TSL from "three/tsl";

type ShadowOverride = THREE.NodeMaterial & { isShadowPassMaterial: true };

function readSubTextureSurface(material: THREE.Material): THREE.NodeMaterial | undefined {
  const source = material.userData.mmdTslSubTextureShadowSource ?? material;
  return source.userData.mmdTslHasSubTexture === true ? source : undefined;
}

export function readMmdTslSubTextureShadowMask(material: THREE.Material): THREE.Node<"bool"> | null {
  return (readSubTextureSurface(material)?.maskShadowNode ?? null) as THREE.Node<"bool"> | null;
}

/** Use the surface's binary mask in both Three's depth pass and the R32F reference pass. */
export function enableMmdTslSubTextureShadows(mesh: THREE.Mesh): void {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  if (!materials.some(readMmdTslSubTextureShadowMask)) return;

  const variants = new WeakMap<ShadowOverride, WeakMap<THREE.Material, ReturnType<typeof createShadowVariant>>>();
  const releases = new Set<() => void>();
  mesh.geometry.addEventListener("dispose", () => {
    for (const release of releases) release();
  });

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

    let bySource = variants.get(override);
    if (!bySource) variants.set(override, bySource = new WeakMap());
    let variant = bySource.get(source);
    if (!variant) {
      // r184 caches overrides by object and override identity, not source slot.
      // Keep one identity per slot and light. A fragment override also bypasses
      // Three's separate map/alphaTest path and preserves the reference z/w output.
      const created = createShadowVariant(override, surface);
      const record = bySource;
      const release = () => {
        override.removeEventListener("dispose", release);
        source.removeEventListener("dispose", release);
        record.delete(source);
        releases.delete(release);
        created.material.dispose();
      };
      override.addEventListener("dispose", release);
      source.addEventListener("dispose", release);
      releases.add(release);
      bySource.set(source, created);
      variant = created;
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

function createShadowVariant(override: ShadowOverride, surface: THREE.NodeMaterial) {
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
      if (mask !== nextMask || position !== nextPosition || setupPosition !== surface.setupPosition) {
        mask = nextMask;
        position = nextPosition;
        setupPosition = surface.setupPosition;
        revision++;
        material.needsUpdate = true;
      }
    }
  };
}
