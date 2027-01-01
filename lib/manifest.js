import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function patternRegex(pattern) {
  return new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
}

export function isExcluded(relPath, patterns = []) {
  const parts = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean);
  return patterns.some((pattern) => {
    const re = patternRegex(pattern);
    return parts.some((part) => re.test(part));
  });
}

export function topLevelFiles(root, exclude = []) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !isExcluded(entry.name, exclude))
    .map((entry) => entry.name);
}

export function selectedLocalPaths(cfg) {
  const dirs = cfg.syncDirs.filter((relative) => !isExcluded(relative, cfg.exclude) && fs.existsSync(path.join(cfg.localRoot, relative)));
  return [...new Set([...dirs, ...topLevelFiles(cfg.localRoot, cfg.exclude)])];
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Return a map of relative POSIX path to a small entry descriptor. Empty
 * directories are included explicitly; non-empty directories are implied by
 * their files. Symlinks are intentionally skipped so a sync cannot escape the
 * selected workspace tree.
 */
export function listLocalEntries(root, relativePaths, exclude = []) {
  const entries = new Map();
  function visit(rel) {
    if (isExcluded(rel, exclude)) return;
    const abs = path.join(root, ...rel.split('/'));
    let stat;
    try { stat = fs.statSync(abs); } catch { return; }
    if (stat.isFile()) {
      entries.set(rel, { type: 'file', size: stat.size });
      return;
    }
    if (!stat.isDirectory()) return;
    const children = fs.readdirSync(abs, { withFileTypes: true })
      .filter((entry) => entry.isFile() || entry.isDirectory())
      .filter((entry) => !isExcluded(rel ? `${rel}/${entry.name}` : entry.name, exclude));
    if (!children.length) {
      entries.set(rel, { type: 'dir', size: 0 });
      return;
    }
    for (const child of children) {
      const childRel = rel ? `${rel}/${child.name}` : child.name;
      if (child.isDirectory()) visit(childRel);
      else entries.set(childRel, { type: 'file', size: fs.statSync(path.join(abs, child.name)).size });
    }
  }
  for (const rel of relativePaths) visit(rel);
  return entries;
}

async function hashEntries(root, entries) {
  const manifest = {};
  const list = [...entries.entries()];
  let cursor = 0;
  async function worker() {
    while (cursor < list.length) {
      const [rel, entry] = list[cursor++];
      if (entry.type === 'dir') {
        manifest[rel] = { type: 'dir', size: 0, sha256: '' };
      } else {
        manifest[rel] = {
          type: 'file',
          size: entry.size,
          sha256: await sha256File(path.join(root, ...rel.split('/'))),
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, list.length) }, () => worker()));
  return manifest;
}

export async function buildLocalManifest(root, relativePaths, exclude = []) {
  return hashEntries(root, listLocalEntries(root, relativePaths, exclude));
}

/**
 * Build a local manifest for the paths named by a remote manifest. Unlike
 * listLocalEntries, a directory entry is satisfied by any existing local
 * directory: the remote side called it empty, but the local side may contain
 * files that the pull must preserve.
 */
export async function buildLocalManifestForRemote(root, remoteManifest, exclude = []) {
  const entries = new Map();
  for (const [rel, remoteEntry] of Object.entries(remoteManifest)) {
    if (isExcluded(rel, exclude)) continue;
    const abs = path.join(root, ...rel.split('/'));
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (remoteEntry.type === 'dir' && stat.isDirectory()) {
      entries.set(rel, { type: 'dir', size: 0 });
    } else if (remoteEntry.type === 'file' && stat.isFile()) {
      entries.set(rel, { type: 'file', size: stat.size });
    }
  }
  return hashEntries(root, entries);
}

export function diffManifests(source, target) {
  const changed = [];
  for (const [rel, a] of Object.entries(source)) {
    const b = target[rel];
    if (!b || a.type !== b.type) {
      changed.push(rel);
    } else if (a.type === 'file' && (a.size !== b.size || a.sha256 !== b.sha256)) {
      changed.push(rel);
    }
  }
  return changed;
}

export function diffLocal(localManifest, remoteManifest) {
  return diffManifests(localManifest, remoteManifest);
}

export function diffRemote(remoteManifest, localManifest) {
  return diffManifests(remoteManifest, localManifest);
}

/**
 * Build a Python manifest reader that runs on the server through `ssh sudo -n
 * python3 -`. Paths and exclude patterns are embedded as JSON so no shell
 * interpolation of user-controlled paths is needed.
 */
export function remoteManifestScript(cfg, paths = null) {
  const payload = JSON.stringify({ root: cfg.serverRoot, paths, exclude: cfg.exclude });
  return `import os, json, hashlib, fnmatch
CONFIG = json.loads(${JSON.stringify(payload)})
root = CONFIG["root"]
paths = CONFIG["paths"]
exclude = CONFIG["exclude"]
def excluded(rel):
    parts = [p for p in rel.replace("\\\\", "/").split("/") if p]
    for pat in exclude:
        for part in parts:
            if fnmatch.fnmatchcase(part, pat):
                return True
    return False
def hash_file(file):
    h = hashlib.sha256()
    with open(file, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()
def add_dir_walk(target):
    for dirpath, dirnames, filenames in os.walk(target):
        dirnames[:] = [
            d for d in dirnames
            if not excluded(os.path.relpath(os.path.join(dirpath, d), root).replace(os.sep, "/"))
        ]
        files = []
        for name in filenames:
            full = os.path.join(dirpath, name)
            if os.path.islink(full):
                continue
            relfile = os.path.relpath(full, root).replace(os.sep, "/")
            if excluded(relfile) or not os.path.isfile(full):
                continue
            files.append((relfile, full))
        if not dirnames and not files:
            reldir = os.path.relpath(dirpath, root).replace(os.sep, "/")
            if reldir != ".":
                result[reldir] = {"type": "dir", "size": 0, "sha256": ""}
        for relfile, full in files:
            result[relfile] = {"type": "file", "size": os.path.getsize(full), "sha256": hash_file(full)}
result = {}
if paths is None:
    paths = [""]
for rel in paths:
    rel = rel.replace("\\\\", "/").strip("/")
    if rel and excluded(rel):
        continue
    target = os.path.join(root, *rel.split("/")) if rel else root
    if os.path.isfile(target):
        if not excluded(rel):
            result[rel] = {"type": "file", "size": os.path.getsize(target), "sha256": hash_file(target)}
    elif os.path.isdir(target):
        add_dir_walk(target)
print(json.dumps(result, ensure_ascii=False))
`;
}
