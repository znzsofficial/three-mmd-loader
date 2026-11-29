import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { canShareMmdTslBonePalette, sharedMmdTslBonePalette } from "./bone-palette.js";

const sdefCenter = "mmdTslSdefCenter"; // xyz: C, w: per-vertex SDEF enable
const sdefOffset0 = "mmdTslSdefRW0";
const sdefOffset1 = "mmdTslSdefRW1";
const threeRevision = Number.parseInt(THREE.REVISION, 10);

export function prepareMmdTslSdefGeometry(mesh: THREE.Mesh): boolean {
  if (!(mesh as THREE.SkinnedMesh).isSkinnedMesh) return false;
  const { geometry } = mesh;
  if (geometry.hasAttribute(sdefCenter)) return true;
  const { position, matricesSdefEnabled, matricesSdefC, matricesSdefRW0, matricesSdefRW1 } = geometry.attributes;
  if (!position || matricesSdefEnabled?.count !== position.count || matricesSdefC?.count !== position.count ||
      matricesSdefRW0?.count !== position.count || matricesSdefRW1?.count !== position.count) return false;

  // Keep the parser's attributes available to CPU surface queries. The shader
  // reads one interleaved vertex buffer, leaving slots for UVs and styled edges.
  const stride = 10;
  const packed = new Float32Array(position.count * stride);
  for (let vertex = 0; vertex < position.count; vertex += 1) {
    const i = vertex * stride;
    packed[i] = matricesSdefC.getX(vertex);
    packed[i + 1] = matricesSdefC.getY(vertex);
    packed[i + 2] = matricesSdefC.getZ(vertex);
    packed[i + 3] = matricesSdefEnabled.getX(vertex);
    packed[i + 4] = matricesSdefRW0.getX(vertex);
    packed[i + 5] = matricesSdefRW0.getY(vertex);
    packed[i + 6] = matricesSdefRW0.getZ(vertex);
    packed[i + 7] = matricesSdefRW1.getX(vertex);
    packed[i + 8] = matricesSdefRW1.getY(vertex);
    packed[i + 9] = matricesSdefRW1.getZ(vertex);
  }
  const buffer = new THREE.InterleavedBuffer(packed, stride);
  geometry.setAttribute(sdefCenter, new THREE.InterleavedBufferAttribute(buffer, 4, 0));
  geometry.setAttribute(sdefOffset0, new THREE.InterleavedBufferAttribute(buffer, 3, 4));
  geometry.setAttribute(sdefOffset1, new THREE.InterleavedBufferAttribute(buffer, 3, 7));
  return true;
}

type Mat4 = THREE.Node<"mat4">;
type Vec3 = THREE.Node<"vec3">;
type Vec4 = THREE.Node<"vec4">;

function column(matrix: Mat4, index: number): Vec3 {
  return (matrix.element(TSL.uint(index)) as Vec4).xyz;
}

// The same four cases as material-sdef.ts, for a rigid rig-space rotation.
const rotationQuaternion = TSL.Fn(([bone]: [Mat4]) => {
  const x = column(bone, 0).toVar();
  const y = column(bone, 1).toVar();
  const z = column(bone, 2).toVar();
  const trace = x.x.add(y.y).add(z.z).toVar();
  const q = TSL.vec4().toVar();
  TSL.If(trace.greaterThan(0), () => {
    const s = trace.add(1).sqrt().mul(2).toVar();
    q.assign(TSL.vec4(y.z.sub(z.y).div(s), z.x.sub(x.z).div(s), x.y.sub(y.x).div(s), s.mul(0.25)));
  }).ElseIf(x.x.greaterThan(y.y).and(x.x.greaterThan(z.z)), () => {
    const s = x.x.add(1).sub(y.y).sub(z.z).max(0).sqrt().mul(2).toVar();
    q.assign(TSL.vec4(s.mul(0.25), x.y.add(y.x).div(s), x.z.add(z.x).div(s), y.z.sub(z.y).div(s)));
  }).ElseIf(y.y.greaterThan(z.z), () => {
    const s = y.y.add(1).sub(x.x).sub(z.z).max(0).sqrt().mul(2).toVar();
    q.assign(TSL.vec4(x.y.add(y.x).div(s), s.mul(0.25), y.z.add(z.y).div(s), z.x.sub(x.z).div(s)));
  }).Else(() => {
    const s = z.z.add(1).sub(x.x).sub(y.y).max(0).sqrt().mul(2).toVar();
    q.assign(TSL.vec4(x.z.add(z.x).div(s), y.z.add(z.y).div(s), s.mul(0.25), x.y.sub(y.x).div(s)));
  });
  return q;
}, { bone: "mat4", return: "vec4" });

