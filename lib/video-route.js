/**
 * Authenticated, range-capable video route for the Sidebar document preview.
 *
 * DSH's built-in `/api/file` route ignores Range and buffers whole files; video
 * needs byte ranges and streaming. This route is registered on the same
 * authenticated connection.fetch channel, so it works in Desktop and Web.
 */
const CHUNK_BYTES = 512 * 1024;

export const VIDEO_EXTENSIONS = ['mp4', 'm4v', 'webm', 'mov', 'ogv', 'ogg'];

const MIME_TYPES = {
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  ogg: 'video/ogg',
};

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Accept-Ranges': 'bytes',
  'Cache-Control': 'private, no-store',
};

export function videoMimeType(filePath) {
  const name = String(filePath).replaceAll('\\', '/').split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot < 0) return undefined;
  return MIME_TYPES[name.slice(dot + 1).toLowerCase()];
}

export function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
  if (!match) return { invalid: true };
  const [, first, second] = match;
  if (first === '' && second === '') return { invalid: true };
  if (first === '') {
    const suffix = Number(second);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === undefined) return { invalid: true };
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (!Number.isSafeInteger(start) || start < 0) return { invalid: true };
  const explicitEnd = second !== '';
  let end = explicitEnd ? Number(second) : (size === undefined ? undefined : size - 1);
  if (explicitEnd && (!Number.isSafeInteger(end) || end < start)) return { invalid: true };
  if (size !== undefined) {
    if (start >= size) return { unsatisfiable: true };
    if (end !== undefined) end = Math.min(end, size - 1);
  }
  return { start, end };
}

function isAbsolutePath(value) {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function failureStatus(error) {
  switch (error?.code) {
    case 'FS_NOT_FOUND': return 404;
    case 'FS_NOT_REGULAR_FILE':
    case 'FS_PERMISSION_DENIED':
    case 'FS_SANDBOX_DENIED': return 403;
    case 'FS_TOO_LARGE': return 413;
    case 'FS_ABORTED': return 499;
    default: return 500;
  }
}

function textResponse(request, status, text, extra = {}) {
  return new Response(request.method === 'HEAD' ? null : text, {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', ...extra },
  });
}

function streamRange(fs, target, start, end, signal) {
  let offset = start;
  return new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        controller.error(signal.reason ?? new Error('request aborted'));
        return;
      }
      if (end !== undefined && offset > end) {
        controller.close();
        return;
      }
      const length = Math.min(CHUNK_BYTES, end === undefined ? CHUNK_BYTES : end - offset + 1);
      try {
        const data = await fs.readByteRange(target, { offset, length }, signal);
        if (!data || data.length === 0) {
          controller.close();
          return;
        }
        controller.enqueue(data);
        offset += data.length;
        if (data.length < length) controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

export async function serveVideo(request, fs) {
  const url = new URL(request.url);
  const filePath = url.searchParams.get('path');
  if (!filePath || !isAbsolutePath(filePath) || filePath.includes('\0')) {
    return textResponse(request, 400, 'absolute path required');
  }
  const mimeType = videoMimeType(filePath);
  if (!mimeType) return textResponse(request, 415, 'unsupported video type');
  let target;
  let info;
  try {
    target = await fs.resolve(filePath, { signal: request.signal });
    info = await fs.stat(target, request.signal);
  } catch (error) {
    return textResponse(request, failureStatus(error), 'read failed');
  }
  if (!info) return textResponse(request, 404, 'not found');
  if (info.type !== 'file') return textResponse(request, 403, 'not a regular file');
  const size = info.size;
  const range = parseRange(request.headers.get('range'), size);
  if (range?.invalid || range?.unsatisfiable) {
    return textResponse(request, 416, 'range not satisfiable', size === undefined ? {} : { 'Content-Range': `bytes */${size}` });
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? (size === undefined ? undefined : size - 1);
  const status = range ? 206 : 200;
  const headers = { ...BASE_HEADERS, 'Content-Type': mimeType };
  if (size !== undefined) {
    const length = end === undefined ? Math.max(0, size - start) : Math.max(0, end - start + 1);
    headers['Content-Length'] = String(length);
  }
  if (range) headers['Content-Range'] = `bytes ${start}-${end ?? '*'}/${size ?? '*'}`;
  if (request.method === 'HEAD') return new Response(null, { status, headers });
  if (size === 0 || (end !== undefined && end < start)) {
    return new Response(new Uint8Array(0), { status, headers });
  }
  return new Response(streamRange(fs, target, start, end, request.signal), { status, headers });
}

/**
 * Register `/api/video` on the authenticated connection route. The route is
 * available in Desktop (`dsh-app://app/api/video`) and Web deployments alike.
 */
export function applyVideoRoute(ctx, log = () => {}) {
  const connection = ctx.get?.('connection');
  const fs = ctx.get?.('fs');
  if (!connection || !fs) {
    log('video route unavailable: connection or fs service missing');
    return;
  }
  ctx.effect(() => connection.fetch.register({
    path: '/api/video',
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: (request) => serveVideo(request, fs),
  }), 'video-generator-sync: /api/video');
}
