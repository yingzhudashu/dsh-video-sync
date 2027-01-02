# VideoGenerator 同步插件：实现细节

本插件在本地 DSH 与服务器 DSH 之间同步 VideoGenerator 工作区和指定会话，支持交替式单写者 handoff。包名为 `@local/video-generator-sync`，版本见 `package.json`。

## 模块

| 文件 | 职责 |
|---|---|
| `index.js` | 注册 `/video-sync`，执行本地/服务器同步，调用 SSH/SCP/tar |
| `lib/config.js` | 默认配置、配置合并、版本号、平台相关 `tar` 命令 |
| `lib/session.js` | 查找本地/服务器会话文件；扫描 zstd frames；只重写 header frame；live 快照可丢弃尾部不完整 frame |
| `lib/manifest.js` | 排除规则、本地/远端 manifest、SHA-256、差异比较、服务器 Python 脚本生成 |
| `lib/auto-sync.js` | 可选自动同步：所有配置会话的 running/idle、flush、启动补同步、定时兜底、follow-up 合并与并发保护 |
| `lib/live-session.js` | 定位并释放空闲 live agent 的 Cordis lifecycle effect；运行中的 agent 不打断 |
| `lib/video-route.js` | 鉴权 `/api/video` 路由：Range/HEAD/206/416、分块读取、视频 MIME |
| `lib/session-retention.js` | 服务器会话保留：扫描、保护规则、备份、通过 workspaceRegistry 删除 |
| `lib/archive-cleanup.js` | 本地归档清理队列：监听归档/取消归档、延迟调度、同步抑制、手动清理与恢复 |
| `lib/server-cleanup.js` | 服务器会话副本清理：运行中延后、空闲 live 释放、删除、投影缓存清理、已清理标记 |
| `lib/handoff.js` | 任务书/审批/结果 schema、spool 路径、原子领取与 lease、拉取信号、保留清理 |
| `lib/handoff-executor.js` | 任务执行器：扫描入站任务、创建任务专用会话、投递提示词、自动放行审批、收集结果 |
| `lib/handoff-poller.js` | 本地拉取信号轮询：领取信号、拉取文件、ack、触发执行器扫描 |
| `lib/session-cleanup.js` | 受保护的手动测试会话清理控制：显式请求、主目标/pinned 保护、live 归档与下次启动删除 |
| `client.js` | Client 文档预览渲染器：`<video controls>`、`/api/video` URL、本地化文案 |
| `test/*.test.js` | Node 内置测试运行器的单元测试 |

## 会话文件重映射

DSH v4 会话文件是多个 zstd frame 拼接的 JSONL 日志：

1. 用 `scanZstdFrames` 按 zstd 帧格式遍历所有 frame；
2. 解压第一个 frame，确认它是仅含一行 header 的 frame；
3. 校验 header `type === 'session'` 和可选的 `expectedId`；
4. 修改 header 的 `cwd`（以及可选的 `id`）；
5. 有路径映射时，解析每个 frame 的 JSON 事件并递归改写字符串中的工作区绝对路径；重新压缩每个 frame；
6. 无路径映射时保持原行为：只重压缩第一个 frame，后续 frame 原样拼接。

`allowTruncatedTail: true` 用于 live 会话快照：如果并发追加让最后一个 zstd frame 不完整，`scanZstdFrames` 只丢弃该尾部 frame 并返回 `droppedTailBytes`，保留之前所有完整 frame；冷会话或严格模式仍会报错。

路径映射覆盖 Markdown 链接/图片、`present` 交付路径、`<path>` 工具结果和工具参数；本地→服务器和服务器→本地都做。映射器支持 Windows/POSIX 分隔符、大小写不敏感的 Windows 根、Markdown `<...>` 中的空格路径和 `#L` 锚点。工作区外路径不改写。`from-server` 会校验 header id 与配置一致；测试覆盖 header 重写、id 不匹配拒绝、后续 frame 字节不变（无映射）、路径改写和复制时改 id。

## 增量文件同步

### 本地 manifest

