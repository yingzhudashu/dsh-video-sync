# 服务器会话与磁盘清理策略

## 当前审计（2027-01-01）

- 服务器根磁盘：59 GB，总使用约 15 GB，可用约 42 GB（26%）。
- DSH 状态目录 `/srv/deepseekharness-state`：约 9.7 MB。
  - `sessions/`：约 3.0 MB，共 4 个会话。
  - `attachments/`：空。
  - `cache/`：约 6.6 MB（含 session-search SQLite）。
  - `storages/`：约 72 KB。
- 服务器工作区 `/var/lib/deepseekharness/视频制作`：约 492 MB（项目素材/交付文件，不是 DSH 会话日志）。
- 其他较大占用（不属于 DSH 会话数据）：
  - `/var/lib/uma-agent`：约 957 MB
  - `/srv/backups`：约 875 MB（`uma-agent` 727 MB、`robotclaw` 148 MB）
  - `/var/lib/snapd`：约 476 MB
  - `/var/lib/apt`：约 328 MB
  - `/var/log/journal`：约 321 MB
  - `/var/lib/codex-assistant`：约 52 MB
  - `/var/backups/cleanup-20270101`：约 38 MB

结论：当前 DSH 会话数据很小（约 3 MB），清理会话不会立刻释放大量空间。真正占空间的是其他服务、备份、apt/snap 和 journal。会话保留策略用于防止未来增长；如要立即释放较多空间，应另行评估上述非 DSH 数据。

## 会话保留规则

从 v1.4.0 起，服务器端插件支持自动会话保留：

- 默认保留最近 **30 天**的会话；
- 同时始终保留最近 **20 个**会话（按会话文件 mtime）；
- 永远不自动删除：
  - 正在 live 的会话（存在 `session.lock` 或 live agent）；
  - 已 pinned 的会话；
  - 已 archived 的会话；
  - 配置的同步目标会话（`sessionId`）；
  - 最近 `sessionRetentionKeep` 个会话；
- 只有同时满足“超过 30 天”且“不在上述保护集”的会话才进入清理候选；
- 删除前先备份到 `/srv/deepseekharness-state/backups/session-retention/<timestamp>/<sessionId>/`，备份失败则跳过该会话；
- 删除通过运行中的 DSH `workspaceRegistry.deleteSession(sessionId)` 完成，保证会话持久化、工作区引用和 live holder 释放由 DSH 自己处理；
- 同时清理对应的投影缓存 `storages/session_projcache/sessions/<sessionId>.json`；
- 会话备份默认保留 14 天，之后自动清理。

## 自动执行

服务器端插件激活后：

- 启动延迟 60 秒执行一次；
- 之后每 24 小时执行一次；
- 不需要外部 cron，也不会重启 DSH；
- 当前服务器 profile 已开启该策略。

配置项：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `sessionRetentionEnabled` | `false`（服务器 profile 显式开启） | 是否启用会话保留 |
| `sessionRetentionDays` | `30` | 超过多少天视为“久远”；0 表示不按时间清理 |
| `sessionRetentionKeep` | `20` | 始终保留最近多少个会话 |
| `sessionRetentionIntervalHours` | `24` | 自动执行间隔；0 关闭定时器 |
| `sessionRetentionBackup` | `true` | 删除前是否备份 |
| `sessionRetentionBackupDays` | `14` | 会话备份保留天数 |
| `sessionRetentionBackupDir` | `/srv/deepseekharness-state/backups/session-retention` | 备份目录 |
| `sessionRetentionStartDelayMs` | `60000` | 启动后首次执行延迟 |

## Handoff 任务记录保留

从 v1.5.0 起，任务流转也会产生持久文件，需要一并清理：

- 每个 spool 的 `tasks/`、`state/`、`results/`、`attachments/` 默认保留 **30 天**；
- 只清理终态（`done`、`needs_review`、`failed`、`blocked`、`canceled`、`expired`）或 `awaiting_manual` 且超过保留期的任务记录；
- `pending`、`claimed`、`running` 的任务永不清理；
- 清理范围包括任务书、state、结果和附件；工作区中的项目产物不在此范围；
- 拉取信号和 ack 默认保留 **7 天**；信号本身默认 7 天过期；
- 服务器启动后 15 秒执行一次清理，之后每 60 分钟执行一次；
- 任务专用会话本身由上面的会话保留策略管理（默认 30 天 + 最近 20 个，保护 live/pinned/archived/目标会话）。

