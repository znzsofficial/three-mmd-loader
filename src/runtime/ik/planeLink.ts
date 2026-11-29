import {
  type MutableVec3Tuple,
  applyEffectiveRotation,
  axisAngleQuaternionInto,
  clamp,
  dotVectors,
  invertQuaternionInto,
  multiplyQuaternionsInto,
  normalizeVectorInto,
  rotateVectorByQuaternionInto,
  subtractVectorsInto
} from "./math.js";
import type { CcdIkBone, CcdIkLink, MutableQuatTuple } from "./CcdIkSolver.js";
import type { IkChainState } from "./chainSolve.js";
import type { LinkLimits } from "./linkLimits.js";
import {
  composeActiveMatrices,
  matrixTranslationInto,
  transformDirectionByInverseMatrixInto
} from "./worldMatrices.js";

function axisTupleInto(axisIndex: number, target: MutableVec3Tuple): MutableVec3Tuple {
  target[0] = axisIndex === 0 ? 1 : 0;
  target[1] = axisIndex === 1 ? 1 : 0;
  target[2] = axisIndex === 2 ? 1 : 0;
  return target;
}

export function solvePlaneLink({
  bones,
  translations,
  baseRotations,
  ikRotations,
  rotations,
  matrices,
  ikBoneIndex,
  ikTargetIndex,
  link,
  limits,
  linkIndex,
  chainState,
  iteration,
  limitAngle,
  axisIndex,
  composeLocalMatrix,
  activeOrder,
  vectorScratch,
  quaternionScratch
}: {
  readonly bones: readonly CcdIkBone[];
  readonly translations: readonly [number, number, number][];
  readonly baseRotations: readonly [number, number, number, number][];
  readonly ikRotations: [number, number, number, number][];
  readonly rotations: MutableQuatTuple[];
  readonly matrices: Float32Array;
  readonly ikBoneIndex: number;
  readonly ikTargetIndex: number;
  readonly link: CcdIkLink;
  readonly limits: LinkLimits;
  readonly linkIndex: number;
  readonly chainState: IkChainState[];
  readonly iteration: number;
  readonly limitAngle: number;
  readonly axisIndex: number;
  readonly composeLocalMatrix: Float32Array;
  readonly activeOrder: readonly number[];
  readonly vectorScratch: [number, number, number][];
  readonly quaternionScratch: MutableQuatTuple[];
}): void {
  const rotateAxis = axisTupleInto(axisIndex, vectorScratch[5]);
  const ikPosition = matrixTranslationInto(matrices, ikBoneIndex, vectorScratch[6]);
  const targetPosition = matrixTranslationInto(matrices, ikTargetIndex, vectorScratch[7]);
  const linkPosition = matrixTranslationInto(matrices, link.boneIndex, vectorScratch[8]);
  const chainIkVector = normalizeVectorInto(
    transformDirectionByInverseMatrixInto(
      subtractVectorsInto(ikPosition, linkPosition, vectorScratch[9]),
      matrices,
      link.boneIndex,
      vectorScratch[9]
    ),
    vectorScratch[9]
  );
  const chainTargetVector = normalizeVectorInto(
    transformDirectionByInverseMatrixInto(
      subtractVectorsInto(targetPosition, linkPosition, vectorScratch[10]),
      matrices,
      link.boneIndex,
      vectorScratch[10]
    ),
    vectorScratch[10]
  );
  const localAxisBasis = link.localAxisBasis;
  const localAxisInverse = localAxisBasis
    ? invertQuaternionInto(localAxisBasis, quaternionScratch[1])
    : undefined;
  if (localAxisInverse) {
    rotateVectorByQuaternionInto(chainIkVector, localAxisInverse, chainIkVector);
    rotateVectorByQuaternionInto(chainTargetVector, localAxisInverse, chainTargetVector);
  }
  const first = (axisIndex + 1) % 3;
  const second = (axisIndex + 2) % 3;
  const baseRotation = baseRotations[link.boneIndex];
  const lower = limits.lower[axisIndex];
  const upper = limits.upper[axisIndex];
  const turn = 2 * Math.PI;
  const midpoint = (lower + upper) * 0.5;
  const state = chainState[linkIndex];
  if (iteration === 0) {
    const localBase = localAxisBasis && localAxisInverse
      ? multiplyQuaternionsInto(
          multiplyQuaternionsInto(localAxisInverse, baseRotation, quaternionScratch[0]),
          localAxisBasis,
          quaternionScratch[0]
        )
      : baseRotation;
    // Keep the MMD initial bend for neutral poses and authored rotations
    // outside the hinge plane. Start a legal, already bent hinge at its pose.
    const twist = 2 * Math.atan2(localBase[axisIndex], localBase[3]);
    const start = twist + turn * Math.round((midpoint - twist) / turn);
    if (Math.abs(start) > 1e-7 && start >= lower - 1e-7 && start <= upper + 1e-7 &&
        localBase[first] ** 2 + localBase[second] ** 2 < 1e-10) {
      state.planeModeAngle = clamp(start, lower, upper);
      state.usesAuthoredHinge = true;
    }
  }
  let newAngle = state.planeModeAngle;
  if (state.usesAuthoredHinge) {
    const sine = chainTargetVector[first] * chainIkVector[second] -
      chainTargetVector[second] * chainIkVector[first];
    const cosine = chainTargetVector[first] * chainIkVector[first] +
      chainTargetVector[second] * chainIkVector[second];
    if (Math.hypot(sine, cosine) < 1e-10) return;
    newAngle += clamp(Math.atan2(sine, cosine), -limitAngle, limitAngle);
    // A full-turn interval has no physical stop at its equivalent endpoints.
    if (upper - lower < turn) newAngle = clamp(newAngle, lower, upper);
  } else {
    const dot = clamp(dotVectors(chainTargetVector, chainIkVector), -1, 1);
    const angle = Math.min(Math.acos(dot), limitAngle);
    const targetVec1 = rotateVectorByQuaternionInto(
      chainTargetVector,
      axisAngleQuaternionInto(rotateAxis, angle, quaternionScratch[0]),
      vectorScratch[3]
    );
    const targetVec2 = rotateVectorByQuaternionInto(
      chainTargetVector,
      axisAngleQuaternionInto(rotateAxis, -angle, quaternionScratch[0]),
      vectorScratch[4]
    );
    newAngle += dotVectors(targetVec1, chainIkVector) > dotVectors(targetVec2, chainIkVector) ? angle : -angle;
    if (iteration === 0 && (newAngle < lower || newAngle > upper)) {
      if ((-newAngle > lower && -newAngle < upper) ||
          Math.abs(midpoint - newAngle) > Math.abs(midpoint + newAngle)) {
        newAngle *= -1;
      }
    }
    newAngle = clamp(newAngle, lower, upper);
  }
  state.planeModeAngle = newAngle;
  const localChainRotation = axisAngleQuaternionInto(rotateAxis, newAngle, quaternionScratch[2]);
  const chainRotation =
    localAxisBasis && localAxisInverse
      ? multiplyQuaternionsInto(
          multiplyQuaternionsInto(localAxisBasis, localChainRotation, quaternionScratch[0]),
          localAxisInverse,
          quaternionScratch[2]
        )
      : localChainRotation;
  multiplyQuaternionsInto(
    chainRotation,
    invertQuaternionInto(baseRotation, quaternionScratch[3]),
    ikRotations[link.boneIndex]
  );
  applyEffectiveRotation(rotations, baseRotations, ikRotations, link.boneIndex);
  composeActiveMatrices(
    bones,
    translations,
    rotations,
    matrices,
    composeLocalMatrix,
    activeOrder
  );
}
