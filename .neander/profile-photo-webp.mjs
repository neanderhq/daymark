import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const maximumUploadBytes = 2 * 1024 * 1024;
const maximumFramePixels = 32 * 1024 * 1024;
const maximumLosslessOrAlphaPixels = 48 * 1024 * 1024;

function* chunks(bytes, offset) {
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) throw new Error("Incomplete WebP chunk");
    const size = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    const next = end + (size & 1);
    if (next > bytes.length || (size & 1 && bytes[end] !== 0)) throw new Error("Incomplete WebP chunk");
    yield { type: bytes.toString("latin1", offset, offset + 4), data: bytes.subarray(offset + 8, end) };
    offset = next;
  }
}

function pictureDimensions({ type, data }) {
  if (type === "VP8 " && data.length >= 10 && (data[0] & 1) === 0 && data.readUIntBE(3, 3) === 0x9d012a) {
    return [data.readUInt16LE(6) & 0x3fff, data.readUInt16LE(8) & 0x3fff];
  }
  if (type === "VP8L" && data.length >= 5 && data[0] === 0x2f && (data[4] >>> 5) === 0) {
    const size = data.readUInt32LE(1);
    return [1 + (size & 0x3fff), 1 + ((size >>> 14) & 0x3fff)];
  }
  return [0, 0];
}

function decode(bytes, scaled = false) {
  // The lossy decoder can rescale as it reads macroblocks. Scaling does
  // not bypass the entropy stream as cropping can. Lossless and alpha
  // decoding can still require full-resolution working storage.
  const output = scaled ? ["-resize", "1", "1"] : [];
  const result = spawnSync("dwebp", ["-quiet", "-pam", ...output, "-o", "/dev/null", "--", "-"], {
    input: bytes,
    stdio: ["pipe", "ignore", "ignore"],
  });
  if (result.error || result.signal) throw new Error("WebP decoder unavailable");
  return result.status === 0;
}

function decodeFrame(frame, width, height) {
  const parts = [...chunks(frame, 16)];
  const alpha = parts[0]?.type === "ALPH";
  const picture = parts[alpha ? 1 : 0];
  if (!picture || (alpha && picture.type !== "VP8 ")) return false;
  const [actualWidth, actualHeight] = pictureDimensions(picture);
  if (actualWidth !== width || actualHeight !== height ||
      parts.slice(alpha ? 2 : 1).some(part => ["ALPH", "VP8 ", "VP8L", "VP8X", "ANIM", "ANMF"].includes(part.type))) return false;
  const scaled = width * height > maximumFramePixels;
  if ((alpha || picture.type === "VP8L") && width * height > maximumLosslessOrAlphaPixels) return false;
  // Decode each frame as a standalone picture to avoid a full animation canvas.
  const header = Buffer.alloc(alpha ? 30 : 12);
  header.write("RIFF", 0);
  header.writeUInt32LE(header.length - 8 + frame.length - 16, 4);
  header.write("WEBP", 8);
  if (alpha) {
    header.write("VP8X", 12);
    header.writeUInt32LE(10, 16);
    header[20] = 0x10;
    header.writeUIntLE(width - 1, 24, 3);
    header.writeUIntLE(height - 1, 27, 3);
  }
  return decode(Buffer.concat([header, frame.subarray(16)]), scaled);
}

function completeWebp(bytes) {
  if (bytes.length < 20 || bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  let canvas;
  let animated = false;
  let animationHeader = false;
  const decodedFrames = new Set();
  let pictureSize;
  let pictureType;
  let hasAlpha = false;
  for (const { type, data } of chunks(bytes, 12)) {
    switch (type) {
      case "VP8X":
        if (canvas || pictureSize || data.length !== 10) return false;
        canvas = [1 + data.readUIntLE(4, 3), 1 + data.readUIntLE(7, 3)];
        if (canvas[0] * canvas[1] > 0xffffffff) return false;
        animated = Boolean(data[0] & 0x02);
        hasAlpha ||= Boolean(data[0] & 0x10);
        break;
      case "ANIM":
        if (!animated || animationHeader || data.length !== 6) return false;
        animationHeader = true;
        break;
      case "ANMF": {
        if (!animationHeader || data.length < 16 || (data[15] & 0xfc) !== 0) return false;
        const x = 2 * data.readUIntLE(0, 3);
        const y = 2 * data.readUIntLE(3, 3);
        const width = 1 + data.readUIntLE(6, 3);
        const height = 1 + data.readUIntLE(9, 3);
        if (x + width > canvas[0] || y + height > canvas[1]) return false;
        // Encoded dimensions and payload determine the decoder's input.
        // Position, timing and blend flags are checked per frame above.
        const frameKey = createHash("sha256").update(data.subarray(6, 12)).update(data.subarray(16)).digest("hex");
        if (!decodedFrames.has(frameKey)) {
          // Frames decode serially under the parent process's fixed deadline.
          if (!decodeFrame(data, width, height)) return false;
          decodedFrames.add(frameKey);
        }
        break;
      }
      case "VP8 ":
      case "VP8L":
        if (animated || pictureSize) return false;
        pictureSize = pictureDimensions({ type, data });
        pictureType = type;
        break;
      case "ALPH":
        hasAlpha = true;
        break;
    }
  }
  if (animated) return decodedFrames.size > 0;
  if (!pictureSize) return false;
  const [width, height] = pictureSize;
  const scaled = width * height > maximumFramePixels;
  return width * height > 0 &&
    (!(hasAlpha || pictureType === "VP8L") || width * height <= maximumLosslessOrAlphaPixels) &&
    (!canvas || canvas[0] === width && canvas[1] === height) && decode(bytes, scaled);
}

try {
  const input = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maximumUploadBytes) break;
    input.push(chunk);
  }
  process.exitCode = size <= maximumUploadBytes && completeWebp(Buffer.concat(input)) ? 0 : 1;
} catch (error) {
  process.exitCode = error.message === "Incomplete WebP chunk" ? 1 : 2;
}
