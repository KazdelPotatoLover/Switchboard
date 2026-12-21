# Switchboard 多模型协同第四轮稳定性修复报告（R19–R24 + 迁移 015 + 领域加固 + 场景 J–Q）

## 1. 审查基线与本轮实际开发提交

- **独立审查基线**：`dc4c576`（详见独立评审报告 `Preflight-dc4c576-review.md` 与复现包 `Preflight-dc4c576-repro.zip`）。
- **仓库最新开发基线**：`f6db1be`（`dc4c576..f6db1be` 的 5 个提交为 Preflight → Switchboard 品牌与标识符更名及兼容层清理；本轮完整保留全部 Switchboard 改动并在 `main` 最新提交上实施修复）。
- **本轮本地原子提交（均在本地 `main`，未推送远端）**：
  1. `d076548` — `fix(domain): enforce subtask provenance, server-truth finalizing resume, and cross-epoch steps`（迁移 `015`、Schema 与服务端领域层 6.1–6.4/6.6 加固及单测固件对齐）
  2. `7292eec` — `fix(orchestration): harden snapshots, dynamic scope checks, outage cancel, repair budgets, and resume idempotency`（R19–R24 与 6.3–6.6 本地编排执行器与 CLI 修复）
  3. `3918e95` — `test(orchestration): add Round 4 stability suite for R19-R24, Migration 015, and Scenarios J-Q`（新增单测、R3 子进程回收、R4 完整 E2E 套件并接入 `npm run verify`）
  4. 本提交 — `docs: add Round 4 stability report, real-model pilot plan, and update orchestration guides`（本报告、真实模型试运行准备方案与文档同步）

---

## 2. R19–R24 问题根因分析

| 编号 | 级别 | 现象摘要 | 根因定位 |
| --- | --- | --- | --- |
| **R19** | **P0** | 排队等待名额期间更新任务验收，释放名额后模型仍执行旧验收，数据库却将新版标为 `completed` | `server-reporter.ts` 仅在登记前读取一次需求文本；容量等待与 `STALE_VERSION` 自动重试只刷新了版本号，没有在**认领成功后**重新读取权威目标/任务文本与验收映射，导致“旧验收文本 + 新 `definition_version`”被拼在一起交付。 |
| **R20** | **P0** | 原始授权 `['src']`，本机配置改为 `['docs']` 后第 1 次 `resume` 正确阻断为空交集，第 2 次直接 `resume` 却获得 `['docs']` 写权限并完成 | 空数组 `[]` 同时承担“用户未指定额外限制”和“权限交集计算结果为空（不可写）”两种相反语义；`engine.ts` 将计算后的 `[]` 落盘，下次 `resume` 调用 `intersectWriteScopes([], ['docs'])` 时把 `[]` 重新解释为“无限制”，权限自行扩大。 |
| **R21** | **P0** | GPT 审计期间本机允许目录从 `src` 收窄为 `docs`，审计放行后仍完成交付 | `src/cli/orchestrate.ts` 仅在启动时加载一次配置，整个生命周期沿用内存缓存的 `allowed_write_paths`；自定义 `--config` 路径也未持久化，审计后与交付前缺少对最新本机写权限的重读与校验。 |
| **R22** | **P0** | 编码中断网取消后，本地被直接写为 `cancelled` 且未保留 `pending_server_cancel`，网络恢复后 `sync-cancel` 虚假返回 `synced=true` 但服务端仍为 `implementing` | `engine.ts` 活动执行器收到取消后先将本地日志写成 `cancelled` 再 `safeSync().catch(() => {})` 吞掉网络错误；`control-sync.ts` 仅凭 `journal.state === 'cancelled'` 就无条件返回 `synced: true`，活动取消与离线取消对账逻辑割裂。 |
| **R23** | **P1** | `budgets.max_repairs = 0` 测试失败后进入 `waiting_input`，不改配置直接 `resume` 竟派发 1 次无失败报告上下文的修复模型调用，最终 `completed` 且账面 `repairs = 0` | `state-reconstruct.ts` 仅根据最新测试/审计失败就直接把 `pendingRepairMode` 设为 `true`，未区分“已批准且被中断的修复轮次”与“尚未获得预算的新失败”；恢复后直接跳过修复预算门禁且丢失 `lastFailedTestReport` / `lastChangesRequestedAudit`；另外若暂停恰好发生在修复步刚完成瞬间，未及时清理 `active_repair_round` 也会导致次轮重复派发。 |
| **R24** | **P2** | 第 1 次 `resume` 请求被代理丢弃后，第 2 次 `resume` 虽然仍指向 `run_epoch = 2`，但更换了新的 `request_id` 与 `session_id` | `engine.ts` 每次重启 `resume` 都会先创建新会话并用新 `request_id` 覆盖已持久化的 `pending_resume`，未复用仍有效的原会话句柄与完整请求载荷。 |

---

## 3. 修改前真实复现结果（基线 `dc4c576` 隔离副本）

