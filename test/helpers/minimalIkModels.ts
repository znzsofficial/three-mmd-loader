const encoder = new TextEncoder();

export function createPmdEdgeIkModel(): Uint8Array {
  const { bytes, u8, u16, u32, f32, floats, fixedText } = binaryWriter();
  fixedText("Pmd", 3);
  f32(1);
  fixedText("Edge and IK", 20);
  fixedText("", 256);

  u32(3);
  vertex(0, 0, 0);
  vertex(1, 0, 1);
  vertex(0, 1, 0);
  u32(3);
  u16(0);
  u16(1);
  u16(2);

  u32(1); // One outlined material covering the triangle.
  floats(0.8, 0.8, 0.8, 1, 0, 0, 0, 0, 0.2, 0.2, 0.2);
  u8(255); // No toon texture.
  u8(1); // Enable the material outline.
  u32(3);
  fixedText("", 20);

  u16(3);
  bone("link", 0xffff, 1, 0, 0, 0);
  bone("effector", 0, 0xffff, 6, 1, 0);
  bone("goal", 0xffff, 0xffff, 2, 0, 1);

  u16(1); // One IK chain with a single step toward a 90-degree target.
  u16(2); // Goal.
  u16(1); // Effector.
  u8(1); // Link count.
  u16(1); // Iterations.
  f32(0.1);
  u16(0); // Link.

  u16(0); // Morphs.
  u8(0); // Morph displays.
  u8(0); // Bone display group names.
  u32(0); // Bone displays.
  u8(0); // No English extension.
  fixedText("", 1000); // Empty toon texture table.
  u32(0); // Rigid bodies.
  u32(0); // Joints.
  return Uint8Array.from(bytes);

  function vertex(x: number, y: number, edgeFlag: number) {
    floats(x, y, 0, 0, 0, 1, x, y);
    u16(0);
    u16(0);
    u8(100);
    u8(edgeFlag);
  }

  function bone(name: string, parent: number, tail: number, type: number, x: number, y: number) {
    fixedText(name, 20);
    u16(parent);
    u16(tail);
    u8(type);
    u16(0xffff);
    floats(x, y, 0);
  }
}

export function createPmxIkModel({
  goalAngle,
  stepLimit = 0.1,
  hinge
}: {
  goalAngle?: number;
  stepLimit?: number;
  hinge?: readonly [number, number];
} = {}): Uint8Array {
  const { bytes, u8, u16, u32, f32, floats, fixedText } = binaryWriter();
  fixedText("PMX ", 4);
  f32(2);
  bytes.push(8, 1, 0, 1, 1, 1, 1, 1, 1); // UTF-8, no extra UVs, one-byte indices.
  text("IK control");
  text("");
  text("");
  text("");
  u32(0); // Vertices.
  u32(0); // Indices.
  u32(0); // Textures.
  u32(0); // Materials.

  u32(3);
  bone("link", -1, 0, 0x001a, 0, 0);
  bone("effector", 0, 0, 0x001a, 1, 0);
  const goalX = goalAngle === undefined ? 0 : Math.cos(goalAngle);
  const goalY = goalAngle === undefined ? 1 : Math.sin(goalAngle);
  bone("goal", -1, 1, 0x003e, goalX, goalY);
  u8(1); // Effector.
  u32(1); // Iterations.
  f32(stepLimit);
  u32(1); // Link count.
  u8(0); // Link.
  u8(hinge ? 1 : 0);
  if (hinge) floats(0, 0, hinge[0], 0, 0, hinge[1]);

  u32(0); // Morphs.
  u32(0); // Display frames.
  u32(0); // Rigid bodies.
  u32(0); // Joints.
  return Uint8Array.from(bytes);

  function bone(name: string, parent: number, layer: number, flags: number, x: number, y: number) {
    text(name);
    text("");
    floats(x, y, 0);
    u8(parent);
    u32(layer);
    u16(flags);
    floats(0, 0, 0); // Tail offset.
  }

  function text(value: string) {
    const encoded = encoder.encode(value);
    u32(encoded.length);
    bytes.push(...encoded);
  }
}

export function createEmptyVmd(): Uint8Array {
  const bytes = new Uint8Array(30 + 20 + 6 * 4);
  bytes.set(encoder.encode("Vocaloid Motion Data 0002"));
  return bytes;
}

function binaryWriter() {
  const bytes: number[] = [];
  const scratch = new ArrayBuffer(4);
  const view = new DataView(scratch);
  const buffer = new Uint8Array(scratch);
  const u8 = (value: number) => bytes.push(value & 0xff);
  const u16 = (value: number) => {
    view.setUint16(0, value, true);
    bytes.push(...buffer.subarray(0, 2));
  };
  const u32 = (value: number) => {
    view.setUint32(0, value, true);
    bytes.push(...buffer);
  };
  const f32 = (value: number) => {
    view.setFloat32(0, value, true);
    bytes.push(...buffer);
  };
  const floats = (...values: number[]) => values.forEach(f32);
  const fixedText = (value: string, length: number) => {
    const encoded = encoder.encode(value);
    for (let index = 0; index < length; index += 1) {
      u8(encoded[index] ?? 0);
    }
  };
  return { bytes, u8, u16, u32, f32, floats, fixedText };
}
