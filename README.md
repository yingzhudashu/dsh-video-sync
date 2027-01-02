# VideoGenerator sync and task handoff for DeepSeek Harness

A Host plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) that synchronizes a VideoGenerator workspace and one or more configured DSH sessions between a local desktop and a Linux server, and hands off tasks and results in both directions.

The main design goal is a **restart-free handoff**: installing or updating the plugin, importing a session on the server, and handing off tasks do not require restarting the server's DSH process.

## Features

- Slash commands in DSH: `/video-sync status`, `/video-sync to-server`, `/video-sync from-server` locally; `/video-sync status`, `/video-sync refresh` on the server; plus `/handoff` commands for task handoff on both sides.
- **Incremental file sync** using SHA-256 manifests. Only changed files are transferred after the first sync; empty directories are preserved.
- **Session header remapping** for DSH v4 zstd session logs, with a session-id check and byte-for-byte preservation of later frames.
- **Server-side hot attach**: the server plugin calls `workspaceRegistry.get(workspaceId).attachSession(sessionId)` in-process. No server DSH restart is needed.
- **Safe handoff**: `from-server` refuses to overwrite a target session that is live in the local DSH process.
- **HMR-friendly**: plugin install/update is a profile recomposition. With the base profile's HMR enabled, no DSH process restart is needed.
- **Optional automatic local-to-server sync (v1.6.0):** runs while the target local session is running as well as after it goes idle, including a startup catch-up and a configurable timer fallback. Files and completed-turn session snapshots are synced; it never auto-pulls. An idle live server session is released and replaced with the new snapshot; a running server session only defers the snapshot while files still sync.
- **Multi-session queue (v1.7.0):** the primary `sessionId` plus any `additionalSessionIds` are synced as one queue. Workspace files are uploaded once per pass; each configured session snapshot is uploaded, replaced and attached in order. Auto-sync listens to every configured session, and retention/cleanup protect all of them.
- **Workspace-wide session sync (v1.9.0):** set `syncWorkspaceSessions: true` to automatically include every non-archived ordinary session accounted by the configured workspace. New sessions join the queue without editing IDs; subagent sessions and archived sessions are excluded by default (`syncArchivedWorkspaceSessions: true` includes archived ones). Server retention and the guarded `.dsh-sync/delete-session` cleanup protect every session in the synced workspace; the explicit `/video-sync cleanup` flow in v1.10.0 is the supported way to remove a synced server copy.
- **Archive cleanup and resync (v1.10.0):** archiving a synced local session removes it from the sync queue immediately and schedules delayed cleanup of its server copy; existing archived synced sessions are scheduled when the plugin activates. Cleanup is retried while the server session is running and writes a server-side marker so a stale sync cannot recreate it. `/video-sync cleanup <sessionId>` cleans immediately, `/video-sync cleanup list` / `cleanup cancel` inspect and cancel pending work, and `/video-sync resync <sessionId>` clears the marker/tombstone to allow syncing again. See [RETENTION.md](docs/RETENTION.md).
- **Stable session display (v1.8.0/v1.8.1):** live snapshots are trimmed to the last completed `turn/end`, so a long running turn keeps the server snapshot unchanged; the server ignores trailing `session/end-seed` markers appended by resume when comparing snapshots, swaps changed sessions with an atomic rename, keeps workspace membership before releasing a live agent, and resumes the live session immediately after replacement. Rapidly changing completed turns are throttled to `liveSessionMinReplaceIntervalMs` (default 2 minutes); a local turn end refreshes once.
- **Relocatable file links**: when a session moves between the local and server workspaces, recorded workspace paths are rewritten in both directions (Markdown links/images, `present` deliverables, tool result paths and tool arguments). The session header `cwd` and the file links stay consistent.
- **Built-in video preview** in the Sidebar for `.mp4`, `.m4v`, `.webm`, `.mov`, `.ogv` and `.ogg`, in both Desktop and Web, using an authenticated range-capable `/api/video` route.
- **Server session retention** (opt-in, enabled in the server profile): keep recent sessions, never delete live/pinned/archived/target sessions, back up before deletion, and prune old backups. See [RETENTION.md](docs/RETENTION.md).
- **Guarded manual session cleanup (v1.5.1+; deferred-request dedup in v1.5.2):** explicit `.dsh-sync/delete-session/*.json` requests delete cold test sessions through the workspace registry; the main target and pinned sessions are refused, and live sessions are archived and deferred until the next DSH start. See [RETENTION.md](docs/RETENTION.md).
- **Bidirectional task handoff**: task books, durable state, dedicated task sessions, results, attachments and artifacts move through two one-way spools. Auto-execution is on by default; approval is completed by the sender before handoff, and an approved task may use every tool and method needed to finish. Local machines poll a server-written pull signal, so all bulk transfer stays locally initiated. See [HANDOFF.md](docs/HANDOFF.md).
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
/video-sync cleanup <sessionId>
/video-sync cleanup list
/video-sync cleanup cancel <sessionId>
/video-sync resync <sessionId>
```

Server:

```text
/video-sync status
/video-sync refresh
```

Task handoff:

```text
# local
/handoff send <task.json>
/handoff list
/handoff status <taskId>
/handoff result <taskId>
/handoff run <taskId>
/handoff retry <taskId>
/handoff cancel <taskId>
/handoff pull
/handoff push