在实施任何业务修复前，先在独立临时副本（`git archive dc4c576` 导出至 `/tmp/switchboard-r4-baseline`，配合独立隔离 PostgreSQL 与未修改的 `Preflight-dc4c576-repro.zip` 原始脚本）运行全部 6 项独立复现脚本，**6/6 均在对应业务断言处稳定复现失败**：

| 独立复现命令 | 修改前基线 `dc4c576` 真实失败输出 |
| --- | --- |
| `node --import tsx scripts/r4-check.ts queue` | `AssertionError: Stale acceptance used after a queued change`（DB 任务 `completed` 且 `definition_version=2`，但规划与编码模型收到的仍是旧验收） |
| `node --import tsx scripts/r4-check.ts scope` | `AssertionError: Empty intersection expanded without a user correction`（第 2 次恢复将 `[]` 扩大为 `['docs']`，写入 `docs/example.md` 并服务端确认 `completed`） |
| `node --import tsx scripts/r4-check.ts audit-scope` | `AssertionError: Scope change during audit was ignored at finalization`（审计期间将允许目录由 `src` 改为 `docs`，两端仍标记 `completed`） |
| `node --import tsx scripts/r4-check.ts offline` | `AssertionError: CLI sync did not reconcile a cancellation made during a network outage`（断网取消后 `sync-cancel` 返回 `synced: true`，服务端仍为 `implementing`） |
| `node --import tsx scripts/r4-check.ts budget` | `AssertionError: Dispatched a repair despite exhausted budget`（`1 !== 0`，`actual repairs 1`，`recorded repairs 0`，`failure evidence in prompts [ false ]`） |
| `node --import tsx scripts/r4-identity.ts lost` | `AssertionError: Dropped resume was retried with a new request id`（`2 !== 1`，2 次请求产生 2 个 `request_id` 与 2 个 `session_id`） |

---

## 4. 修复方案与关键代码位置

1. **R19 权威需求重读与版本一致性**：
   - [src/orchestration/server-reporter.ts](../../src/orchestration/server-reporter.ts)：新增 `hydrateAuthoritativeRequirementAfterClaim`，`registerAndClaim` 与 `claimAfterResume` 均在**获得主任务租约后**统一重读权威 `inspectRun` + `fetchContextKnowledge`，返回单一一致快照并检测 `goal.definition_version`、`change.definition_version`、`expectedRequirementVersion` 与 `REPLAN_REQUIRED`。
   - [src/orchestration/engine.ts](../../src/orchestration/engine.ts)：新增 `verifyRequirementFreshBeforeModel` 在规划、实现与代码审计派发前复核需求是否漂移；发生定义变更时立即失效旧产物并重规划或阻塞。
2. **R20 & R21 权限来源模型与动态权限校验**：
   - [src/orchestration/config.ts](../../src/orchestration/config.ts)：修正 `intersectWriteScopes(requestedScopes: string[] | null | undefined, ...)` 区分 `null/undefined`（未限制）与 `[]`（显式空集，恒返回 `[]`）；新增 `resolveOrchestrationConfigPath`、`loadLatestWorkspaceScopePolicy`（缺失/损坏 JSON/Schema 校验失败一律 fail-closed，且**仅提取** `allowed_write_paths` 与 `deny_write_paths`，绝不热切模型/供应商/预算/测试命令）、`buildInitialScopePolicy`、`resolvePersistedScopePolicy`（旧版空数组无 `scope_policy` 日志 fail-closed）与 `computeEffectiveScopePolicy`。
   - [src/orchestration/journal.ts](../../src/orchestration/journal.ts)、[src/orchestration/controller.ts](../../src/orchestration/controller.ts)、[src/cli/orchestrate.ts](../../src/cli/orchestrate.ts)：持久化 `config_path`、`scope_policy`、`ParallelSubtaskState.authorized_write_paths`；`exec` 与分离 `resume` 传递并沿用自定义 `--config`。
   - [src/orchestration/engine.ts](../../src/orchestration/engine.ts) & [src/orchestration/parallel-runner.ts](../../src/orchestration/parallel-runner.ts)：在启动、模型写入前/后、检查点提交前、并行子任务启动与集成前、测试前、审计前/后、最终完成前与 `pending_completion` 重放前全部重读最新工作区写权限；50ms 控制轮询同步检测活动写者期间的写权限收窄并立即中断写者。
3. **R22 活动/离线统一取消对账**：
   - [src/orchestration/journal.ts](../../src/orchestration/journal.ts)：新增 `PendingServerCancel.writer_stop_confirmed` 与 `journal.server_cancel_confirmed`。
   - [src/orchestration/engine.ts](../../src/orchestration/engine.ts)：活动执行器取消先持久化 `state = 'cancelling'` 与稳定 `pending_server_cancel`，确认本地写者停止后才向服务端同步；断网失败时保持 `cancelling` 与 `pending_server_cancel`，绝不吞错伪报 `cancelled`。
   - [src/orchestration/control-sync.ts](../../src/orchestration/control-sync.ts)：`syncOfflineRunCancellation` 仅在 `server_cancel_confirmed === true || !isRunServerRegistered(journal)` 时直接返回 `synced: true`；对 `writer_stop_confirmed === false` 的崩溃现场转入 `recovery_required`；联网核对尊重服务端已 `completed` 或新执行器接管事实。
