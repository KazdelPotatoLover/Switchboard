# Switchboard 多模型协同第三轮稳定性修复报告（Round 3）

- **审查基线**：`56bd790`
- **关联文档**：[orchestration-stability-round2.md](orchestration-stability-round2.md)、[orchestration-repair-progress.md](orchestration-repair-progress.md)、[orchestration-guide.md](../orchestration-guide.md)
- **能力验证分层声明（严格区分）**：
  - **已实现**：Migration `014`（`workflow_run_subtasks` 权威归属表）、领域层子任务归属与全路径会话/代次围栏、恢复时授权收窄重算、独立尝试号与显式修复状态、统一控制与重规划产物失效、并行中断控制消费、零余量启动/恢复排队退避、持久化 `pending_resume` 与跨代事件补传、基于持久化服务端登记标记的离线取消对账、崩溃 `running` 步骤安全核对、`finally` 租约与会话保护。
  - **已通过单元测试**：19 个单测文件 / 81 项单元测试全部通过（`npm test`）。
  - **已通过真实 CLI + 真实隔离 PostgreSQL + 真实临时 Git Worktree + 模拟 ACP / Codex 验证**：全部 9 项独立复现脚本（`narrow`、`serial-pause`、`implement`、`parallel-cancel`、`lost`、`audit`、`parallel-pause`、`zero`、`config`）9/9 通过；正式 Round 3 E2E 套件（Migration 014 + Section 7 + 组合场景 A–I + R10–R18）连续 3/3 次无竞态通过；全量 30 步 `npm run verify`（含 Round 1、Round 2、Round 3 与 5 项 Chromium E2E）退出码 `0`（耗时 `3m44s`）。
  - **已通过真实模型验证**：**无**（本轮严格遵守安全边界，未调用真实 Antigravity / Codex / 公司 GPT API 付费模型）。
  - **尚未验证 / 已知限制**：真实官方 `agy acp` 与 `codex app-server` 在线握手、长耗时工具调用下的真实中断时延、真实计费场景下崩溃恢复对账，以及公司 GPT API（默认关闭）真实网关连通性。

---

## 1. 审查基线与本轮原子提交结构

本轮以 `56bd790` 为基线，在本地 `main` 分支按修复主题拆分为 5 个原子提交（均未推送远端）：

1. `fix(domain): add Migration 014 subtask run bindings and tighten run update/completion fencing`（Migration 014 + Section 7.1–7.4 领域层加固）
2. `fix(orchestration): recompute narrowed scopes, separate attempt/repair counters, and unify replan invalidation`（R10/R11/R12/R15 + `WorktreeScopeParams` 共享类型 + Spec #1 崩溃核对）
3. `fix(orchestration): handle parallel control interrupts and zero-capacity queuing across lifecycle`（R13/R16/R17 + 并行租约清理去重）
4. `fix(orchestration): persist pending_resume, flush cross-epoch events, fence offline cancel, and preserve authority on exit`（R14/R18 + Section 7.4–7.5）
5. `test(orchestration): add Round 3 stability E2E suite (Migration 014, Section 7, Scenarios A-I)` + `docs: document Round 3 stability fixes and control/recovery architecture`

---

## 2. R10–R18 故障根因分析

