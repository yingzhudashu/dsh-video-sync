import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  scanZstdFrames,
  remapSession,
  readSessionEvents,
  lastCompletedTurnSeq,
  stripTrailingEndSeed,
  localSessionFile,
  remoteSessionFile,
  pathMappingsFor,
  compilePathMappings,
  mapPathString,
} from '../lib/session.js';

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

test('a live snapshot drops only the incomplete trailing zstd frame', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-session-'));
  try {
    const { buffer } = makeSession();
    const partial = frame(JSON.stringify({ type: 'assistant/message', seq: 1, data: { text: 'still writing' } })).subarray(0, 12);
    const torn = Buffer.concat([buffer, partial]);
    assert.throws(() => scanZstdFrames(torn), /truncated|invalid/);
    const scanned = scanZstdFrames(torn, { allowTruncatedTail: true, withTailInfo: true });
    assert.equal(scanned.frames.length, 2);
    assert.equal(scanned.droppedTailBytes, partial.length);

    const source = path.join(dir, 'source.zstd');
    const target = path.join(dir, 'target.zstd');
    fs.writeFileSync(source, torn);
    const result = remapSession(source, target, 'D:\\new', {
      expectedId: 'session-test',
      allowTruncatedTail: true,
    });
    assert.equal(result.frames, 2);
    assert.equal(result.droppedTailBytes, partial.length);
    assert.equal(scanZstdFrames(fs.readFileSync(target)).length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a live snapshot trims to the last completed turn boundary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-session-'));
  try {
    const header = { type: 'session', version: 4, id: 'session-test', createdAt: 1, cwd: 'C:\\old', isSeeded: false };
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
      { type: 'step/end', seq: 2, time: 3, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', seq: 4, time: 5, data: { turn: 2 } },
      { type: 'step/start', seq: 5, time: 6, data: { turn: 2, step: 1 } },
      { type: 'assistant/message', seq: 6, time: 7, data: { turn: 2, step: 1, message: { role: 'assistant', content: [] } } },
    ];
    const buffer = Buffer.concat([frame(JSON.stringify(header)), ...events.map((event) => frame(JSON.stringify(event)))]);
    const source = path.join(dir, 'source.zstd');
    const target = path.join(dir, 'target.zstd');
    fs.writeFileSync(source, buffer);
    assert.equal(lastCompletedTurnSeq(buffer), 3);

    const result = remapSession(source, target, 'D:\\new', {
      expectedId: 'session-test',
      maxSeq: 3,
    });
    assert.equal(result.droppedEvents, 3);
    const parsed = readSessionEvents(fs.readFileSync(target));
    assert.deepEqual(parsed.events.map((event) => event.seq), [0, 1, 2, 3]);
    assert.equal(parsed.events.at(-1).type, 'turn/end');

    const headerOnly = remapSession(source, target, 'D:\\new', {
      expectedId: 'session-test',
      maxSeq: -1,
    });
    assert.equal(headerOnly.droppedEvents, 7);
    assert.deepEqual(readSessionEvents(fs.readFileSync(target)).events, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('trailing server seed markers are ignored when comparing snapshots', () => {
  const events = [
    { type: 'turn/end', seq: 0 },
    { type: 'session/end-seed', seq: 1 },
    { type: 'session/end-seed', seq: 2 },
  ];
  assert.deepEqual(stripTrailingEndSeed(events).map((event) => event.seq), [0]);
});

test('session path helpers use the configured roots', () => {
  const cfg = {
    serverSessionRoot: '/srv/state/sessions',
    serverSessionProjectDir: '--project--',
    sessionId: 'session-test',
  };
  assert.equal(remoteSessionFile(cfg), '/srv/state/sessions/--project--/session-test/session.v4.jsonl.zstd');
  assert.equal(remoteSessionFile(cfg, 'session-second'), '/srv/state/sessions/--project--/session-second/session.v4.jsonl.zstd');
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

const LOCAL_CFG = {
  localRoot: 'D:\\AIhub\\VideoGenerator',
  localCwd: 'D:\\AIhub\\VideoGenerator',
  serverRoot: '/var/lib/deepseekharness/视频制作',
  serverCwd: '/var/lib/deepseekharness/视频制作',
};

test('path mappings rewrite Markdown, tool and deliverable paths in both directions', () => {
  const toServer = compilePathMappings(pathMappingsFor(LOCAL_CFG, 'to-server'));
  const localStrings = [
    '[方案](<D:/AIhub/VideoGenerator/projects/time-race/02_story/REBOOT.md#L3>)',
    '[带空格](<D:/AIhub/VideoGenerator/projects/time-race/my file.md>)',
    '<path>D:\\AIhub\\VideoGenerator\\TASK.md</path>',
    'deliverable D:\\AIhub\\VideoGenerator\\projects\\time-race\\06_delivery\\preview.mp4',
    'outside C:\\Users\\16785\\Documents\\other.md stays',
  ];
  const serverStrings = localStrings.map((value) => mapPathString(value, toServer));
  assert.equal(serverStrings[0], '[方案](</var/lib/deepseekharness/视频制作/projects/time-race/02_story/REBOOT.md#L3>)');
  assert.equal(serverStrings[1], '[带空格](</var/lib/deepseekharness/视频制作/projects/time-race/my file.md>)');
  assert.equal(serverStrings[2], '<path>/var/lib/deepseekharness/视频制作/TASK.md</path>');
  assert.equal(serverStrings[3], 'deliverable /var/lib/deepseekharness/视频制作/projects/time-race/06_delivery/preview.mp4');
  assert.equal(serverStrings[4], 'outside C:\\Users\\16785\\Documents\\other.md stays');

  const toLocal = compilePathMappings(pathMappingsFor(LOCAL_CFG, 'from-server'));
  assert.equal(
    mapPathString(serverStrings[0], toLocal),
    '[方案](<D:\\AIhub\\VideoGenerator\\projects\\time-race\\02_story\\REBOOT.md#L3>)',
  );
  assert.equal(
    mapPathString(serverStrings[2], toLocal),
    '<path>D:\\AIhub\\VideoGenerator\\TASK.md</path>',
  );
});

test('remapSession rewrites paths in every event frame when mappings are supplied', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-session-'));
  try {
    const { buffer } = makeSession();
    const source = path.join(dir, 'source.zstd');
    const target = path.join(dir, 'target.zstd');
    const event = {
      type: 'deliverables/presented',
      seq: 1,
      data: { files: [{ path: 'D:\\AIhub\\VideoGenerator\\projects\\x\\a.md', description: 'x' }] },
    };
    const tool = { type: 'tool/result', seq: 2, data: { text: '[x](<D:/AIhub/VideoGenerator/projects/x/a.md>)' } };
    fs.writeFileSync(source, Buffer.concat([buffer, frame(JSON.stringify(event)), frame(JSON.stringify(tool))]));
    const result = remapSession(source, target, '/var/lib/deepseekharness/视频制作', {
      expectedId: 'session-test',
      pathMappings: pathMappingsFor(LOCAL_CFG, 'to-server'),
    });
    assert.ok(result.replacedPaths >= 2);
    const out = fs.readFileSync(target);
    const frames = scanZstdFrames(out);
    const text = frames.map((f) => zlib.zstdDecompressSync(out.subarray(f.start, f.end)).toString('utf8')).join('');
    assert.match(text, /\/var\/lib\/deepseekharness\/视频制作\/projects\/x\/a\.md/);
    assert.doesNotMatch(text, /D:[\\/]AIhub[\\/]VideoGenerator/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
