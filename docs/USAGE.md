# 使用说明

本文说明如何在本地 DSH 与服务器 DSH 之间同步 VideoGenerator 工作区和指定会话，并回答“是否必须重启”。

## 先回答：需要重启吗？

| 操作 | 本地电脑 | 本地 DSH 进程 | 服务器 DSH 进程 | 页面 |
|---|---|---|---|---|
| 安装或更新同步插件 | 不需要 | 不需要（启用 HMR 时） | 不需要（`web` profile 重新组合） | 刷新已打开的页面 |
| `/video-sync to-server` | 不需要 | 不需要 | **不需要**，插件在进程内挂载会话 | 刷新服务器页面查看新会话 |
| 自动同步（开启后） | 不需要 | 不需要 | **不需要**，仍走进程内挂载 | 刷新服务器页面查看新内容 |
| `/video-sync from-server` | 不需要 | 跳过本地 live 会话，只拉取冷会话 | 不需要 | 刷新或重新打开本地会话 |
| 任务流转（`/handoff`） | 不需要 | 不需要；若更新后命令未出现，禁用再启用插件行触发重载 | 不需要 | 任务会话会出现在对应工作区，刷新页面查看 |
| 首次手动导入（插件出现之前） | 不需要 | 不需要 | 曾为首次手动导入重启过一次 | — |

结论：

- **本地电脑不需要重启。**
- **本地 DSH 正常不需要重启。** 插件安装/更新走 profile 重新组合和 HMR；`to-server` 只读取本地工作区与会话文件。
- **服务器 DSH 不需要重启。** 服务器插件通过 `workspaceRegistry.get(workspaceId).attachSession(sessionId)` 在现有进程中挂载会话。
- 需要的是**刷新页面**：已打开的 DSH 页面刷新后，才会显示新注册的命令或新导入的会话。
- `from-server` 会跳过本地 live 的会话，只拉取冷会话；如果所有配置会话都在本地 live，会返回 skipped。需要拉取某个 live 会话时，先关闭它或从另一个本地会话执行。这是本地写入安全要求，不是服务器重启，也不是电脑重启。
- 自动同步默认关闭；开启后**本地配置的会话 running 时也会持续同步文件与已完成轮次的会话快照**。它只做本地→服务器，不自动拉回。服务器端若目标会话空闲（live 但 idle），插件会在进程内释放旧句柄、替换快照并重新挂载；若服务器端正在运行，则先同步文件，会话快照延后重试。

## 工作方式

本地插件：

1. 计算本地工作区 manifest（路径、类型、大小、SHA-256）。
2. 通过 SSH 在服务器上生成同一筛选范围的 manifest。
3. 只上传缺失或变化的文件/目录；空目录也会同步。
4. 只重写会话 zstd 日志的第一个 header frame，把 `cwd` 映射到服务器工作区；后续 frames 原样保留。
5. 把会话快照暂存到 `.dsh-sync/session-<nonce>.zstd`，写入 `.dsh-sync/attach.json` 触发器。

服务器插件：

1. 轮询 `.dsh-sync/attach.json`。
2. 若目标会话 live 且 idle，通过其 Cordis lifecycle effect 释放旧 agent，替换会话文件；若正在运行则只同步文件并延后会话快照。
3. 在 DSH 进程内调用 `workspaceRegistry.get(workspaceId).attachSession(sessionId)`。
4. 写回 `.dsh-sync/attach-result.json`，本地端看到 `ok: true` 后结束。

## 安装

### 本地 DSH

将本仓库目录放到本地任意位置，例如：

```text
C:\Users\<you>\Documents\dsh-video-sync
```

在 DSH 的 **Plugins → Add plugin** 中选择该目录，或使用 Plugin Manager 的 `install_bundle`，目标是该包的绝对目录。

安装成功后：

- 插件行是 `include:video-generator-sync`；
- 包名是 `@local/video-generator-sync`；
- 插件管理器的 `application` 应为 `applied`；
- 刷新一次 DSH 页面，在会话输入 `/video-sync status`。

如果命令没有出现，先刷新页面；仍没有时检查 Plugins 页面中该插件是否 enabled。当前 base profile 已启用 HMR，通常不需要重启 DSH 进程。

### 服务器 DSH（`web` profile）

把同一个包复制到服务器，例如 `/opt/dsh-video-sync`，然后：

1. 在服务器 profile 的 `node_modules/@local/` 下建立指向该目录的符号链接：
   `video-generator-sync -> /opt/dsh-video-sync`。
