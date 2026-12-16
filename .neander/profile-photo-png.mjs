import { mkdtemp, open, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { crc32, createInflate } from "node:zlib";

const memoryRowBytes = 1024 * 1024;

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

function paeth(left, above, upperLeft) {
  const prediction = left + above - upperLeft;
  const toLeft = Math.abs(prediction - left);
  const toAbove = Math.abs(prediction - above);
  const toUpperLeft = Math.abs(prediction - upperLeft);
  if (toLeft <= toAbove && toLeft <= toUpperLeft) return left;
  return toAbove <= toUpperLeft ? above : upperLeft;
}

async function completeImage(image, bitsPerPixel, interlaced, paletteSize) {
  const passes = [];
  for (const [x, y, dx, dy] of interlaced ? adam7 : [[0, 0, 1, 1]]) {
    const columns = Math.ceil((image.width - x) / dx);
    const rows = Math.ceil((image.height - y) / dy);
    if (columns > 0 && rows > 0) passes.push({ columns, rowBytes: Math.ceil(columns * bitsPerPixel / 8), rows });
  }

  const compressedSize = image.data.reduce((size, chunk) => size + chunk.length, 0);
  const expectedSize = passes.reduce((size, pass) => size + (1 + pass.rowBytes) * pass.rows, 0);
  // A DEFLATE length/distance pair emits at most 258 bytes using at least two bits.
  if (expectedSize > compressedSize * 1032) return false;

  const checkPalette = paletteSize > 0 && paletteSize < 2 ** bitsPerPixel;
  const widestRow = checkPalette ? Math.max(0, ...passes.filter(pass => pass.rows > 1).map(pass => pass.rowBytes)) : 0;
  const rowFile = widestRow > memoryRowBytes ? await openRowFile() : undefined;
  try {
    return await completeScanlines(image.data, passes, expectedSize, compressedSize,
      bitsPerPixel, checkPalette ? paletteSize : 0, Buffer.alloc(Math.min(widestRow, memoryRowBytes)), rowFile);
  } finally {
    await rowFile?.close();
  }
}

async function openRowFile() {
  const directory = await mkdtemp(join(tmpdir(), "daymark-png-"));
  const path = join(directory, "row");
  try {
    const file = await open(path, "wx+", 0o600);
    try {
      // The OS reclaims an unlinked row even if the validator is terminated.
      await unlink(path);
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function transferRow(file, method, buffer, length, column) {
  let offset = 0;
  while (offset < length) {
    if (method === "read") {
      const { bytesRead } = await file.read(buffer, offset, length - offset, column + offset);
      if (!bytesRead) throw new Error("Incomplete temporary PNG row");
      offset += bytesRead;
    } else {
      const { bytesWritten } = await file.write(buffer, offset, length - offset, column + offset);
      if (!bytesWritten) throw new Error("Could not write temporary PNG row");
      offset += bytesWritten;
    }
  }
}

async function completeScanlines(data, passes, expectedSize, compressedSize, bitsPerPixel, paletteSize, previousRow, rowFile) {
  const inflater = Readable.from(data).pipe(createInflate());
  const diskRow = rowFile && Buffer.alloc(inflater.readableHighWaterMark * 2);
  let passIndex = 0;
  let row = 0;
  let column = 0;
  let filter = -1;
  let left = 0;
  let upperLeft = 0;
  let inflatedSize = 0;
  const indicesPerByte = 8 / bitsPerPixel;
  const indexMask = (1 << bitsPerPixel) - 1;
  try {
    for await (const chunk of inflater) {
      inflatedSize += chunk.length;
      if (inflatedSize > expectedSize) return false;
      let offset = 0;
      while (offset < chunk.length) {
        const pass = passes[passIndex];
        if (filter === -1) {
          filter = chunk[offset++];
          if (filter > 4) return false;
          left = 0;
          upperLeft = 0;
        }
        const onDisk = diskRow && pass.rowBytes > previousRow.length && pass.rows > 1;
        const count = Math.min(chunk.length - offset, pass.rowBytes - column, onDisk ? diskRow.length : Infinity);
        const end = offset + count;
        if (paletteSize && count) {
          const rowBuffer = onDisk ? diskRow : previousRow;
          const start = onDisk ? 0 : column;
          if (onDisk && row > 0 && filter > 1) await transferRow(rowFile, "read", rowBuffer, count, column);
          for (let i = 0; i < count; i++) {
            const above = row > 0 && filter > 1 ? rowBuffer[start + i] : 0;
            const x = column + i;
            let decoded = chunk[offset + i];
            switch (filter) {
              case 1: decoded += left; break;
              case 2: decoded += above; break;
              case 3: decoded += (left + above) >> 1; break;
              case 4: decoded += paeth(left, above, upperLeft); break;
            }
            decoded &= 255;
            if (row + 1 < pass.rows) rowBuffer[start + i] = decoded;
            left = decoded;
            upperLeft = above;
            const pixels = Math.min(indicesPerByte, pass.columns - x * indicesPerByte);
            for (let pixel = 0; pixel < pixels; pixel++) {
              const index = (decoded >> (8 - (pixel + 1) * bitsPerPixel)) & indexMask;
              if (index >= paletteSize) return false;
            }
          }
          if (onDisk && row + 1 < pass.rows) await transferRow(rowFile, "write", rowBuffer, count, column);
        }
        column += count;
        offset = end;
        if (column === pass.rowBytes) {
          column = 0;
          filter = -1;
          if (++row === pass.rows) {
            passIndex++;
            row = 0;
          }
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
          if (!await completeImage(frame, depth * mode.channels, interlace === 1, color === 3 ? paletteSize : 0)) return false;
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