4. **R23 严格修复预算与失败上下文恢复**：
   - [src/orchestration/journal.ts](../../src/orchestration/journal.ts)：新增 `active_repair_round`（记录 `round`、`trigger`、`trigger_step_id`、`approved_at`）。
   - [src/orchestration/state-reconstruct.ts](../../src/orchestration/state-reconstruct.ts)：拆分为 `approvedInterruptedRepair`（仅在存在未完成的已批修复轮次时为 `true`）与 `unapprovedFailure`；完整保留 `lastFailedTestReport` 与 `lastChangesRequestedAudit`；检测用户手工修复工作树（HEAD/指纹变化）以允许 0 修复调用直接复测。
   - [src/orchestration/engine.ts](../../src/orchestration/engine.ts)：任何新修复派发前强检 `budgets.max_repairs` 并立即持久化 `budget_usage.repairs` 与 `active_repair_round`；修复步一旦 `implRes.ok` 成功即刻清空 `active_repair_round`；用户手工修复后自动提交检查点并进入复测与审计。
5. **R24 恢复请求幂等与会话隔离**：
   - [src/orchestration/journal.ts](../../src/orchestration/journal.ts)、[src/orchestration/server-reporter.ts](../../src/orchestration/server-reporter.ts)、[src/orchestration/engine.ts](../../src/orchestration/engine.ts)：`pending_resume` 完整落盘 `request_id`、`session_id`、`runtime_id`、`runtime_epoch`、`runtime_version`、`runtime_expires_at`、`control_version`、版本与事件批次快照；重启重试优先探测并复用未过期的原会话和字节一致的原请求；若服务端已推进到 `target_epoch` 且归属该会话则直接接管对账；若原会话已过期/关闭则安全建立新会话、记录 `run.resume_session_replaced`（保留 `supersedes_request_id`）并仍在同一 `target_epoch` 上恢复（绝不跳代）。
6. **服务端领域层与工程加固（Section 6.1–6.6）**：
   - [migrations/015_orchestration_subtask_provenance.sql](../../migrations/015_orchestration_subtask_provenance.sql)、[src/db/schema.ts](../../src/db/schema.ts)、[src/domain/contracts.ts](../../src/domain/contracts.ts)、[src/domain/service.ts](../../src/domain/service.ts)、[src/domain/orchestration.ts](../../src/domain/orchestration.ts)、[src/orchestration/parallel-runner.ts](../../src/orchestration/parallel-runner.ts)。

---

## 5. 修改后真实验证结果

1. **6 项独立复现脚本（隔离副本 `/tmp/switchboard-r4-fixed`，仅将旧标识符 `preflight` 映射为最新 `switchboard`，未修改任何业务断言与测试流程）**：
   - `queue`：PASS
   - `scope`：PASS
   - `audit-scope`：PASS
   - `offline`：PASS
   - `budget`：PASS
   - `identity lost`：PASS
   - **合计：`6/6` 通过（`TOTAL_FAILS=0`）**。
2. **Round 4 稳定性 E2E 套件连续 3 次复跑**：
   - 命令：`npm run test:orchestration-stability-r4 && npm run test:orchestration-stability-r4 && npm run test:orchestration-stability-r4`
   - 结果：**连续 `3/3` 次全部通过**（退出码 `0`，总耗时 `2m58s`，零竞态抖动）。
3. **历史回归与单元测试**：
   - `npm run typecheck`：退出码 `0`
   - `npm run lint`：退出码 `0`
   - `npm test`：19 个文件、**84/84 项单元测试全部通过**（含新增 3 项 R20/R21/R23 单元测试）
   - R01–R18 既有编排套件（`test:orchestration-db`、`test:orchestration-repair`、`test:orchestration-stability-r2`、`test:orchestration-stability-r3`）：全部通过。

---

## 6. 权限来源与有效权限计算规则（R20 & R21）

每条运行在 `journal.scope_policy` 中显式维护权限来源状态：

- `original_paths: string[] | null`：首次启动时的原始授权上限（`null` 表示用户未指定额外限制；非空数组表示受限上限；**终身保留用于审计与防静默扩大**）。
- `authorized_paths: string[] | null`：当前生效的授权来源（初始等于 `original_paths`，仅在用户显式提交 `correct --scope ...` 时更新）。
- `source: 'unrestricted' | 'initial_request' | 'user_correction'`：明确标识授权来源。
- `effective_paths: string[]` 与 `effective_empty: boolean`：每次计算由 `intersectWriteScopes(authorized_paths, latestLocalAllowed, latestLocalDeny)` 产生。