2. 在 profile 的 `package.json` 中：
   - `dependencies` 增加 `"@local/video-generator-sync": "link:/opt/dsh-video-sync"`；
   - `dsh.profile.bundles` 增加 `"@local/video-generator-sync"`。
3. 保存 `package.json`。DSH 的 profile 监听会触发重新组合；插件在 Linux 上自动进入 server 模式。
4. 检查：
   - `systemctl show deepseekharness.service -p MainPID -p ActiveState -p NRestarts`；
   - 正常情况下 MainPID 不变、`NRestarts=0`、状态 active；
   - 工作区下出现 `.dsh-sync/` 目录，说明服务器插件已激活。

如果服务器没有 pnpm，手工链接即可；不要为此安装一整套包管理器。若 profile 未启用 HMR，则首次加载或更新需要下一次正常重启，但日常 `to-server` 仍然不需要重启。

## 配置

默认值在 `lib/config.js`。可以通过 DSH 插件配置覆盖（row id 为 `video-generator-sync`）：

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
    replaceLiveServerSession: true
    handoffEnabled: true
    handoffAutoExecute: true
    handoffTaskPermissionPreset: danger-full-access
    handoffAutoApproveTools: true
    handoffPullPollMs: 30000
    handoffSignalTtlMinutes: 10080
    handoffRetentionDays: 30
```

常用配置：

| 字段 | 说明 |
|---|---|
| `server` | 本地 SSH 别名，默认 `robotclaw-server` |
| `localRoot` / `localCwd` | 本地工作区路径和会话 header 的 `cwd` |
| `serverRoot` / `serverCwd` | 服务器工作区路径和会话 header 的 `cwd` |
| `sessionId` | 要同步的 DSH 会话 ID |
| `additionalSessionIds` | 额外要加入同步队列的会话 ID 列表；主 `sessionId` 始终在队列中 |
| `syncWorkspaceSessions` | 为 `true` 时自动把配置工作区下所有未归档普通会话加入同步队列；新会话无需手动加 ID |
| `syncArchivedWorkspaceSessions` | 是否也同步已归档会话（包括显式主目标和额外会话），默认 `false`；归档测试会话通常不应同步 |
| `archiveCleanupEnabled` | 本地归档后是否延迟清理服务器副本，默认 `false`；本地 profile 建议开启 |
| `archiveCleanupDelayMinutes` | 归档后等待多久再清理服务器副本，默认 `1440`（24 小时）；`0` 表示到期立即执行 |
| `archiveCleanupRetryMinutes` | 服务器会话运行中或清理失败后的重试间隔，默认 `60` 分钟 |
| `archiveCleanupScanMs` | 清理队列扫描间隔，默认 `60000` 毫秒；`0` 关闭定时扫描 |
| `localWorkspaceId` / `serverWorkspaceId` | 本地/服务器工作区 ID |
| `serverSessionRoot` | 服务器 DSH 会话根目录 |
| `serverSessionProjectDir` | 服务器 DSH 为工作区路径编码出的 session 子目录 |
| `syncDirs` | 需要同步的相对目录 |
| `exclude` | 排除模式（按路径段匹配，支持 `*`） |
| `incremental` | `false` 时强制全量 tar 传输，用于排查问题 |
| `autoSync` | 是否开启自动本地→服务器同步，默认 `false` |
| `autoSyncWhileRunning` | 目标会话 running 时是否继续同步，默认 `true`；设为 `false` 恢复旧的暂停行为 |
| `autoSyncStartDelayMs` | 插件启动/重载后的补同步延迟，默认 5000 |
| `autoSyncDebounceMs` | 回合结束/日志 flush 后的防抖毫秒数，默认 2000 |
| `autoSyncMinIntervalMs` | 两次自动尝试的最小间隔，默认 30000 |
| `autoSyncIntervalMinutes` | 定时兜底间隔（分钟），默认 15；0 关闭定时器 |
| `autoSyncDeferredRetryMs` | 会话快照被服务器延后时的重试间隔，默认 60000 |
| `liveSessionMinReplaceIntervalMs` | 本地会话 running 时，服务器 live 会话最多多久替换一次，默认 120000（2 分钟）；本地回合结束后立即刷新 |
| `replaceLiveServerSession` | 是否允许释放空闲的 live 服务器会话并替换快照，默认 `true`；正在运行的服务器会话始终不打断 |
| `logToFile` | 是否把插件日志追加到 `<root>/.dsh-sync/plugin.log`，默认 `false` |
| `sessionRetentionEnabled` | 是否启用服务器会话保留；默认 false，服务器 profile 已开启 |
| `sessionRetentionDays` | 会话保留天数，默认 30；0 不按时间清理 |
| `sessionRetentionKeep` | 始终保留最近多少个会话，默认 20 |
| `sessionRetentionIntervalHours` | 自动清理间隔（小时），默认 24；0 关闭定时器 |
| `sessionRetentionBackupDays` | 会话备份保留天数，默认 14 |
| `handoffEnabled` | 是否启用任务流转，默认 `true` |
| `handoffAutoExecute` | 是否自动执行新任务，默认 `true` |
| `handoffTaskPermissionPreset` | 任务会话权限预设，默认 `danger-full-access` |
| `handoffAutoApproveTools` | 是否自动放行任务会话的执行期审批，默认 `true` |
| `handoffPullPollMs` | 本地拉取信号轮询间隔，默认 30000 |
| `handoffSignalTtlMinutes` | 信号有效期（分钟），默认 10080（7 天） |
| `handoffRetentionDays` | 终态任务记录保留天数，默认 30 |

完整的任务流转配置、审批规则、信号协议和故障排查见 [HANDOFF.md](HANDOFF.md)。

## 命令

本地：

```text
/video-sync status
/video-sync to-server
/video-sync from-server
/video-sync cleanup <sessionId>
/video-sync cleanup list
/video-sync cleanup cancel <sessionId>
/video-sync resync <sessionId>