- 只遍历 `syncDirs` 中存在的目录和根目录下的顶层文件。
- 排除模式按路径段匹配，支持 `*`；默认排除 `.env`、`.env.*`、`.git`、`.dsh-sync`、`__pycache__`、`*.pyc`、`.pytest_cache`、`.runlive-supervisor.lock`。
- 非空目录由其中的文件隐含表示；**空目录**会显式记录为 `{"type":"dir","size":0,"sha256":""}`。
- 文件用流式 SHA-256 计算，最多 4 个并发。
- 符号链接被跳过，避免同步越出工作区。

### 服务器 manifest

通过 `ssh <server> 'sudo -n python3 -'` 运行 Python 脚本。脚本接收嵌入的 JSON 配置（根目录、路径、排除模式），遍历相同范围，输出同样结构的 JSON manifest。路径通过 `os.walk` 和 `os.path.relpath` 统一成 POSIX 相对路径。

### 差异与传输

- `to-server`：比较本地 manifest 与服务器 manifest；只把缺失/变化的文件打成 tar 上传；空目录用 `mkdir -p` 创建；随后重新读取服务器 manifest 验证。
- `from-server`：先读取服务器全量 manifest；本地只为服务器列出的路径计算 manifest；只下载变化文件；空目录在本地创建；随后重新读取本地 manifest 验证。
- `incremental: false` 时跳过 manifest，走原始全量 tar 路径。
- 目标端独有的文件不会被删除；符号链接不同步。
- Windows bsdtar 无法从 UTF-8 `--files-from` 列表读取非 ASCII 路径：增量归档把 ASCII 路径放进列表文件，非 ASCII/含空格路径直接作为参数传递；非 ASCII 路径过多时回退全量 tar。

## 服务器热挂载

服务器插件在 Linux 上自动进入 server 模式：

- 启动时挂载 `syncSessionIds` 以及目标工作区现有成员中文件存在的会话；
- 轮询 `<serverRoot>/.dsh-sync/attach.json`；
- 解析 `{sessionId, workspaceId, nonce, replaceSession, localRunning}`；
- `replaceSession` 为 true 时，快照位于 `.dsh-sync/session-<nonce>.zstd`：
  - 本地 live 快照先裁剪到最后一个 `turn/end`，当前回合的中间状态不进入服务器快照；
  - 先对暂存快照和当前服务器会话做 SHA-256 比较；不同时解析事件并忽略尾部 `session/end-seed` 后比较，相同则返回 `unchanged: true`，不释放、不替换、不重挂；
  - 目标会话 live 且 idle：先确保工作区成员存在；把暂存快照复制到目标会话同目录的 `.session-sync-<nonce>.tmp`；`disposeIdleAgent` 在 AgentRegistry/所有已注册 Cordis fiber 中查找 `agentLoop.lifecycle(<sessionId>)` effect，调用 disposer 释放写句柄；`fs.renameSync` 原子替换会话文件；重新 attach；通过 `sessionController.resolveAgent(sessionId)` 立即恢复 live 会话并记录 `resumed`；
  - 本地 running（payload `localRunning: true`）且服务器 live 时，按 `liveSessionMinReplaceIntervalMs` 节流：窗口内返回 `deferred: true`，不释放 live 会话；本地回合结束（`localRunning: false`）时立即替换；
  - 目标会话 running：不打断，文件已同步，ack 返回 `deferred: true` 与原因；本地在 `autoSyncDeferredRetryMs` 后重试；
  - 目标会话不 live：直接替换会话文件；
- 调用 `workspaceRegistry.get(workspaceId).attachSession(sessionId)`；
- 写回 `attach-result.json`，包含 `ok`、`nonce`、时间与错误信息；
- 删除触发器。

触发器使用 `.tmp` 文件加 `mv -f` 原子替换；`busy` 标志避免重入。该流程不重启 DSH 进程。服务器只替换内容确实变化的会话，因此空闲会话不会反复释放/重挂。

### 多会话队列（v1.7.0）

