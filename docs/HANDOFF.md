# 任务流转（Handoff）使用说明

本文说明如何用 `handoff/` 目录和拉取信号，在本地 DSH 与服务器 DSH 之间双向流转任务、结果和文件。

核心原则：**任务书是事实来源，任务会话是执行上下文，拉取信号只负责通知本地来拉文件。**

## 1. 目录约定

工作区根目录下：

```text
handoff/
  local-to-server/
    tasks/<taskId>.json
    state/<taskId>.json
    results/<taskId>/result.json
    attachments/<taskId>/
  server-to-local/
    tasks/<taskId>.json
    state/<taskId>.json
    results/<taskId>/result.json
    attachments/<taskId>/

.dsh-sync/
  pull/<signalId>.json
  pull/<signalId>.ack.json
  local-outbox/<taskId>.json
```

- 两个单向 spool 避免双方互相覆盖：
  - `local-to-server`：本地写任务，服务器写 state/result；
  - `server-to-local`：服务器写任务，本地写 state/result。
- 每个文件只有一个写入方；`state/` 和 `results/` 由执行方维护。
- `.dsh-sync/pull` 只在服务器上；本地通过 SSH 读取和确认。
- `.dsh-sync` 不参与普通工作区同步，由插件单独管理。

## 2. 自动执行与审批规则

### 默认自动执行

- 任务默认 `autoExecute: true`。
- 任务到达执行方后，插件自动领取、创建任务专用会话并投递任务，不需要再次确认。
- `autoExecute: false` 或全局 `handoffAutoExecute: false` 时，任务进入 `awaiting_manual`，用 `/handoff run <taskId>` 手动执行。

### 发送方审批，接收方不二次审批

- `requiresApproval: false`（默认）：直接执行，不需要审批记录。
- `requiresApproval: true`：发送方必须在流转前完成审批，任务书必须携带审批记录。
- 接收方只校验“审批记录是否存在且已批准”，不再向接收方用户发起审批。
- **审批通过后不限制工具和方式**：不设置工具白名单，不缩小审批范围；接收方任务会话可以使用所有可用工具和方法来完成目标。
- `approval.note` 或 `approval.scope` 仅作审计记录，不用于限制工具。
- 缺少有效审批记录时，接收方标记 `blocked`，不创建会话、不执行。

审批记录示例：

```json
{
  "requiresApproval": true,
  "approval": {
    "approved": true,
    "approvedBy": "local-user",
    "approvedAt": "2027-01-01T14:25:00+08:00",
    "approvalId": "approval-20270101-001",
    "note": "允许调用外部 API、写入项目素材并执行发布脚本"
  }
}
```

也支持简写：

```json
{
  "requiresApproval": true,
  "approval": true
}
```

简写会使用任务发送方作为 `approvedBy`，并生成确定性的 `approvalId`。生产环境建议写完整记录。

### 任务会话的权限

默认对任务专用会话启用：

- 权限预设：`danger-full-access`；
- 审批策略设为 `ask`，由插件以 `{ global: true, prepend: true }` 监听 `approval/request` 并自动返回 `allowed-once`；`global` 绕过作用域过滤，`prepend` 确保排在客户端审批转发器之前；
- 因此执行期即使某个工具通常会请求审批，也会直接放行，不会第二次打断用户。

插件重载后会扫描 state 中仍为 `running`/`claimed` 且存在 live agent 的任务，重新接管并注册审批监听器，避免任务在重载后失去跟踪。仍无法恢复的卡住任务可用 `/handoff cancel <taskId>` 取消。

相关配置：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `handoffTaskPermissionPreset` | `danger-full-access` | 任务会话使用的 DSH 权限预设；空字符串表示不改预设 |
| `handoffAutoApproveTools` | `true` | 是否自动放行任务会话的执行期审批请求 |

任务书也可以用 `permissionPreset` 覆盖单个任务的权限预设，或用 `autoApproveTools: false` 关闭该任务的自动放行。