const slerp = TSL.Fn(([a, b, weight]: [Vec4, Vec4, THREE.Node<"float">]) => {
  const dot = TSL.dot(a, b).toVar();
  const end = dot.lessThan(0).select(b.negate(), b).toVar();
  const cosine = dot.abs().min(1).toVar();
  const q = TSL.vec4().toVar();
  TSL.If(cosine.greaterThan(0.999999), () => {
    q.assign(TSL.mix(a, end, weight).normalize());
  }).Else(() => {
    const angle = cosine.acos().toVar();
    const first = TSL.sin(weight.oneMinus().mul(angle));
    const second = TSL.sin(weight.mul(angle));
    q.assign(a.mul(first).add(end.mul(second)).div(angle.sin()));
  });
  return q;
}, { a: "vec4", b: "vec4", weight: "float", return: "vec4" });

function rotate(q: Vec4, direction: Vec3): Vec3 {
  const axis = q.xyz;
  const cross = axis.cross(direction).mul(2).toVar();
  return direction.add(cross.mul(q.w)).add(axis.cross(cross));
}

// r184's WGSL backend does not generate a matrix inverse. Bind matrices are
// affine, so solve for the three coordinates in their basis instead.
function unbindPosition(bind: Mat4, point: Vec3): Vec3 {
  const x = column(bind, 0);
  const y = column(bind, 1);
  const z = column(bind, 2);
  const yz = y.cross(z).toVar();
  const relative = point.sub(column(bind, 3)).toVar();
  return TSL.vec3(yz.dot(relative), z.cross(x).dot(relative), x.cross(y).dot(relative)).div(x.dot(yz));
}

type BoneIndex = THREE.Node<"uint">;

function boneMatrices(
  builder: THREE.NodeBuilder,
  mesh: THREE.SkinnedMesh,
  shared: boolean
): (index: BoneIndex) => Mat4 {
  if (shared) {
    const palette = sharedMmdTslBonePalette(builder, mesh);
    return (index) => palette.element(index) as Mat4;
  }
  const count = mesh.skeleton.bones.length;
  const native = builder as THREE.NodeBuilder & { getUniformBufferLimit(): number };
  if (threeRevision < 186 || count * 64 <= native.getUniformBufferLimit()) {
    const palette = TSL.referenceBuffer("skeleton.boneMatrices", "mat4", count, undefined);
    return (index) => palette.element(index) as Mat4;
  }

  // Use the same Skeleton-owned texture as Three's native skinning branch.
  const textureFor = (skeleton: THREE.Skeleton) => {
    if (!skeleton.boneTexture) skeleton.computeBoneTexture();
    return skeleton.boneTexture as THREE.DataTexture;
  };
  const palette = TSL.texture(textureFor(mesh.skeleton));
  TSL.OnObjectUpdate(({ object }) => {
    const current = (object as THREE.SkinnedMesh).skeleton;
    palette.value = textureFor(current);
  });
  const size = TSL.int((TSL.textureSize(palette) as unknown as THREE.Node<"uvec2">).x).toVar();
  return (index) => {
    const texel = TSL.int(index).mul(4).toVar();
    const y = texel.div(size).toVar();
    const x = texel.sub(y.mul(size)).toVar();
    return TSL.mat4(
      palette.load(TSL.ivec2(x, y)),
      palette.load(TSL.ivec2(x.add(1), y)),
      palette.load(TSL.ivec2(x.add(2), y)),
      palette.load(TSL.ivec2(x.add(3), y))
    );
  };
}

