# 验收报告（2027-01-01 至 2027-01-02）

## 结论

本轮对 `@local/video-generator-sync` v1.5.0 做了单元测试、静态检查、服务器/本地真实运行环境检查和双向任务流转端到端验收；v1.5.1/v1.5.2 补充了测试会话清理、冷启动修复与延迟去重；v1.6.0 补充了运行中自动同步、空闲 live 服务器会话替换与 Unicode 增量归档修复；v1.7.0 补充了多会话同步队列；v1.8.0/v1.8.1 补充了会话显示稳定性与回合边界完整性优化；v1.9.0 补充了工作区级会话自动同步；v1.10.0 补充了本地归档后的服务器副本延迟清理、手动清理与 resync 防回传。**所有验收项通过，未发现阻塞性缺陷。**

- 单元测试：**121 项通过**（`npm test`）。
- 语法检查：`npm run check` 通过。
- 服务器插件：`1.10.0`，`deepseekharness.service` active，MainPID `3468564`，`NRestarts=0`。
- 本地插件：`include:video-generator-sync` enabled / active。
- 任务流转：本地→服务器、服务器→本地、附件、产物、审批自动放行、重载接管、取消、重发信号均已实测。
- 主同步会话与任务会话保持独立；任务会话不覆盖主会话。

## 验收环境

- 本地：Windows，DSH 桌面端，工作区 `D:\AIhub\VideoGenerator`。
- 服务器：`robotclaw-server`，DSH `web` profile，工作区 `/var/lib/deepseekharness/视频制作`。
- 服务器插件目录：`/opt/dsh-video-sync`。
- 本地插件目录：`C:\Users\16785\Documents\deepseek-harness\default-workspace\dsh-video-sync`。
- 任务流转配置：`handoffEnabled: true`、`handoffAutoExecute: true`、`handoffTaskPermissionPreset: danger-full-access`、`handoffAutoApproveTools: true`。

## 测试矩阵

| 编号 | 验收项 | 用例 / 证据 | 结果 |
|---|---|---|---|
| A1 | 单元测试 | 103 项 `node --test` 全部通过 | 通过 |
| A2 | 静态检查 | `npm run check` 通过 | 通过 |
| B1 | 本地→服务器自动执行 | `task-smoke-20270101-001`，服务器会话 `session-59330f81-9c91-4305-a631-5454421de4d8`，状态 `done`，产物 `handoff-smoke/task-smoke-20270101-001.txt` | 通过 |
| B2 | 本地 `/handoff send` | `task-send-smoke-001`，真实 SSH 推送，服务器会话 `session-26514fdc-ab93-41ed-ae51-2d7ffbdb59b4`，状态 `done` | 通过 |
| B3 | 服务器→本地自动执行 | `task-smoke-local-001`，本地会话 `session-3d9f199d-8fb5-4ed1-b75b-257bdfd4e702`，状态 `done`，结果和产物推回服务器 | 通过 |
| B4 | 服务器 `/handoff send` + 附件 | `task-approval-local-001`，服务器发送任务，本地拉取 `attachments/task-approval-local-001/reference.txt`，本地会话 `session-706c1519-dcb4-4b9e-8770-603ad4efde01`，状态 `done` | 通过 |
| B5 | 服务器审批自动放行 | `task-approval-smoke-004`，`workspace-write` 预设 + 发送方审批；4 次 `bash` 审批全部 `allowed-once`，状态 `done` | 通过 |
| B6 | 本地审批自动放行 | `task-approval-local-001`；本地会话日志 5 次 `approval/asked` 全部 `approval/decided: allowed-once`（`pwsh`/`write`），状态 `done` | 通过 |
| B7 | 缺少审批门禁 | `task-activation-check`，无审批记录，状态 `blocked`，未创建会话、未调用模型 | 通过 |
| B8 | 插件重载接管 | `task-rehydrate-acceptance-002`，运行中触发服务器插件重载，日志 `handoff task rehydrated`，随后 `done`，本地拉取成功 | 通过 |
| B9 | 服务器取消 | `task-approval-smoke-001/002/003`，`/handoff cancel`（控制文件）取消，状态 `failed`，结果标记 `failed` | 通过 |
| B10 | 本地取消 | `task-cancel-local-001`，本地取消控制文件处理，ack `ok: true`，本地状态 `failed`，服务器收到失败 state/result | 通过 |
| B11 | 重发信号与幂等 | 对已完成 `task-rehydrate-acceptance-002` 执行 `resend`；新 ack 为 `done`，任务仍为 `done`，未重复执行 | 通过 |
| B12 | 主会话隔离 | 任务会话均为独立 `session-*`，与主目标 `session-fcd0e2db-bb3e-4092-bc79-f0600ad5c3a3` 不同；主会话文件仍存在 | 通过 |
| B13 | 保留策略 | 单元测试覆盖会话/handoff 保留；当前任务均在 30 天窗口内，未误删；磁盘 27%，DSH 状态约 11 MB | 通过 |
| B14 | 服务器/本地配置 | 两侧 profile 均启用 handoff；服务器插件热加载，`NRestarts=0` | 通过 |

