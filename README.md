# VideoGenerator sync for DeepSeek Harness

A Host plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) that synchronizes a VideoGenerator workspace and one DSH session between a local desktop and a Linux server.

The main design goal is a **restart-free handoff**: installing or updating the plugin, and importing a session on the server, do not require restarting the server's DSH process.

## Features

- Slash commands in DSH: `/video-sync status`, `/video-sync to-server`, `/video-sync from-server` locally; `/video-sync status`, `/video-sync refresh` on the server.
- **Incremental file sync** using SHA-256 manifests. Only changed files are transferred after the first sync; empty directories are preserved.
- **Session header remapping** for DSH v4 zstd session logs, with a session-id check and byte-for-byte preservation of later frames.
- **Server-side hot attach**: the server plugin calls `workspaceRegistry.get(workspaceId).attachSession(sessionId)` in-process. No server DSH restart is needed.
- **Safe handoff**: `from-server` refuses to overwrite a target session that is live in the local DSH process.
- **HMR-friendly**: plugin install/update is a profile recomposition. With the base profile's HMR enabled, no DSH process restart is needed.
- **Optional automatic local-to-server sync**: after the target local session goes idle, and on a configurable timer as a fallback. Off by default; it never auto-pulls and skips while the local target is running.
- **Relocatable file links**: when a session moves between the local and server workspaces, recorded workspace paths are rewritten in both directions (Markdown links/images, `present` deliverables, tool result paths and tool arguments). The session header `cwd` and the file links stay consistent.
- **Built-in video preview** in the Sidebar for `.mp4`, `.m4v`, `.webm`, `.mov`, `.ogv` and `.ogg`, in both Desktop and Web, using an authenticated range-capable `/api/video` route.
- **Server session retention** (opt-in, enabled in the server profile): keep recent sessions, never delete live/pinned/archived/target sessions, back up before deletion, and prune old backups. See [RETENTION.md](docs/RETENTION.md).
- Small dependency footprint: Node.js built-ins only; server manifest uses Python 3.
- Portable unit tests and a GitHub Actions workflow.

## Requirements

- DSH `0.4.0-rc.2` or a compatible newer release with HMR enabled (the base profile enables HMR).
- Node.js 20+ locally; Node.js 24 recommended.
- `ssh`, `scp` and `tar` on the local machine.
- An SSH alias (default `robotclaw-server`) with non-interactive `sudo -n` and `python3` on the server.
- The same plugin package installed in the local profile and the server's `web` profile for automatic hot attach.

## Install

### Local DSH

Install the package directory through **Plugins → Add plugin** in DSH, or with DSH Plugin Manager:

```text
install_bundle target: C:\path\to\dsh-video-sync
```

The plugin row is `include:video-generator-sync` (`@local/video-generator-sync`). After installation, refresh an already-open DSH page if the `/video-sync` command is not visible yet. A DSH process restart is normally not needed because HMR recomposes the profile.

### Server DSH

Install the same package in the server profile (default profile name `web`). Server mode is selected automatically on Linux. The server plugin watches `<serverRoot>/.dsh-sync/attach.json` and attaches delivered sessions in-process.

See [Chinese usage guide](docs/USAGE.md) for the concrete server installation and profile configuration steps.

## Commands

Local:

```text
/video-sync status
/video-sync to-server
/video-sync from-server
```

Server:

```text
/video-sync status
/video-sync refresh
```

- `to-server` — computes local and server manifests, uploads only changed files/directories, remaps the session header to the server workspace, uploads the session, and asks the server plugin to attach it. It does **not** restart the server DSH.
- `from-server` — pulls changed files/directories and the session back to the local workspace. It is a handoff operation: the target session must not be live in the local DSH.
- `status` — reports local/remote workspace sizes, session presence and trigger state.

## Automatic sync (opt-in)

Set `autoSync: true` in the plugin config to enable local-to-server automatic sync. It is off by default because the single-writer rule still applies: do not run the same session on the server while the local side is automatically writing it.

Triggers:

- `agent/status`: when the configured local session transitions from `running` to `idle`, a sync is scheduled after `autoSyncDebounceMs` (default 2 s).
- `session-persistence/flush`: a durable local session log change marks the target dirty and schedules a debounced sync when idle.
- Timer: every `autoSyncIntervalMinutes` (default 15 minutes), a sync runs as a fallback for workspace-only changes.

Guards:

- skipped while the target local agent is `running`;
- one sync operation at a time (manual commands share the same gate);
- minimum spacing `autoSyncMinIntervalMs` (default 30 s);
- only local → server; `from-server` remains manual;
- auto sync only runs while the local DSH process is running.

```yaml
- id: video-generator-sync
  config:
    autoSync: true
    autoSyncDebounceMs: 2000
    autoSyncMinIntervalMs: 30000
    autoSyncIntervalMinutes: 15
```

`/video-sync status` shows whether auto sync is enabled, whether the target is running/syncing, the last success time, and the last error.

## File links after sync

DSH stores file links and `present` deliverables as absolute paths. Moving only the session header `cwd` leaves those links pointing at the old machine, which makes the document preview show “File not found. It may have been moved or deleted.”

The sync now rewrites every absolute path under the workspace root in the session log:

- Markdown links and images (`[label](<D:/...>)`, `![alt](<...>)`);
- `deliverables/presented` file paths;
- `<path>...</path>` tool result headers;
- paths embedded in tool-call arguments and other event strings.