> 这是为了“让任务成功执行”而设计的强权限模式。审批是唯一门槛；只应接受来自可信本地/服务器的任务书，不要把未经验证的外部内容直接放进 `handoff/`。

## 3. 任务书

示例：

```json
{
  "version": 1,
  "taskId": "task-20270101-001",
  "createdAt": "2027-01-01T14:20:00+08:00",
  "from": "local",
  "to": "server",
  "title": "生成 SH03 预演",
  "objective": "按给定提示词和参考图生成 1 张 1536×864 预演，并验证尺寸。",
  "inputs": [
    "projects/time-race-across-stories/..."
  ],
  "constraints": [
    "不覆盖已有版本",
    "结果写入新的版本目录"
  ],
  "acceptance": [
    "输出文件存在",
    "尺寸和 SHA-256 记录在 result.json"
  ],
  "autoExecute": true,
  "requiresApproval": false,
  "attachments": ["reference.png"],
  "maxAttempts": 2,
  "timeoutMinutes": 60,
  "resultDir": "handoff/local-to-server/results/task-20270101-001"
}
```

字段说明：

| 字段 | 说明 |
|---|---|
| `taskId` | 唯一 ID；省略时发送命令会生成 `task-<UTC时间>-<随机>` |
| `from` / `to` | 方向；由 spool 决定，写错会被拒绝 |
| `title` / `objective` | 必填；标题和完整目标 |
| `inputs` | 工作区相对路径（或任务可识别的绝对路径）；用于说明输入 |
| `constraints` | 约束条件 |
| `acceptance` | 验收项；Agent 应在 `result.json` 的 `verification` 中说明如何验证 |
| `autoExecute` | 默认 `true` |
| `requiresApproval` | 默认 `false`；为 `true` 时必须带有效审批记录 |
| `attachments` | 可选；`attachments/<taskId>/` 下的文件名 |
| `maxAttempts` | 自动重试上限，默认 2；手动 `retry` 不受此限制 |
| `timeoutMinutes` | 任务超时，默认 60 分钟；超时会取消并标记失败 |
| `resultDir` | 结果目录；默认 `handoff/<spool>/results/<taskId>`，必须在 `handoff/<spool>/results/` 下 |
| `permissionPreset` | 可选；覆盖任务会话权限预设 |
| `autoApproveTools` | 可选；默认继承全局配置 |
| `metadata` | 可选；自定义元数据，不参与执行逻辑 |

## 4. 状态机

`state/<taskId>.json` 由执行方维护：

```text
pending → claimed → running → done
                         ↘ needs_review
                         ↘ failed
                         ↘ blocked
                         ↘ awaiting_manual
```

常见状态：

| 状态 | 含义 |
|---|---|
| `pending`（无 state 文件时隐含） | 等待领取 |
| `claimed` | 已原子领取，正在创建会话 |
| `running` | 任务会话已创建，提示词已投递 |
| `awaiting_manual` | `autoExecute: false`，等待 `/handoff run` |
| `done` | 结果文件存在且状态为 done |
| `needs_review` | 缺少 `result.json`，或声明的产物不存在，需要人工检查 |
| `failed` | 创建会话、提示词、超时或 Agent 执行失败 |
| `blocked` | 任务书无效、审批缺失或方向不匹配 |
| `canceled` / `expired` | 预留的取消/过期状态 |

保护规则：

- `taskId` 唯一；同一任务不会并发执行。
- 领取时写 lease；lease 过期且未达到 `maxAttempts` 时可被重新领取。
- 已 `done` / `needs_review` / `blocked` 的任务不会自动重跑。
- 失败任务可用 `/handoff retry <taskId>` 手动重试。
- 任务会话独立创建，不覆盖主同步会话。

## 5. 双向流转时序

### 本地 → 服务器

1. 本地写任务草稿，例如 `handoff/local-to-server/drafts/task.json`。
2. 本地执行 `/handoff send <task.json>`：
   - 校验审批；
   - 写入 `handoff/local-to-server/tasks/<taskId>.json`；
   - 如有同级 `attachments/` 目录，复制到任务附件目录；
   - 通过 SSH 把任务和附件推到服务器。
