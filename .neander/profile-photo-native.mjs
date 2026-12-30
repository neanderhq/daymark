import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const maximumUploadBytes = 2 * 1024 * 1024;
const regularAddressSpaceKiB = 384 * 1024;
const minimumHeadroomKiB = 64 * 1024;
const memoryFailure = /out.of.memory|insufficient memory|could not allocate|backing store|memory allocation/i;

function availableAddressSpaceKiB() {
  // Node accounts for the current container's memory limit when exposed by
  // the kernel. Leave room for the app to continue serving other requests.
  const available = Math.floor(process.availableMemory() / 1024);
  return available - Math.max(minimumHeadroomKiB, Math.ceil(available / 8));
}

function runDecoder(bytes, command, args, addressSpaceKiB) {
  // macOS has no such limit. It only runs local copies of the app; the released image is Linux.
  const limit = process.platform === "darwin" ? "" : 'ulimit -v "$1" || exit 125; ';
  const result = spawnSync("/bin/sh", [
    "-c", limit + 'shift; exec "$@"',
    "photo-decoder", String(addressSpaceKiB), command, ...args,
  ], {
    input: bytes,
    encoding: "utf8",
    stdio: ["pipe", "ignore", "pipe"],
    maxBuffer: 64 * 1024,
  });
  if (result.status === 0) return true;
  if ((result.error && result.error.code !== "EPIPE") || result.signal || result.status === null ||
      [125, 126, 127].includes(result.status)) {
    throw new Error("Photo decoder unavailable");
  }
  if (memoryFailure.test(result.stderr ?? "")) return null;
  return false;
}

function decode(bytes, command, args) {
  const regularBudget = Math.min(regularAddressSpaceKiB, availableAddressSpaceKiB());
  if (regularBudget > 0) {
    const result = runDecoder(bytes, command, args, regularBudget);
    if (result !== null) return result;

    // Retry a decoder allocation failure once when this runtime has space.
    // Both attempts share the upload handler's validation slot and deadline.
    const retryBudget = availableAddressSpaceKiB();
    if (retryBudget > regularBudget) {
      const retry = runDecoder(bytes, command, args, retryBudget);
      if (retry !== null) return retry;
    }
  }
  throw new Error("Photo decoder memory unavailable");
}

function* chunks(bytes, offset) {
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) throw new RangeError("Incomplete WebP chunk");
    const size = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    const next = end + (size & 1);
    if (next > bytes.length || (size & 1 && bytes[end] !== 0)) throw new RangeError("Incomplete WebP chunk");
    yield { type: bytes.toString("latin1", offset, offset + 4), data: bytes.subarray(offset + 8, end) };
    offset = next;
  }
}

function pictureDimensions({ type, data }) {
  if (type === "VP8 " && data.length >= 10 && !(data[0] & 1) && data.readUIntBE(3, 3) === 0x9d012a) {
    return [data.readUInt16LE(6) & 0x3fff, data.readUInt16LE(8) & 0x3fff];
  }
  if (type === "VP8L" && data.length >= 5 && data[0] === 0x2f && (data[4] >>> 5) === 0) {
    const size = data.readUInt32LE(1);
    return [1 + (size & 0x3fff), 1 + ((size >>> 14) & 0x3fff)];
  }
  return [0, 0];
}

function decodeWebp(bytes) {
  // Resize output without cropping the input. The process budget covers
  // full-resolution scratch used by the lossless and alpha decoders.
  return decode(bytes, "dwebp", ["-quiet", "-pam", "-resize", "1", "1", "-o", "/dev/null", "--", "-"]);
}

function decodeFrame(frame, width, height) {
  const parts = [...chunks(frame, 16)];
  const alpha = parts[0]?.type === "ALPH";
  const picture = parts[alpha ? 1 : 0];
  if (!picture || (alpha && picture.type !== "VP8 ")) return false;
  const [actualWidth, actualHeight] = pictureDimensions(picture);
  if (actualWidth !== width || actualHeight !== height ||
      parts.slice(alpha ? 2 : 1).some(part => ["ALPH", "VP8 ", "VP8L", "VP8X", "ANIM", "ANMF"].includes(part.type))) return false;

  // Decode frames independently to avoid allocating the animation canvas.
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
  return decodeWebp(Buffer.concat([header, frame.subarray(16)]));
}

function completeWebp(bytes) {
  if (bytes.length < 20 || bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.toString("latin1", 8, 12) !== "WEBP" || bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  let canvas;
  let animated = false;
  let animationHeader = false;
  let pictureSize;
  const decodedFrames = new Set();
  for (const { type, data } of chunks(bytes, 12)) {
    switch (type) {
      case "VP8X":
        if (canvas || pictureSize || data.length !== 10) return false;
        canvas = [1 + data.readUIntLE(4, 3), 1 + data.readUIntLE(7, 3)];
        if (canvas[0] * canvas[1] > 0xffffffff) return false;
        animated = Boolean(data[0] & 0x02);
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
        // Repeated frames need only one decode. Geometry is checked for each.
        const key = createHash("sha256").update(data.subarray(6, 12)).update(data.subarray(16)).digest("hex");
        if (!decodedFrames.has(key)) {
          if (!decodeFrame(data, width, height)) return false;
          decodedFrames.add(key);
        }
        break;
      }
      case "VP8 ":
      case "VP8L":
        if (animated || pictureSize) return false;
        pictureSize = pictureDimensions({ type, data });
        break;
    }
  }
  if (animated) return decodedFrames.size > 0;
  if (!pictureSize) return false;
  const [width, height] = pictureSize;
  return width > 0 && height > 0 &&
    (!canvas || (canvas[0] === width && canvas[1] === height)) && decodeWebp(bytes);
}

try {
  const input = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maximumUploadBytes) break;
    input.push(chunk);
  }
  const bytes = Buffer.concat(input);
  const type = process.argv[2];
  const complete = size <= maximumUploadBytes && (type === "image/webp" ? completeWebp(bytes) :
    type === "image/jpeg" && decode(bytes, "djpeg", ["-strict", "-scale", "1/8", "-outfile", "/dev/null"]));
  process.exitCode = complete ? 0 : 1;
} catch (error) {
  process.exitCode = error instanceof RangeError ? 1 : 2;
}