/handoff send <task.json>
/handoff list
/handoff status <taskId>
/handoff result <taskId>
/handoff run <taskId>
/handoff retry <taskId>
/handoff cancel <taskId>
/handoff pull
/handoff push
```

服务器：

```text
/video-sync status
/video-sync refresh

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

`status` 会输出插件版本、本地/远端大小、会话文件、触发器状态、自动同步和归档清理状态。`refresh` 重新把配置的会话挂到配置的工作区。`cleanup` 立即清理指定会话的服务器副本；`cleanup list` 查看待清理/已清理记录；`cleanup cancel` 取消尚未执行的清理；`resync` 清除服务器已清理标记和本地抑制状态，并允许下次同步恢复该会话。

## 自动同步（可选，默认关闭）

确认开启自动同步后，在本地插件配置中设置：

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

触发逻辑：

1. 监听 `agent/status`：任意配置会话进入 `running` 或 `idle` 后，等待 `autoSyncDebounceMs`（默认 2 秒）再执行 `to-server`。
2. 监听 `session-persistence/flush`：任意配置会话的持久化日志发生变化时标记 dirty，并在 running 或 idle 时都可防抖触发。
3. 启动补同步：插件启动/重载后等待 `autoSyncStartDelayMs`（默认 5 秒）执行一次，立即追平。
4. 定时兜底：每 `autoSyncIntervalMinutes`（默认 15 分钟）执行一次，用于捕获不产生会话事件的本地工作区文件变化，running 时也生效。

运行中会话的快照：

- 读取本地会话前先调用 `sessionPersistence.flush()` 等待持久化屏障；
- 并发追加可能让最后一个 zstd frame 不完整，插件只丢弃这个尾部不完整 frame，之前的已完成轮次照常同步；
- live 快照会裁剪到最后一个已完成回合（`turn/end`）：本地回合运行期间服务器快照保持不变，不会因为当前轮次的中间状态反复替换；回合结束后下一次同步才加入这个完整回合；
- 服务器端目标会话 live 且 idle 时，插件先确保工作区成员存在，再释放旧 agent、用“同目录临时文件 + 原子 rename”替换会话文件、重新挂载，并立即恢复 live agent；
- 服务器会比较暂存快照与当前会话；相同（忽略恢复时追加的尾部 `session/end-seed` 标记）则返回 `unchanged`，不释放、不替换、不重挂；
- 本地会话 running 时，服务器 live 会话的替换按 `liveSessionMinReplaceIntervalMs`（默认 2 分钟）节流，文件仍每轮同步；本地回合结束后立即刷新；
- 服务器端目标会话正在运行时不打断：文件照常同步，会话快照延后，并在 `autoSyncDeferredRetryMs` 后重试。

保护：

- 默认在配置会话 `running` 时继续同步；`autoSyncWhileRunning: false` 可恢复旧的暂停行为；
- 同一时间只允许一个同步操作，手动 `/video-sync to-server` / `from-server` 也共用这个锁；
- 两次自动尝试之间至少间隔 `autoSyncMinIntervalMs`（默认 30 秒）；
- 同步进行中到达的新触发会合并为一次 follow-up；
- 只做本地→服务器，不做自动拉回；
- 自动同步只在本地 DSH 进程运行期间生效。DSH 关闭后不会触发；需要脱离 DSH 的定时任务，要另外做独立 CLI + 系统计划任务；
- 单写者原则仍然有效：自动同步开启时，不要在服务器端同时编辑同一会话；服务器端若正在运行，插件只同步文件、不替换会话。