相关配置：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `handoffRetentionDays` | `30` | 终态任务记录保留天数；0 表示不清理 |
| `handoffCleanupIntervalMinutes` | `60` | handoff 清理间隔（分钟） |
| `handoffSignalRetentionDays` | `7` | 信号和 ack 保留天数 |
| `handoffSignalTtlMinutes` | `10080` | 信号有效期（7 天） |
| `handoffSignalRecoveryMinutes` | `5` | 服务器补写缺失信号的间隔 |

## 手动删除测试会话（v1.5.1+）

自动保留只处理超过 30 天的冷会话；测试会话通常很新，且可能仍被 live Agent 持有写句柄，自动策略不会删除它们。v1.5.1 提供显式、受保护的清理控制：

- 请求目录：`<workspace>/.dsh-sync/delete-session/`；
- 请求文件：`<requestId>.json`，字段 `sessionId`、`reason`，可选 `archiveLive: true`；
- 插件每 3 秒扫描；本地和服务器都支持；
- 保护规则：
  - 拒绝配置的主目标 `sessionId`；
  - 拒绝 pinned 会话；
  - live 会话不会被删除；
- 对 live 会话：
  - 若 `archiveLive: true`，调用 `workspaceRegistry.archiveSession(sessionId, { stopActivity: true })` 隐藏会话；
  - 请求文件保留；下次 DSH 启动后会话变冷，插件自动调用 `workspaceRegistry.deleteSession(sessionId)` 删除；
  - 如果未设置 `archiveLive`，只保留请求、不归档；
- 对冷会话：直接删除，清理投影缓存，写 `ok: true` 的 ack；
- 请求处理完成后删除，ack 留在同目录，便于审计；
- v1.5.2 起，同一进程内已经延迟的请求不会每 3 秒重复归档或重复写 ack；只有进程重启或会话变冷后才再次处理；
- 为什么需要 DSH 重启：live Agent 持有会话写句柄，`workspaceRegistry.deleteSession` 会拒绝；无法在不释放 Agent 的情况下安全删除。服务器/本地 DSH 重启后，清理控制会自动完成删除。

示例请求：

```json
{
  "sessionId": "session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "reason": "cleanup test sessions",
  "archiveLive": true
}
```

## 手动命令（服务器端）

```text
/video-sync status
/video-sync prune-dry
/video-sync prune

/handoff prune-signals
```

- `prune-dry`：只列出符合清理条件的会话，不删除、不备份；
- `prune`：立即执行一次清理（仍遵守 live/pinned/archived/目标/最近 N 个保护）；
- `status`：显示 retention 是否启用、保留天数/数量与执行间隔。
- `/handoff prune-signals`：立即按 `handoffSignalRetentionDays` 清理旧信号和 ack。

## 当前结果

- 2027-01-01 16:40 清理后，服务器只剩主目标会话 `session-fcd0e2db-bb3e-4092-bc79-f0600ad5c3a3`；服务器“视频制作”工作区只保留该会话，“测试”工作区为空；DSH 状态约 10 MB。
- 本地 VideoGenerator 工作区保留主目标 `session-fcd0e2db-...`；3 个测试任务会话已归档并写入下次启动删除请求，位于 `D:\AIhub\VideoGenerator\.dsh-sync\delete-session\`，在下次本地 DSH 启动时自动删除。
- 验收阶段的服务器/本地 handoff 任务记录、信号、ack 和 `handoff-smoke*` 测试产物已清理；测试会话/任务记录不再占用服务器空间。
- 自动保留策略仍有效：后续超过 30 天且未被保护/固定/归档的冷会话会按上述规则清理。

## 不在自动清理范围内

- `projects/` 下的项目素材、视频、审阅记录：属于用户工作数据，不随会话清理删除；
- `tmp/` 下当前审阅/事务产物：属于工作区文件，需要单独制定保留策略；
- `/var/backups`、`/srv/backups`、journal、apt/snap 等非 DSH 数据：未纳入本策略；
- `handoff-smoke/`、`handoff-smoke-local/` 等工作区产物，以及 `projects/` 下的任务产物：属于项目文件，不随 handoff 记录清理；
- 搜索索引缓存：DSH 的 session-search 会对不存在的会话做 absent 清理；本策略不直接删除 SQLite 文件。

如需进一步释放磁盘，建议按“先审计、后备份、再删除”的顺序单独处理：

1. 旧 `/var/backups` / `/srv/backups`（保留最近 N 份）；
2. `journalctl --vacuum-time=14d`；
3. `apt-get clean` / 旧 snap 版本；
4. 服务器工作区中不再需要的旧 `tmp/` 审阅产物（需项目负责人确认）。
