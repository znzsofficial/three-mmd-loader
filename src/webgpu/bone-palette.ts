import { REVISION, type NodeBuilder, type SkinnedMesh } from "three/webgpu";
import * as TSL from "three/tsl";

const threeRevision = Number.parseInt(REVISION, 10);
const componentsPerBone = 16;
const palettes = new WeakMap<SkinnedMesh, ReturnType<typeof createPalette>>();

// r187 shares a uniform group across draws in the same render context. Its
// node-builder cache otherwise assumes equal bone counts can share a graph.
type PaletteBuilder = NodeBuilder & {
  objectSpecific: boolean;
  getUniformBufferLimit(): number;
  needsPreviousData(): boolean;
};

export function canShareMmdTslBonePalette(builder: NodeBuilder, mesh: SkinnedMesh): boolean {
  const native = builder as PaletteBuilder;
  const count = mesh.skeleton.bones.length;
  const backend = builder.renderer.backend as { isWebGPUBackend?: boolean };
  return threeRevision === 187 && backend.isWebGPUBackend === true && count > 0 &&
    typeof native.objectSpecific === "boolean" && !native.needsPreviousData() &&
    count * componentsPerBone * Float32Array.BYTES_PER_ELEMENT <= native.getUniformBufferLimit();
}

export function sharedMmdTslBonePalette(builder: NodeBuilder, mesh: SkinnedMesh) {
  (builder as PaletteBuilder).objectSpecific = true;
  const count = mesh.skeleton.bones.length;
  let current = palettes.get(mesh);
  if (current?.count !== count) {
    current = createPalette(mesh, count);
    palettes.set(mesh, current);
  }
  return current.buffer;
}

function createPalette(mesh: SkinnedMesh, count: number) {
  const length = count * componentsPerBone;
  const group = TSL.sharedUniformGroup("mmdBones");
  let source = mesh.skeleton.boneMatrices;
  if (!source) throw new Error("The MMD skeleton must initialize its matrix array before drawing");
  let view = source.subarray(0, length);
  const buffer = TSL.buffer(view, "mat4", count).setGroup(group).setName("mmdBoneMatrices");
  buffer.onFrameUpdate((frame) => {
    const skeleton = mesh.skeleton;
    skeleton.update();
    const matrices = skeleton.boneMatrices;
    if (matrices && source !== matrices) {
      // Three can replace the CPU array when another renderer needs a bone texture.
      source = matrices;
      view = source.subarray(0, length);
    }
    group.update(frame);
    return view;
  });
  return { count, buffer };
}