关键不变式：
1. `authorized_paths === null` 时有效范围为 `latestLocalAllowed \ latestLocalDeny`。
2. `authorized_paths` 为数组（包含 `[]`）时取严格交集；一旦结果为 `[]`，置 `effective_empty = true` 并阻断写操作与交付。
3. 普通 `resume` 始终基于 `authorized_paths` 重新计算，不把计算后的 `effective_paths = []` 回写覆盖 `authorized_paths`，因此连续 `resume` 不会自行扩大权限，本机目录重新放宽时也绝不超过 `original_paths` 上限。
4. 缺少 `scope_policy` 且 `allowed_write_paths = []` 的旧版历史日志采用安全 fail-closed 阻塞，提示用户通过显式 `correct --scope` 确认授权。
5. 运行中重读配置文件仅更新写路径与禁止路径策略，**绝不**顺带启用新供应商、替换模型、放宽预算或增加测试命令；配置缺失、不可读或 JSON/Schema 损坏时立即 fail-closed 阻塞。

---

## 7. 需求快照与版本一致性规则（R19）

1. 初次启动与断点恢复在容量排队并成功获取主任务租约后，**必须**立即通过 `hydrateAuthoritativeRequirementAfterClaim` 从服务端重新拉取同一份一致的 `inspectRun` 与上下文知识快照。
2. 同时校验并记录 `goal.definition_version` 与 `change.definition_version`；受管理任务以 `change.task_acceptance` 及 `change.goal_criteria_indices` 为准，且比较文本内容而非仅比较条目数。
3. `STALE_VERSION` 自动重试仅允许跨越普通元数据版本（`change.version`）变更；若用户传入 `expected_requirement_version` 且目标定义版本变化，或父目标变更触发 `REPLAN_REQUIRED`，立即阻塞在 `waiting_input` 并保留审计记录。
4. 在每次规划、实现与代码审计模型调用前通过 `verifyRequirementFreshBeforeModel` 再次核对服务端最新版本；一旦发现定义漂移，立即失效旧规划/实现/测试/审计并重新规划，禁止用旧需求产物证明新版完成。

---

## 8. 取消与异常对账机制（R22）

统一活动执行器与离线控制器的取消状态机：

1. **接收与持久化意图**：写入 `state = 'cancelling'` 与 `pending_server_cancel`（包含稳定 `request_id`、`run_epoch`、`control_version`、`reason`、`writer_stop_confirmed`）。
2. **停止本地写者**：终止模型与测试进程组；若无法确认全部写者进程退出，设置 `writer_stop_confirmed = false` 并转入 `recovery_required`（绝不释放服务端租约，防止双写）。
3. **服务端确认前禁止终态**：确认写者退出后设 `writer_stop_confirmed = true` 并发起服务端取消；若网络中断或请求失败，保持本地 `state = 'cancelling'`、`server_cancel_confirmed = false` 与 `pending_server_cancel`，绝不吞掉异常误写 `cancelled`。
4. **幂等对账（`sync-cancel`）**：重新联网后按持久化的稳定 `request_id` 与服务端核对：
   - 服务端确认取消（或已是 `cancelled`）→ 置 `server_cancel_confirmed = true`、`state = 'cancelled'`、清空 `pending_server_cancel` 并确保租约释放。
   - 服务端已 `completed` → 尊重已完成事实并同步本地状态。
   - 服务端 `run_epoch` 已由新执行器推进 → 拒绝用旧取消覆盖新运行，清理失效待取消项。

---

## 9. 修复预算与模型调用计数规则（R23）

1. **已批中断修复 vs 未批新失败**：
   - 仅当测试失败或审计退回时检查 `journal.budget_usage.repairs < config.budgets.max_repairs` 通过，才立即递增 `budget_usage.repairs` 并持久化 `active_repair_round`（包含触发步骤 ID）。
   - `reconstructResumeState` 仅在存在尚未完成对应 `repairing` 步骤的 `active_repair_round`（或旧日志 `repairing` 中断且 `repairs >= 1`）时返回 `approvedInterruptedRepair = true`；其余测试/审计失败归类为 `unapprovedFailure`。
2. **不重复扣费、不越权派发**：
   - 已批准修复中途 `pause` 再 `resume` 复用该轮额度（`repairs` 不重复加 1），并完整携带 `lastFailedTestReport` / `lastChangesRequestedAudit` 上下文；若 `pause` 发生在修复模型刚完成瞬间，`active_repair_round` 立即清空避免二次派发。
   - 预算耗尽后反复 `resume` 始终阻塞于 `waiting_input` 且实际修复模型调用严格为 `0`。
   - 若用户在预算耗尽后手工修改工作树代码（指纹/HEAD 变更），`unapprovedFailure` 清空，恢复时自动提交手工修复并直接进入复测与审计（0 次修复模型调用）。
3. **其余预算复核**：`budget_usage.model_tasks`、`budget_usage.plan_revisions`、`budget_usage.elapsed_ms` 与 `budget_usage.repairs` 均在恢复时沿用持久化累计值，不会因重建、切换代次或重规划被清零。