`/video-sync status` 会显示 `auto sync: enabled/disabled`、配置会话数量、running/syncing 状态、上次成功时间和上次错误。

## Video Generator 工作区所有会话自动同步（v1.9.0）

工作区文件本来就是共享同步的；会话历史快照现在可以按工作区自动加入队列。在本地和服务器 profile 的 `video-generator-sync` 配置中开启：

```yaml
syncWorkspaceSessions: true
syncArchivedWorkspaceSessions: false
```

规则：

- 自动发现 `localWorkspaceId` 对应工作区中所有**未归档、非 subagent** 的普通会话；
- 新会话创建后无需手动加 ID，下一次自动同步/手动 `to-server` 就会上传并挂载到服务器工作区；
- 已归档会话默认不同步（包括主目标和 `additionalSessionIds`）；`syncArchivedWorkspaceSessions: true` 可包含它们；
- `additionalSessionIds` 仍保留，用于显式加入不属于该工作区的特殊会话；
- 服务器保留策略和旧的 `.dsh-sync/delete-session` 手动清理控制会保护目标工作区中的所有会话（以及显式同步会话）；需要删除同步副本时使用下面的显式归档清理/手动清理；
- `from-server` 会跳过服务器上不存在的会话和本地 live 会话。

同步顺序：每轮先同步一次共享文件，再按主 `sessionId`、显式额外会话、工作区发现的顺序逐个上传会话快照；服务器逐个替换并挂载。某个服务器会话正在运行时只延后它自己的快照，其他会话和文件继续同步。

如果需要手动指定（例如会话不在目标工作区）：

```yaml
additionalSessionIds:
  - session-63ed714f-0c9c-4763-9f21-f784a4560a83
```

修改配置后重载插件（Plugins 里禁用再启用 `include:video-generator-sync`），启动 5 秒补同步会把新会话上传并挂载；`/video-sync status` 会显示 `workspace session discovery: enabled` 和当前发现到的会话数量。

## 本地归档后的延迟清理与恢复（v1.10.0）

本地归档一个同步会话时：

1. 该会话立即从同步队列中移除，后续自动同步、`to-server` 和 `from-server` 都不会再处理它；
2. 如果 `archiveCleanupEnabled: true`，本地在 `.dsh-sync/archive-cleanup.json` 写入待清理记录，等待 `archiveCleanupDelayMinutes`（默认 24 小时）；
3. 到期后本地插件通过受控触发请求服务器删除副本。服务器会话正在运行时会延后并重试，不会打断运行中的任务；空闲 live 会话会先释放再删除；
4. 删除成功后服务器写入 `.dsh-sync/cleaned-sessions.json` 标记，本地记录 `cleaned`；此后即使本地归档状态被取消或同步状态丢失，服务器也不会被旧快照重新创建；
5. 在延迟到期前取消归档，会自动取消待清理记录；已经清理的会话不会被自动恢复。

插件激活时会等待 `workspaceRegistry` 初始化完成，再扫描当前工作区中已经归档的同步会话；尚未记录且符合条件的历史归档会话会按同样的延迟加入清理队列。这样升级插件前已经归档的会话也不会一直留在服务器，启动竞态也不会误取消待清理记录。

手动操作：

```text
/video-sync cleanup <sessionId>        # 立即清理服务器副本
/video-sync cleanup list               # 查看待清理/已清理记录
/video-sync cleanup cancel <sessionId> # 取消尚未执行的清理
/video-sync resync <sessionId>         # 清除服务器标记和本地抑制状态，允许重新同步
```

`resync` 会在本地会话仍处于归档状态时尝试取消归档；服务器标记清除成功后才移除本地抑制记录。清理后的会话不会在下一次自动同步中回传；需要恢复时先执行 `resync`，再运行 `/video-sync to-server`。

如果服务器会话正在运行，`cleanup` 会进入重试队列并立即抑制同步；可以用 `cleanup list` 查看原因。当前服务器 `syncWorkspaceSessions: true` 时，旧的自动保留和 `.dsh-sync/delete-session` 清理仍会保护目标工作区；新的显式 `cleanup` 是专门删除同步副本的入口。

## 任务流转（Handoff）

