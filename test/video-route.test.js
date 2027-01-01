import test from 'node:test';
import assert from 'node:assert/strict';
import { serveVideo, parseRange, applyVideoRoute, videoMimeType } from '../lib/video-route.js';

function makeFs(bytes, options = {}) {
  return {
    async resolve(path) { return { displayPath: path }; },
    async stat() {
      if (options.missing) return undefined;
      return { type: 'file', size: bytes.length, version: 'v1' };
    },
    async readByteRange(target, { offset, length }) {
      return bytes.subarray(offset, offset + length);
    },
  };
}

function request(path, headers = {}, method = 'GET') {
  const url = `http://localhost/api/video?path=${encodeURIComponent(path)}`;
  return new Request(url, { method, headers });
}

test('video mime types cover browser-playable formats', () => {
  assert.equal(videoMimeType('C:\\review\\clip.MP4'), 'video/mp4');
  assert.equal(videoMimeType('/srv/clip.webm'), 'video/webm');
  assert.equal(videoMimeType('/srv/clip.mkv'), undefined);
});

test('range parser handles closed, open and suffix ranges', () => {
  assert.deepEqual(parseRange('bytes=0-3', 10), { start: 0, end: 3 });
  assert.deepEqual(parseRange('bytes=5-', 10), { start: 5, end: 9 });
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.equal(parseRange('bytes=10-', 10).unsatisfiable, true);
  assert.equal(parseRange('bytes=5-2', 10).invalid, true);
  assert.equal(parseRange('bytes=-', 10).invalid, true);
});

test('serveVideo returns full content and supports byte ranges', async () => {
  const bytes = new TextEncoder().encode('0123456789');
  const fs = makeFs(bytes);
  const full = await serveVideo(request('C:\\videos\\clip.mp4'), fs);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('content-length'), '10');
  assert.equal(await full.text(), '0123456789');

  const partial = await serveVideo(request('C:\\videos\\clip.mp4', { Range: 'bytes=2-5' }), fs);
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(partial.headers.get('content-length'), '4');
  assert.equal(await partial.text(), '2345');
});

test('serveVideo handles HEAD, invalid ranges, unsupported types and missing files', async () => {
  const bytes = new TextEncoder().encode('0123456789');
  const fs = makeFs(bytes);
  const head = await serveVideo(request('C:\\videos\\clip.mp4', { Range: 'bytes=2-5' }, 'HEAD'), fs);
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-length'), '4');
  assert.equal(await head.text(), '');

  const bad = await serveVideo(request('C:\\videos\\clip.mp4', { Range: 'bytes=20-30' }), fs);
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('content-range'), 'bytes */10');

  const unsupported = await serveVideo(request('C:\\videos\\clip.txt'), fs);
  assert.equal(unsupported.status, 415);

  const missing = await serveVideo(request('C:\\videos\\clip.mp4'), makeFs(bytes, { missing: true }));
  assert.equal(missing.status, 404);

  const relative = await serveVideo(request('clip.mp4'), fs);
  assert.equal(relative.status, 400);
});

test('applyVideoRoute registers the authenticated route', () => {
  const registered = [];
  const ctx = {
    get(name) {
      if (name === 'connection') return { fetch: { register(route) { registered.push(route); return () => {}; } } };
      if (name === 'fs') return makeFs(new Uint8Array());
      return undefined;
    },
    effect(fn) { return fn(); },
  };
  applyVideoRoute(ctx);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].path, '/api/video');
  assert.deepEqual(registered[0].methods, ['GET', 'HEAD']);
});
