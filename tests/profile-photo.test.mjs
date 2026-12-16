import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { Storage } from '@google-cloud/storage';
import sharp from 'sharp';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(type, data = Buffer.alloc(0)) {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(type, 4, 'ascii');
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

const palette = Buffer.from([0, 0, 0, 255, 255, 255]);

function png(width, height, scanlines, { depth = 8, indexed = false, interlaced = false } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = indexed ? 3 : 0;
  header[12] = interlaced ? 1 : 0;
  return Buffer.concat([
    pngSignature, chunk('IHDR', header), ...(indexed ? [chunk('PLTE', palette)] : []),
    chunk('IDAT', deflateSync(scanlines)), chunk('IEND'),
  ]);
}

function animation(secondFrameRows, includeDefault, indexed = false) {
  const control = Buffer.alloc(8);
  control.writeUInt32BE(2);
  const frame = (sequence) => {
    const data = Buffer.alloc(26);
    data.writeUInt32BE(sequence);
    data.writeUInt32BE(1, 4);
    data.writeUInt32BE(2, 8);
    data.writeUInt16BE(1, 20);
    data.writeUInt16BE(10, 22);
    return chunk('fcTL', data);
  };
  const frameData = (sequence, rows) => {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(sequence);
    return chunk('fdAT', Buffer.concat([prefix, deflateSync(rows)]));
  };
  const firstFrameRows = Buffer.from(indexed ? [0, 1, 2, 0] : [0, 80, 0, 160]);
  const primary = png(1, 2, firstFrameRows, { indexed });
  return Buffer.concat([
    primary.subarray(0, 33), chunk('acTL', control),
    ...(includeDefault ? [frame(0)] : []),
    primary.subarray(33, -12),
    ...(includeDefault ? [] : [frame(0), frameData(1, firstFrameRows)]),
    frame(includeDefault ? 1 : 2), frameData(includeDefault ? 2 : 3, secondFrameRows), chunk('IEND'),
  ]);
}

function largeJpeg() {
  const dimension = 16_384;
  const segment = (marker, data) => {
    const header = Buffer.from([0xff, marker, 0, 0]);
    header.writeUInt16BE(data.length + 2, 2);
    return Buffer.concat([header, data]);
  };
  const frame = Buffer.from([8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
  frame.writeUInt16BE(dimension, 1);
  frame.writeUInt16BE(dimension, 3);
  const table = (id) => Buffer.from([id, 1, ...Array(15).fill(0), 0]);
  // One 0 bit for DC and one 0 bit for end-of-block per 8x8 block.
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])),
    segment(0xc0, frame),
    segment(0xc4, Buffer.concat([table(0), table(0x10)])),
    segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    Buffer.alloc((dimension / 8) ** 2 / 4),
    Buffer.from([0xff, 0xd9]),
  ]);
}

function webpChunk(type, data) {
  const result = Buffer.alloc(8 + data.length + (data.length % 2));
  result.write(type, 'ascii');
  result.writeUInt32LE(data.length, 4);
  data.copy(result, 8);
  return result;
}

function webp(...chunks) {
  return webpChunk('RIFF', Buffer.concat([Buffer.from('WEBP'), ...chunks]));
}

function animatedWebp(size, frames, alpha = false) {
  const extended = Buffer.alloc(10);
  extended[0] = alpha ? 0x12 : 0x02;
  extended.writeUIntLE(size - 1, 4, 3);
  extended.writeUIntLE(size - 1, 7, 3);
  const frame = Buffer.alloc(16);
  frame.writeUIntLE(size - 1, 6, 3);
  frame.writeUIntLE(size - 1, 9, 3);
  frame.writeUIntLE(100, 12, 3);
  return webp(
    webpChunk('VP8X', extended), webpChunk('ANIM', Buffer.alloc(6)),
    ...frames.map((image) => webpChunk('ANMF', Buffer.concat([frame, image]))),
  );
}