`handoff/` 采用两个单向 spool，避免双方同时写同一文件：

```text
handoff/local-to-server/{tasks,state,results,attachments}
handoff/server-to-local/{tasks,state,results,attachments}
```

核心规则：

- **自动执行默认开启**：任务默认 `autoExecute: true`，接收方自动领取、创建任务专用会话并投递任务。
- **审批在发送前完成**：`requiresApproval: true` 的任务必须由发送方带有效审批记录；接收方只校验记录，不再二次审批。缺少审批记录会标记 `blocked`，不创建会话。
- **审批通过后不限制工具**：任务会话默认使用 `danger-full-access`，插件自动放行执行期审批请求；不设工具白名单，`approval.note` 仅作审计。
- **本地主动拉取**：服务器写 `.dsh-sync/pull/<signalId>.json`，本地每 30 秒轮询、领取、拉取并写 ack。服务器不会主动连接本地。
- **任务专用会话**：不覆盖主同步会话；任务会话出现在对应工作区，受会话保留策略管理。
- **可取消与重载恢复**：运行中的任务可用 `/handoff cancel <taskId>` 取消；插件重载后会接管 live 任务会话并重新注册审批监听器。
- **结果可验证**：Agent 写 `result.json`，插件校验声明的产物；缺少 `result.json` 会从最后一条 assistant 消息生成 `needs_review` 结果；声明的产物缺失会把 `done` 降级为 `needs_review`。
- **产物传输**：`result.json` 中声明的、未被排除规则排除的产物路径会加入拉取/回传路径。

最小示例：在本地写 `handoff/local-to-server/drafts/task.json`：

```json
{
  "title": "生成 SH03 预演",
  "objective": "按提示词和参考图生成 1 张 1536×864 预演，并验证尺寸。",
  "inputs": ["projects/time-race-across-stories/..."],
  "acceptance": ["输出文件存在", "尺寸和 SHA-256 记录在 result.json"],
  "autoExecute": true,
  "requiresApproval": false
}
```

然后执行 `/handoff send handoff/local-to-server/drafts/task.json`。服务器会自动执行，完成后写拉取信号；本地轮询到信号后拉取结果，用 `/handoff result <taskId>` 查看。

需要审批时：

```json
{
  "title": "调用外部 API 生成并发布",
  "objective": "...",
  "requiresApproval": true,
  "approval": {
    "approved": true,
    "approvedBy": "local-user",
    "approvedAt": "2027-01-01T14:25:00+08:00",
    "approvalId": "approval-20270101-001",
    "note": "允许调用 API、写入项目素材并执行发布"
  }
}
```

完整协议、信号格式、状态机、附件和所有命令见 [HANDOFF.md](HANDOFF.md)。

## 服务器会话清理

服务器端支持按保留窗口自动清理久远会话，详细规则、当前磁盘审计和备份策略见 [RETENTION.md](RETENTION.md)。

服务器端命令：

```text
/video-sync prune-dry
/video-sync prune
```

默认保留最近 30 天和最近 20 个会话；live、pinned、archived、同步目标会话永不自动删除；删除前会备份到 `/srv/deepseekharness-state/backups/session-retention`。当前审计中 DSH 会话数据约 3 MB（4 个会话，均不到 1 天），没有符合条件的旧会话，因此未删除任何会话。

### 手动删除测试会话（v1.5.1+）

自动保留只处理超过 30 天的冷会话。测试会话通常很新，而且可能仍被 live Agent 持有写句柄，自动策略不会删除。v1.5.1 增加了显式、受保护的清理控制：

- 在 `<工作区>/.dsh-sync/delete-session/` 写入 `<requestId>.json`：

```json
{
  "sessionId": "session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "reason": "cleanup test sessions",
  "archiveLive": true
}
```

- 插件每 3 秒扫描；本地和服务器都支持；
- 拒绝主目标会话和 pinned 会话；
- live 会话不会直接删除：若 `archiveLive: true`，先归档隐藏，请求保留；下次 DSH 启动、会话变冷后再自动删除；
- 冷会话直接通过 `workspaceRegistry.deleteSession` 删除并清理投影缓存；
- 处理结果写在同目录的 `<requestId>.ack.json`。
- v1.5.2 起，同一进程内已延迟的请求不会每 3 秒重复处理；重启或会话变冷后才会再次处理。

live 会话不能在不释放 Agent 的情况下安全删除，因此服务器/本地 DSH 需要一次正常重启才能完成 live 测试会话的最终删除。重启后无需人工操作。

## 文件链接修复