---

## 10. 恢复请求幂等设计（R24）

1. 发送 `switchboard_report_run(operation='resume')` 前，先将完整 `pending_resume` 持久化到运行日志，包含：`request_id`、`expected_server_epoch`、`target_epoch`、`session_id`、`runtime_id`、`runtime_epoch`、`runtime_version`、`runtime_expires_at`、`control_version`、`requirement_version`、`task_definition_version`、`state`、`waiting_reason`、`prior_events`、`new_epoch_events`。
2. 重启重试时先核对服务端 `inspectRun`：
   - **响应丢失已提交**：若服务端 `run_epoch === target_epoch` 且 `executor_session_id === pending_resume.session_id`，直接复用该会话与权威状态接管运行，不重复推进代次。
   - **请求丢包未到达且原会话有效**：若原会话心跳仍存活（未过期/未关闭），使用**完全相同的 `request_id`、`session_id` 与载荷**幂等重发，并保持服务端 `IDEMPOTENCY_CONFLICT` 校验不放宽。
   - **原会话已失效/关闭**：不盲目复用失效凭据，关闭旧会话引用、打开新会话，在事件流记录 `run.resume_session_replaced`（带 `supersedes_request_id`），并以新 `request_id` 在**同一 `target_epoch`**（由服务端严格校验 `expected_server_epoch + 1`）上提交，确保迟到的旧会话请求被服务端 `RUNTIME_CLOSED` / `RUN_STALE_EPOCH` 拦截且绝不跳代。

---

## 11. 独立审查报告全部静态风险处理结论（Standards #1–#11、2 项可维护性建议、Spec #1–#4）

| 审查条目 | 核实结论 | 处理方式与验证依据 |
| --- | --- | --- |
| **Standards #1 / Spec #1 / Section 6.1**（并行子任务真实归属） | **成立，已修复** | 新增迁移 `015`（`changes.parent_run_id`、`workflow_run_subtasks.worker_session_id`）；子任务仅能由 `switchboard_start_work(workflow_run_id, subtask_id)` 原子建立归属；`report_run(update)` 禁止自造或替换绑定、强检 `subChange.status === 'verifying'` 与 0 活动租约；`complete` 强检所有未放弃绑定子任务均已 `integrated` 且包含在 `completed_subtasks`。已在 `orchestration-stability-r4-e2e.ts` Section 6.1 负向领域测试验证（劫持独立同目标任务、替换 `change_id`、跳状态、持租约绑定、遗漏未集成子任务全部被拒，独立任务完全未受影响）。 |
| **Standards #2 / Spec #2 / Section 6.2**（恢复请求自报 `finalizing` 提前释放旧租约） | **成立，已修复** | [src/domain/orchestration.ts](../../src/domain/orchestration.ts) 移除 `|| rawInput.state === 'finalizing'`，仅当服务端权威 `existing.state === 'finalizing'` 时才允许交接旧租约，且同时将旧 `session_runtimes.state` 围栏为 `stopped`；执行器在进入终结提交前先向服务端同步 `state = 'finalizing'`。已在 Section 6.2 领域测试验证：客户端在服务端 `code_review` 时自报 `resume(state='finalizing')` 无法释放旧执行器活租约，抢占返回 `ALREADY_CLAIMED`；服务端权威 `finalizing` 时正常围栏交接。 |
| **Standards #3 / Spec #3**（空交集再次恢复扩大） | **成立，已修复** | 见 R20 与场景 K（3 次连续恢复全阻断 + 单测 + 独立复现 `scope` PASS）。 |
| **Standards #4 / Spec #4**（排队期间仅刷新版本） | **成立，已修复** | 见 R19 与场景 J（多轮编辑后 4 个模型均获新版 + 独立复现 `queue` PASS）。 |
| **Standards #5 / Section 6.3**（已完成运行补传记忆） | **成立，已修复（第五轮补齐真实 `completed` 终态独立补传入口）** | 新增服务端 `switchboard_report_run(operation='attach_memory_session')`，仅允许原运行发起人在 `existing.state === 'completed'` 时将新会话严格绑定到**这单个已完成 `change_id`** 的 `change_sessions`，绝不扩大其他任务访问权；并在第五轮补齐 `sync-memory` CLI 入口与 `resume` 对已 `completed` 且含未同步记忆运行的幂等补传（同时校验 ACP 与 Codex 均为 0 次模型调用，且尝试向其他无关任务写 Findings 返回 `FORBIDDEN`）。 |
| **Standards #6 / Section 6.4**（跨代步骤 UUID 冲突与错误被吞） | **成立，已修复** | `switchboard_report_run.step` 新增可选 `run_epoch` 字段；服务端按 `stepEpoch = s.run_epoch ?? rawInput.run_epoch` 精确查找更新，且对 `stepEpoch < rawInput.run_epoch` 仅允许将 `running` 对账为 `interrupted`；`engine.ts` 不再静默吞掉非瞬态同步失败。已在 Section 6.4 验证旧代 `running` 步骤保留原 `run_epoch=3` 并准确对账为 `interrupted`。 |
| **Standards #7**（恢复越过修复预算） | **成立，已修复** | 见 R23 与场景 N/O（单测 + 独立复现 `budget` PASS）。 |
| **Standards #8 / Section 6.5**（并行恢复异常未统一回收） | **成立，已修复** | [src/orchestration/parallel-runner.ts](../../src/orchestration/parallel-runner.ts) 将整个 `launchSubtask`（含已存在工作树恢复、范围校验、子任务绑定同步、集成与恢复路径）纳入统一 `try/catch`，外层波次循环通过 `try/finally` 统一中断并回收所有在途子任务与租约。已在场景 Q 验证中波收窄权限后 0 残留租约，并在第五轮补充验证活动写入子进程 PID 实际退出与服务端状态对齐 `waiting_input`。 |
| **Standards #9 / Section 6.4**（超 100 条旧代事件与 `pending_completion` 重放） | **成立，已修复** | `server-reporter.ts` 的 `syncRunUpdate` 与 `completeRunAtomically` 循环分批（每批最多 100 条）冲刷全部未同步旧代事件后再提交完成/重放。已在场景 P 注入 135 条 epoch-1 事件验证全部 135 条精确落库 `workflow_events`。 |
| **Standards #10 / Section 6.6**（测试竞态固定等待与异常子进程清理） | **成立，已修复（第五轮彻底移除 R3 剩余固定等待并改为进程组退出等待）** | [scripts/orchestration-stability-r3-e2e.ts](../../scripts/orchestration-stability-r3-e2e.ts) 与 [scripts/orchestration-stability-r4-e2e.ts](../../scripts/orchestration-stability-r4-e2e.ts) 在第五轮中统一采用独立进程组（`detached: true` + `kill(-pid)` + `await` 退出）回收，且 R3 场景 B/E 剩余的固定 `setTimeout` 已全部替换为有上限的状态轮询 `waitForCondition`。 |
| **Standards #11**（第三轮报告场景 E/H/I 覆盖措辞偏宽） | **成立，已修正** | 已在 [orchestration-stability-round3.md](orchestration-stability-round3.md) 精确收紧场景 E/H/I 的实际验证边界说明，并在本轮场景 M/P/Q 中补齐了独立覆盖。 |
| **可维护性建议 #1 & #2（Section 6.6）** | **已采纳整理** | 在 `engine.ts` 抽离统一的 `handleCapacityWaitAbort`；在 `src/domain/orchestration.ts` 复用统一的会话归属核验；在 `server-reporter.ts` 抽离复用 `RegisterAndClaimParams`、`ClaimAfterResumeParams`、`ResumeRunEpochParams`、`BindSubtaskParams`、`CancelRunParams`、`OpenSubtaskLeaseParams`、`PriorEventItem`、`CurrentEventItem` 参数类型。 |