3. 服务器插件扫描到 pending 任务，原子领取，创建任务专用会话并投递任务。
4. Agent 执行，写 `handoff/local-to-server/results/<taskId>/result.json`。
5. 服务器插件校验结果和产物，更新 state，写 `.dsh-sync/pull/<signalId>.json`。
6. 本地每 30 秒轮询信号；领取后主动拉取 state、result 和产物，写 ack。
7. 本地用 `/handoff list` / `/handoff result <taskId>` 查看。

### 服务器 → 本地

1. 服务器写任务书，例如 `handoff/server-to-local/tasks/<taskId>.json`。
2. 服务器执行 `/handoff send <task.json>`：
   - 校验审批；
   - 写任务书和附件；
   - 写 `.dsh-sync/pull/<signalId>.json`。
3. 本地轮询到信号，主动拉取任务和附件，写 ack。
4. 本地插件创建任务专用会话并执行。
5. 本地 Agent 写 `handoff/server-to-local/results/<taskId>/result.json`。
6. 本地插件把 state、result 和声明的产物推回服务器。
7. 服务器用 `/handoff list` / `/handoff result <taskId>` 查看。

所有实际文件传输都由本地电脑发起；服务器只写“请来拉取”的信号。

## 6. 拉取信号

信号文件：

```json
{
  "version": 1,
  "signalId": "pull-task-20270101-065609Z-a001d89b",
  "type": "handoff-pull",
  "from": "server",
  "to": "local",
  "kind": "task-available",
  "spool": "server-to-local",
  "taskId": "task-20270101-001",
  "paths": [
    "handoff/server-to-local/tasks/task-20270101-001.json",
    "handoff/server-to-local/attachments/task-20270101-001"
  ],
  "createdAt": "2027-01-01T06:56:09.000Z",
  "expiresAt": "2027-01-08T06:56:09.000Z",
  "status": "pending",
  "nonce": "..."
}
```

`kind`：

- `task-available`：服务器有新任务，本地拉取后交给本地执行器；
- `result-available`：服务器有本地任务的结果/状态，本地拉取后更新本地记录。

本地轮询（默认 30 秒）：

1. 列出服务器 `.dsh-sync/pull/*.json`（排除 `.ack.json`）；
2. 校验信号方向、类型、过期时间；
3. 通过服务器端 Python 辅助脚本原子领取：写 `<signalId>.ack.json`，状态 `processing`，带 lease 和 attempt；
4. 拉取 `paths` 中存在的文件/目录；
5. 写 ack：`done`（成功）、`failed`（失败）或 `expired`（过期）。

约束：

- 信号只包含“去哪里拉”的路径，不承载任务内容或结果；文件才是事实来源。
- 已 ack 的 `signalId` 不会重复处理；`processing` lease 过期后可重试。
- 信号默认 7 天过期；本地长期离线时，服务器可用 `/handoff resend <taskId>` 重新发信号。
- 服务器每 5 分钟做一次信号恢复：对已终态但缺少信号的本地任务、以及缺少信号的服务器任务补写信号。
- 服务器启动时也会补写缺失信号。

## 7. 结果约定

Agent 应写：

```json
{
  "version": 1,
  "taskId": "task-20270101-001",
  "status": "done",
  "summary": "已完成并验证。",
  "artifacts": [
    {
      "path": "projects/time-race-across-stories/.../preview.png",
      "sha256": "...",
      "bytes": 123456,
      "note": "1536×864 PNG"
    }
  ],
  "verification": [
    "文件存在",
    "尺寸 1536×864",
    "SHA-256 已记录"
  ]
}
```

插件行为：

- 结果状态映射：`done` / `success` / `completed` → `done`；`failed` / `error` → `failed`；其他 → `needs_review`。
- 声明的产物路径如果是工作区绝对路径，会归一化为工作区相对路径。
- 产物存在性会被校验；声明了不存在的产物时，`done` 会降级为 `needs_review`。
- Agent 没有写 `result.json` 时，插件会从最后一条 assistant 消息提取摘要，生成 `needs_review` 结果，避免结果完全丢失。
- 任务超时会取消 Agent，并写 `failed`。
- 结果中的 `sessionId` 指向任务专用会话，便于审计。