The mapping is bidirectional: local → server uses `localRoot → serverRoot`, and server → local uses the reverse. Paths outside the workspace (temporary files, unrelated user directories, elided links such as `D:/...`) are not rewritten and may still be unavailable on the other host. Changed-file review cards are Host-memory snapshots and do not survive a Host restart; this is a DSH limitation rather than a path mapping failure.

### Live server session caveat

DSH keeps a server Session that has been opened in memory and holds its `session.lock`. Replacing the session file while that live agent exists does not update the page's in-memory history, and the page may keep showing old absolute paths. The local `to-server` command now checks for this lock and refuses to overwrite a live server session.

If the server page already holds an old in-memory session, refresh it after closing the session or restart the server DSH once to release the live agent and reload the corrected session file. This one-time reload is only needed for an already-live server session; normal local-to-server sync operations themselves still do not restart DSH. When switching back to the server, close/reload the server page first so the live guard can pass.

## Video preview

Open a video file from a Markdown link, `present` card or file tree; the Sidebar selects the video renderer. The Host registers an authenticated `GET|HEAD /api/video?path=<absolute path>` route with byte-range support, and the Client renders a native `<video controls>` element. This works in both the Desktop `dsh-app://app` page and the Web deployment.

Supported extensions: `.mp4`, `.m4v`, `.webm`, `.mov`, `.ogv`, `.ogg`. Playback still depends on the browser's codecs (H.264/AAC in MP4 and VP8/VP9 in WebM are the most compatible; `.mov` and some `.mp4` codecs may not play). MKV/AVI are not claimed by the renderer. Use **Open with** to launch the system player when the browser cannot decode a file.

## Restart and refresh behavior

- **Server DSH:** no restart for plugin installation, plugin updates, or session import. The server plugin uses the in-process workspace registry. Verify with `systemctl show deepseekharness.service -p MainPID -p NRestarts`.
- **Live server session:** if the target server session is currently open/live, `to-server` refuses to overwrite it; close/reload that server session or restart server DSH once before syncing.
- **Local DSH:** no restart for `to-server` or for plugin installation/update under HMR. Refresh an already-open page to see a newly imported session or a newly registered command.
- **Local computer:** no reboot is required for any of these operations.
- **`from-server`:** the target session must be cold in the local DSH. If it is live, the plugin refuses the overwrite. Close the target session, or open a local DSH session that does not load it, before pulling. This is a safety requirement, not a computer reboot requirement.

## Incremental sync

On each operation the plugin computes a manifest of relative paths, types, sizes and SHA-256 hashes:

- local manifest: selected sync directories and top-level files, excluding configured patterns;
- server manifest: generated by a small Python 3 script over SSH, with the same exclusions.

Only entries missing or different on the destination are transferred. Empty directories are included as manifest entries. After transfer, the destination manifest is read again and compared with the source manifest; a mismatch fails the operation instead of reporting success.

The first sync of the current VideoGenerator workspace is about 384 MB. Subsequent syncs only transfer changed files and the session log; in testing, a no-file-change `to-server` run took about 8 seconds.

Incremental sync does not delete destination-only files. It also skips symlinks. If you need an exact mirror, use a full transfer and clean up destination-only files separately.

## Configuration

Defaults live in [lib/config.js](lib/config.js) and can be overridden through the plugin's DSH config (the row id is `video-generator-sync`). For example, in a profile patch:

```yaml
- id: video-generator-sync
  config:
    server: robotclaw-server
    localRoot: D:\AIhub\VideoGenerator
    localCwd: D:\AIhub\VideoGenerator
    serverRoot: /var/lib/deepseekharness/视频制作
    serverCwd: /var/lib/deepseekharness/视频制作
    sessionId: session-...
    localWorkspaceId: ...
    serverWorkspaceId: ...
    incremental: true
    autoSync: true
    autoSyncDebounceMs: 2000
    autoSyncMinIntervalMs: 30000
    autoSyncIntervalMinutes: 15
```

`incremental: false` forces the original full tar transfer and is useful for troubleshooting.

## Exclusions

The default sync selection is:

- top-level files, `.agents`, `knowledge`, `templates`, `tools`, `tests`, `examples`, `workflow_update_v12`;
- `projects/time-race-across-stories`;
- `tmp/time-race-review-20270101` and `tmp/runlive-api-v31-transaction`.

Excluded by default: other `projects/` children, local voice/model/TTS audition directories, `output/`, `tmp/archive/`, `.git/`, `.env`, `.env.*`, `__pycache__`, `*.pyc`, `.pytest_cache`, `.runlive-supervisor.lock` and `.dsh-sync`.

No model weights, TTS outputs or credentials are part of this repository or its sync selection.

## Testing

```text
npm test
npm run check
```

The unit tests cover manifest hashing/diffing, empty-directory handling, session frame/path remapping, live-session refusal, auto-sync triggers/guards/timers, video range serving, Client renderer registration, session retention selection/backup/deletion and plugin command registration. The GitHub Actions workflow runs the same tests on Node.js 24.

Manual integration tests against a real server are described in [docs/USAGE.md](docs/USAGE.md#测试).

## Documentation

- [中文使用说明](docs/USAGE.md)
- [实现细节](docs/DETAIL.md)
- [服务器会话清理策略](docs/RETENTION.md)

## License

No license file is included yet. Add one before redistributing or accepting external contributions if that is your intent.