| 编号 | 用例 | 优先级 | 根本原因 |
| --- | --- | --- | --- |
| **R10** | `narrow` | P0 | `engine.ts` 恢复时仅把收窄后的交集写回 `requirement.allowed_write_paths`，未同步写回 `journal.allowed_write_paths` 及持久化 `journal.parallel_subtasks[*].allowed_write_paths`，导致后续范围门禁和模型写入仍读取旧宽权限 |
| **R11** | `serial-pause` | P0 | `engine.ts` 用 `implAttempt > 1` 推导 `isRepair` 并传入 `attempt: isRepair ? repairRound : implAttempt`。首次编码被暂停中断后恢复时 `implAttempt` 变为 `2` 但 `repairRound` 仍为 `0`，触发 Zod `steps[n].attempt > 0` 校验崩溃 |
| **R12** | `implement` | P0 | 编码阶段内 `postImpl = checkFenceOrControl()` 消费了 `correct` 并标记 `applied` 后直接 `continue mainLoop`，但产物失效逻辑只写在 `mainLoop` 顶部；下一轮循环顶部已无待消费控制命令，未清理旧计划/实现/测试/审计；同时异步 `applyServerCorrection` 期间后台 `ctrlTimer` 会重复锁存同一个尚未标 `applied` 的 `correct`，导致新规划启动即被误中断 |
| **R13** | `parallel-cancel` | P0 | `parallel-runner.ts` 在活动子任务返回 `{ ok: false, errorCode: 'interrupted' }` 时直接标为 `st.status = 'failed'` 并返回 `kind: 'fatal'`，跳过 `checkControl()` 直接转入 `waiting_input`，导致 `cancel` 滞留在 `accepted` |
| **R14** | `lost` | P0 | `engine.ts` 恢复时在调用 `resumeRunEpoch` 之前先将 `journal.run_epoch = Math.max(local, remote) + 1` 落盘；首次请求丢包后服务端仍停在 `1` 而本机已是 `2`，后续重试发送 `3`、`4` 永久触发服务端 `INVALID_RUN_EPOCH` |
| **R15** | `audit` | P1 | 与 R12 共用根因：审计阶段消费 `correct` 后未立即触发统一产物失效，且异步服务端纠正期间 `liveControlSignal` 被后台轮询重锁存 |
| **R16** | `parallel-pause` | P1 | 与 R13 共用根因：并行编码中 `pause` 中断子任务后被当成 `fatal` 停在 `waiting_input`，`pause` 滞留在 `accepted`，直到下一次 `resume` 才被消费 |
| **R17** | `zero` | P1 | `registerAndClaim` 与 `reclaimOnResume` 在项目 2 个主任务槽位全满（真 0 余量）时直接被 `PROJECT_CAPACITY` 抛错并在 `catch` 中将服务端运行标为 `failed`，未接入容量退避排队 |
| **R18** | `config` | P1 | `controller.ts` 与 `control-sync.ts` 通过 `try { readConnection() } catch { false }` 猜测运行是否已在服务端登记；当 `.switchboard/connection.json` 临时损坏时误判为纯本地运行直接标本地 `cancelled`，而服务端仍为 `paused` |

---

## 3. 共同根因与架构调整说明

第三轮 9 个故障与领域审查项集中暴露出 5 类系统性共同根因，本轮从架构层统一收敛而非逐点打补丁：

1. **控制信号与重规划语义分散（R12/R13/R15/R16）**：
   - 在 `engine.ts` 提取单一权威 `invalidateForReplan()`，并在 `checkFenceOrControl()` 返回 `'replan'` 前立即执行，确保任意阶段消费 `correct` 都必然清理旧计划、审查、实现、测试、审计和并行子任务状态。
   - 引入 `drainingControls` 互斥标志：在异步执行 `applyControlIfNeeded`（含网络纠正同步）期间阻止 50ms `ctrlTimer` 重复锁存同一命令，并在 `finally` 依据剩余待执行队列刷新 `liveControlSignal`。
   - 在 `parallel-runner.ts` 中严格区分 `kind: 'interrupted'` 与 `kind: 'fatal'`；被用户控制中断的子任务复位为 `'pending'`（而非 `'failed'`），并在全部活动写者 `Promise.allSettled` 后必经 `checkControl()` 消费 `cancel`/`pause`/`correct`。
2. **尝试号与修复预算混淆（R11/R12）**：
   - 新增 `nextStepAttempt(journal, phase, subtaskId)`（在 `journal.ts` 中跨代单调计算，数学上恒 `>= 1`），所有阶段统一调用。
   - 引入显式 `pendingRepairMode: boolean`（仅在测试失败且无缺项、或审计返回 `changes_requested` 时置 `true`，并在 `state-reconstruct.ts` 从真实步骤历史重建），彻底解耦“中断重试”与“测试/审计返修预算”。
3. **乐观落盘替代待确认请求状态机（R14/R18/7.4）**：
   - 新增持久化 `server_registered`、`confirmed_server_epoch` 与 `pending_resume`（含 `request_id`、`expected_server_epoch`、`target_epoch`、`session_id`）。服务端未确认前绝不修改 `journal.run_epoch` 与 `confirmed_server_epoch`；重试前先 `inspectRun` 对账，区分“未送达”“已提交但响应丢失”与“并发执行器接管”。
   - 离线取消改为基于持久化 `isRunServerRegistered(journal)` 判断，绝不因 `connection.json` 解析异常伪造 `cancelled`；`pending_server_cancel` 记录 `target_run_epoch` 与 `target_control_version`，禁止迟到取消误杀新代次运行。
4. **恢复权限与零余量容量调度不统一（R10/R17）**：
   - 恢复阶段立即重算并写回 `journal.allowed_write_paths` 及全部未终结 `journal.parallel_subtasks[*].allowed_write_paths`，贯穿恢复、模型沙箱、测试、审计、集成与最终交付。
   - 抽取共享 `makeCapacityWaitCallback` 与 `claimPrimaryWithCapacityWait`（指数退避 + 期间心跳保活 + 实时响应 `cancel`/`pause` + 预算检查 + 零重复注册/零模型调用），统一覆盖初次启动、恢复认领、并行子任务与并行后主租约重领。