function applySdef(builder: THREE.NodeBuilder, position: Vec3, normal: Vec3, tangent: Vec3, shared: boolean): void {
  const { geometry } = builder;
  const palette = boneMatrices(builder, builder.object as THREE.SkinnedMesh, shared);
  const index = TSL.attribute<"uvec4">("skinIndex", "uvec4");
  const weight = TSL.attribute<"vec4">("skinWeight", "vec4");
  const bind = TSL.reference("bindMatrix", "mat4", undefined);
  const bindInverse = TSL.reference("bindMatrixInverse", "mat4", undefined);
  // Three's attached palette includes world placement and scale. Strip that
  // common frame before blending rotations, as in the stage's WebGL path.
  const toRig = bind.mul(bindInverse).toVar();
  const bone0 = toRig.mul(palette(index.x)).toVar();
  const bone1 = toRig.mul(palette(index.y)).toVar();
  const rotation = slerp(rotationQuaternion(bone0), rotationQuaternion(bone1), weight.y).toVar();
  const center = TSL.attribute<"vec4">(sdefCenter, "vec4").xyz;
  const relative = bind.mul(TSL.vec4(position, 1)).xyz.sub(center);
  const offset0 = bone0.mul(TSL.vec4(TSL.attribute<"vec3">(sdefOffset0, "vec3"), 1)).xyz.mul(weight.x);
  const offset1 = bone1.mul(TSL.vec4(TSL.attribute<"vec3">(sdefOffset1, "vec3"), 1)).xyz.mul(weight.y);
  TSL.positionLocal.assign(unbindPosition(bind, rotate(rotation, relative).add(offset0).add(offset1)));
  // Match the WebGL SDEF normal convention and honor the current outline input.
  if (geometry.hasAttribute("normal")) {
    TSL.normalLocal.assign(rotate(rotation, normal));
    if (geometry.hasAttribute("tangent")) TSL.tangentLocal.assign(rotate(rotation, tangent));
  }
}

// Same linear position/normal expressions as Three's Skinning.js; only the
// backing UBO changes. The two branches share the same TSL buffer node.
const applySharedLinearSkinning = TSL.Fn((builder: THREE.NodeBuilder) => {
  const palette = boneMatrices(builder, builder.object as THREE.SkinnedMesh, true);
  const index = TSL.attribute<"uvec4">("skinIndex", "uvec4");
  const weight = TSL.attribute<"vec4">("skinWeight", "vec4");
  const bind = TSL.reference("bindMatrix", "mat4", undefined);
  const bindInverse = TSL.reference("bindMatrixInverse", "mat4", undefined);
  // r184's TypeScript overloads omit matrix-scalar multiplication.
  const weighted = (bone: BoneIndex, factor: THREE.Node<"float">) =>
    (palette(bone) as unknown as { mul(scale: THREE.Node<"float">): Mat4 }).mul(factor).toVar();
  const a = weighted(index.x, weight.x);
  const b = weighted(index.y, weight.y);
  const c = weighted(index.z, weight.z);
  const d = weighted(index.w, weight.w);
  const skinVertex = bind.mul(TSL.vec4(TSL.positionLocal, 1)).toVar();
  const position = a.mul(skinVertex).add(b.mul(skinVertex)).add(c.mul(skinVertex)).add(d.mul(skinVertex));
  TSL.positionLocal.assign(bindInverse.mul(position).xyz);
  if (builder.geometry.hasAttribute("normal")) {
    const transform = bindInverse.mul(a.add(b).add(c).add(d)).mul(bind).toMat3().toVar();
    TSL.normalLocal.assign(transform.mul(TSL.normalLocal));
    if (builder.geometry.hasAttribute("tangent")) TSL.tangentLocal.assign(transform.mul(TSL.tangentLocal));
  }
}, "void");

/** Shared body, edge and shadow vertex setup; safe to call on another NodeMaterial. */
export function setupMmdTslSdefPosition(this: THREE.NodeMaterial, builder: THREE.NodeBuilder): THREE.Node {
  return setupSkinningPosition.call(this, builder, false);
}

