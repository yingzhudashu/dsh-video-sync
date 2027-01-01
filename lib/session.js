import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export function remoteSessionFile(cfg) {
  return path.posix.join(cfg.serverSessionRoot, cfg.serverSessionProjectDir, cfg.sessionId, 'session.v4.jsonl.zstd');
}

export function localSessionFile(cfg) {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const root = path.join(dshHome, 'sessions');
  for (const project of fs.readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = path.join(root, project.name, cfg.sessionId);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir)
      .filter((file) => /^session(?:\.v\d+)?\.jsonl\.zstd$/.test(file))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (files.length) return path.join(dir, files[files.length - 1]);
  }
  throw new Error(`local DSH session not found: ${cfg.sessionId}`);
}

export function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== 0xFD2FB528) throw new Error(`invalid zstd frame at ${offset}`);
    offset += 4;
    const descriptor = buffer.readUInt8(offset++);
    if ((descriptor & 0x18) !== 0) throw new Error('reserved zstd frame header bit');
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    for (;;) {
      if (buffer.length - offset < 3) throw new Error('truncated zstd block header');
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) throw new Error('reserved zstd block type');
      offset += blockType === 0x01 ? 1 : blockSize;
      if (lastBlock) break;
    }
    if (checksum) offset += 4;
    if (offset > buffer.length) throw new Error('truncated zstd frame');
    frames.push({ start, end: offset });
  }
  return frames;
}

/**
 * Rewrite only the header frame of a DSH v4 session. Subsequent compressed
 * frames are copied byte-for-byte so the session log remains intact.
 */
export function remapSession(source, target, newCwd, options = {}) {
  const data = fs.readFileSync(source);
  const frames = scanZstdFrames(data);
  if (!frames.length) throw new Error('session has no zstd frames');
  const first = data.subarray(frames[0].start, frames[0].end);
  const firstText = zlib.zstdDecompressSync(first).toString('utf8');
  const lines = firstText.split(/\r?\n/).filter(Boolean);
  if (lines.length !== 1) throw new Error('first session frame is not a header-only frame');
  const header = JSON.parse(lines[0]);
  if (header.type !== 'session') throw new Error('first session frame is not a session header');
  if (options.expectedId && header.id !== options.expectedId) {
    throw new Error(`session id mismatch: expected ${options.expectedId}, got ${header.id}`);
  }
  const oldCwd = header.cwd;
  header.cwd = newCwd;
  if (options.newId) header.id = options.newId;
  const newFirst = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
  fs.writeFileSync(target, Buffer.concat([newFirst, data.subarray(frames[0].end)]));
  return { oldCwd, newCwd, frames: frames.length, id: header.id };
}