5. **服务端缺乏权威子任务归属与非活跃更新会话隔离（7.1–7.5）**：
   - 新增 Migration `014` 创建 `workflow_run_subtasks`，在 `parallel_split` 提案/验证/集成阶段向服务端绑定子任务，完成事务严格核验归属、集成 SHA、无外部活跃租约及逐项非回退证据。
   - 收紧 `switchboard_report_run(update)` 禁止替换已绑定 `executor_session_id`，所有带会话或非离线取消更新必须匹配当前会话；`finally` 在 `stopUnconfirmed` / `recovery_required` / `finalizing` 时仅断开本地传输（`disconnectTransportOnly()`）而不调用 `closeSession` 提前释放租约。

---

## 4. 修改前后真实复现结果对照（9/9 独立脚本）

所有 9 项均使用复现包中**未修改**的 `scripts/r3-resume.ts` 与 `scripts/r3-live.ts` 在隔离 `/tmp` 副本与一次性 PostgreSQL Schema 中实测：

| 编号 | 独立命令 | 修复前（基线 `56bd790`） | 修复后（本轮代码） |
| --- | --- | --- | --- |
| **R10** | `node --import tsx scripts/r3-resume.ts narrow` | **FAIL**：`Narrowed write scope did not prevent server completion`（两端均 `completed`） | **PASS (`RC=0`)**：`waiting_input`，`Scope violation detected at resume: src/app.ts ... [docs]`，保留用户文件，服务端 `verifying` |
| **R11** | `node --import tsx scripts/r3-live.ts serial-pause` | **FAIL**：恢复退出 1，`steps[3].attempt: Too small`，停留在 `implementing` | **PASS (`RC=0`)**：首次暂停 `paused`，单次 `resume` 完成，两端 `completed`，0 修复预算消耗 |
| **R12** | `node --import tsx scripts/r3-live.ts implement` | **FAIL**：CLI 退出 1，未按新目标重规划并触发 `attempt: 0` 崩溃 | **PASS (`RC=0`)**：`correct -> applied`，收到 `PLAN_ARTIFACT /updated` 与 `Implement /updated`，两端 `completed` |
| **R13** | `node --import tsx scripts/r3-live.ts parallel-cancel` | **FAIL**：停留在 `waiting_input`，`cancel` 滞留 `accepted` | **PASS (`RC=0`)**：`cancel -> applied`，两端 `cancelled`，`view` 保留 `verifying`、`server` 为 `pending` |
| **R14** | `node --import tsx scripts/r3-resume.ts lost` | **FAIL**：重试发送 `run_epoch=3/4` 被 `INVALID_RUN_EPOCH` 拒绝，停在 `waiting_input` | **PASS (`RC=0`)**：首轮丢包后 `localEpoch=1, remoteEpoch=1`；次轮恢复 `localEpoch=2, remoteEpoch=2`，两端 `completed` |
| **R15** | `node --import tsx scripts/r3-live.ts audit` | **FAIL**：`No revised plan requested after a live correction`，停在 `waiting_input` | **PASS (`RC=0`)**：`correct -> applied`，重新规划 `PLAN_ARTIFACT /updated` 并完成，两端 `completed` |
| **R16** | `node --import tsx scripts/r3-live.ts parallel-pause` | **FAIL**：`Worker exited before applying pause`（首轮停在 `waiting_input`，`pause` 滞留 `accepted`） | **PASS (`RC=0`)**：首轮即 `paused`（`pause -> applied`），单次 `resume` 仅执行未完成子任务，父与双子任务全部 `completed` |
| **R17** | `node --import tsx scripts/r3-live.ts zero` | **FAIL**：2 个外部占位时直接 `failed`（`PROJECT_CAPACITY`） | **PASS (`RC=0`)**：2/2 满员时 `before release: queued`，释放 1 槽位后自动推进并全部 `completed` |
| **R18** | `node --import tsx scripts/r3-live.ts config` | **FAIL**：`Local cancellation was never confirmed`（损坏配置下本地误报 `cancelled`） | **PASS (`RC=0`)**：配置损坏时本地保持 `cancelling`、服务端保持 `paused`，绝不误报 `cancelled` |

---

## 5. 涉及模块与关键代码位置

- **数据库迁移与 Schema**：
  - [migrations/014_orchestration_subtask_binding.sql](../../migrations/014_orchestration_subtask_binding.sql)
  - [src/db/schema.ts](../../src/db/schema.ts)（新增 `workflowRunSubtasks`）