- 配置：主 `sessionId` 加 `additionalSessionIds`；`configOf` 规范化为 `syncSessionIds`（去重、过滤非法 ID、主会话始终在队列中）。
- 工作区发现（v1.9.0）：`syncWorkspaceSessions: true` 时，`resolveSyncSessionIds` 从 `workspaceRegistry.get(localWorkspaceId)` 读取会话，排除已归档（除非 `syncArchivedWorkspaceSessions: true`）和 subagent，并自动加入队列；`installAutoSync` 通过 `getTargetIds` 回调动态监听新会话。v1.10.0 起，显式主目标和 `additionalSessionIds` 也受同一归档过滤与清理抑制。
- 本地 `to-server`：共享文件只同步一次；然后按队列顺序逐个生成会话快照、上传到 `.dsh-sync/session-<nonce>.zstd`、写 trigger、等待 ack；每个 ack 后等待服务器清除 trigger，避免下一会话的 trigger 被误删。
- 服务器 `processTrigger` 使用 payload 的 `sessionId` 计算 `remoteSessionFile(cfg, sessionId)`，逐个释放/替换/挂载；一个服务器会话 running 只延后该会话，其他会话继续。
- `from-server`：文件拉取一次；逐个下载冷会话并写回本地；本地 live 的会话跳过；全部 live 时返回 skipped。
- 自动同步：`auto-sync.js` 监听 `syncSessionIds` 中任意会话的 `agent/status`、`session-persistence/flush`。
- 保留/清理：`session-retention.js` 与 `session-cleanup.js` 保护所有 `syncSessionIds`，不只主会话。
- 工作区保护：`syncWorkspaceSessions: true` 时，保留策略保护目标服务器工作区的全部会话；手动清理拒绝删除目标工作区中的任何会话。
- 服务器启动时：挂载 `syncSessionIds` 以及目标工作区现有成员中文件存在的会话。
- 新会话导入：目标服务器会话文件尚不存在时，先原子写入文件再 `attachSession`；已有文件时才在 live 替换前预挂载，避免“session persistence holds no such session”。

## 自动同步（本地 → 服务器，默认关闭）

`autoSync: true` 时，`applyLocal` 安装 `installAutoSync`，监听 `syncSessionIds` 中所有会话：

- 监听 `agent/status`：任意 `syncSessionIds` 会话进入 `running` 或 `idle` 后，防抖 `autoSyncDebounceMs` 触发 `to-server`；
- 监听 `session-persistence/flush`：`sessionIds` 包含任意配置会话时标记 dirty，running 或 idle 都可防抖触发；
- 监听 `agent/disposed`：目标离开 registry 时把 running 状态置为 false，若有待同步内容则调度；
- 启动补同步：`autoSyncStartDelayMs` 后执行一次 `startup`，插件重载或 DSH 启动后立即追平；
- `setInterval`：每 `autoSyncIntervalMinutes` 分钟触发一次兜底同步，running 时也生效；
- `autoSyncWhileRunning` 默认 true；设为 false 时恢复“running 暂停、idle 再同步”；
- 同步进行中到达的触发合并为一次 follow-up；被服务器延后的会话快照在 `autoSyncDeferredRetryMs` 后重试；
- 同一时间只允许一个同步；手动 `to-server` / `from-server` 共用同一个 gate；
- 两次自动尝试之间至少间隔 `autoSyncMinIntervalMs`；
- 只做本地→服务器，不做自动拉回；自动同步只在本地 DSH 进程运行期间存在；
- 插件卸载时通过 `ctx.effect` 清理监听器和定时器。

`/video-sync status` 会展示自动同步启用状态、目标 running/syncing、上次成功时间和上次错误。

## 服务器会话保留

- `sessionRetentionEnabled` 开启后，服务器插件在启动后延迟执行一次，并按 `sessionRetentionIntervalHours` 定时执行；
- 扫描 `sessions/<workspace>/<session>/session.v4.jsonl.zstd`，通过 `workspaceRegistry.list()` 关联工作区；
- 保护 live（`session.lock` 或 live agent）、pinned、archived、同步目标会话和最近 `sessionRetentionKeep` 个会话；
- 只选择超过 `sessionRetentionDays` 且未被保护的会话；
- 删除前把会话目录、投影缓存和 metadata 备份到 `sessionRetentionBackupDir/<timestamp>/`；备份失败则不删除；
- 通过 `workspaceRegistry.deleteSession()` 删除会话持久化并移除工作区引用；随后清理投影缓存；
- 会话备份按 `sessionRetentionBackupDays` 清理；
- 服务器端命令 `prune-dry` / `prune`；策略与当前审计见 `docs/RETENTION.md`。