export function setupMmdTslSharedPosition(this: THREE.NodeMaterial, builder: THREE.NodeBuilder): THREE.Node {
  return setupSkinningPosition.call(this, builder, true);
}

function setupSkinningPosition(
  this: THREE.NodeMaterial,
  builder: THREE.NodeBuilder,
  shareBoneMatrices: boolean
): THREE.Node {
  const { geometry } = builder;
  const mesh = builder.object as THREE.SkinnedMesh;
  const sdef = mesh.isSkinnedMesh && geometry.hasAttribute(sdefCenter);
  const shared = mesh.isSkinnedMesh && shareBoneMatrices && canShareMmdTslBonePalette(builder, mesh);
  if (!sdef && !shared) {
    return THREE.NodeMaterial.prototype.setupPosition.call(this, builder);
  }

  const morphs = geometry.morphAttributes;
  if (morphs.position?.length || morphs.normal?.length || morphs.color?.length) {
    if (threeRevision < 185) {
      // Legacy MorphNode appends its writes while it builds. Give those writes
      // their own stack, ahead of the SDEF position and normal snapshots.
      TSL.Fn(() => { TSL.morphReference(mesh).toStack(); }, "void")();
    } else {
      TSL.morphReference(mesh);
    }
  }
  // Seed the live varyings outside either branch, after any dense morphs or
  // outline normal seed. Sparse morphs arrive through the position attribute.
  const applyLinear = (): void => {
    if (shared) {
      applySharedLinearSkinning();
    } else {
      const skin = TSL.skinning(mesh);
      if (threeRevision < 185) skin.toStack();
    }
  };
  if (sdef) {
    const position = TSL.positionLocal.toVar();
    const normal = geometry.hasAttribute("normal") ? TSL.normalLocal.toVar() : TSL.vec3(0);
    const tangent = geometry.hasAttribute("tangent") ? TSL.tangentLocal.toVar() : TSL.vec3(0);
    TSL.If(TSL.attribute<"vec4">(sdefCenter, "vec4").w.greaterThanEqual(0.5), () => {
      applySdef(builder, position, normal, tangent, shared);
    }).Else(applyLinear);
  } else {
    applyLinear();
  }

  if ((this as THREE.NodeMaterial & { displacementMap?: THREE.Texture | null }).displacementMap) {
    const map = TSL.materialReference("displacementMap", "texture") as unknown as Vec4;
    const scale = TSL.materialReference("displacementScale", "float") as unknown as THREE.Node<"float">;
    const bias = TSL.materialReference("displacementBias", "float") as unknown as THREE.Node<"float">;
    TSL.positionLocal.addAssign(TSL.normalLocal.normalize().mul(map.x.mul(scale).add(bias)));
  }
  if (this.positionNode !== null) {
    TSL.positionLocal.assign(TSL.subBuild(this.positionNode, "POSITION", "vec3") as unknown as Vec3);
  }
  return TSL.positionLocal;
}

const shadowHooksInstalled = new WeakSet<THREE.Mesh>();

export function enableMmdTslSdefShadows(mesh: THREE.Mesh): void {
  if (shadowHooksInstalled.has(mesh)) return;
  shadowHooksInstalled.add(mesh);
  const before = mesh.onBeforeShadow;
  const after = mesh.onAfterShadow;
  let patched: THREE.NodeMaterial | undefined;
  function restore(): void {
    if (patched?.setupPosition === setupMmdTslSdefPosition) {
      delete (patched as Partial<THREE.NodeMaterial>).setupPosition;
    }
    patched = undefined;
  }

  // Common Renderer transfers positionNode to its shared shadow override,
  // but not the pre-positionNode skinning stage. Scope it to this caster draw.
  mesh.onBeforeShadow = function (...args) {
    restore();
    before.apply(this, args);
    const override = args[5] as THREE.NodeMaterial | null;
    if (override?.isNodeMaterial && override.setupPosition === THREE.NodeMaterial.prototype.setupPosition &&
        !Object.hasOwn(override, "setupPosition")) {
      patched = override;
      override.setupPosition = setupMmdTslSdefPosition;
    }
  };
  mesh.onAfterShadow = function (...args) {
    restore();
    after.apply(this, args);
  };
}