- **领域层契约与不变量**：
  - [src/domain/contracts.ts](../../src/domain/contracts.ts)（新增 `prior_events`、`subtask_binding`）
  - [src/domain/orchestration.ts](../../src/domain/orchestration.ts)（7.1 子任务归属校验、7.2 非活跃更新会话/控制围栏、7.3 双版本与测试摘要 SHA 核验、7.4 跨代事件、7.5 `finalizing` 恢复租约交接）
  - [src/domain/completion.ts](../../src/domain/completion.ts)（释放租约限定当前 `session_id`）
- **本地编排执行器与恢复**：
  - [src/orchestration/journal.ts](../../src/orchestration/journal.ts)（`server_registered`、`confirmed_server_epoch`、`pending_resume`、`pending_server_cancel` 目标代次/版本、`isRunServerRegistered`、`nextStepAttempt`）
  - [src/orchestration/workspace.ts](../../src/orchestration/workspace.ts)（共享 `WorktreeScopeParams`）
  - [src/orchestration/state-reconstruct.ts](../../src/orchestration/state-reconstruct.ts)（显式 `pendingRepairMode` 与 Spec #1 崩溃 `running` 步骤服务端对账/识别）
  - [src/orchestration/controller.ts](../../src/orchestration/controller.ts)、[src/orchestration/control-sync.ts](../../src/orchestration/control-sync.ts)（R18 登记态判断与 `stale_epoch` 保护）
  - [src/orchestration/server-reporter.ts](../../src/orchestration/server-reporter.ts)（会话先于注册、`claimPrimaryWithCapacityWait`、`openExecutorSession`、`claimAfterResume`、`resumeRunEpoch` 跨代补传与丢失响应对账、`bindSubtaskToRun`、`disconnectTransportOnly`）
  - [src/orchestration/parallel-runner.ts](../../src/orchestration/parallel-runner.ts)（`interrupted` 分类、统一 `cleanupSubtaskLease`、子任务服务端绑定、恢复时重检收窄范围）
  - [src/orchestration/engine.ts](../../src/orchestration/engine.ts)（`drainingControls`、统一 `invalidateForReplan`、共享 `makeCapacityWaitCallback`、R10 范围持久化、R11 独立尝试号、R14 `pending_resume` 状态机、7.3 移除 `criteria_evidence[0]` 回退、7.5 `finally` 权限保护）

---

## 6. 控制命令生命周期说明

所有用户控制命令（`pause`、`cancel`、`correct`、`resume`、`switch_role_model`）均写入独立受 `flock` 保护的 `<runId>.controls.json` 队列，状态流转严格遵循：

1. **`accepted`（已受理）**：由 `enqueueRunControlCommand` 校验 `expected_control_version === journal.control_version` 且非终态后落盘，按 `request_id` 幂等去重；若执行器存活，50ms `ctrlTimer` 检测 `cancel`/`pause`/`correct` 后触发 `interruptAllActive()`。
2. **安全消费与隔离（`drainingControls = true`）**：模型或测试进程组确认退出后进入 `applyControlIfNeeded`，期间暂停 `ctrlTimer` 防止重复锁存同一命令；按创建顺序 FIFO 消费同批次离线命令。
3. **`applied`（已生效）**：
   - `pause` / `cancel`：确认写进程树停止后推进 `control_version`、释放租约并同步服务端（无法确认停止则转 `recovery_required` 且保留租约）。
   - `correct`：先确认写者停止 → 取目录交集 → 同步服务端目标/任务版本（失败即阻断于 `waiting_input` 绝不静默继续旧目标）→ 立即调用 `invalidateForReplan()` 失效旧计划/实现/测试/审计。
   - 离线 `cancel`（无活动执行器）：若 `isRunServerRegistered(journal)` 为真，先置 `cancelling` 并持久化 `pending_server_cancel`，仅在服务端确认后转为 `cancelled` 与 `applied`。
4. **`rejected`（已拒绝）**：陈旧 `control_version`、空权限交集、服务端冲突、运行已终态或服务端已进入更新代次（`stale_epoch`）时明确记录拒绝原因。

---

## 7. 状态转换及恢复规则（Mermaid）