## 归档清理与同步抑制（v1.10.0）

- 本地 `installArchiveCleanup` 监听 `workspace/session-archived` / `workspace/session-unarchiving`，把待清理状态保存在 `<localRoot>/.dsh-sync/archive-cleanup.json`；
- 激活时通过 `workspaceRegistry.archivedSessionIds` 和 `isSyncCandidate` 对账，已有归档的同步会话会补入延迟清理队列；
- 本地 `applyLocal` 通过 `ctx.inject(['workspaceRegistry'], ...)` 等待异步初始化的注册表就绪后再安装清理；`isSessionArchived` 在注册表不可用/未初始化时返回 `unknown`，到期但注册表未就绪会延后 5 秒重试，避免把启动竞态误判为“已取消归档”；
- `resolveSyncSessionIds` 读取归档集合时捕获未初始化注册表的异常，启动竞态不会中断同步队列解析；
- `resolveSyncSessionIds` 会读取该状态，排除 `pending` / `cleaning` / `cleaned` 会话；同时，未开启 `syncArchivedWorkspaceSessions` 时也会排除显式配置的已归档主目标；
- 延迟到期后，本地通过 `requestServerAction` 写入 `action=cleanup` 的受控 trigger，等待服务器 ack；与 `to-server`/`from-server` 共用同步 gate；
- 服务器 `cleanupServerSession` 对 running 会话返回 `deferred`，对 idle live 会话先调用 `disposeIdleAgent`，再通过 `workspaceRegistry.deleteSession` 删除并清理投影缓存；
- 删除或确认副本不存在后，服务器写入 `<serverRoot>/.dsh-sync/cleaned-sessions.json`；`processTrigger` 对已标记会话拒绝 replace/attach，并清理暂存快照；
- 本地 `resync` 发送 `action=resync` 清除服务器标记，必要时调用 `workspaceRegistry.unarchiveSession`，然后移除本地抑制记录；
- 手动命令 `/video-sync cleanup <sessionId>` 立即入队并执行；`cleanup list` / `cleanup cancel` 管理队列；`cleanup` 失败或服务器 busy 时保留重试状态。

## 任务流转（Handoff）

### 目录与所有权

- 两个单向 spool：`handoff/local-to-server` 与 `handoff/server-to-local`，每个 spool 有 `tasks/`、`state/`、`results/`、`attachments/`。
- 任务书由发送方写，state/result 由执行方写；普通工作区同步不包含 `handoff/`，避免双向覆盖。
- `.dsh-sync/pull/` 只由服务器写信号，本地通过 SSH 读、领取和 ack。
- `.dsh-sync/local-outbox/` 是本地推送失败的重试标记。

### 审批与自动执行

- 任务默认 `autoExecute: true`；`requiresApproval: false` 直接执行。
- `requiresApproval: true` 时必须带有效审批记录；接收方只校验记录，不再二次审批。
- 审批记录接受 `approval: true` 或 `{approved: true, approvedBy, approvedAt, approvalId, note}`；缺少/未批准时执行方写 `blocked`，不创建会话。
- 审批通过后不设工具白名单；`approval.note`/`scope` 只做审计。
- 执行器创建任务会话后：
  - 调用 `permissionPresets.setPreset({sessionId, preset})`（默认 `danger-full-access`）；
  - 调用 `approval.setPolicy(agent, 'ask')`；
  - 在 `agent.ctx` 注册 `approval/request` 监听器，并以 `{ global: true, prepend: true }` 在插件上下文注册全局监听器；只对当前任务会话返回 `allowed-once`，其他会话继续 `next()`；
  - `global` 绕过 agent 作用域过滤，`prepend` 让监听器排在客户端审批转发器之前；两者缺一，任务可能卡在 `approval/asked`；
  - 任务结束或会话释放后从自动放行集合移除。

### 任务会话