test('profile photo validation preserves the saved image and profile on rejected uploads', async (t) => {
  const routeUrl = new URL('../app/api/profile/photo/route.ts', import.meta.url);
  const serverUrl = new URL('../server/', import.meta.url);
  const moduleUrl = (source) => 'data:text/javascript,' + encodeURIComponent(source);
  const auth = moduleUrl(`
    export const getAuth = () => ({ api: { getSession: ({ headers }) => {
      const account = headers.get('cookie');
      if (account === 'session=host') return { user: { id: 'fixture-host' } };
      if (account === 'session=other') return { user: { id: 'fixture-other' } };
      return null;
    } } });
  `);
  const database = moduleUrl(`
    export const writes = [];
    export const getDb = () => ({ update: () => ({ set: (fields) => ({
      where: async () => { writes.push(fields); },
    }) }) });
  `);
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === routeUrl.href && specifier.includes('/server/')) {
        const name = specifier.split('/').at(-1);
        const fixture = { auth, db: database }[name];
        return nextResolve(fixture ?? new URL(name + '.ts', serverUrl).href, context);
      }
      if (context.parentURL?.startsWith(serverUrl.href) && /^\.\/[^.]+$/.test(specifier)) {
        return nextResolve(specifier + '.ts', context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hook.deregister());

  const bucket = process.env.NEANDER_STORAGE_BUCKET;
  process.env.NEANDER_STORAGE_BUCKET = 'daymark-fixture';
  t.after(() => {
    if (bucket === undefined) delete process.env.NEANDER_STORAGE_BUCKET;
    else process.env.NEANDER_STORAGE_BUCKET = bucket;
  });
  const storageWrites = [];
  const photos = new Map();
  t.mock.method(Storage.prototype, 'bucket', () => ({
    file: (key) => ({
      save: async (bytes) => {
        storageWrites.push(bytes);
        photos.set(key, bytes);
      },
      download: async () => [photos.get(key)],
    }),
  }));

  const { writes: profileWrites } = await import(database);
  const { GET, POST } = await import(routeUrl.href);
  const { maximumPhotoBytes } = await import('../server/profile-photo.ts');
  const request = (body, account = 'host') => new Request('http://localhost/api/profile/photo', {
    method: body ? 'POST' : 'GET', body, headers: account ? { cookie: 'session=' + account } : {},
  });
  async function assertStored(bytes, mime, account = 'host') {
    const response = await GET(request(undefined, account));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  async function accept(bytes, mime) {
    assert.ok(bytes.length <= maximumPhotoBytes);
    const count = storageWrites.length;
    const response = await POST(request(bytes));
    assert.equal(response.status, 201);
    const { url } = await response.json();
    assert.equal(storageWrites.length, count + 1);
    assert.equal(profileWrites.length, count + 1);
    assert.equal(profileWrites.at(-1).image, url);
    await assertStored(bytes, mime);
  }
  async function reject(bytes, status = 400, account = 'host') {
    const count = storageWrites.length;
    assert.equal((await POST(request(bytes, account))).status, status);
    assert.equal(storageWrites.length, count);
    assert.equal(profileWrites.length, count);
  }

  const original = png(1, 2, Buffer.from([0, 90, 0, 120]));
  await accept(original, 'image/png');
  await reject(pngSignature);
  await reject(png(1, 2, Buffer.from([0, 50])));
  await reject(Buffer.from('<svg/>'));
  await reject(Buffer.alloc(maximumPhotoBytes + 1), 413);
  await reject(original, 401, false);
  await assertStored(original, 'image/png');

  for (const includeDefault of [true, false]) {
    const complete = animation(Buffer.from([0, 40, 0, 120]), includeDefault);
    await accept(complete, 'image/png');
    await reject(animation(Buffer.from([0, 40]), includeDefault));
    await assertStored(complete, 'image/png');

    const indexed = animation(Buffer.from([0, 1, 2, 0]), includeDefault, true);
    await accept(indexed, 'image/png');
    await reject(animation(Buffer.from([0, 1, 2, 1]), includeDefault, true));
    await assertStored(indexed, 'image/png');
  }

  const indexedRows = Buffer.from([0, 1, 1, 1, 1, 1, 0, 0, 2, 0, 0, 0, 3, 1, 0, 0, 4, 0, 0, 0]);
  const indexed = png(3, 5, indexedRows, { indexed: true });
  await accept(indexed, 'image/png');
  indexedRows[17] = 1;
  await reject(png(3, 5, indexedRows, { indexed: true }));
  await assertStored(indexed, 'image/png');

  // Four nonempty Adam7 passes. Padding bits beyond the last index are ignored.
  const packed = Buffer.from([0, 0x3f, 0, 0x7f, 0, 0x3f, 0, 0x1f]);
  const adam7 = { indexed: true, interlaced: true, depth: 2 };
  const interlaced = png(5, 1, packed, adam7);
  await accept(interlaced, 'image/png');
  packed[7] = 0x2f;
  await reject(png(5, 1, packed, adam7));
  await assertStored(interlaced, 'image/png');

  const wideWidth = 8 * 1024 * 1024 + 17;
  const wideRows = Buffer.alloc(2 * (wideWidth + 1));
  wideRows[0] = wideRows[1] = 1; // Sub, with index 1 throughout the first row.
  wideRows[wideWidth + 1] = 4; // Paeth depends on the prior row across inflater chunks.
  wideRows[wideWidth + 2] = 255;
  const boundary = wideWidth + 2 + wideWidth - 1;
  wideRows[boundary] = 1;
  const wide = png(wideWidth, 2, wideRows, { indexed: true });
  wideRows[boundary] = 2;
  const invalidWide = png(wideWidth, 2, wideRows, { indexed: true });
  assert.ok(wide.length <= maximumPhotoBytes);
  const writeCount = storageWrites.length;
  const responses = await Promise.all([POST(request(wide)), POST(request(original, 'other'))]);
  assert.deepEqual(responses.map(response => response.status), [201, 201]);
  assert.equal(storageWrites.length, writeCount + 2);
  assert.equal(profileWrites.length, writeCount + 2);
  await assertStored(original, 'image/png', 'other');
  await reject(invalidWide);
  await assertStored(wide, 'image/png');

  const large = png(4097, 4096, Buffer.alloc((4097 + 1) * 4096));
  await accept(large, 'image/png');

  const pixels = sharp({ create: { width: 9, height: 9, channels: 3, background: 'red' } });
  await accept(await pixels.clone().png({ progressive: true }).toBuffer(), 'image/png');
  const jpeg = await pixels.clone().jpeg().toBuffer();
  await accept(jpeg, 'image/jpeg');
  await reject(jpeg.subarray(0, 16));
  const scan = jpeg.indexOf(Buffer.from([0xff, 0xda])) + 2;
  const scanStart = scan + jpeg.readUInt16BE(scan);
  const incompleteJpeg = Buffer.concat([jpeg.subarray(0, scanStart + 1), jpeg.subarray(-2)]);
  assert.equal((await sharp(incompleteJpeg).metadata()).format, 'jpeg');
  await reject(incompleteJpeg);
  await assertStored(jpeg, 'image/jpeg');

  const progressive = await sharp({
    create: { width: 6000, height: 6000, channels: 3, background: 'white' },
  }).toColourspace('b-w').jpeg({ progressive: true }).toBuffer();
  const progressiveMetadata = await sharp(progressive).metadata();
  assert.equal(progressiveMetadata.isProgressive, true);
  assert.ok(progressiveMetadata.width * progressiveMetadata.height > 32 * 1024 * 1024);
  await accept(progressive, 'image/jpeg');

  const hugeJpeg = largeJpeg();
  const { width, height } = await sharp(hugeJpeg, { limitInputPixels: 65_535 ** 2 }).metadata();
  assert.ok(width * height > 268_402_689);
  await accept(hugeJpeg, 'image/jpeg');
  await reject(Buffer.concat([hugeJpeg.subarray(0, -1024), hugeJpeg.subarray(-2)]));
  await assertStored(hugeJpeg, 'image/jpeg');

  const size = 32;
  const raw = { width: size, height: size, channels: 3 };
  const rgb = Buffer.from(Array.from({ length: size ** 2 * 3 }, (_, i) => (i * 73 + (i >> 3)) % 256));
  const staticWebp = await sharp(rgb, { raw }).webp({ lossless: true }).toBuffer();
  assert.equal(staticWebp.toString('ascii', 12, 16), 'VP8L');
  const lossless = staticWebp.subarray(20, 20 + staticWebp.readUInt32LE(16));
  const incompleteFrame = webpChunk('VP8L', lossless.subarray(0, Math.floor(lossless.length / 2)));
  const incompleteWebp = webp(incompleteFrame);
  assert.equal((await sharp(incompleteWebp).metadata()).format, 'webp');
  await accept(staticWebp, 'image/webp');
  await reject(staticWebp.subarray(0, 16));
  await reject(incompleteWebp);
  await assertStored(staticWebp, 'image/webp');

  const completeFrame = staticWebp.subarray(12);
  const completeAnimation = animatedWebp(size, [completeFrame, completeFrame]);
  const incompleteAnimation = animatedWebp(size, [completeFrame, incompleteFrame]);
  assert.equal((await sharp(incompleteAnimation, { animated: true }).metadata()).pages, 2);
  await accept(completeAnimation, 'image/webp');
  await reject(incompleteAnimation);
  await assertStored(completeAnimation, 'image/webp');

  const translucent = await sharp({
    create: { width: size, height: size, channels: 4, background: '#ff000080' },
  }).webp().toBuffer();
  assert.equal(translucent.toString('ascii', 30, 34), 'ALPH');
  const alphaFrame = translucent.subarray(30);
  await accept(animatedWebp(size, [alphaFrame, alphaFrame], true), 'image/webp');

  const frameSize = 2048;
  const frameCount = 64;
  const largeWebp = await sharp({
    create: { width: frameSize, height: frameSize, channels: 3, background: 'red' },
  }).webp().toBuffer();
  assert.ok(frameSize ** 2 * frameCount > 268_402_689);
  const largeAnimation = animatedWebp(frameSize, Array(frameCount).fill(largeWebp.subarray(12)));
  await accept(largeAnimation, 'image/webp');
});