```mermaid
stateDiagram-v2
    [*] --> queued: register + openSession
    queued --> queued: PROJECT_CAPACITY (backoff + heartbeat + control check)
    queued --> planning: primary lease acquired
    queued --> waiting_input: capacity wait timeout / budget
    queued --> cancelled: user cancel confirmed

    planning --> plan_review: PLAN_ARTIFACT ok
    plan_review --> planning: verdict=revise (within budget)
    plan_review --> implementing: verdict=approve

    implementing --> testing: serial commit or parallel waves integrated
    testing --> code_review: all criteria passed + scope ok
    testing --> implementing: test failed (pendingRepairMode=true, repairRound+1)
    code_review --> finalizing: verdict=pass + exact SHA + scope ok
    code_review --> implementing: changes_requested (pendingRepairMode=true, repairRound+1)

    planning --> planning: correct -> invalidateForReplan()
    implementing --> planning: correct -> invalidateForReplan()
    testing --> planning: correct -> invalidateForReplan()
    code_review --> planning: correct -> invalidateForReplan()

    planning --> paused: pause (stop confirmed)
    implementing --> paused: pause (workers settled, stop confirmed)
    testing --> paused: pause (process group stopped)
    code_review --> paused: pause (stop confirmed)

    paused --> cancelling: offline cancel (server_registered=true)
    waiting_input --> cancelling: offline cancel (server_registered=true)
    cancelling --> cancelled: server confirmed (epoch fenced)
    cancelling --> completed: server already completed (reconciled)
    cancelling --> recovery_required: stale_epoch (newer executor active)

    finalizing --> completed: server atomic complete confirmed
    finalizing --> finalizing: transient network drop (preserve lease & pending_completion)

    paused --> recovery_required: stop unconfirmed / concurrent takeover
    implementing --> recovery_required: stop unconfirmed / fatal fence
```

### 丢失恢复请求与崩溃对账流程（R14 + Spec #1 + 7.5）

```mermaid
flowchart TD
    Start["CLI / Bridge resume"] --> Narrow["R10: 重算并持久化收窄目录权限<br/>(主任务 + 并行子任务)"]
    Narrow --> Inspect["inspectRun(runId, changeId)"]
    Inspect --> Term{"服务端已 completed / cancelled?"}
    Term -- 是 --> ReconcileTerm["零模型调用对账终态"]
    Term -- 否 --> EpochCheck{"比对 remoteEpoch vs confirmed_server_epoch & pending_resume"}
    EpochCheck -- "remoteEpoch > confirmed 且非本机 pending_resume" --> Takeover["阻断: CONCURRENT_EXECUTOR_TAKEOVER<br/>-> recovery_required"]
    EpochCheck -- "remoteEpoch == pending_resume.target 且 session 匹配" --> AdvanceConfirmed["确认上次响应丢失的代次已提交<br/>confirmed = remoteEpoch, 清理 pending_resume"]
    EpochCheck -- "remoteEpoch == confirmed (或上次请求未到达)" --> OpenSess["openExecutorSession()"]
    AdvanceConfirmed --> OpenSess
    OpenSess --> PersistPending["持久化 pending_resume (target = remoteEpoch + 1)<br/>保持 journal.run_epoch 不变"]
    PersistPending --> SendResume["resumeRunEpoch (带 requestId + prior_events)"]
    SendResume -- 瞬断失败 --> KeepWait["保持 waiting_input + 保留 pending_resume<br/>下次 resume 仍以 remoteEpoch + 1 安全重试"]
    SendResume -- 服务端确认 --> CommitEpoch["提交 journal.run_epoch = confirmed = targetEpoch<br/>清理 pending_resume"]
    CommitEpoch --> Claim["claimAfterResume (支持 0 余量排队退避)"]
    Claim --> ScopeGate["R06/R10: 核验工作树范围"]
    ScopeGate --> AmbCheck{"Spec #1: 存在未终结 crashed running 步骤?"}
    AmbCheck -- 是 --> PauseInspect["标 ambiguous_crash_reconciled<br/>暂停 waiting_input (0 次模型调用)"]
    AmbCheck -- 否 --> PendingComp{"存在有效 pending_completion?"}
    PendingComp -- 是 --> ReplayComp["以原 request_id 原子重放 (0 模型调用)"]
    PendingComp -- 否 --> MainLoop["进入统一 mainLoop (FIFO 控制 + 阶段恢复)"]
```

---

## 8. 运行代次与幂等处理规则

