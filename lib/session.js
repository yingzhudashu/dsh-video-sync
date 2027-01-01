import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export function remoteSessionFile(cfg, sessionId = cfg.sessionId) {
  return path.posix.join(cfg.serverSessionRoot, cfg.serverSessionProjectDir, sessionId, 'session.v4.jsonl.zstd');
}

export function localSessionFile(cfg, sessionId = cfg.sessionId, options = {}) {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const root = path.join(dshHome, 'sessions');
  for (const project of fs.readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = path.join(root, project.name, sessionId);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir)
      .filter((file) => /^session(?:\.v\d+)?\.jsonl\.zstd$/.test(file))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (files.length) return path.join(dir, files[files.length - 1]);
  }
  if (options.create === true) {
    const primary = localSessionFile(cfg, cfg.sessionId);
    const projectDir = path.dirname(path.dirname(primary));
    const dir = path.join(projectDir, sessionId);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'session.v4.jsonl.zstd');
  }
  throw new Error(`local DSH session not found: ${sessionId}`);
}

/**
 * Build the path mappings used when moving a session between two hosts.
 * Both the workspace root and the session cwd can appear in recorded paths;
 * include the cwd only when it differs from the workspace root.
 */
export function pathMappingsFor(cfg, direction) {
  const pairs = direction === 'to-server'
    ? [[cfg.localRoot, cfg.serverRoot], [cfg.localCwd, cfg.serverCwd]]
    : [[cfg.serverRoot, cfg.localRoot], [cfg.serverCwd, cfg.localCwd]];
  const seen = new Set();
  return pairs
    .filter(([from, to]) => from && to)
    .filter(([from, to]) => {
      const key = `${from}\u0000${to}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b[0].length - a[0].length)
    .map(([from, to]) => ({ from, to }));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rootRegex(from) {
  const normalized = from.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  const windows = /^[A-Za-z]:/.test(normalized);
  let pattern = parts.map(escapeRegExp).join('[\\\\/]+');
  if (normalized.startsWith('/')) pattern = `\\/${pattern}`;
  if (windows) pattern = `(?:\\/)?${pattern}`;
  return new RegExp(`${pattern}(?=[\\\\/]|$|[\\s"'()\\[\\]{}<>` + '`' + `#?,;])`, windows ? 'gi' : 'g');
}

export function compilePathMappings(mappings = []) {
  return mappings
    .filter((mapping) => mapping && mapping.from && mapping.to)
    .map((mapping) => ({
      ...mapping,
      regex: rootRegex(mapping.from),
      toWindows: /^[A-Za-z]:[\\/]/.test(mapping.to),
    }));
}

/**
 * Replace every absolute path under a mapped root, preserving any suffix
 * (subpath, line anchor, query) and normalizing separators for the target OS.
 * Paths inside Markdown angle brackets may contain spaces; plain paths end at
 * the usual path punctuation.
 */
export function mapPathString(text, mappings, counter = { count: 0 }) {
  let result = text;
  for (const mapping of mappings) {
    const regex = mapping.regex;
    let output = '';
    let last = 0;
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(result)) !== null) {
      const start = match.index;
      const rootEnd = regex.lastIndex;
      const angle = start > 0 && result[start - 1] === '<';
      let end = rootEnd;
      if (angle) {
        while (end < result.length && result[end] !== '>' && result[end] !== '\n' && result[end] !== '\r') end++;
      } else {
        while (end < result.length && !/[\s"'<>()\[\]{}`,;#?]/.test(result[end])) end++;
      }
      const suffix = result.slice(rootEnd, end);
      const separator = mapping.toWindows ? '\\' : '/';
      output += result.slice(last, start) + mapping.to + suffix.replace(/[\\/]+/g, separator);
      last = end;
      counter.count++;
      regex.lastIndex = end;
    }
    output += result.slice(last);
    result = output;
  }
  return result;
}

function mapJsonValue(value, mappings, counter) {
  if (typeof value === 'string') return mapPathString(value, mappings, counter);
  if (Array.isArray(value)) return value.map((item) => mapJsonValue(item, mappings, counter));
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) result[key] = mapJsonValue(item, mappings, counter);
    return result;
  }
  return value;
}

function compressJsonFrame(text) {
  return zlib.zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
}

export function scanZstdFrames(buffer, options = {}) {
  const frames = [];
  let offset = 0;
  let droppedTailBytes = 0;
  while (offset < buffer.length) {
    const start = offset;
    try {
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
    } catch (error) {
      // A live DSH session appends whole zstd frames. A concurrent snapshot can
      // catch the final frame mid-append; drop only that incomplete tail so the
      // completed turns before it still sync.
      if (options.allowTruncatedTail && frames.length > 0) {
        droppedTailBytes = buffer.length - start;
        offset = buffer.length;
        break;
      }
      throw error;
    }
  }
  if (options.withTailInfo) return { frames, droppedTailBytes };
  return frames;
}

/** Parse one session file into its header and event list. */
export function readSessionEvents(buffer) {
  const frames = scanZstdFrames(buffer);
  if (!frames.length) throw new Error('session has no zstd frames');
  const headerText = zlib.zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end)).toString('utf8');
  const headerLine = headerText.split(/\r?\n/).filter(Boolean)[0];
  const header = JSON.parse(headerLine);
  const events = [];
  for (let index = 1; index < frames.length; index++) {
    const frame = frames[index];
    const text = zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8');
    for (const line of text.split(/\r?\n/).filter(Boolean)) events.push(JSON.parse(line));
  }
  return { header, events, frames: frames.length };
}

