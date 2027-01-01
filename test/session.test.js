import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { scanZstdFrames, remapSession, localSessionFile, remoteSessionFile } from '../lib/session.js';

function frame(text) {
  return zlib.zstdCompressSync(Buffer.from(`${text}\n`, 'utf8'), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
}

function makeSession() {
  const header = { type: 'session', version: 4, id: 'session-test', createdAt: 1, cwd: 'C:\\old', isSeeded: false };
  const event = { type: 'user/message', seq: 0, data: { role: 'user' } };
  const second = frame(JSON.stringify(event));
  return { buffer: Buffer.concat([frame(JSON.stringify(header)), second]), second };
}

test('remapSession rewrites only the header frame and preserves later frames', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-session-'));
  try {
    const { buffer, second } = makeSession();
    const source = path.join(dir, 'source.zstd');
    const target = path.join(dir, 'target.zstd');
    fs.writeFileSync(source, buffer);
    const result = remapSession(source, target, 'D:\\new', { expectedId: 'session-test' });
    assert.equal(result.oldCwd, 'C:\\old');
    assert.equal(result.newCwd, 'D:\\new');
    assert.equal(result.frames, 2);
    assert.equal(result.id, 'session-test');
    const out = fs.readFileSync(target);
    const frames = scanZstdFrames(out);
    assert.equal(frames.length, 2);
    const header = JSON.parse(zlib.zstdDecompressSync(out.subarray(frames[0].start, frames[0].end)).toString('utf8').trim());
    assert.equal(header.cwd, 'D:\\new');
    assert.equal(header.id, 'session-test');
    assert.deepEqual(out.subarray(frames[1].start, frames[1].end), second);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('remapSession rejects an unexpected session id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-session-'));
  try {
    const { buffer } = makeSession();
    const source = path.join(dir, 'source.zstd');
    fs.writeFileSync(source, buffer);
    assert.throws(() => remapSession(source, source, 'D:\\new', { expectedId: 'session-other' }), /session id mismatch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('remapSession can assign a new id for a copied session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-session-'));
  try {
    const { buffer } = makeSession();
    const source = path.join(dir, 'source.zstd');
    const target = path.join(dir, 'target.zstd');
    fs.writeFileSync(source, buffer);
    const result = remapSession(source, target, 'D:\\new', { expectedId: 'session-test', newId: 'session-copy' });
    assert.equal(result.id, 'session-copy');
    const out = fs.readFileSync(target);
    const frames = scanZstdFrames(out);
    const header = JSON.parse(zlib.zstdDecompressSync(out.subarray(frames[0].start, frames[0].end)).toString('utf8').trim());
    assert.equal(header.id, 'session-copy');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scanZstdFrames rejects malformed data', () => {
  assert.throws(() => scanZstdFrames(Buffer.from('not zstd')), /invalid zstd frame/);
});

test('session path helpers use the configured roots', () => {
  const cfg = {
    serverSessionRoot: '/srv/state/sessions',
    serverSessionProjectDir: '--project--',
    sessionId: 'session-test',
  };
  assert.equal(remoteSessionFile(cfg), '/srv/state/sessions/--project--/session-test/session.v4.jsonl.zstd');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-home-'));
  const previous = process.env.DSH_HOME;
  try {
    const sessionDir = path.join(home, 'sessions', '--project--', 'session-test');
    fs.mkdirSync(sessionDir, { recursive: true });
    const file = path.join(sessionDir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(file, 'x');
    process.env.DSH_HOME = home;
    assert.equal(localSessionFile(cfg), file);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