- 通过 `sessionController.create({workspaceId})` 创建，失败时回退 `{cwd: workspaceRoot}`。
- 会话标题为 `Handoff: <title>`；通过 `sessionController.prompt` 投递任务提示词，传入独立 `AbortSignal`。
- 提示词包含任务书、工作区、输入、附件、约束、验收项、结果契约，并明确“审批已完成、无需二次审批、可使用全部工具、不要停下来等待用户确认”。
- 不移动、不覆盖主同步会话；任务会话独立出现在工作区。
- 完成检测：`agent/status`（running→idle）与 `session/event`（`turn/end`）共同驱动，回合结束后延迟落盘；`blocked` 回合不立即结束，由超时兜底。
- 超时：取消任务会话并写 `failed`；`agent/disposed` 也会触发收尾。
- 重载恢复：启动扫描时从 `state/` 重新接管 `running`/`claimed` 且 live agent 仍存在的任务，重新注册审批监听器和超时定时器；`agent.status === 'idle'` 时立即收尾。
- 取消：`cancelTask` 调用 `sessionController.cancel`、写失败结果、更新 state；`/handoff cancel` 和 `.dsh-sync/cancel/*.json` 控制文件都可触发。
- 并发：默认 `handoffMaxConcurrent=2`；同一任务通过 state/lease 和 `activeTaskIds` 双重防重。

### 结果与产物

- `result.json` 由 Agent 写入任务结果目录；插件归一化状态、产物路径和 sessionId。
- 缺少 `result.json` 时从最后一条 `assistant/message` 提取摘要，生成 `needs_review` 结果。
- 声明的产物会做存在性检查；缺失时把 `done` 降级为 `needs_review` 并写入 verification。
- 产物路径（存在、未被 exclude）会加入结果信号/回传路径；大文件留在项目工作区，不复制进 handoff 元数据。

### 拉取信号

- 服务器写 `.dsh-sync/pull/<signalId>.json`；kind 为 `task-available` 或 `result-available`，paths 为工作区相对路径。
- 本地轮询器通过服务器端 Python 辅助脚本原子领取 ack（processing + lease + attempt），拉取存在的 paths，写 done/failed/expired。
- 服务器启动后补写缺失信号，之后每 `handoffSignalRecoveryMinutes` 分钟恢复一次；`/handoff resend <taskId>` 可手动重发。
- 信号/ack 默认保留 7 天；终态任务记录默认保留 30 天，由 `pruneHandoffSpools` 清理。

### 手动测试会话清理（v1.5.1+）

- 控制目录：`<workspace>/.dsh-sync/delete-session/<requestId>.json`；
- 插件每 3 秒扫描一次；本地和服务器都安装；
- 拒绝所有配置的同步会话（`syncSessionIds`，含主目标和额外会话）和 pinned 会话；
- live 会话不删除：可选 `archiveLive: true` 先调用 `workspaceRegistry.archiveSession(sessionId, { stopActivity: true })`，请求保留；下次 DSH 启动、Agent 释放写句柄后再调用 `workspaceRegistry.deleteSession(sessionId)`；
- 冷会话直接删除，清理 `storages/session_projcache/sessions/<sessionId>.json`，写 `ok: true` ack；
- 处理完删除请求文件，ack 留在目录中；
- v1.5.2 起在进程内记录已延迟的请求，避免每 3 秒重复归档/写 ack；
- 服务器冷启动修复：服务器端 `apply` 通过 `ctx.inject(['workspaceRegistry'], ...)` 等待注册表就绪后再激活，避免重启后插件因服务未就绪而处于 inactive。

## 视频预览

- Host 端 `applyVideoRoute` 在 `ctx.connection.fetch` 注册 `/api/video`，使用 `ctx.fs.resolve/stat/readByteRange` 分块读取；
- 支持 `Range: bytes=start-end`、`start-`、`-suffix`，返回 206 与 `Content-Range`；HEAD 只返回头；无效/越界范围返回 416；
- 支持 `mp4`、`m4v`、`webm`、`mov`、`ogv`、`ogg`；仅提供这些视频类型；
- Client 端注册 `documentPreviews` 渲染器，`loading: 'renderer'`；从 `dsh-resource://file/session/...` 地址解析绝对路径，构造 `new URL('api/video?path=...', document.baseURI)`；
- 视频元素使用浏览器原生 `<video controls preload="metadata">`，播放时由浏览器发起 Range 请求；成功后调用 `content.loaded(version)`，失败调用 `content.failed()`；
- 桌面端 `dsh-app://app/api/video` 与 Web 部署共用该路由和渲染器；浏览器编码支持决定最终能否播放。