## 端到端证据

### 本地→服务器

- 任务：`task-smoke-20270101-001`、`task-send-smoke-001`。
- 服务器任务会话：`session-59330f81-9c91-4305-a631-5454421de4d8`、`session-26514fdc-ab93-41ed-ae51-2d7ffbdb59b4`。
- 服务器结果信号写出后，本地拉取 state、`result.json` 和产物，ack 为 `done`。
- 本地 `/handoff send` 真实调用本地命令处理器并通过 SSH 推送任务。

### 服务器→本地

- 任务：`task-smoke-local-001`、`task-approval-local-001`。
- 本地任务会话：`session-3d9f199d-8fb5-4ed1-b75b-257bdfd4e702`、`session-706c1519-dcb4-4b9e-8770-603ad4efde01`。
- 本地执行完成后把 state、`result.json` 和产物推回服务器；服务器侧 state/result 可读。
- `task-approval-local-001` 验证了服务器 `/handoff send`、附件拉取和本地审批自动放行。

### 审批自动放行

- 服务器：`task-approval-smoke-004`，日志 4 次 `handoff auto-approved tool bash`。
- 本地：`task-approval-local-001`，本地会话日志 5 次 `approval/decided` 均为 `allowed-once`。
- 修复要点：审批事件是 agent 作用域的，客户端审批转发器会先于普通监听器等待；插件以 `{ global: true, prepend: true }` 注册 `approval/request` 监听器，确保任务会话的审批直接放行。重载后接管任务时也会重新注册。

### 重载接管

- `task-rehydrate-acceptance-002` 运行期间通过修改服务器配置触发插件重新组合。
- 日志：`handoff task started` → `handoff task rehydrated` → `handoff task finished ... done`。
- 本地随后拉取结果和产物，任务没有重复执行。

### 取消与重发

- 服务器取消：`task-approval-smoke-001/002/003` 通过 `.dsh-sync/cancel/*.json` 控制文件取消，状态 `failed`。
- 本地取消：`task-cancel-local-001` 通过本地 `.dsh-sync/cancel/*.json` 控制文件取消，ack `ok: true`，结果 `failed`。
- 重发：对已完成任务 `resend` 后，本地只重新拉取并 ack，任务状态仍为 `done`，未重复执行。

## 验收中发现并修复的问题

1. **审批监听作用域/顺序**：普通 `approval/request` 监听器未能先于客户端审批转发器执行，任务卡在 `approval/asked`。修复为 `{ global: true, prepend: true }`，并保留 `agent.ctx` 监听作为补充。
2. **插件重载后任务丢失跟踪**：新增启动时接管 live 任务会话、重新注册审批监听器和超时定时器。
3. **卡住任务无法清理**：新增 `/handoff cancel` 和 `.dsh-sync/cancel/*.json` 控制文件。
4. **租约过期且达到自动重试上限时手动重试被拒**：修复为手动 `force` 重试可重新领取。
5. **ack 文件 root 归属**：本地信号辅助脚本改为以 `deepseekharness` 用户运行，避免服务器清理无权限。
6. **附件校验失败残留**：发送失败时清理已复制的草稿附件。

## 已知边界与说明

