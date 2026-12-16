import { Readable } from "node:stream";
import { crc32, createInflate } from "node:zlib";

const colorModes = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};
const adam7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];

async function completeImage(image, bitsPerPixel, interlaced) {
  const passes = [];
  for (const [x, y, dx, dy] of interlaced ? adam7 : [[0, 0, 1, 1]]) {
    const columns = Math.ceil((image.width - x) / dx);
    const rows = Math.ceil((image.height - y) / dy);
    if (columns > 0 && rows > 0) {
      passes.push({ stride: 1 + Math.ceil(columns * bitsPerPixel / 8), rows });
    }
  }

  const compressedSize = image.data.reduce((size, chunk) => size + chunk.length, 0);
  const expectedSize = passes.reduce((size, pass) => size + pass.stride * pass.rows, 0);
  // A DEFLATE length/distance pair emits at most 258 bytes using at least two bits.
  if (expectedSize > compressedSize * 1032) return false;

  // Validate the compressed stream and row framing without retaining pixels
  // or allocating a buffer based on the image dimensions.
  const inflater = Readable.from(image.data).pipe(createInflate());
  let passIndex = 0;
  let rowsLeft = passes[0].rows;
  let remaining = 0;
  let inflatedSize = 0;
  try {
    for await (const chunk of inflater) {
      inflatedSize += chunk.length;
      if (inflatedSize > expectedSize) return false;
      let offset = 0;
      while (offset < chunk.length) {
        if (remaining === 0) {
          if (chunk[offset++] > 4) return false;
          remaining = passes[passIndex].stride - 1;
        }
        const count = Math.min(chunk.length - offset, remaining);
        offset += count;
        remaining -= count;
        if (remaining === 0 && --rowsLeft === 0) {
          rowsLeft = passes[++passIndex]?.rows ?? 0;
        }
      }
    }
    return inflatedSize === expectedSize && inflater.bytesWritten === compressedSize;
  } catch (error) {
    if (error.code === "Z_DATA_ERROR" || error.code === "Z_BUF_ERROR") return false;
    throw error;
  }
}

// The caller has already identified the PNG signature.
async function completePng(bytes) {
  const header = bytes.subarray(16, 29);
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return false;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [depth, color, compression, filter, interlace] = header.subarray(8);
  const mode = colorModes[color];
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff ||
      !mode?.depths.includes(depth) || compression !== 0 || filter !== 0 || interlace > 1) return false;

  const primary = { width, height, data: [] };
  const images = [primary];
  let paletteSize = 0;
  let transparency = false;
  let frames = 0;
  let frameCount = 0;
  let sequence = 0;
  let previous = "";

  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const dataEnd = offset + 8 + size;
    if (dataEnd + 4 > bytes.length) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, dataEnd);
    if (!/^[A-Za-z]{4}$/.test(type) ||
        crc32(bytes.subarray(offset + 4, dataEnd)) !== bytes.readUInt32BE(dataEnd)) return false;
    offset = dataEnd + 4;

    const image = images[images.length - 1];
    switch (type) {
      case "IHDR":
        if (previous) return false;
        break;
      case "PLTE":
        if (paletteSize || primary.data.length || color === 0 || color === 4 ||
            !size || size % 3 || size / 3 > (color === 3 ? 2 ** depth : 256)) return false;
        paletteSize = size / 3;
        break;
      case "tRNS":
        if (transparency || primary.data.length) return false;
        if ((color === 0 && size !== 2) || (color === 2 && size !== 6) ||
            (color === 3 && (!size || size > paletteSize)) || color === 4 || color === 6) return false;
        transparency = true;
        break;
      case "acTL":
        if (frames || primary.data.length || size !== 8) return false;
        frames = data.readUInt32BE(0);
        if (!frames) return false;
        break;
      case "fcTL": {
        if (!frames || frameCount >= frames || size !== 26 || data.readUInt32BE(0) !== sequence++) return false;
        const frameWidth = data.readUInt32BE(4);
        const frameHeight = data.readUInt32BE(8);
        const x = data.readUInt32BE(12);
        const y = data.readUInt32BE(16);
        if (!frameWidth || !frameHeight || x + frameWidth > width || y + frameHeight > height ||
            data[24] > 2 || data[25] > 1) return false;
        if (primary.data.length) {
          if (!image.data.length) return false;
          images.push({ width: frameWidth, height: frameHeight, data: [] });
        } else if (frameCount || frameWidth !== width || frameHeight !== height || x || y) {
          return false;
        }
        frameCount++;
        break;
      }
      case "IDAT":
        if (image !== primary || (primary.data.length && previous !== "IDAT") ||
            (color === 3 && !paletteSize)) return false;
        primary.data.push(data);
        break;
      case "fdAT":
        if (image === primary || size < 4 || data.readUInt32BE(0) !== sequence++) return false;
        image.data.push(data.subarray(4));
        break;
      case "IEND":
        if (size || offset !== bytes.length || !primary.data.length || frames !== frameCount) return false;
        for (const frame of images) {
          if (!await completeImage(frame, depth * mode.channels, interlace === 1)) return false;
        }
        return true;
      default:
        if (type[0] === type[0].toUpperCase()) return false;
    }
    previous = type;
  }
  return false;
}

try {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) break;
    chunks.push(chunk);
  }
  process.exitCode = size <= 2 * 1024 * 1024 && await completePng(Buffer.concat(chunks)) ? 0 : 1;
} catch {
  process.exitCode = 2;
}