/**
 * Sequence number of the last completed turn (`turn/end`), or -1 when the
 * session has no completed turn. Used to keep live snapshots at a clean turn
 * boundary so resuming them cannot synthesize extra closers.
 */
export function lastCompletedTurnSeq(buffer) {
  const frames = scanZstdFrames(buffer);
  for (let index = frames.length - 1; index >= 0; index--) {
    const frame = frames[index];
    const text = zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8');
    let found = -1;
    for (const line of text.split(/\r?\n/).filter(Boolean)) {
      try {
        const event = JSON.parse(line);
        if (event.type === 'turn/end' && typeof event.seq === 'number' && event.seq > found) found = event.seq;
      } catch {
        // ignore non-event lines
      }
    }
    if (found >= 0) return found;
  }
  return -1;
}

/** Remove trailing seed-boundary markers appended by a resumed server session. */
export function stripTrailingEndSeed(events) {
  let end = events.length;
  while (end > 0 && events[end - 1]?.type === 'session/end-seed') end--;
  return events.slice(0, end);
}

/**
 * Rewrite only the header frame of a DSH v4 session. Subsequent compressed
 * frames are copied byte-for-byte so the session log remains intact.
 */
export function remapSession(source, target, newCwd, options = {}) {
  const data = fs.readFileSync(source);
  const scanned = scanZstdFrames(data, {
    allowTruncatedTail: options.allowTruncatedTail === true,
    withTailInfo: true,
  });
  const { frames, droppedTailBytes } = scanned;
  if (!frames.length) throw new Error('session has no zstd frames');
  const mappings = compilePathMappings(options.pathMappings);
  const counter = { count: 0 };
  const output = [];
  const maxSeq = typeof options.maxSeq === 'number' ? options.maxSeq : undefined;
  let droppedEvents = 0;
  let oldCwd;
  let headerId;
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    if (index === 0) {
      const text = zlib.zstdDecompressSync(data.subarray(frame.start, frame.end)).toString('utf8');
      const lines = text.split(/\r?\n/).filter(Boolean);
      if (lines.length !== 1) throw new Error('first session frame is not a header-only frame');
      const header = JSON.parse(lines[0]);
      if (header.type !== 'session') throw new Error('first session frame is not a session header');
      if (options.expectedId && header.id !== options.expectedId) {
        throw new Error(`session id mismatch: expected ${options.expectedId}, got ${header.id}`);
      }
      oldCwd = header.cwd;
      header.cwd = newCwd;
      if (options.newId) header.id = options.newId;
      headerId = header.id;
      const mapped = mappings.length ? mapJsonValue(header, mappings, counter) : header;
      output.push(compressJsonFrame(`${JSON.stringify(mapped)}\n`));
      continue;
    }
    if (!mappings.length && maxSeq === undefined) {
      output.push(data.subarray(frame.start, frame.end));
      continue;
    }
    const text = zlib.zstdDecompressSync(data.subarray(frame.start, frame.end)).toString('utf8');
    const hadTrailingNewline = text.endsWith('\n');
    let lines = text.split(/\r?\n/).filter(Boolean);
    if (maxSeq !== undefined) {
      lines = lines.filter((line) => {
        try {
          const event = JSON.parse(line);
          if (typeof event.seq === 'number' && event.seq > maxSeq) {
            droppedEvents += 1;
            return false;
          }
        } catch {
          // keep unparseable lines; the strict persistence reader decides
        }
        return true;
      });
      if (!lines.length) continue;
    }
    const mappedLines = lines.map((line) => {
      let value;
      try { value = JSON.parse(line); } catch { return line; }
      return JSON.stringify(mapJsonValue(value, mappings, counter));
    });
    output.push(compressJsonFrame(`${mappedLines.join('\n')}${hadTrailingNewline ? '\n' : ''}`));
  }
  fs.writeFileSync(target, Buffer.concat(output));
  return {
    oldCwd,
    newCwd,
    frames: output.length,
    id: headerId,
    replacedPaths: counter.count,
    droppedTailBytes,
    droppedEvents,
  };
}