- **权威代次分离**：`journal.confirmed_server_epoch` 与 `journal.run_epoch` 仅在服务端明确确认 `register` 或 `resume` 后推进；发送前仅记录 `journal.pending_resume`。
- **严格递增规则**：服务端仅允许 `operation: 'resume'` 将 `run_epoch` 推进 `existing.run_epoch + 1`，所有普通 `update` 与 `complete` 必须严格等于 `existing.run_epoch`（不匹配即 `RUN_STALE_EPOCH`）。
- **响应丢失对账**：
  - `resumeRunEpoch` 遇瞬断时自动调用 `inspectRun`：若服务端已是 `targetEpoch` 且 `executor_session_id === lease.session_id`，直接对账成功。
  - `completeRunAtomically` 使用稳定 `finalize_request_id` 与完整 `pending_completion`；若响应丢失，重启 `resume` 查见服务端 `completed` 即零模型调用对账，若未到达服务端则以原 `request_id` 幂等重放。
- **跨代事件补传**：`resumeRunEpoch` 与 `syncRunUpdate` 均通过 `prior_events` 补传早于当前 `run_epoch` 的未确认事件，服务端以 `(run_id, run_epoch, seq)` 幂等落库（`ON CONFLICT DO NOTHING`）。

---

## 9. 独立审查报告逐项核查与处理结论（Standards & Spec）

| 审查项 | 核查结论 | 处理措施与验证依据 |
| --- | --- | --- |
| **Standards #1 / Spec #3（子任务归属与租约跳过）** | **成立并已修复** | 新增 Migration `014`（`workflow_run_subtasks`）；仅 `parallel_split` 允许 `completed_subtasks`，必须存在本运行绑定且 `status='integrated'`、`integrated_sha === candidate_sha`、`subtask_sha` 精确匹配、无外部活跃租约；`completion.ts` 释放租约增加 `session_id` 过滤。`r3-e2e` Section 7.1 实测未绑定同目标任务返回 `FORBIDDEN` 且其状态与活跃租约毫发无损 |
| **Standards #2（非活跃更新与会话替换）** | **成立并已修复** | `orchestration.ts` 禁止 `update` 覆盖已绑定 `executor_session_id`；所有带不同 `session_id` 或非离线取消的无会话更新（含 `paused`、`step`、`events`）均被 `STALE_SESSION` 拒绝。`r3-e2e` Section 7.2 实测通过 |
| **Standards #3（完成证据版本与测试摘要 SHA）** | **成立并已修复** | `complete` 强制要求顶层 `requirement_version` 与 `task_definition_version` 精确匹配权威版本，强制校验 `testArtifact.candidate_sha === rawInput.candidate_sha` 且 `missing_criteria_indices` 为空数组。`r3-e2e` Section 7.3 实测通过 |
| **Standards #4（`criteria_evidence[0]` 回退）** | **成立并已修复** | 移除 `engine.ts` 中 `?? lastTestReport.criteria_evidence[0]` 回退；缺失匹配通过证据时直接阻断于 `waiting_input` 并给出明确缺失项原因 |
| **Standards #5 / Spec #7（恢复时未更新日志权限）** | **成立并已修复** | `engine.ts` 恢复时立即写回 `journal.allowed_write_paths` 及全部子任务收窄权限，`parallel-runner.ts` 复用 `verifying` 子任务前重检范围。`narrow` 与 Scenario G 实测通过 |
| **Standards #6 / Spec #6（先升代次落盘 + 跨代事件跳过）** | **成立并已修复** | 引入 `pending_resume` 与 `confirmed_server_epoch`（服务端确认前不改 `run_epoch`）；引入 `prior_events` 补传前代未同步事件。`lost`、Scenario F 与 Section 7.4 实测通过 |
| **Standards #7（`finally` 中 `closeSession` 提前释放租约）** | **成立并已修复** | 核实 `reliability.ts:315-325` 的 `closeSession` 确实会释放该会话全部活跃租约；新增 `disconnectTransportOnly()`，在 `stopUnconfirmed`、`recovery_required`、`finalizing` 时仅断本地连接不关服务端会话；`pending_completion` 瞬断重放失败保持 `finalizing`。`r2-e2e` Sec 5.3 与 Scenario H 实测通过 |
| **Standards #8（配置损坏误报取消 + 迟到取消覆盖新代次）** | **成立并已修复** | 持久化 `server_registered` 与 `pending_server_cancel.target_run_epoch`/`target_control_version`；`cancelRunOnServer` 遇更新代次返回 `stale_epoch` 且不再用 `Math.max` 自动抬高版本。`config`、Section 7.2 与 Scenario I 实测通过 |
| **Standards #9 / Spec #2（真 0 余量排队）** | **成立并已修复** | 共享 `claimPrimaryWithCapacityWait` 覆盖初次启动与恢复认领；使用两个真实外部占位任务验证 2/2 满员排队与释放后完成。`zero` 与 Scenario E 实测通过 |
| **Spec #1（崩溃 `running` 步骤先核对再派发）** | **成立并已修复** | `reconstructResumeState` 先以服务端步骤回填本地丢写，对两端仍为 `running` 的崩溃步骤在首次 `resume` 时标记 `ambiguous_crash_reconciled` 并以 0 次模型调用暂停于 `waiting_input` 交用户核对（常规 `pause` 已先标记 `interrupted`，不影响单次恢复）。Scenario I 实测通过 |
| **Spec #4（并行中断按故障退出错过控制）** | **成立并已修复** | `parallel-runner.ts` 区分 `interrupted` 与 `fatal`，全部写者 settle 后必经 `checkControl()`。`parallel-cancel`、`parallel-pause`、Scenario B/E 实测通过 |
| **Spec #5（阶段内消费纠正后丢失重规划失效）** | **成立并已修复** | 统一 `invalidateForReplan()` 在 `checkFenceOrControl()` 返回 `'replan'` 时立即执行，并加 `drainingControls` 防重锁存。`implement`、`audit`、Scenario A/C 实测通过 |
| **工程质量（2 项建议）** | **已整理** | `parallel-runner.ts` 抽取统一 `cleanupSubtaskLease`；`workspace.ts` 抽取共享 `WorktreeScopeParams`；`engine.ts` 抽取 `makeCapacityWaitCallback` 与 `invalidateForReplan` |

