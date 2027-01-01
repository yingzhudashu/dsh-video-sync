import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildLocalArchive } from '../index.js';
import { TAR } from '../lib/config.js';

function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-video-sync-archive-'));
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
  fs.writeFileSync(path.join(root, 'keep.txt'), 'keep');
  fs.writeFileSync(path.join(root, 'sub', 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  return root;
}

function listArchive(archive) {
  const result = spawnSync(TAR, ['-tzf', archive], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split(/\r?\n/).filter(Boolean).sort();
}

test('full archive contains selected files and empty directories but not excluded files', () => {
  const root = makeTree();
  const archive = path.join(root, 'full.tar.gz');
  try {
    buildLocalArchive({ localRoot: root, syncDirs: ['sub', 'empty'], exclude: ['.env'] }, archive);
    const entries = listArchive(archive);
    assert.ok(entries.includes('keep.txt'));
    assert.ok(entries.includes('sub/a.txt'));
    assert.ok(entries.includes('empty/'));
    assert.ok(!entries.includes('.env'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('incremental archive only contains the requested files', () => {
  const root = makeTree();
  const archive = path.join(root, 'changed.tar.gz');
  try {
    buildLocalArchive({ localRoot: root, syncDirs: ['sub', 'empty'], exclude: ['.env'] }, archive, ['sub/a.txt']);
    assert.deepEqual(listArchive(archive), ['sub/a.txt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('incremental archive handles non-ASCII and spaced file names', () => {
  const root = makeTree();
  const archive = path.join(root, 'unicode.tar.gz');
  const extract = path.join(root, 'extract');
  fs.mkdirSync(extract, { recursive: true });
  const unicodeName = '中文 文件.txt';
  fs.writeFileSync(path.join(root, 'sub', unicodeName), 'unicode-content');
  try {
    buildLocalArchive({ localRoot: root, syncDirs: ['sub'], exclude: ['.env'] }, archive, [
      'sub/a.txt',
      `sub/${unicodeName}`,
    ]);
    const result = spawnSync(TAR, ['-xzf', archive, '-C', extract], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(extract, 'sub', 'a.txt'), 'utf8'), 'alpha');
    assert.equal(fs.readFileSync(path.join(extract, 'sub', unicodeName), 'utf8'), 'unicode-content');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