- **插件重载时已有在途审批**：如果重载发生时某个审批请求已经发出，该请求是在旧监听器链上等待的，新进程无法回溯接管；此时用 `/handoff cancel <taskId>` 取消并重试。正常任务（重载后新发起的审批）不受影响。
- **强权限模式**：任务会话默认 `danger-full-access` 并自动放行审批，这是为了最大化任务成功率。只应接受来自可信本地/服务器的任务书；不要将未经验证的外部内容直接放入 `handoff/`。
- **systemd PrivateTmp**：服务器 DSH 使用私有 `/tmp`，写入 `/tmp` 的产物在宿主机 `/tmp` 不可见；跨端交付的产物应放在项目工作区或 `resultDir` 下。
- **模型行为**：验收使用确定性小任务；真实生产任务仍受模型、外部 API 和素材状态影响，结果会以 `done` / `needs_review` / `failed` 如实记录。
- **测试痕迹与清理**：验收产生了 8 个服务器任务会话、3 个本地任务会话以及 `handoff-smoke*` 小产物。v1.5.1 清理后，服务器 11 个测试会话已全部删除，仅保留主目标 `session-fcd0e2db-...`；服务器“测试”工作区为空，“视频制作”只保留主目标，DSH 状态约 10 MB。本地 3 个测试任务会话已归档并写入 `.dsh-sync/delete-session` 请求，将在下次本地 DSH 启动时自动删除；本地主目标和其他工作区会话不受影响。测试任务记录、信号/ack 和 `handoff-smoke*` 产物已清理。
- **主目标会话**：v1.5.0 验收期间本地主目标 `session-fcd0e2db-bb3e-4092-bc79-f0600ad5c3a3` 处于 running；当时 auto-sync 会跳过。v1.6.0 已改为运行中继续同步文件与已完成轮次，不再因 running 阻塞进度。

## v1.5.1/v1.5.2 补充验收：测试会话清理、冷启动与延迟去重

- 服务器插件版本：`1.5.1`；冷启动后自动激活，日志不再出现 `workspaceRegistry service is unavailable`。
- 服务器冷启动后 MainPID `3468564`，`NRestarts=0`，`ActiveState=active`。
- 服务器测试会话清理：
  - 删除 11 个测试会话（8 个任务会话 + 1 个空白测试会话 + “测试”工作区 2 个会话）；
  - 服务器现在只有 1 个会话：`session-fcd0e2db-bb3e-4092-bc79-f0600ad5c3a3`；
  - “测试”工作区为空；“视频制作”工作区只保留主目标。