### 大文件与产物传输

- `result.json` 只放摘要、路径、SHA-256 和验证记录，不重复复制大型媒体。
- 插件会把 `result.json` 中声明的、存在且未被同步排除规则排除的产物路径加入信号/回传路径。
- 本地→服务器：服务器结果信号包含产物路径，本地主动拉取到本地工作区。
- 服务器→本地：本地把 state、result 和产物路径推回服务器。
- 被 `exclude` 排除的路径（如 `.env`、`output/`、本地模型/配音目录）不会自动传输。需要跨端交付的产物请放在项目工作区或 `resultDir` 中。

## 8. 附件

- 草稿同级 `attachments/` 目录会在 `/handoff send` 时复制到 `handoff/<spool>/attachments/<taskId>/`。
- 也可以在任务书里用 `attachments` 列出文件名；发送时会校验文件存在且未被排除。
- 接收方任务提示词会列出附件目录和文件名。
- 附件目录会随任务信号拉取/推送。

## 9. 命令

### 本地

```text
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

- `send`：校验并发送本地→服务器任务；如果 SSH 推送失败，任务保留在本地并写 outbox 标记，轮询器会自动重试，也可用 `push`。
- `list` / `status` / `result`：查看本地副本。
- `run`：手动执行 `awaiting_manual` 任务；也可在修正审批后重试 `blocked` 任务。
- `retry`：重试失败任务。
- `cancel`：取消运行中的任务；本地→服务器任务会向服务器写取消控制文件，服务器→本地任务直接取消。
- `pull`：立即触发一次信号轮询。
- `push`：把本地任务、服务器→本地任务的结果/产物推回服务器，并重试 outbox。

### 服务器

```text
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

- `send`：校验并创建服务器→本地任务，写拉取信号。
- `run` / `retry`：手动执行/重试本地→服务器任务。
- `cancel`：取消运行中的本地→服务器任务，取消 Agent 并把任务标记为 `failed`。
- `resend`：为已有任务重新写一个拉取信号（用于信号过期或丢失）。
- `prune-signals`：按 `handoffSignalRetentionDays` 清理旧信号和 ack。

## 10. 保留与清理

| 字段 | 默认值 | 说明 |
|---|---|---|
| `handoffEnabled` | `true` | 是否启用任务流转 |
| `handoffAutoExecute` | `true` | 是否自动执行新任务 |
| `handoffScanMs` | `3000` | 执行方扫描待执行任务的间隔 |
| `handoffStartDelayMs` | `1000` | 启动后首次扫描延迟 |
| `handoffMaxConcurrent` | `2` | 同时执行的任务数 |
| `handoffTaskTimeoutMinutes` | `60` | 任务默认超时 |
| `handoffFinalizeDelayMs` | `1500` | 回合结束后等待结果落盘的延迟 |
| `handoffPullPollMs` | `30000` | 本地拉取信号轮询间隔 |
| `handoffPullStartDelayMs` | `5000` | 本地首次轮询延迟 |
| `handoffSignalTtlMinutes` | `10080` | 信号有效期（7 天） |
| `handoffSignalRetentionDays` | `7` | 信号/ack 文件保留天数 |
| `handoffSignalRecoveryMinutes` | `5` | 服务器补写缺失信号的间隔 |
| `handoffAckLeaseMinutes` | `15` | 本地处理信号的 lease |
| `handoffRetentionDays` | `30` | 已完成/终态任务记录的保留天数 |
| `handoffCleanupIntervalMinutes` | `60` | handoff 记录清理间隔 |

清理规则：

- 只删除终态（`done`、`needs_review`、`failed`、`blocked`、`canceled`、`expired`）或 `awaiting_manual` 且超过保留天数的任务记录；
- 待执行、已领取、运行中的任务不会被清理；
- 清理范围包括任务书、state、results 和 attachments；
- 工作区中的项目产物不在 handoff 清理范围内；
- 任务专用会话本身由服务器会话保留策略管理（默认 30 天/最近 20 个，保护 live/pinned/archived/目标会话）。