# server
/handoff send <task.json>
/handoff list
/handoff status <taskId>
/handoff result <taskId>
/handoff run <taskId>
/handoff retry <taskId>
/handoff cancel <taskId>
/handoff resend <taskId>
/handoff prune-signals
```

- `to-server` — computes local and server manifests, uploads only changed files/directories once, then remaps, uploads and attaches each configured session snapshot in order. It does **not** restart the server DSH. A live but idle server session is released and replaced in-process; a running server session defers that snapshot while files and other sessions still sync.
- `from-server` — pulls changed files/directories and each configured session back to the local workspace. A live local session is skipped; if every configured session is live locally, the command reports skipped.
- `status` — reports local/remote workspace sizes, session presence and trigger state.
- `cleanup <sessionId>` — immediately cleans the server copy and suppresses that session from sync until `resync`.
- `cleanup list` / `cleanup cancel <sessionId>` — lists pending/cleaned entries or cancels a pending cleanup.
- `resync <sessionId>` — clears the server cleanup marker and local tombstone, unarchives the local session when needed, and allows the next sync to restore it.

## Automatic sync (opt-in)

Set `autoSync: true` in the plugin config to enable local-to-server automatic sync. It is off by default because the single-writer rule still applies: do not run the same session on the server while the local side is automatically writing it.

Triggers:

- `agent/status`: any configured local session schedules a sync after `autoSyncDebounceMs` (default 2 s) on `running` and again on `idle`.
- `session-persistence/flush`: a durable local session log change for any configured session schedules a debounced sync even while it is running.
- Startup: a catch-up sync runs after `autoSyncStartDelayMs` (default 5 s) so a plugin reload or DSH start catches up immediately.
- Timer: every `autoSyncIntervalMinutes` (default 15 minutes), a sync runs as a fallback for workspace-only changes, including while a configured session is running.

Live snapshot behavior:

- before reading a live local session, the plugin asks `sessionPersistence.flush()` for a durability barrier;
- a concurrent append can leave the final zstd frame incomplete; only that trailing frame is dropped so every completed turn still syncs;
- the server plugin releases an idle live agent through its Cordis lifecycle effect, replaces the session file, and reattaches it;
- a running server session is never interrupted: files sync, the session snapshot is deferred, and a retry is scheduled after `autoSyncDeferredRetryMs` (default 60 s).

Display stability:

- live snapshots are trimmed to the last completed `turn/end`; while a local turn is running, the snapshot stays constant;
- comparison skips replacement when the staged snapshot and current server session match after ignoring trailing `session/end-seed` markers appended by resume;
- changed session files are copied beside the target and atomically renamed, so readers never see a truncated log;
- workspace membership is ensured before releasing a live agent, and the live agent is resumed immediately after the atomic swap;
- while the local session is running, live server replacement is throttled to at most once per `liveSessionMinReplaceIntervalMs` (default 120000 ms); when the local session becomes idle, the next sync refreshes immediately.

Guards:

- `autoSyncWhileRunning: false` restores the old pause-while-running behavior; the default is `true`;
- one sync operation at a time (manual commands share the same gate);
- minimum spacing `autoSyncMinIntervalMs` (default 30 s);
- a trigger that arrives during an in-flight sync schedules one follow-up;
- only local → server; `from-server` remains manual;
- auto sync only runs while the local DSH process is running.

```yaml
- id: video-generator-sync
  config:
    autoSync: true
    autoSyncWhileRunning: true
    autoSyncStartDelayMs: 5000
    autoSyncDebounceMs: 2000
    autoSyncMinIntervalMs: 30000
    autoSyncIntervalMinutes: 15
    autoSyncDeferredRetryMs: 60000
    liveSessionMinReplaceIntervalMs: 120000
    replaceLiveServerSession: true