DSH 会把 Markdown 链接、图片和 `present` 交付文件记录为绝对路径。只同步会话 header 的 `cwd` 时，这些路径仍指向旧机器，预览会显示“File not found. It may have been moved or deleted.”。

现在同步会同时改写会话日志中所有属于工作区根目录的绝对路径：

- Markdown 链接和图片（`[说明](<D:/...>)`、`![说明](<...>)`）；
- `deliverables/presented` 的交付文件路径；
- 工具结果里的 `<path>...</path>`；
- 工具调用参数及其他事件字符串中的路径。

映射是双向的：本地→服务器使用 `localRoot → serverRoot`，服务器→本地使用反向映射。工作区之外的路径（临时目录、无关用户目录、`D:/...` 这类被省略的展示链接）不会被改写，在另一端可能仍然不可用。

另外，每轮的“改动文件”卡片依赖 Host 内存中的快照，Host 重启或跨机同步后本来就不会重现；这不是路径改写失败。已交付文件和 Markdown 链接会正常恢复。

### 服务器端会话仍在 live 时

DSH 会把已经打开的服务器会话保留在内存中并持有 `session.lock`。v1.6.0 起，本地 `to-server` 不再因为服务器会话 live 而拒绝同步：

- 服务器端目标会话 **live 且 idle**：服务器插件先确保工作区成员存在，再通过该会话的 Cordis lifecycle effect 释放旧 agent，用“同目录临时文件 + 原子 rename”替换会话文件，重新挂载并立即恢复 live agent；不需要重启服务器 DSH；
- 服务器先比较快照 SHA-256，内容未变时直接返回 `unchanged`，不释放、不替换、不重挂；
- 本地会话 running 时，live 服务器会话的替换按 `liveSessionMinReplaceIntervalMs`（默认 2 分钟）节流；文件仍持续同步，本地回合结束后立即刷新；
- 服务器端目标会话 **正在运行**：文件继续同步，会话快照延后，避免打断服务器上的执行；后续同步会自动重试；
- 替换后服务器页面如果仍显示旧内存历史，刷新页面即可看到新快照。

`replaceLiveServerSession: false` 可以关闭“释放空闲 live 会话并替换快照”的行为；正在运行的服务器会话在任何配置下都不会被打断。

### 页面上的会话短暂消失或闪烁

v1.8.0/v1.8.1 已针对该问题做了多层保护：live 快照裁剪到最后一个已完成回合、内容未变不替换（忽略尾部 `session/end-seed`）、原子替换避免读到半截文件、替换前保持工作区成员、替换后立即恢复 live 会话。本地 running 期间服务器快照通常保持不变，不会反复释放/重挂；如果已完成回合快速变化，live 替换仍按 `liveSessionMinReplaceIntervalMs`（默认 2 分钟）节流，文件始终约每 30 秒同步。如果仍观察到明显闪烁，检查服务器日志中的 `server session released` / `server session resumed` 配对；可以调大 `liveSessionMinReplaceIntervalMs`，或在不需要服务器实时会话历史时设为 `replaceLiveServerSession: false`（文件仍同步）。

## 视频预览

在文件树、Markdown 链接或 `present` 卡片中打开视频文件时，右侧 Sidebar 会使用视频渲染器。Host 注册经过鉴权的 `GET|HEAD /api/video?path=<绝对路径>` 路由并支持字节范围请求；Client 使用浏览器原生 `<video controls>` 播放。桌面端 `dsh-app://app` 页面和服务器网页版都使用同一套路由。

支持的扩展名：`.mp4`、`.m4v`、`.webm`、`.mov`、`.ogv`、`.ogg`。

播放能力仍取决于浏览器支持的编码：MP4 的 H.264/AAC 和 WebM 的 VP8/VP9 兼容性最好；部分 `.mov` 或特殊编码的 `.mp4` 可能无法在浏览器中播放。MKV/AVI 不会被该渲染器认领。无法解码时，使用“打开方式”交给系统播放器。

该路由只读取视频文件，要求登录态；不改变工作区文件，也不会上传文件到外部服务。桌面端和服务器网页版都需要刷新一次页面，让新的 Client 渲染器生效。

## 推荐流程（交替式单写者）

同一会话同一时间只在一端继续运行。

### 本地 → 服务器

1. 本地工作完成，停止对工作区的写入。
2. 在本地执行 `/video-sync to-server`。
3. 等待返回 `Files: ...` 和 `Session: ... attached ...`。
4. 刷新服务器 DSH 页面，打开对应会话继续。
5. 本地不要再继续写同一会话，直到下一次明确 handoff。