---

## 12. 数据库迁移与兼容性说明

- **新增迁移**：[migrations/015_orchestration_subtask_provenance.sql](../../migrations/015_orchestration_subtask_provenance.sql)（未修改任何历史迁移 `001`–`014`）：
  - `ALTER TABLE changes ADD COLUMN IF NOT EXISTS parent_run_id UUID REFERENCES workflow_runs(id) ON DELETE SET NULL;`
  - `CREATE INDEX IF NOT EXISTS changes_parent_run_idx ON changes (project_id, parent_run_id) WHERE parent_run_id IS NOT NULL;`
  - `ALTER TABLE workflow_run_subtasks ADD COLUMN IF NOT EXISTS worker_session_id UUID REFERENCES sessions(id) ON DELETE SET NULL;`
  - 增量安全回填：对存量 `014` 数据库中已有 `workflow_run_subtasks` 绑定记录自动回填 `changes.parent_run_id`，不影响已完成、暂停或等待恢复的历史运行与普通独立任务。
- **迁移验证（隔离 PostgreSQL）**：
  1. 空库全量安装 `001→015`：通过。
  2. 存量 `014` 库（含已有绑定子任务）增量升级至 `015` 及 `parent_run_id` 自动回填：通过。
  3. 重复执行 `migrate()` 幂等校验：通过。
  4. 多 Schema 隔离环境：通过。
- **旧版 Journal 兼容性**：
  - 所有新增 journal 字段（`config_path`、`scope_policy`、`active_repair_round`、`server_cancel_confirmed`、`authorized_write_paths` 等）均有向后兼容默认值。
  - 无 `scope_policy` 且 `allowed_write_paths` 非空的旧日志自动沿用其原数组上限；无 `scope_policy` 且 `allowed_write_paths = []` 的歧义旧日志采取安全 fail-closed 阻塞（已单测与场景 K 实测）。

---

## 13. 新增与更新自动化测试清单