---

## 10. 数据库迁移说明（Migration 014）

- **新增文件**：[migrations/014_orchestration_subtask_binding.sql](../../migrations/014_orchestration_subtask_binding.sql)（未修改任何 `001–013` 历史迁移）。
- **表结构**：`workflow_run_subtasks`（复合外键 `(project_id, run_id) -> workflow_runs(project_id, id)` 与 `(project_id, change_id) -> changes(project_id, id)`，唯一约束 `(run_id, subtask_id)` 与 `(run_id, change_id)`，索引 `(project_id, run_id)` 与 `(project_id, change_id)`）。
- **已验证迁移场景**（`scripts/orchestration-stability-r3-e2e.ts`）：
  1. 空库 `001 → 014` 全量迁移：通过。
  2. 存量 `013` 库（含 `paused`、`implementing`、`completed` 历史运行）增量升级至 `014`：历史运行完整保留，通过。
  3. 重复执行 `migrate()` 幂等校验：通过。
  4. 多 Schema 隔离环境：通过。

---

## 11. 新增自动化测试清单

- [scripts/orchestration-stability-r3-e2e.ts](../../scripts/orchestration-stability-r3-e2e.ts)（已通过 `npm run test:orchestration-stability-r3` 纳入 `npm run verify`）：
  - Migration 014 全量、013→014 增量（含存量历史运行）、重复幂等与多 Schema 验证。
  - Section 7 领域不变量（7.1 未绑定同目标任务隔离、7.2 非活跃会话拦截与 `stale_epoch` 离线取消防护、7.3 双版本与测试摘要 SHA 校验、7.4 跨代 `prior_events` 持久化）。
  - Spec #1 崩溃 `running` 步骤零模型调用核对。
  - R10–R18 全部回归与组合场景 A–I。
- [tests/helpers/mock-acp-server.mjs](../../tests/helpers/mock-acp-server.mjs)：新增可选 `MOCK_ACP_REPAIR_EDIT_CONTENT` 支持测试失败进入返修再暂停恢复的确定性演练。

---

## 12. 组合场景验证结果（A–I）