## 安全与失败处理

- SSH 命令中的路径使用 shell 单引号转义。
- 上传 tar 先校验本地/远端 SHA-256，再解压。
- 同步完成后重新比对 manifest；不一致则报错。
- `from-server` 逐个检查配置会话：本地 live 的会话跳过，冷会话拉取；全部 live 时返回 skipped。`to-server` 不再因本地 running 或服务器 live 而整体拒绝：本地快照等待 flush 并容忍尾部不完整 frame，服务器仅在目标 idle 时释放旧 live agent 并替换；服务器 running 时只延后该会话的快照，其他会话继续。
- `from-server` 写回前保留 `.bak` 备份。
- `.env` 和 `.env.*` 默认排除；GitHub token、SSH 密钥不进入仓库。

## 重启与 HMR

DSH base profile 启用 HMR 时：

- 插件安装/更新通过 profile 重新组合替换 linked package 的模块，不需要重启 DSH 进程；
- 如果本地 HMR 没有拾取新模块（例如新命令未出现），在 Plugins 中把插件行禁用再启用即可触发重载，仍不需要重启 DSH；
- 服务器插件通过 profile manifest/patch 变化触发重新组合；
- 页面已打开时仍需要刷新才能看到新命令/新会话。

没有 HMR 的启动方式需要下一次正常重启；服务器日常同步仍不需要重启。

## 测试

`npm test` 覆盖：

- 排除规则、顶层文件筛选、空目录、manifest 哈希与差异；
- 远端 manifest 比较时忽略本地独有文件；
- zstd frame 扫描、header 重映射、id 校验、后续 frame 不变；
- 本地会话路径查找；
- 插件版本一致、本地命令注册、服务器模式命令注册与进程内 attach；
- live 会话拒绝覆盖（由手动集成测试覆盖）；
- 自动同步：默认关闭、running/idle 触发、running 时 flush、`autoSyncWhileRunning: false`、多会话目标、启动补同步、同步中 follow-up、session flush 防抖、定时兜底、skipped 结果、dispose 清理。
- 多会话配置/路径：`additionalSessionIds` 规范化、`syncSessionIds` 去重、`remoteSessionFile(cfg, sessionId)` 多会话路径、服务器 refresh 挂载多个会话、工作区会话动态发现、新会话先写入再挂载、工作区级保留/清理保护。
- 会话显示稳定性：内容哈希相同跳过替换、原子临时文件替换、替换后 live 恢复、本地 running 期间 live 替换节流、本地回合结束立即刷新。
- 回合边界：live 快照裁剪到最后一个 `turn/end`；`readSessionEvents` / `lastCompletedTurnSeq` / `stripTrailingEndSeed` 支持边界与恢复标记处理。
- 会话快照与 live 释放：不完整尾帧丢弃、`findAgentLifecycleDisposer` 扫描所有 Cordis fiber、空闲 agent 释放、运行中 agent 不打断、非 ASCII 增量归档。
- 会话保留：保护 live/pinned/archived/target/最近 N 个；仅删除超过窗口的会话；备份后删除；投影缓存清理。
- 任务流转：默认自动执行、发送前审批、缺少审批 blocked、审批后不限制工具、任务会话创建与提示词、结果回退、产物缺失降级、超时取消、lease/重试/幂等、信号领取/ack/过期、handoff 保留清理。
- 任务流转补充：global prepend 审批监听、agent 作用域监听、重载接管、`/handoff cancel`、取消控制文件。
- 测试会话清理：冷会话删除与投影缓存清理、主目标拒绝、pinned 拒绝、live 归档/延迟、无效 sessionId 拒绝。
- 视频路由：MIME、Range 解析、200/206/416、HEAD、缺失/非视频/相对路径；
- Client 渲染器注册：扩展名、renderer 模式、slot 组件；
- 路径映射：本地/服务器双向、Markdown/工具/交付路径、空格与锚点、整份会话 frame 改写。

真实 SSH/DSH 集成验证记录见 `docs/ACCEPTANCE.md`、仓库根目录的发布记录和 `docs/USAGE.md`。
