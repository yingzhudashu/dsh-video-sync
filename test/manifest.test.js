import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isExcluded,
  topLevelFiles,
  selectedLocalPaths,
  listLocalEntries,
  sha256File,
  buildLocalManifest,
  buildLocalManifestForRemote,
  diffManifests,
  diffLocal,
  diffRemote,
  remoteManifestScript,
} from '../lib/manifest.js';

function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-manifest-'));
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
  fs.mkdirSync(path.join(root, '__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(root, 'keep.txt'), 'keep');
  fs.writeFileSync(path.join(root, 'sub', 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(root, 'sub', 'skip.pyc'), 'cache');
  fs.writeFileSync(path.join(root, '__pycache__', 'x.pyc'), 'cache');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(root, '.env.local'), 'SECRET=2');
  return root;
}

const EXCLUDE = ['__pycache__', '*.pyc', '.env', '.env.*'];

test('exclude patterns match path segments and wildcard names', () => {
  assert.equal(isExcluded('__pycache__/x.pyc', EXCLUDE), true);
  assert.equal(isExcluded('sub/skip.pyc', EXCLUDE), true);
  assert.equal(isExcluded('.env.local', EXCLUDE), true);
  assert.equal(isExcluded('sub/keep.txt', EXCLUDE), false);
});

test('top-level files exclude .env and environment variants', () => {
  const root = makeTree();
  try {
    assert.deepEqual(topLevelFiles(root, EXCLUDE).sort(), ['keep.txt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('selected paths omit excluded sync directories', () => {
  const root = makeTree();
  try {
    const cfg = { localRoot: root, syncDirs: ['sub', 'empty', '__pycache__', '.env'], exclude: EXCLUDE };
    assert.deepEqual(selectedLocalPaths(cfg).sort(), ['empty', 'keep.txt', 'sub']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local entries include empty directories but not excluded content', () => {
  const root = makeTree();
  try {
    const entries = listLocalEntries(root, ['sub', 'empty', '__pycache__', '.env', 'keep.txt'], EXCLUDE);
    assert.deepEqual([...entries.keys()].sort(), ['empty', 'keep.txt', 'sub/a.txt']);
    assert.equal(entries.get('empty').type, 'dir');
    assert.equal(entries.get('sub/a.txt').type, 'file');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manifest hashes files and marks empty directories', async () => {
  const root = makeTree();
  try {
    const manifest = await buildLocalManifest(root, ['sub', 'empty', 'keep.txt'], EXCLUDE);
    assert.deepEqual(Object.keys(manifest).sort(), ['empty', 'keep.txt', 'sub/a.txt']);
    assert.equal(manifest.empty.type, 'dir');
    assert.equal(manifest['sub/a.txt'].size, 5);
    assert.equal(manifest['sub/a.txt'].sha256, await sha256File(path.join(root, 'sub', 'a.txt')));
    assert.equal(manifest['sub/a.txt'].sha256.length, 64);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('remote manifest comparison ignores local files not present on the server', async () => {
  const root = makeTree();
  try {
    fs.writeFileSync(path.join(root, 'empty', 'local-only.txt'), 'local');
    const remote = {
      empty: { type: 'dir', size: 0, sha256: '' },
      'sub/a.txt': { type: 'file', size: 5, sha256: await sha256File(path.join(root, 'sub', 'a.txt')) },
    };
    const local = await buildLocalManifestForRemote(root, remote, EXCLUDE);
    assert.deepEqual(diffRemote(remote, local), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manifest diffs report changed, missing and type-changed entries', () => {
  const source = {
    a: { type: 'file', size: 1, sha256: 'x' },
    b: { type: 'file', size: 2, sha256: 'y' },
    d: { type: 'dir', size: 0, sha256: '' },
  };
  const target = {
    a: { type: 'file', size: 1, sha256: 'x' },
    b: { type: 'file', size: 3, sha256: 'y' },
    c: { type: 'file', size: 4, sha256: 'z' },
    d: { type: 'file', size: 0, sha256: '' },
  };
  assert.deepEqual(diffManifests(source, target), ['b', 'd']);
  assert.deepEqual(diffLocal(source, target), ['b', 'd']);
  assert.deepEqual(diffRemote(source, target), ['b', 'd']);
});

test('remote manifest script embeds config and reads stdin', () => {
  const script = remoteManifestScript({ serverRoot: '/var/lib/demo', exclude: EXCLUDE }, ['a.txt', 'sub']);
  assert.match(script, /sudo -n python3 -|json\.loads/);
  assert.match(script, /\/var\/lib\/demo/);
  assert.match(script, /a\.txt/);
  assert.match(script, /paths = CONFIG\["paths"\]/);
  assert.match(script, /print\(json\.dumps\(result, ensure_ascii=False\)\)/);
});