- 本地测试会话清理：
  - 3 个任务会话已归档隐藏，删除请求保留在 `D:\AIhub\VideoGenerator\.dsh-sync\delete-session\`；
  - 本地 DSH 当前正在承载本次对话，live Agent 持有写句柄，无法在不中断当前会话的情况下删除；下次本地 DSH 启动时，插件会自动删除这 3 个冷会话；
  - 本地主目标 `session-fcd0e2db-...` 和其他工作区会话均保留。
- 新增受保护的清理控制：拒绝主目标/pinned，live 会话归档并延迟，冷会话通过 `workspaceRegistry.deleteSession` 删除并清理投影缓存。
- 新增启动顺序修复：服务器端通过 `ctx.inject(['workspaceRegistry'], ...)` 等待注册表就绪，避免冷启动后插件 inactive。
- v1.5.2 增加同进程延迟去重：已归档的 live 会话请求不会被每 3 秒重复归档/写 ack，避免日志和磁盘无谓写入。
- 新增 6 项会话清理单元测试，总计 81 项。

## v1.6.0 补充验收：运行中同步、live 服务器会话替换与 Unicode 增量归档

### 问题定位

1. 自动同步在本地目标会话 running 时暂停所有触发（包括 15 分钟兜底），导致长时间运行的会话期间没有任何同步。
2. 服务器主目标会话被已打开的页面保持为 live；旧逻辑检查到 `session.lock` 就直接拒绝整个 `to-server`。
3. Windows `tar.exe` 无法从 UTF-8 `--files-from` 列表读取中文/含空格文件名，增量归档在“与时间赛跑”产生这类文件后直接失败。

### 修复内容

- 自动同步默认在 running 时继续：`agent/status` 的 running/idle、`session-persistence/flush`、启动补同步和定时兜底都可触发；`autoSyncWhileRunning: false` 可恢复旧行为。
- 同步进行中到达的触发合并为一次 follow-up；被服务器延后的会话快照按 `autoSyncDeferredRetryMs` 重试。
- 本地快照先等待 `sessionPersistence.flush()`；若并发追加造成尾部 zstd frame 不完整，只丢弃该尾部 frame，保留之前所有已完成轮次。
- 服务器端 `replaceSession` 流程：目标 live 且 idle 时，通过 `ctx.registry` 扫描所有 Cordis fiber，找到 `agentLoop.lifecycle(<sessionId>)` effect 并释放旧 agent，再替换会话文件并重新挂载；目标 running 时不打断，只同步文件并返回 `deferred: true`。
- 增量归档对非 ASCII/含空格路径直接传参，ASCII 路径走列表文件；非 ASCII 路径过多时回退全量 tar。
- 新增 `logToFile` 可选诊断日志（本地 profile 已开启，写入 `<localRoot>/.dsh-sync/plugin.log`）。

### 真实验收结果（2027-01-01 17:50–18:05）

- 本地插件重载到 `1.6.0` 后，启动补同步自动运行；服务器 ack 连续成功：
  - `09:50:56Z` `ok: true, replaced: true`；
  - `09:51:22Z` `ok: true, replaced: true`；
  - `09:53:00Z` `ok: true, replaced: true`。
  - 最新 ack `10:05:36Z` 仍为 `ok: true, replaced: true`。
- 服务器主目标会话文件从 3,036,777 字节（11:57）更新到 7,105,230 字节（18:05）；快照包含最新 `turn/step` 事件（抽查 frame 为 `step/start`、`assistant/message`、`job/registered`，seq 5898）。
- 本地与服务器 manifest 复核：**剩余差异 0 个文件**；“与时间赛跑”的 `projects/time-race-across-stories` 与 `tmp/time-race-review-20270101` 均已追平，服务器项目文件最新时间从 11:29 推进到 16:53。
- 本地插件日志连续记录 `auto sync complete session-flush` / `follow-up` / `cooldown`，运行中每约 30 秒同步一次。
- 文件快速生成期间出现过短暂的 `server verification failed`（上传过程中本地文件又变化），下一轮自动追平；17:59 复核剩余差异 0 个文件，18:03 之后本地继续生成新帧，服务器按约 30 秒周期持续追平。
- 服务器“测试”工作区在 17:16 出现一个用户创建的会话 `session-4af78c0f-e0bf-4180-8821-24d609a1c07b`，不属于清理范围，已保留；“视频制作”仍只有主目标会话。
- 服务器服务 `active`，MainPID `3468564`，`NRestarts=0`；未因 v1.6.0 重启服务器 DSH。
- 清理了本地诊断/失败重试遗留的临时归档约 9.85 GB。
- 单元测试 92 项通过；`npm run check` 通过。

## v1.7.0 补充验收：多会话同步队列

- 新增 `additionalSessionIds` 配置，规范化为主 `sessionId` + 额外会话的 `syncSessionIds` 队列；`/video-sync status` 显示配置会话数量和每个会话的本地/服务器状态。
- 本地 `to-server`：共享文件只同步一次；每个配置会话按顺序上传快照、替换并挂载。`from-server` 逐个拉取冷会话，跳过本地 live 会话。
- 自动同步监听所有配置会话的 `agent/status` 和 `session-persistence/flush`；保留与手动清理策略保护所有配置会话。
- 真实加入的新会话：`session-63ed714f-0c9c-4763-9f21-f784a4560a83`（VideoGenerator 工作区，18:10 创建，正常用户会话）。
- 服务器工作区“视频制作”现在包含：
  - 主目标 `session-fcd0e2db-bb3e-4092-bc79-f0600ad5c3a3`；
  - 新会话 `session-63ed714f-0c9c-4763-9f21-f784a4560a83`。
- 新会话服务器文件 887,460 字节、257 frames，header `cwd` 已映射为 `/var/lib/deepseekharness/视频制作`，最新事件 `step/start` seq 529；服务器 ack 为 `ok: true, replaced: true`（`10:16:47Z`）。
- 服务器 `MainPID 3468564`、`NRestarts=0`、active；v1.7.0 通过配置热重载生效，未重启服务器 DSH。
- 单元测试 95 项通过；`npm run check` 通过。

## v1.8.1 补充验收：回合边界裁剪与 end-seed 比较

### 验收中发现的问题

- 本地会话 running 时，快照可能停在未完成回合。服务器 resume 这种快照时，DSH 会自动补 `step/end`、`turn/end` 关闭中断回合，导致服务器事件序列在尾部与本地分叉。
- 服务器 resume 还会追加尾部 `session/end-seed`；若只比较文件 SHA-256，恢复后的服务器文件会永远与本地快照不同，造成不必要的反复替换。

### 修复

- 本地 live 快照用 `lastCompletedTurnSeq` 裁剪到最后一个 `turn/end`；当前回合的中间状态不进入服务器快照，回合结束后下一次同步才加入这个完整回合。
- 服务器比较暂存快照与当前会话时，先比 SHA-256；不同则解析事件并忽略尾部 `session/end-seed` 后逐事件比较，相同返回 `unchanged: true`。
- `remapSession` 支持 `maxSeq` 裁剪；新增 `readSessionEvents`、`lastCompletedTurnSeq`、`stripTrailingEndSeed`。

### 真实验收

- 本地日志出现 `live session snapshot trimmed to completed turn`：
  - 主会话：`208`、`237`、`258` 等事件被裁剪；
  - 新会话：`783` 事件被裁剪。
- 服务器主会话快照现在结束于 `6996:turn/end`，原始尾部为 `6997:session/end-seed`；去掉 end-seed 后与本地事件前缀匹配 **6997/6997**。
- 新会话服务器快照结束于 `830:turn/end`，与本地前缀匹配 **831/831**。
- 主会话在 19:49:36 完成一次 release→resume（19:49:38）后，19:50:58 的后续同步直接 `auto sync complete`；19:53–19:56 连续多轮同步仍裁剪 286–349 个事件、服务器无新的 release/resume，说明 running 回合期间快照保持稳定，不再反复闪烁。
- 服务器插件 `1.8.1`，`sessionController=true agents=true`，active，MainPID `3468564`，`NRestarts=0`。
- 单元测试 98 项通过；`npm run check` 通过。

## v1.9.0 补充验收：Video Generator 工作区全部会话自动同步

### 规则

- `syncWorkspaceSessions: true` 时，自动发现 `localWorkspaceId` 工作区中所有未归档、非 subagent 的普通会话。
- 新会话无需手动加 ID；显式 `additionalSessionIds` 仍作为例外保留。
- 服务器保留策略保护目标工作区全部会话；手动清理拒绝删除目标工作区会话。
- `from-server` 跳过服务器上不存在的会话和本地 live 会话。

### 实现与修复

- `resolveSyncSessionIds` 从 `workspaceRegistry` 动态读取会话；`installAutoSync` 通过 `getTargetIds` 动态监听新会话。
- 修复新会话首次导入顺序：服务器目标文件尚不存在时先原子写入，再 `attachSession`；已有文件时才在 live 替换前预挂载，避免 `session persistence holds no such session`。
- 本地与服务器 profile 均切换为 `syncWorkspaceSessions: true`，并移除原先手工维护的 `additionalSessionIds`。

### 真实验收

- 本地工作区当时有 3 个未归档会话：主目标、`session-63ed714f-...`、`session-ea30e1b8-...`；第三个会话从未手动加入 `additionalSessionIds`。
- 服务器“视频制作”工作区自动出现全部 3 个会话：
  - `session-fcd0e2db-bb3e-4092-bc79-f0600ad5c3a3`
  - `session-63ed714f-0c9c-4763-9f21-f784a4560a83`
  - `session-ea30e1b8-8352-4e13-9747-19e6f2b2be29`
- 三个会话服务器文件均存在，header `cwd` 均为 `/var/lib/deepseekharness/视频制作`；事件前缀校验全部一致：
  - 主会话：8204/8204；
  - `session-63ed714f`：2333/2333；
  - `session-ea30e1b8`：706/706。
- 本地 3 个已归档测试会话在 22:29:38 完成清理删除，未进入同步队列。
- 服务器插件 `1.9.0`，`sessionController=true agents=true`，active，MainPID `3468564`，`NRestarts=0`。
- 单元测试 103 项通过；`npm run check` 通过。

## v1.10.0 补充验收：本地归档清理、手动清理与防回传

### 规则

- 本地归档同步会话后，该会话立即从同步队列移除；`archiveCleanupEnabled: true` 时写入 `<localRoot>/.dsh-sync/archive-cleanup.json`，默认延迟 24 小时清理服务器副本。
- 插件激活时对账已有归档会话；升级前已归档的同步会话也会进入延迟清理队列。
- 服务器清理通过受控 trigger 执行；running 会话延后重试，idle live 会话先释放，冷会话直接删除并清理投影缓存。
- 删除成功后写入服务器 `.dsh-sync/cleaned-sessions.json`；旧的 replace/attach trigger 会被拒绝并清理暂存快照，避免下一次同步重新创建。
- 本地手动命令：`/video-sync cleanup <sessionId>`、`cleanup list`、`cleanup cancel <sessionId>`、`resync <sessionId>`。
- `resync` 先清除服务器标记，必要时取消本地归档，再移除本地抑制记录。

### 真实验收（2027-01-02 22:09–22:48）

- 服务器插件热重载到 `1.10.0`：`server plugin active 1.10.0 sessionController=true agents=true`；`deepseekharness.service` active，MainPID `3468564`，`NRestarts=0`，未重启 DSH。
- 本地插件重载到 `1.10.0`：日志 `local plugin active 1.10.0 autoSync=true archiveCleanup=true`。
- 本地已归档的同步会话 `session-ea30e1b8-...` 被启动对账发现：日志 `archive cleanup scheduled existing 1`，状态为 `pending`，`dueAt=2027-01-03T14:44:30.381Z`；其他工作区归档会话未被加入队列。
- 服务器真实清理协议（使用不存在的合成会话 `session-cleanup-smoke-20270102-2212`，未触碰真实会话）：
  - cleanup trigger 返回 `ok: true, action: cleanup, alreadyAbsent: true`；
  - `.dsh-sync/cleaned-sessions.json` 写入对应标记；
  - 已清理标记存在时，replace trigger 返回 `ok: false, cleaned: true, error: session was cleaned; run resync before syncing it again`，暂存快照被删除；
  - resync trigger 返回 `ok: true, action: resync, cleared: true`，标记清空。
- 真实服务器“视频制作”工作区仍为 5 个会话，未删除任何真实会话；合成会话标记最终为空。
- 复测发现并修复一个启动竞态：本地重载时 `workspaceRegistry` 仍在异步初始化，清理扫描曾把“注册表尚未就绪”误判为“会话已取消归档”，从而清空待清理状态。修复后：
  - `applyLocal` 通过 `ctx.inject(['workspaceRegistry'], ...)` 等待注册表就绪后再安装归档清理；
  - `isSessionArchived` 在注册表不可用/未初始化时返回 `unknown`，不再返回 `false`；
  - `resolveSyncSessionIds` 对未初始化注册表的读取异常做了保护，不会因启动竞态中断同步解析；
  - 到期检查先于归档状态检查，未来到期记录不会被启动扫描误取消；
  - 到期但注册表未就绪时延后 5 秒重试，不删除服务器副本。
- 真实端到端验收（不存在的合成会话 `session-e2e-archive-20270102-2245`，未触碰真实会话）：
  - 使用真实 `installArchiveCleanup` + 真实 SSH/服务器 trigger 自动执行；
  - 自动清理完成后本地状态 `cleaned`，服务器标记存在，`resolveSyncSessionIds` 返回空（清理后不再同步）；
  - `resync` 返回成功，本地归档取消，服务器标记清除，`resolveSyncSessionIds` 恢复包含该会话。
- 手动清理真实端到端验收（合成会话 `session-e2e-manual-20270102-2308`）：
  - `cleanupNow` 返回成功，本地状态 `cleaned`，服务器标记存在，同步队列为空；
  - `resync` 返回成功，服务器标记清除，同步队列恢复包含该会话。
- 真实删除路径验收（合成会话 `session-e2e-delete-20270102-2312`，由真实会话复制并重映射 header，未修改真实会话）：
  - 通过 replace trigger 导入后服务器工作区为 6 个会话；
  - cleanup trigger 调用 `workspaceRegistry.deleteSession`，返回 `deleted` 包含该合成会话，工作区回到 5 个会话，会话文件不存在，标记写入；
  - resync 清除标记；真实 5 个会话均保留，DSH MainPID `3468564`、`NRestarts=0`、active。
- 复测后服务器“视频制作”工作区仍为 5 个真实会话，MainPID `3468564`、`NRestarts=0`、active。
- 单元测试 **121 项通过**；`npm run check` 通过。

## v1.8.0 补充验收：传送→显示的稳定性优化

### 根因

1. 服务器每次同步都会无条件释放并重挂 live 会话，即使会话内容没有变化；主会话每轮都在变化，导致页面约每 30 秒出现一次会话消失/恢复。
2. 会话文件使用 `fs.copyFileSync` 原地覆盖，刷新页面时可能读到被截断的文件，导致会话偶尔不显示。
3. 释放 live agent 后没有立即恢复，恢复耗时约 1–8 秒；期间工作区会话列表不稳定。

### 修复

- **内容未变不替换**：服务器对暂存快照与当前会话文件做 SHA-256 比较；相同则返回 `unchanged: true`，不释放、不替换、不重挂。
- **原子替换**：先把新快照复制到目标会话同目录的 `.session-sync-<nonce>.tmp`，再 `renameSync` 原子替换，读者只会看到完整旧文件或完整新文件。
- **成员保持与 live 恢复**：替换前确保工作区成员存在；替换后调用 `sessionController.resolveAgent(sessionId)` 立即恢复 live 会话，并记录 `resumed`。
- **live 替换节流**：本地 running 时，live 服务器会话最多每 `liveSessionMinReplaceIntervalMs`（默认 120000 ms）替换一次；本地回合结束（`localRunning: false`）立即刷新；文件仍每轮同步。
- 本地 `from-server` 写回也改为临时文件 + 原子 rename。

### 真实验收（2027-01-01 18:42–18:51）

- 服务器插件 `1.8.0` 激活日志：`sessionController=true agents=true`。
- 新会话未变化时返回：
  - `"unchanged": true`，`"message": "session snapshot unchanged; no live replacement performed"`；服务器日志无对应的释放/重挂记录。
- 主会话变化时：
  - `18:47:19` `server session released...` → `18:47:21` `server session resumed...`（约 2 秒）；
  - `18:50:34` release → `18:50:42` resume（约 8 秒）；期间本地处于 running，替换按节流窗口执行。
- 节流证据（本地日志）：
  - `18:48:05` `auto sync partial ... live session refresh throttled; files synced, snapshot retry in ~79s`；
  - `18:48:58` `... retry in ~28s`；
  - 两次均未触发服务器释放/重挂；文件同步保持成功。
- 原子替换后服务器会话目录无 `.session-sync-*.tmp` 残留；会话文件可正常解析。
- 服务器服务 active，MainPID `3468564`，`NRestarts=0`；v1.8.0 未重启服务器 DSH。
- 单元测试 95 项通过；`npm run check` 通过。

## 最终判定

**通过。** v1.5.0 的任务流转、审批自动放行、附件/产物回传、重载接管、取消、重发幂等和保留策略均通过验收；v1.5.1/v1.5.2 的测试会话清理、冷启动修复与延迟去重通过验收；v1.6.0 的运行中同步、空闲 live 服务器会话替换与 Unicode 增量归档通过真实验收；v1.7.0 的多会话同步队列通过真实验收；v1.8.0/v1.8.1 的传送→显示稳定性与回合边界完整性通过真实验收；v1.9.0 的工作区级会话自动同步通过真实验收；v1.10.0 的本地归档延迟清理、手动清理、已清理标记、启动竞态修复与 resync 防回传通过真实验收；121 项单元测试与真实端到端测试通过。已记录的边界条件均有明确处理和操作方式，不构成阻塞问题。
