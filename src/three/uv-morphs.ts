import type { BufferAttribute, SkinnedMesh } from "three";
import type { MorphData } from "../parser/model/modelTypes.js";

type ApplyWeights = (weights: readonly number[]) => void;
// UV targets are not native Three morph channels. Use the evaluator's already
// expanded weights on the geometry shared by the body and its draw proxies.
export function createUvMorphSync(
  mesh: SkinnedMesh,
  bodies: readonly SkinnedMesh[],
  morphs: readonly MorphData[]
): (() => void) | undefined {
  const apply: ApplyWeights[] = [];

  for (const body of bodies.length ? bodies : [mesh]) {
    const remap = body.userData.mmdMorphSplitBody?.morphTargetIndices;
    const targets = body.geometry.morphAttributes as Record<string, BufferAttribute[]>;
    for (const [name, attributes] of Object.entries(targets)) {
      if (!/^uv[1-4]?$/.test(name)) continue;
      const output = body.geometry.getAttribute(name) as BufferAttribute;
      const components = new Set<number>();
      const terms: { index: number; delta: BufferAttribute["array"]; previous: number }[] = [];
      for (const [local, attr] of attributes.entries()) {
        const index = remap?.[local] ?? local;
        if (morphs[index]?.type !== (name === "uv" ? "uv" : "additionalUv")) continue;
        let affectsChannel = false;
        for (let i = 0; i < attr.array.length; i++) {
          if (attr.array[i] !== 0) { components.add(i); affectsChannel = true; }
        }
        if (affectsChannel) terms.push({ index, delta: attr.array, previous: 0 });
      }
      if (!components.size) continue;
      const indices = Uint32Array.from(components);
      const rest = Float32Array.from(indices, i => output.array[i]);
      apply.push(weights => {
        let changed = false;
        for (const term of terms) {
          const w = weights[term.index] ?? 0;
          if (term.previous !== w) { changed = true; term.previous = w; }
        }
        if (!changed) return;
        for (let j = 0; j < indices.length; j++) {
          const i = indices[j];
          let value = rest[j];
          for (const term of terms) value += term.delta[i] * term.previous;
          output.array[i] = value;
        }
        output.needsUpdate = true;
      });
    }
  }
  if (!apply.length) return undefined;
  return () => {
    const weights = mesh.morphTargetInfluences;
    if (weights) for (const update of apply) update(weights);
  };
}