1. [tests/orchestration-config.test.ts](../../tests/orchestration-config.test.ts)（6 项 → **9 项**）：
   - 新增 R20 单测：区分未指定权限、显式空交集、原始上限保持与旧版空日志 fail-closed。
   - 新增 R21 单测：动态重读最新工作区写权限配置（合法路径、损坏 JSON、缺失文件、非法路径 fail-closed）。
   - 新增 R23 单测：`reconstructResumeState` 区分未批准失败、手工修复指纹变更与已批准中断修复，并保留 `lastFailedTestReport`。
2. [scripts/orchestration-stability-r4-e2e.ts](../../scripts/orchestration-stability-r4-e2e.ts)（已通过 `npm run test:orchestration-stability-r4` 接入 `npm run verify`）：
   - Migration `015` 四维度验证。
   - Section 6.1、6.2、6.4 服务端负向与正向领域不变量测试。
   - 组合场景 **J–Q**（完整覆盖 R19–R24、Section 6.3 记忆补传隔离、Section 6.4 135 条跨代事件分批、Section 6.5 并行异常清理）。
3. [scripts/orchestration-stability-r3-e2e.ts](../../scripts/orchestration-stability-r3-e2e.ts)：补充 `finally` 统一回收残留 CLI 子进程。
4. [tests/contracts.test.ts](../../tests/contracts.test.ts)、[tests/conversation-entry.test.ts](../../tests/conversation-entry.test.ts)、[tests/knowledge-ranking.test.ts](../../tests/knowledge-ranking.test.ts)、[tests/related-b1.test.ts](../../tests/related-b1.test.ts)：补充 `parent_run_id: null` 类型固件对齐。

---

## 14. 组合场景 J–Q 验证结果

| 场景 | 对应问题 | 验证流程摘要 | 验证结果 |
| --- | --- | --- | --- |
| **J** | R19 | 2/2 槽位占满 → 新任务排队 → 连续修改验收两次（同条目改文本 + 新增条目 + 改标题，def 1→3）→ 释放名额 → 规划/方案审查/实现/审计全部收到最新验收并以 def=3 完成；另验证固定 `expected_requirement_version` 被 `STALE_VERSION` 阻断 | **PASS**（4 个模型提示词均含新版验收且不含旧版，DB `completed` 且 `definition_version=3`） |
| **K** | R20 | 仅允许 `src` → 实现中暂停 → 本机配置改为 `docs` → 连续 3 次直接 `resume` 全阻断且 `docs/example.md` 零写入 → 本机放宽回 `['src','docs']` 仍守住原上限 `['src']` → 显式 `correct --scope docs` 合法完成；另验证旧版空日志 fail-closed | **PASS**（3 次恢复均停在 `waiting_input` 且 `effective_empty=true`，无未授权扩权） |
| **L** | R21 | 使用自定义 `--config .switchboard/custom-orch-config.json` → 编码与测试通过 → GPT 审计进行中收窄允许目录至 `docs` → 审计返回通过后最终交付被阻断并保留用户文件、记录 `policy.scope_changed` → 破坏配置 JSON 恢复 fail-closed → 恢复有效配置后不重复传 `--config` 自动沿用 `journal.config_path` 完成 | **PASS** |
| **M** | R22 | 编码进行中断网 → 发出取消 → 本地写者停止并停留在 `cancelling`（`server_cancel_confirmed=false`，保留 `pending_server_cancel`）→ 恢复网络 → 连续 2 次幂等 `sync-cancel` 均返回 `synced=true, state='cancelled'` → DB `cancelled` 且 0 残留租约 → 同一任务立即重启并完成 | **PASS** |
| **N** | R23 | `max_repairs=0` → 测试失败进 `waiting_input` → 连续 3 次 `resume` 实际修复模型调用严格为 `0` → 用户手工修复 `src/app.ts` → `resume` 自动提交手工修复并通过测试与审计完成（全程修复调用仍为 `0`） | **PASS** |
| **O** | R23 | `max_repairs=1` → 测试失败批准第 1 轮修复 → 修复中途 `pause` → `resume` 继续第 1 轮修复（提示词保留 `Failing Test Report`，`repairs` 保持 `1`）→ 修复后再次失败耗尽预算 → 再次 `resume` 0 次额外修复调用；另验证审计 `changes_requested` + `max_repairs=0` 阻断 | **PASS** |
| **P** | R24 + 6.3 + 6.4 | 注入 135 条 epoch-1 事件 → 代理丢弃第 1 次 `resume` → 第 2 次 `resume` 复用完全相同的 `request_id` 与 `session_id`（`run_epoch` 均指向 `2`）且 135 条旧代事件全数落库；随后验证已完成运行补传 Finding（校验 ACP 与 Codex 均 0 次模型调用且隔离其他任务返回 `FORBIDDEN`）及自然时钟推进 +130s 会话过期替换（记录 `run.resume_session_replaced`、仍落于 epoch 2） | **PASS** |
| **Q** | R21 并行 + 6.5 | `parallel_split` 启动 → 子任务 `server` 完成进入 `verifying` 时，子任务 `view` 正在编码 → 中途将本机允许目录从 `src` 收窄为 `docs` → 实时停止活动写者（核实写者 PID 已退出）、阻断非法集成与完成（本地与服务端均为 `waiting_input`）、保留 `server` 已提交工作、项目活跃租约数为 `0` | **PASS** |

