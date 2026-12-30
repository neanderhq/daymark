import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { Storage } from '@google-cloud/storage';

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

function png(width, height, scanlines, { depth = 8, indexed = false, alpha = false, interlaced = false, colors = palette } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = indexed ? 3 : alpha ? 4 : 0;
  header[12] = interlaced ? 1 : 0;
  return Buffer.concat([
    pngSignature, chunk('IHDR', header), ...(indexed ? [chunk('PLTE', colors)] : []),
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

function* ppm(size) {
  yield Buffer.from(`P6\n${size} ${size}\n255\n`);
  const row = Buffer.alloc(size * 3);
  for (let x = 0; x < size; x++) row[x * 3] = 120;
  for (let y = 0; y < size; y++) yield row;
}

async function encode(command, args, raster) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const [chunks, , [status]] = await Promise.all([
    Array.fromAsync(child.stdout),
    pipeline(Readable.from(raster), child.stdin),
    once(child, 'close'),
  ]);
  assert.equal(status, 0, command);
  return Buffer.concat(chunks);
}

function assertNeedsMoreDecoderMemory(command, args, bytes) {
  // macOS cannot limit the memory of a program, so there is nothing to run out of.
  if (process.platform === 'darwin') return;
  const result = spawnSync('/bin/sh', [
    '-c', 'ulimit -v 393216 || exit 125; exec "$@"', 'photo-fixture', command, ...args,
  ], { input: bytes, encoding: 'utf8', stdio: ['pipe', 'ignore', 'pipe'] });
  assert.equal(result.signal, null);
  assert.notEqual(result.status, 0, command);
  assert.match(result.stderr, /out.of.memory|insufficient memory|could not allocate|backing store|memory allocation/i);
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
  return webp(webpChunk('VP8X', extended), webpChunk('ANIM', Buffer.alloc(6)),
    ...frames.map(image => webpChunk('ANMF', Buffer.concat([frame, image]))));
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
  await reject(original.subarray(0, 45));
  await reject(png(1, 2, Buffer.from([0, 50])));
  await reject(Buffer.from('<svg/>'));
  await reject(Buffer.alloc(maximumPhotoBytes + 1), 413);
  await reject(original, 401, false);
  await assertStored(original, 'image/png');
  assert.equal(profileWrites.length, 1);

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

  const indexed = png(2, 2, Buffer.from([1, 1, 255, 2, 0, 1]), { indexed: true });
  await accept(indexed, 'image/png');
  await reject(png(2, 2, Buffer.from([1, 1, 255, 2, 1, 1]), { indexed: true }));
  await assertStored(indexed, 'image/png');

  // A 5x1 image visits four nonempty Adam7 passes.
  const interlaced = { indexed: true, interlaced: true, depth: 2 };
  const passes = Buffer.from([0, 0x3f, 0, 0x7f, 0, 0x3f, 0, 0x1f]);
  await accept(png(5, 1, passes, interlaced), 'image/png');
  await reject(png(5, 1, passes.subarray(0, -1), interlaced));

  assert.equal((await POST(request(original, 'other'))).status, 201);
  await assertStored(original, 'image/png', 'other');

  // Adam7 pass 6 needs exactly 16 MiB of unpacked row storage. Pass 7
  // needs compressed blocks and uses Up to read the previous row.
  const adamWidth = 32 * 1024 * 1024;
  const shortPassBytes = 2 * (adamWidth / 8 + 1) + (adamWidth / 4 + 1) + 3 * (adamWidth / 2 + 1);
  const adamRows = Buffer.alloc(shortPassBytes + 2 * (adamWidth + 1));
  adamRows[shortPassBytes + adamWidth] = 1;
  adamRows[shortPassBytes + adamWidth + 1] = 2;
  const adamOptions = { indexed: true, interlaced: true, colors: Buffer.alloc(17 * 3) };
  const wideAdam = png(adamWidth, 4, adamRows, adamOptions);
  await accept(wideAdam, 'image/png');
  await assertStored(original, 'image/png', 'other');

  const jpeg = await encode('cjpeg', [], ppm(32));
  await accept(jpeg, 'image/jpeg');
  const scan = jpeg.indexOf(Buffer.from([0xff, 0xda])) + 2;
  const scanStart = scan + jpeg.readUInt16BE(scan);
  await reject(Buffer.concat([jpeg.subarray(0, scanStart + 1), jpeg.subarray(-2)]));
  await assertStored(jpeg, 'image/jpeg');

  // The full 4:2:0 coefficient planes exceed the normal 384 MiB budget.
  const progressive = await encode('cjpeg', ['-progressive', '-sample', '2x2'], ppm(12000));
  assert.ok(progressive.includes(Buffer.from([0xff, 0xc2])));
  assertNeedsMoreDecoderMemory('djpeg', ['-strict', '-scale', '1/8', '-outfile', '/dev/null'], progressive);
  await accept(progressive, 'image/jpeg');

  const size = 32;
  const rows = Buffer.alloc((size + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) rows[y * (size + 1) + 1 + x] = (x * 73 + y * 29) % 256;
  }
  const losslessArgs = ['-quiet', '-lossless', '-m', '0', '-o', '-', '--', '-'];
  const still = await encode('cwebp', losslessArgs, [png(size, size, rows)]);
  assert.equal(still.toString('ascii', 12, 16), 'VP8L');
  const payload = still.subarray(20, 20 + still.readUInt32LE(16));
  const incomplete = webpChunk('VP8L', payload.subarray(0, Math.floor(payload.length / 2)));
  await accept(still, 'image/webp');
  await reject(webp(incomplete));
  await assertStored(still, 'image/webp');

  const animated = animatedWebp(size, [still.subarray(12), still.subarray(12)]);
  await accept(animated, 'image/webp');
  await reject(animatedWebp(size, [still.subarray(12), incomplete]));
  await assertStored(animated, 'image/webp');

  const large = 10400;
  const losslessStride = 2 * large + 1;
  const pattern = Buffer.alloc(losslessStride);
  // More than 256 distinct colors prevents a packed palette from shrinking
  // the decoder's raster. Repeating the row keeps the upload under 2 MB.
  for (let x = 0; x < large; x++) {
    pattern[2 * x + 1] = x % 256;
    pattern[2 * x + 2] = 128 + Math.floor(x / 256);
  }
  const losslessRows = Buffer.alloc(losslessStride * large, pattern);
  const largeLossless = await encode('cwebp', losslessArgs, [png(large, large, losslessRows, { alpha: true })]);
  assert.equal(largeLossless.toString('ascii', 12, 16), 'VP8L');
  assertNeedsMoreDecoderMemory('dwebp', ['-quiet', '-pam', '-resize', '1', '1', '-o', '/dev/null', '--', '-'], largeLossless);
  await accept(largeLossless, 'image/webp');
  await accept(animatedWebp(large, [largeLossless.subarray(12)], true), 'image/webp');

  const alphaSize = 7200;
  const alphaStride = 2 * alphaSize + 1;
  const alphaRows = Buffer.alloc(alphaStride * alphaSize);
  for (let y = 0; y < alphaSize; y++) alphaRows.fill(128, y * alphaStride + 1, (y + 1) * alphaStride);
  const largeAlpha = await encode('cwebp', ['-quiet', '-m', '0', '-o', '-', '--', '-'],
    [png(alphaSize, alphaSize, alphaRows, { alpha: true })]);
  assert.equal(largeAlpha.toString('ascii', 30, 34), 'ALPH');
  await accept(largeAlpha, 'image/webp');
  await accept(animatedWebp(alphaSize, [largeAlpha.subarray(30)], true), 'image/webp');
});