## 11. 故障排查

| 现象 | 处理 |
|---|---|
| 任务一直是 pending | 确认执行方插件已激活、`handoffEnabled: true`；服务器可看 `/video-sync status` 中的 handoff 行；本地可看 `/video-sync status` |
| 任务 `blocked`，错误是缺少审批 | 在任务书里补 `requiresApproval: true` 和有效 `approval`，重新发送；或修正原任务后用 `/handoff run <taskId>` 手动重试 |
| 任务 `awaiting_manual` | 用 `/handoff run <taskId>` |
| 任务 `failed` | 看 state 的 `error`；用 `/handoff retry <taskId>` 或新建任务 |
| 本地一直不拉取 | 确认本地 DSH 在运行、SSH 可用；用 `/handoff pull` 手动触发；服务器用 `/handoff resend <taskId>` 重发信号 |
| 信号过期 | 服务器 `/handoff resend <taskId>` |
| 结果 `needs_review` | 看 `result.json` 和 `verification`；常见原因是 Agent 没写 `result.json` 或声明的产物路径不存在 |
| 产物没有传过来 | 检查产物路径是否被 `exclude` 排除；把需要交付的产物放在项目工作区或 `resultDir` 下 |
| 任务会话没有出现 | 确认工作区 ID 配置正确；检查服务器/本地日志中的 `handoff task started` |
| 任务卡住 | 默认 60 分钟超时会取消；可调小 `timeoutMinutes` 或 `handoffTaskTimeoutMinutes` |
| 需要立即停止任务 | `/handoff cancel <taskId>`；取消会终止任务会话并把结果标记为 `failed` |

## 12. 本次验证记录（2027-01-01）

- 本地→服务器任务 `task-smoke-20270101-001`：
  - 服务器自动创建任务会话 `session-59330f81-9c91-4305-a631-5454421de4d8`；
  - 任务状态 `done`；
  - 产物 `handoff-smoke/task-smoke-20270101-001.txt` 内容正确；
  - 服务器写结果信号，本地拉取 state、result 和产物，ack 为 `done`。
- 服务器→本地任务 `task-smoke-local-001`：
  - 服务器写任务和信号，本地拉取；
  - 本地自动创建任务会话 `session-3d9f199d-8fb5-4ed1-b75b-257bdfd4e702`；
  - 任务状态 `done`；
  - 本地把 state、result 和产物推回服务器，服务器侧均可读。
- 本地 `/handoff send` 真实发送任务 `task-send-smoke-001`：
  - 通过本地插件命令处理器校验并推送任务；
  - 服务器自动创建任务会话 `session-26514fdc-ab93-41ed-ae51-2d7ffbdb59b4`；
  - 任务状态 `done`，产物 `handoff-smoke-send/task-send-smoke-001.txt` 内容正确；
  - 本地拉取结果和产物，ack 为 `done`，且 ack 文件归属 `deepseekharness`。
- 审批路径验证：
  - `task-approval-smoke-001`、`002`、`003` 用于定位问题；发现审批事件是 agent 作用域的，且客户端审批转发器排在前面，仅注册在插件根上下文的监听器不会先执行，任务会卡在 `approval/asked`；
  - 这三个测试任务已用 `/handoff cancel`（控制文件）取消并标记 `failed`；
  - `task-approval-smoke-004` 使用 `workspace-write` 预设和发送方审批记录，执行期 4 次 `bash` 审批全部被插件自动放行（日志 `handoff auto-approved tool bash`），任务 `done`；
  - 证明发送方审批通过后，接收方不会再二次打断用户。
- 缺少审批的任务被正确标记 `blocked`，未创建会话、未调用模型。
- 103 项单元测试通过；`npm run check` 通过。完整验收矩阵见 [ACCEPTANCE.md](ACCEPTANCE.md)。