```

`/video-sync status` shows whether auto sync is enabled, the configured session count, running/syncing state, the last success time, and the last error.

## Task handoff

`handoff/` contains two one-way spools:

```text
handoff/local-to-server/{tasks,state,results,attachments}
handoff/server-to-local/{tasks,state,results,attachments}
```

- **Auto-execution:** a task defaults to `autoExecute: true`. The receiving plugin claims it, creates a dedicated DSH task session, and sends the task prompt; the main synchronized session is never overwritten.
- **Sender-side approval:** if `requiresApproval: true`, the sender must include an approved record before the task is sent. The receiver validates the record and executes without asking its own user again. A missing or unapproved record marks the task `blocked` and creates no session.
- **Full tool access after approval:** approved task sessions use the `danger-full-access` permission preset and the plugin auto-allows execution-time approval requests. There is no tool whitelist; `approval.note` is audit metadata only.
- **Locally initiated transfer:** the server writes `.dsh-sync/pull/<signalId>.json`; the local plugin polls every 30 s, claims the signal, pulls the named task/result/artifact paths, and writes an ack. The server never pushes files to the local machine.
- **Durable state and retries:** `state/<taskId>.json` carries status, worker, session id, attempt and lease. Tasks are claimed atomically; expired leases can be retried within `maxAttempts`; terminal tasks are not re-run.
- **Cancel and reload recovery:** `/handoff cancel <taskId>` cancels a running task and records it as failed. After a plugin reload, the executor rehydrates live task sessions, re-registers their approval listener, and continues tracking them.
- **Result and artifact transfer:** the agent writes `result.json` under the task result directory. Declared artifacts are verified and included in the pull/push paths. Missing `result.json` is synthesized from the final assistant message as `needs_review`; missing declared artifacts downgrade a done result to `needs_review`.
- **Retention:** handoff records are pruned after 30 days when terminal; pull signals and acks after 7 days. Task sessions fall under the normal session retention policy.

Full protocol, examples and commands: [HANDOFF.md](docs/HANDOFF.md).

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
- **Task handoff:** no restart for sending, claiming, executing or returning a task. The executor uses the in-process `sessionController` to create a dedicated task session. If a plugin update is not picked up by HMR, toggle the plugin row off/on in Plugins; no DSH restart is required.
- **Live server session:** an idle live server session is released and replaced in-process; a running server session defers only its own snapshot while files and other configured sessions still sync.
- **Local DSH:** no restart for `to-server` or for plugin installation/update under HMR. Refresh an already-open page to see a newly imported session or a newly registered command.
- **Local computer:** no reboot is required for any of these operations.
- **`from-server`:** each configured session that is live in the local DSH is skipped; cold sessions are pulled. If every configured session is live locally, the command reports skipped.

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
    additionalSessionIds:
      - session-...
    syncWorkspaceSessions: true
    syncArchivedWorkspaceSessions: false
    archiveCleanupEnabled: true
    archiveCleanupDelayMinutes: 1440
    archiveCleanupRetryMinutes: 60
    archiveCleanupScanMs: 60000
    localWorkspaceId: ...
    serverWorkspaceId: ...
    incremental: true
    autoSync: true
    autoSyncWhileRunning: true
    autoSyncStartDelayMs: 5000
    autoSyncDebounceMs: 2000
    autoSyncMinIntervalMs: 30000
    autoSyncIntervalMinutes: 15
    autoSyncDeferredRetryMs: 60000
    liveSessionMinReplaceIntervalMs: 120000
    replaceLiveServerSession: true
    logToFile: false
    handoffEnabled: true
    handoffAutoExecute: true
    handoffTaskPermissionPreset: danger-full-access
    handoffAutoApproveTools: true
    handoffPullPollMs: 30000
    handoffSignalTtlMinutes: 10080
    handoffRetentionDays: 30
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

The 121 unit tests cover manifest hashing/diffing, empty-directory handling, non-ASCII incremental archives, session frame/path remapping, incomplete-tail and completed-turn snapshots, end-seed-aware comparison, idle live-session release, workspace session discovery, multi-session config/auto-sync targets, auto-sync triggers/guards/timers/startup/follow-up, archive-cleanup scheduling/tombstones/resync, startup reconciliation and registry-readiness retries, server cleanup markers and trigger guards, video range serving, Client renderer registration, session retention selection/backup/deletion, handoff approval/lease/signal/executor/poller behavior, handoff retention, guarded manual session cleanup and plugin command registration. The GitHub Actions workflow runs the same tests on Node.js 24.

Manual integration tests against a real server are described in [docs/USAGE.md](docs/USAGE.md#测试).

## Documentation

- [中文使用说明](docs/USAGE.md)
- [任务流转（Handoff）](docs/HANDOFF.md)
- [验收报告](docs/ACCEPTANCE.md)
- [实现细节](docs/DETAIL.md)
- [服务器会话清理策略](docs/RETENTION.md)

## License

No license file is included yet. Add one before redistributing or accepting external contributions if that is your intent.