### 服务器 → 本地

1. 确保本地目标会话是冷的（没有 live agent）。
2. 在本地另一个会话执行 `/video-sync from-server`；插件会跳过本地 live 的会话，只拉取冷会话。
3. 插件拉取变化的文件、空目录和会话文件，写回本地会话目录，并保留 `.bak` 备份。
4. 刷新本地 DSH 页面或重新打开目标会话。

`from-server` 会跳过本地 live 的会话；如果所有配置会话都在本地 live，会返回 skipped。关闭需要拉取的会话，或从另一个本地会话执行；电脑本身不需要重启，服务器也不需要重启。

## 增量同步与首次传输

- 首次同步当前约 384 MB 的工作区需要完整传输；在这条连接上实测约 11 分钟。
- 之后的 `to-server` 只传变化文件和会话日志；实测无文件变化时约 8 秒。
- `from-server` 同样只拉取与服务器不同的文件；目标目录中本地独有的文件不会被删除；每个配置会话分别处理，live 的会话跳过。
- 空目录会作为 manifest 条目同步。
- 传输完成后会重新读取目标 manifest 并比对；不一致会报错，不会假装成功。
- 不删除目标端独有的文件，不跟随符号链接。需要精确镜像时，请另行清理目标端独有文件。

## 测试

仓库自带单元测试：

```text
npm test
npm run check
```

GitHub Actions 会在 Node.js 24 上运行相同测试。

完整的验收矩阵、真实端到端证据和已知边界见 [ACCEPTANCE.md](ACCEPTANCE.md)。

本次发布前的实际验证包括：

- 本地插件通过 Plugin Manager 安装，`application: applied`，插件行 enabled/active；
- 服务器插件安装/更新后 `deepseekharness.service` MainPID 不变、`NRestarts=0`；
- `/video-sync to-server` 首次全量同步后，增量同步实测 8–9 秒；服务器 ack 为 `ok: true`；
- 服务器 `workspace.json` 的“视频制作”工作区包含目标会话；
- `from-server` 在隔离的本地 DSH home/root 上验证：
  - 全量拉取 1107 个文件 / 398,915,878 字节；
  - 增量拉取只更新变化文件，并能创建服务器上的空目录；
  - 无变化时返回 `already up to date`；
  - 会话 header 的 `cwd` 正确映射回本地；
  - live 目标会话会被拒绝覆盖；
- 排除的配音/模型/试听目录、`output/`、`tmp/archive/` 均未出现在服务器同步目录。
- 自动同步单元测试覆盖：running/idle 触发、running 时 flush、`autoSyncWhileRunning: false`、多会话目标、工作区会话动态发现、session flush 防抖、启动补同步、同步中 follow-up、15 分钟定时兜底、并发/跳过结果、dispose 清理。
- 会话快照测试覆盖：不完整尾帧丢弃、空闲 live agent 释放、运行中 agent 不打断、非 ASCII/含空格文件名的增量归档。
- 任务流转单元测试覆盖：默认自动执行、发送前审批、缺少审批 blocked、审批后不限制工具、任务会话创建与提示词投递、结果回退、产物缺失降级、超时取消、lease/重试/幂等、拉取信号领取/ack/过期、handoff 保留清理。
- 任务流转单元测试还覆盖：agent 作用域/global prepend 审批监听、插件重载后接管运行中任务、`/handoff cancel` 和取消控制文件。
- 任务流转端到端实测（2027-01-01）：
  - 本地→服务器：服务器自动创建任务会话 `session-59330f81-9c91-4305-a631-5454421de4d8`，任务 `done`，本地拉取结果和产物；
  - 服务器→本地：本地自动创建任务会话 `session-3d9f199d-8fb5-4ed1-b75b-257bdfd4e702`，任务 `done`，本地把结果和产物推回服务器；
  - 本地 `/handoff send`：通过真实 SSH 推送任务 `task-send-smoke-001`，服务器自动创建任务会话 `session-26514fdc-ab93-41ed-ae51-2d7ffbdb59b4`，任务 `done`，本地拉取结果和产物；
  - 审批路径：`task-approval-smoke-004` 使用 `workspace-write` 预设和发送方审批记录，执行期 4 次 `bash` 审批全部自动放行，任务 `done`；
  - 缺少审批的任务被标记 `blocked`，未创建会话、未调用模型；
  - 服务器插件 `1.5.0` 热加载，MainPID 不变、`NRestarts=0`。