---

## 15. `npm run verify` 全量验证结果

- **命令**：`npm run verify`（全量 **31 步**，已包含新增 `test:orchestration-stability-r4`）
- **结果**：**全部 31 步通过，退出码 `0`，总耗时 `5m12s`**。
- **涵盖范围**：
  - 静态与构建：`typecheck`、`lint`、`test`（19 文件 / 84 项单测）、`build`
  - 核心后端与多用户安全：`test:integration`、`test:isolation`、`test:accounts`、`test:isolation-full`、`test:import-drill`、`test:security-load`
  - 多模型协同全套回归：`test:orchestration-db`、`test:orchestration-repair`（R01–R03 + F1–F8）、`test:orchestration-stability-r2`（R04–R09 + 迁移 013）、`test:orchestration-stability-r3`（R10–R18 + 迁移 014 + 场景 A–I）、`test:orchestration-stability-r4`（R19–R24 + 迁移 015 + Section 6.1–6.5 + 场景 J–Q）
  - 领域、桥接与可靠性：`test:management`、`test:knowledge`、`test:conversation`、`test:onboarding`、`test:bridge-faults`、`test:dedup`、`test:knowledge-ranking`、`test:truncation`、`test:perf`、`test:reliability`、`test:runtime-faults`
  - 5 项 Playwright 真实 Chromium E2E：`test:ui`、`test:accounts-ui`、`test:orchestration-ui`、`test:management-ui`、`test:canvas-scale`

---

## 16. 能力状态分层、已知限制与剩余风险

为避免夸大覆盖范围，明确区分当前状态：

- **已完成代码实现**：R19–R24、Section 6.1–6.6 服务端与本地编排加固、迁移 `015`、真实模型试运行准备文档。
- **已通过单元测试（84/84）**：配置校验、写权限来源与交集、动态配置重读 fail-closed、修复预算与恢复状态重建、适配器协议/沙箱边界、引擎串行/并行工作流等。
- **已通过真实 CLI、真实桥接、隔离 PostgreSQL、真实 Git Worktree 与模拟 ACP/Codex 验证**：R01–R24 全部历史与本轮回归、6 项独立复现脚本、组合场景 A–Q、迁移 `001→015` 增量升级、31 步 `npm run verify`。
- **已通过真实官方模型验证**：**无（按本轮边界严格未调用真实付费/个人订阅模型）**。
- **尚未验证**：
  1. 真实 `agy acp`（Neon / Hydrogen / Helium）在本机环境中的实际认证、模型名发现、只读权限回调与真实中断耗时。
  2. 真实 `codex app-server`（GPT）在真实代码仓上的结构化 JSON 遵循率、方案审查与代码盲审质量及中断耗时。
  3. 公司 GPT API（默认 `enabled: false`）在真实公司网关下的连通性。
- **已知限制与剩余风险**：
  1. **原始 Prompt 未落盘**：出于隐私与体积考虑，运行日志与服务端仅记录结构化输入版本号、模型属性与步骤输出摘要，不保存完整原始 Prompt 文本（试运行手册已明确说明核查手段）。
  2. **外部脱离进程组的子进程**：若用户配置的测试命令或外部工具主动调用 `setsid()` 脱离 POSIX 进程组，`-pgid` 信号无法触达逃逸孙进程；当前通过“未确认停止即进入 `recovery_required` 且不释放租约”兜底。
  3. **真实模型响应耗时与超时参数**：试运行初期需结合真实客户端耗时观察 `step_timeout_seconds`（建议 `180–240s`）与 5s 中断等待是否需要微调。

---

## 17. 是否具备小规模真实模型试运行条件

**结论：具备（有条件放行，建议先在独立试验仓库按分阶段方案试跑）。**

理由：
1. 本轮独立审查指出的全部 P0/P1/P2 问题（R19–R24）及服务端领域层核心风险（子任务真实归属、服务端权威 `finalizing` 租约保护、已完成运行记忆补传隔离、跨代步骤与 >100 条事件分批、并行异常清理）均已彻底修复并通过独立复现、3 次连续稳定性复跑与全量 31 步 `npm run verify`。
2. 预算门禁（`max_repairs` / `max_model_tasks`）、写权限边界（原始上限 + 运行期动态重读 + fail-closed）、断网取消对账与恢复幂等性已形成闭环，能够控制小规模试运行期间的额度与写入风险。
3. **试运行前提**：请先人工审阅本轮 4 个本地提交，按 [真实模型试运行准备方案](orchestration-real-model-pilot.md) 在独立试验仓库与独立试验项目上严格从第一阶段（离线/在线只读发现）到第五阶段（双文件并行）逐步验证，**切勿直接在日常工作仓库或日常数据库上启用无人值守写入**。
