import sharp from "sharp";

function chunkAt(bytes: Buffer, offset: number) {
  if (offset + 8 > bytes.length) return null;
  const size = bytes.readUInt32LE(offset + 4);
  const end = offset + 8 + size;
  const next = end + (size & 1);
  if (next > bytes.length || (next !== end && bytes[end] !== 0)) return null;
  return { type: bytes.toString("latin1", offset, offset + 4), data: bytes.subarray(offset + 8, end), next };
}

async function decodeWebp(bytes: Buffer, frame?: { width: number; height: number }) {
  const image = sharp(bytes, { failOn: "warning" });
  const { format, width, height } = await image.metadata();
  if (format !== "webp" || !width || !height ||
      (frame && (width !== frame.width || height !== frame.height))) return false;
  // Force a complete decode and let libwebp scale the output during loading.
  await image.resize(1, 1, { fit: "fill", fastShrinkOnLoad: true }).raw().toBuffer();
  return true;
}

async function completeFrame(data: Buffer, canvasWidth: number, canvasHeight: number) {
  if (data.length < 16) return false;
  const x = 2 * data.readUIntLE(0, 3);
  const y = 2 * data.readUIntLE(3, 3);
  const width = 1 + data.readUIntLE(6, 3);
  const height = 1 + data.readUIntLE(9, 3);
  if (x + width > canvasWidth || y + height > canvasHeight) return false;

  const chunks = data.subarray(16);
  const first = chunkAt(chunks, 0);
  if (!first) return false;
  const alpha = first.type === "ALPH";
  const picture = alpha ? chunkAt(chunks, first.next) : first;
  if (!picture || (picture.type !== "VP8 " && (alpha || picture.type !== "VP8L"))) return false;
  for (let offset = picture.next; offset < chunks.length;) {
    const extra = chunkAt(chunks, offset);
    if (!extra || ["ALPH", "VP8 ", "VP8L", "VP8X", "ANIM", "ANMF"].includes(extra.type)) return false;
    offset = extra.next;
  }

  // Decode the encoded rectangle as a standalone WebP. Compositing the
  // animation would make decoder memory depend on the canvas and frame count.
  const header = Buffer.alloc(alpha ? 30 : 12);
  header.write("RIFF", 0);
  header.writeUInt32LE(header.length - 8 + picture.next, 4);
  header.write("WEBP", 8);
  if (alpha) {
    header.write("VP8X", 12);
    header.writeUInt32LE(10, 16);
    header[20] = 0x10;
    header.writeUIntLE(width - 1, 24, 3);
    header.writeUIntLE(height - 1, 27, 3);
  }
  return decodeWebp(Buffer.concat([header, chunks.subarray(0, picture.next)]), { width, height });
}

// The caller has already identified the RIFF and WEBP signatures.
export async function completeWebp(bytes: Buffer) {
  if (bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  const extended = chunkAt(bytes, 12);
  if (!extended) return false;
  if (extended.type !== "VP8X") return decodeWebp(bytes);
  if (extended.data.length !== 10) return false;
  if (!(extended.data[0] & 0x02)) return decodeWebp(bytes);

  const width = 1 + extended.data.readUIntLE(4, 3);
  const height = 1 + extended.data.readUIntLE(7, 3);
  if (width * height > 0xffffffff) return false;
  let animation = false;
  let hasFrame = false;
  for (let offset = extended.next; offset < bytes.length;) {
    const chunk = chunkAt(bytes, offset);
    if (!chunk) return false;
    switch (chunk.type) {
      case "ANIM":
        if (animation || chunk.data.length !== 6) return false;
        animation = true;
        break;
      case "ANMF":
        if (!animation || !await completeFrame(chunk.data, width, height)) return false;
        hasFrame = true;
        break;
      case "ALPH":
      case "VP8 ":
      case "VP8L":
      case "VP8X":
        return false;
    }
    offset = chunk.next;
  }
  return hasFrame;
}