- 文件链接修复：服务器会话中旧的本机完整路径为 0；`present` 交付路径和 Markdown 链接已改写为服务器工作区路径。
- 服务器 live 会话处理：v1.6.0 起空闲 live 会话在进程内释放并替换；v1.7.0 支持多个配置会话逐个替换/挂载。
- 视频预览：Client 视频渲染器在本地页面注册为 active；Range/HEAD/206/416 路由测试通过。

## 故障排查

### 看不到 `/video-sync`

刷新页面；确认插件行 `include:video-generator-sync` 为 enabled。必要时查看插件管理器日志。不要先重启整个 DSH。

### `to-server` 报服务器没有 ack

确认服务器 `web` profile 已安装插件并激活，服务器工作区下存在 `.dsh-sync/`。服务器插件更新后，需要触发一次 profile 重新组合（修改 profile patch/manifest，或通过 Plugin Manager）；不需要重启服务。检查：

```text
systemctl show deepseekharness.service -p MainPID -p ActiveState -p NRestarts
```

### `from-server` 报 all configured sessions are live

这是保护机制。配置的会话在本地 DSH 中仍被加载时会被跳过；关闭需要拉取的会话，或从另一个本地会话执行。不要强行覆盖 live 会话文件。

### 首次同步很慢

首次需要传输约 384 MB；服务器出站约 0.6 MB/s 时，全量拉取约 11 分钟。后续增量会快很多。

### 增量 manifest 失败并回退到全量

检查服务器 `python3`、`sudo -n`、SSH 连通性。回退到全量是安全行为，但会慢。插件日志会打印 `incremental manifest unavailable` 或 `falling back`。

### `server verification failed` / `local verification failed`

同步期间源文件发生变化，或目标端权限/磁盘有问题。停止写入后重试；检查服务器磁盘空间。

### 会话 ID 不匹配

`remapSession` 会校验 header 的 `id` 与配置的 `sessionId`。确认 `sessionId` 和服务器 session 目录没有配错。

### 看不到 `/handoff` 或任务一直 pending

先刷新页面。若本地刚更新插件，在 Plugins 中把 `include:video-generator-sync` 禁用再启用一次，触发本地插件重载；不需要重启 DSH。服务器端确认 `/video-sync status` 里 `handoff: enabled`。检查服务器工作区下是否存在 `handoff/` 和 `.dsh-sync/pull/`。

### 任务 `blocked`，提示缺少审批

这是发送前审批门禁。在任务书里补 `requiresApproval: true` 和有效 `approval`（至少 `approved: true`），重新发送；如果任务已经存在且只是审批记录缺失，可修正任务书后用 `/handoff run <taskId>` 手动执行。

### 任务 `awaiting_manual` 或 `failed`

`awaiting_manual` 用 `/handoff run <taskId>`；`failed` 先看 state 的 `error`，再用 `/handoff retry <taskId>`。超时会取消任务会话并记录失败。

### 需要立即停止任务

用 `/handoff cancel <taskId>`。取消会终止任务会话、写失败结果并把 state 标为 `failed`；本地→服务器任务会向服务器写取消控制文件，由服务器执行器在下次扫描时处理。

### 本地一直不拉取结果

确认本地 DSH 在运行、SSH 可用；用 `/handoff pull` 手动触发。若服务器信号已过期，在服务器执行 `/handoff resend <taskId>` 重新写信号。检查服务器 `.dsh-sync/pull/` 下的 ack 是否已经 `done`。

### 结果 `needs_review`

查看 `result.json` 和 `verification`。常见原因是 Agent 没有写 `result.json`（插件会从最后一条 assistant 消息生成结果），或声明的产物路径不存在。修复产物后可重新执行任务或创建新任务。

### 产物没有传过来

检查产物路径是否被 `exclude` 排除（如 `.env`、`output/`、本地模型/配音目录）。需要跨端交付的产物应放在项目工作区或 `resultDir` 下；`result.json` 中的产物路径会被加入信号/回传路径。

## 安全与范围

- 不传输本地配音模型、TTS 输出、试听工程。
- 默认排除 `.env`、`.env.*`、`.git/`、缓存和锁文件。
- 服务器写入使用受限的 `sudo -n` 命令；触发器文件只接受配置的会话/工作区 ID。
- 任务流转只应接受来自可信本地/服务器的任务书。审批通过后的任务会话默认拥有完整工具权限，这是为了让任务尽可能执行成功；不要把未经验证的外部内容直接放进 `handoff/`。
- 不要把 GitHub token 或 SSH 私钥写进本仓库。发布仓库只包含插件源码、文档和测试。
