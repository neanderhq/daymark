import { Readable } from "node:stream";
import { crc32, createInflate } from "node:zlib";

type Image = { width: number; height: number; data: Buffer[] };
type Pass = { columns: number; rowBytes: number; rows: number; edges?: Buffer };

const paletteSliceBytes = 1024 * 1024;

const colorModes: Record<number, { channels: number; depths: number[] }> = {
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

function paeth(left: number, above: number, upperLeft: number) {
  const prediction = left + above - upperLeft;
  const toLeft = Math.abs(prediction - left);
  const toAbove = Math.abs(prediction - above);
  const toUpperLeft = Math.abs(prediction - upperLeft);
  if (toLeft <= toAbove && toLeft <= toUpperLeft) return left;
  return toAbove <= toUpperLeft ? above : upperLeft;
}

async function completeImage(image: Image, bitsPerPixel: number, interlaced: boolean, paletteSize: number) {
  const passes: Pass[] = [];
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
  let widestRow = 0;
  if (checkPalette) {
    for (const pass of passes) {
      if (pass.rows === 1) continue;
      widestRow = Math.max(widestRow, pass.rowBytes);
      if (pass.rowBytes > paletteSliceBytes) pass.edges = Buffer.alloc(pass.rows);
    }
  }
  const previousRow = Buffer.alloc(Math.min(widestRow, paletteSliceBytes));
  const checked = await completeScanlines(image.data, passes, expectedSize, compressedSize,
    bitsPerPixel, checkPalette ? paletteSize : 0, previousRow);
  if (checked !== null) return checked;

  // Wide rows that depend on the row above need vertical slices. Replay the
  // stream with one slice of the previous row and one boundary byte per row.
  for (let start = 0; start < widestRow; start += paletteSliceBytes) {
    if (!await completeScanlines(image.data, passes, expectedSize, compressedSize,
      bitsPerPixel, checkPalette ? paletteSize : 0, previousRow, start)) return false;
  }
  return true;
}

async function completeScanlines(data: Buffer[], passes: Pass[], expectedSize: number, compressedSize: number,
  bitsPerPixel: number, paletteSize: number, previousRow: Buffer, sliceStart?: number) {
  const inflater = Readable.from(data).pipe(createInflate());
  const start = sliceStart ?? 0;
  let passIndex = 0;
  let row = 0;
  let column = 0;
  let filter = -1;
  let left = 0;
  let upperLeft = 0;
  let aboveEdge = 0;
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
        const streamingRow = pass.rows === 1 || (sliceStart === undefined && pass.edges !== undefined);
        const sliceEnd = streamingRow ? pass.rowBytes : Math.min(start + paletteSliceBytes, pass.rowBytes);
        if (filter === -1) {
          filter = chunk[offset++];
          if (filter > 4) return false;
          if (streamingRow && row > 0 && filter > 1) return null;
          left = start ? pass.edges?.[row] ?? 0 : 0;
          upperLeft = aboveEdge;
          aboveEdge = left;
        }
        const end = Math.min(chunk.length, offset + pass.rowBytes - column);
        if (paletteSize && (pass.rows > 1 || start === 0)) {
          const firstColumn = Math.max(column, start);
          const lastColumn = Math.min(column + end - offset, sliceEnd);
          for (let x = firstColumn; x < lastColumn; x++) {
            const above = !streamingRow && row > 0 ? previousRow[x - start] : 0;
            let decoded = chunk[offset + x - column];
            switch (filter) {
              case 1: decoded += left; break;
              case 2: decoded += above; break;
              case 3: decoded += (left + above) >> 1; break;
              case 4: decoded += paeth(left, above, upperLeft); break;
            }
            decoded &= 255;
            if (!streamingRow && row + 1 < pass.rows) previousRow[x - start] = decoded;
            left = decoded;
            upperLeft = above;
            const pixels = Math.min(indicesPerByte, pass.columns - x * indicesPerByte);
            for (let pixel = 0; pixel < pixels; pixel++) {
              const index = (decoded >> (8 - (pixel + 1) * bitsPerPixel)) & indexMask;
              if (index >= paletteSize) return false;
            }
          }
        }
        column += end - offset;
        offset = end;
        if (column === pass.rowBytes) {
          if (!streamingRow && pass.edges && sliceEnd > start) pass.edges[row] = left;
          column = 0;
          filter = -1;
          if (++row === pass.rows) {
            passIndex++;
            row = 0;
            aboveEdge = 0;
          }
        }
      }
    }
    return inflatedSize === expectedSize && inflater.bytesWritten === compressedSize;
  } catch {
    return false;
  }
}

// The caller has already identified the PNG signature.
export async function completePng(bytes: Buffer) {
  const header = bytes.subarray(16, 29);
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return false;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [depth, color, compression, filter, interlace] = header.subarray(8);
  const mode = colorModes[color];
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff ||
      !mode?.depths.includes(depth) || compression !== 0 || filter !== 0 || interlace > 1) return false;

  const primary: Image = { width, height, data: [] };
  const images = [primary];
  let paletteSize = 0;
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