| 场景 | 流程描述 | 验证结果 |
| --- | --- | --- |
| **A** | 规划 → 编码 → 暂停 → 修改需求 → 恢复 → 新目标重规划 → 编码 → 测试 → 审计 → 完成 | **PASS**（0 修复预算消耗，全部 `attempt >= 1`，服务端 `requirement_version = 2`） |
| **B** | 并行拆分 → 子任务 1 完成、子任务 2 暂停 → 单次恢复 → 仅执行子任务 2 → 集成 → 验收 | **PASS**（首轮即 `paused`，恢复增量调用严格为 1，父/双子任务与 `workflow_run_subtasks` 全 `completed`） |
| **C** | 编码中 & 审计中实时纠正需求 → 丢弃迟到结果 → 新规划 → 新实现 → 完成 | **PASS**（双阶段均收到 `PLAN_ARTIFACT` + 新目标并最终 `completed`） |
| **D** | 测试失败 → 进入修复（round 1）→ 修复中暂停 → 恢复 → 修复通过 → 审计通过 | **PASS**（`budget_usage.repairs` 保持 `1`，不因暂停恢复多扣修复预算） |
| **E** | 两个外部任务占满 2/2 槽位 → 并行启动排队 → 释放 1 槽位 → 执行 → 实时取消 | **PASS**（排队期间 0 模型步骤，取消后两端 `cancelled` 且父任务无残留租约；项目级全量租约与并行子任务归属核验已在 [第四轮稳定性报告](orchestration-stability-round4.md) 中补齐） |
| **F** | 暂停 → 首次恢复请求丢包 → 二次恢复服务端提交后丢响应 → 恢复对账并完成 | **PASS**（`run_epoch` 严格 `1 -> 2`，无 `INVALID_RUN_EPOCH`；同一次恢复重试复用 `request_id`/`session_id` 的严格幂等性已在第四轮 R24 补齐） |
| **G** | `waiting_input` → 收窄本机目录至 `docs` → 恢复拦截 `src/app.ts` 保留文件 → 显式授权恢复完成 | **PASS**（越界被拒且用户文件完好，显式纠正权限后完成；连续多次空交集恢复与运行中动态权限收窄已在第四轮 R20/R21 补齐） |
| **H** | 完成请求服务端提交后丢响应 → 本地恢复/重连对账完成 | **PASS**（0 次重复模型调用，两端 `completed`；注：本用例同时允许进程内部重连或重启 `resume` 对账，独立的跨进程重启对账与 `pending_completion` 重放已在第四轮进一步验证） |
| **I** | 暂停后连接配置损坏 → 离线取消保持 `cancelling` → 恢复配置 → `sync-cancel` 对账 `cancelled` | **PASS**（覆盖离线取消配置损坏路径；编码中活动执行器断网取消场景已在第四轮 R22 / 场景 M 独立覆盖） |

---

## 13. 全量验证与连续竞态复跑结果

| 命令 | 退出码 | 结果摘要 |
| --- | --- | --- |
| 9 项未修改独立复现脚本（`/tmp` 隔离副本） | `0` | **9/9 全部通过**（`TOTAL_FAILS=0`；基线 `56bd790` 为 0/9） |
| `for i in 1 2 3; do npm run test:orchestration-stability-r3; done` | `0` | **连续 3/3 次全部通过**（耗时 `1m50s`，零竞态抖动） |
| `npm run verify`（全量 30 步） | `0` | **全部 30 步通过**（耗时 `3m44s`：typecheck、lint、81/81 单元测试、build、全量后端/多用户隔离/账号/压测/导入演练/编排 DB/Round 1/Round 2/Round 3/管理/知识/会话/桥接故障/可靠性/运行时故障与 5 项 Playwright Chromium E2E） |

---

## 14. 尚未验证的能力及残留风险

1. **尚未执行真实官方模型验证**：
   - 真实 `agy acp`（Gemini Neon / Hydrogen / Helium）与真实 `codex app-server`（GPT）的在线握手、模型发现、只读工具拒绝、长工具调用中的真实进程组中断响应耗时，以及真实多模型并行试跑。
   - 公司 GPT API（默认 `enabled: false`）在真实网关下的连通性。
2. **残留风险**：
   - 若外部工具主动调用 `setsid()` 脱离 POSIX 进程组，用户态进程组信号（`-pgid`）无法覆盖逃逸子进程；当前通过“未确认停止即进 `recovery_required` 且保留租约禁止双写”兜底。
   - 真实模型环境下，若 `correct` 触发重规划但工作树中已存在上轮实现提交，当前策略保留原工作树与用户文件（不自动 `git reset --hard` 销毁代码），后续实现模型将在现有分支上基于新需求增量修改；若用户希望彻底丢弃旧代码，需要明确取消并重开任务。

---

## 15. 下一阶段真实模型试运行建议

1. 审阅本轮 5 个本地原子提交，确认无误后再统一授权推送远端并对目标库运行 `npm run db:migrate`（应用迁移 `013` 与 `014`）。
2. 在本机就绪官方 `agy` 与 `codex` CLI 并完成官方登录后，先在独立临时仓库运行 `npm run orch -- doctor --online --cwd <临时仓库>` 验证真实模型列表与能力。
3. 小规模试运行建议顺序：
   - 第 1 次：小型单文件需求串行试跑（Neon 规划 → GPT 审方案 → Hydrogen/Helium 实现 → 本地批准测试 → GPT 审计），核对服务端步骤记录、真实模型名与交付摘要。
   - 第 2 次：在隔离仓库演练一次真实 `pause → correct → resume` 与一次真实 `cancel`，观察官方客户端中断实际耗时。
   - 第 3 次：确认串行稳定后，在两个明确互不重叠文件的模块上演练一次 `parallel_split`，核对 `workflow_run_subtasks` 绑定与双子任务独立验收证据。
