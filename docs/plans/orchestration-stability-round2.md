# Switchboard 多模型协同第二轮稳定性修复报告（Round 2）

- **审查基线**：`7d9186c`
- **后续第三轮稳定性修复报告（R10–R18 + 迁移 014 + 统一控制/恢复状态机）**：[orchestration-stability-round3.md](orchestration-stability-round3.md)
- **关联进度文档**：[orchestration-repair-progress.md](orchestration-repair-progress.md)、[personal-model-orchestration-progress.md](personal-model-orchestration-progress.md)
- **使用指南**：[orchestration-guide.md](../orchestration-guide.md)
- **当前验证边界说明**：
  - **已实现并通过真实 CLI / 桥接 / 隔离 PostgreSQL / 真实临时 Git 仓库 / 模拟 ACP & Codex 子进程全量自动化验证**：R04–R09 全部 6 个独立回归场景、第 5 节领域/证据/代次/恢复加固项、3 次连续并发与取消稳定性测试、空库与 `012 → 013` 增量迁移、以及全量 29 步 `npm run verify`（退出码 `0`，耗时 `3m6s`）。
  - **尚未完成真实官方模型验证**：按本轮安全边界约束未消耗真实 Antigravity / Codex / 公司 API 模型额度；真实官方客户端在线握手与真机试跑待用户单独授权后执行。

---

## 1. 基线与最终提交结构

本轮以 `7d9186c` 为基线，在本地 `main` 分支按修复主题拆分为 5 个原子提交（均未推送远端）：

1. `fix(orchestration): isolate child process groups and confirm process-tree stop on cancel`（R04）
2. `fix(orchestration): enforce worktree scope gates across resume, test, audit, and finalization`（R06）
3. `fix(domain): enforce explicit resume epoch elevation, cross-epoch step history, and atomic subtask completion`（Migration 013 + R07/R09/Section 5.1–5.2）
4. `fix(orchestration): preserve FIFO corrections, sync offline cancel, handle project capacity, and persist full completion payloads`（R05/R07/R08/R09/Section 5.3–5.5）
5. `test(orchestration): add Round 2 stability E2E suite for R04-R09 and Section 5 invariants` + `docs: document Round 2 stability fixes and update orchestration guides`

---

## 2. R04–R09 故障根因与修复前后对比

| 编号 | 根因分析 | 修复前（基线 `7d9186c` 实测失败） | 修复方案与涉及文件 | 修复后验证结果 |
| --- | --- | --- | --- | --- |
| **R04 取消后仍存在后台写入进程** | `workspace.ts` 使用 `execFileAsync` 未开启独立 POSIX 进程组；`AntigravityACPAdapter` 未设置 `detached` 且 `CodexClient.close()` 仅向直接子进程发信号，导致孙进程在取消后继续后台写入；`interruptAllActive()` 未等待测试进程树确认退出且未清理 5s 竞态定时器 | `observed runner state: cancelled grandchild wrote after cancellation: true`；`AssertionError: A descendant wrote after cancellation` | 新增 [process-tree.ts](../../src/orchestration/process-tree.ts)（POSIX `detached` 独立进程组、`SIGTERM → 轮询 → SIGKILL → 确认 ESRCH`、绝不误杀自身/宿主机进程）；接入 [workspace.ts](../../src/orchestration/workspace.ts)、[antigravity.ts](../../src/adapter/antigravity.ts)、[codex.ts](../../src/adapter/codex.ts)、[codex-orchestration.ts](../../src/adapter/codex-orchestration.ts)、[engine.ts](../../src/orchestration/engine.ts)；无法确认停止时转入 `recovery_required` | 独立复现脚本 `custom-cancel.ts` 通过（`grandchild wrote after cancellation: false`）；`orchestration-stability-r2-e2e.ts` 3 层进程树取消后 0 写入、0 残留 PID、0 审计调用；`test:orchestration-repair` 慢测试中止耗时降至 ~304ms |
| **R05 暂停后纠正再恢复，纠正被丢弃** | `engine.ts` 在 `resume` 时优先挑出 `action === 'resume'` 命令并递增 `control_version`，导致排在前面的离线 `correct` 命令被判 `Stale control_version` 拒绝；此外 `applyServerCorrection` 在仅修改 `objective` 时未调用 `switchboard_manage_work` 同步 `change.goal_definition_version` | `correct -> rejected ("Stale control_version 2 (current 3)")`；`new objective in prompt: false`；`AssertionError: Resumed work completed without applying the pending correction` | 移除 `resume` 插队逻辑，先通过显式 `resume` 推进代次再按严格 FIFO 顺序处理待执行控制队列；允许同批次离线命令按基线版本顺序消化；`applyServerCorrection` 在 `goal.definition_version` 变化时一律同步受管理任务定义版本；同步失败时阻断在 `waiting_input` 绝不静默继续旧目标。[engine.ts](../../src/orchestration/engine.ts)、[server-reporter.ts](../../src/orchestration/server-reporter.ts) | 独立复现脚本 `VARIANT=correct review-pause.ts` 通过（`correct -> applied`、`new objective in prompt: true`）；Round 2 套件覆盖连续 2 次纠正后恢复，服务端目标与任务定义版本均升至 `3` 且模型收到最终新目标 |
| **R06 恢复执行时遗漏越界文件检查** | `waiting_input` 期间人为提交越界文件 `outside.txt` 后，`resume` 跳过实现阶段直接进入测试与审计，Stage 4 计算了 `diffInfo.violations` 却未校验，Stage 5 仅在无提交分支检查越界；原 `inspectWorktreeChanges` 未解析 `-M -z` 重命名与悬空符号链接 | `after resume completed final sha includes unexpected file true remote completed`；`AssertionError: Out-of-scope candidate was accepted by the server` | 增强 [env.ts](../../src/adapter/env.ts)（拦截悬空符号链接逃逸）与 [workspace.ts](../../src/orchestration/workspace.ts)（`git diff --name-status -M -z` 覆盖已提交/已暂存/未暂存/未跟踪、增删改与重命名双路径，统一提供 `verifyCandidateWorktreeScope`）；在 [engine.ts](../../src/orchestration/engine.ts) 的恢复、实现后、测试前、审计前、交付前 5 处强制校验；越界时保留用户文件并停在 `waiting_input` | 独立复现脚本 `check-scope.ts` 通过（`after resume waiting_input`，服务端 `verifying`，保留 `outside.txt`）；Round 2 套件额外验证越界重命名与悬空符号链接均被拦截 |
| **R07 暂停后取消导致服务端状态不同步** | 无活动执行器时，`applyLocalRunControl(cancel)` 仅修改本地 JSON 未同步服务端，导致服务端仍为 `paused`，重启同任务报 `RUN_ALREADY_ACTIVE` | `cancel-result cancelled remote [{ state: 'paused' }] restart 1 RUN_ALREADY_ACTIVE`；`AssertionError: The server still holds a paused workflow` | 新增 [control-sync.ts](../../src/orchestration/control-sync.ts)（`syncOfflineRunCancellation` + `reconcilePendingCancelsForChange`）；未确认前准确标为 `cancelling` 并持久化稳定 `pending_server_cancel.request_id`；`CLI cancel` / 桥接直接等待确认，同步控制器拉起 `sync-cancel` 且新 `exec` 启动前等待并核对同任务的待同步取消；服务端取消事务同步释放残留租约；服务端已 `completed` 时拒绝覆盖并反向对账。[controller.ts](../../src/orchestration/controller.ts)、[orchestrate.ts](../../src/cli/orchestrate.ts)、[bridge.ts](../../src/client/bridge.ts)、[orchestration.ts](../../src/domain/orchestration.ts) | 独立复现脚本 `VARIANT=cancel review-pause.ts` 通过（`remote [{ state: 'cancelled' }]`、`restart 0`）；Round 2 套件额外验证迟到离线取消不会覆盖已完成运行 |
| **R08 并行执行名额不足时直接失败** | 引擎捕获错误码写成 `CAPACITY_REACHED` 而服务端实际返回 `PROJECT_CAPACITY`；直接用 `Promise.all` 在首个失败时中断并遗留活动工作与未管理租约；子任务缺少独立心跳续租 | `CLI 1 PROJECT_CAPACITY: Project currently permits two primary tasks`；运行标记 `failed`，父任务卡在 `implementing` | 新增 [parallel-runner.ts](../../src/orchestration/parallel-runner.ts) 受控并发池调度器；服务端 `inspect` 返回实时 `project_capacity`；`SubtaskCapacityError` + `isCapacityError` 统一识别 `PROJECT_CAPACITY`/`CAPACITY_REACHED`，保留已提议 `change_id` 不重复建单，1 余量自动降级串行、0 余量带退避等待（支持中途取消/暂停/预算控制）；所有活动子任务注册到 `activeSubtaskLeases` 享受独立心跳与续租；异常/取消时先中断并 `Promise.allSettled` 全部活动写者再清理。[parallel-runner.ts](../../src/orchestration/parallel-runner.ts)、[server-reporter.ts](../../src/orchestration/server-reporter.ts)、[engine.ts](../../src/orchestration/engine.ts) | 独立复现脚本 `check-capacity.ts` 通过（`CLI 0`，2 子任务 + 父任务全部 `completed`，外部阻塞者租约保持 `1`）；Round 2 套件覆盖 2 余量、1 余量与 0→1 释放余量场景 |
| **R09 并行子任务成功后被标记为 `abandoned`** | 并行子任务完成后在 `finally` 中直接调用 `releaseAndCloseSubtask(subLease, 'abandoned')`，未通过领域层完成规则写入验收证据 | `db: [{ status: 'abandoned', title: 'server: handle request' }, { status: 'abandoned', title: 'view: render widget' }, { status: 'completed', title: 'Implement two independent modules' }]` | 子任务实现并提交后通过 `reportSubtaskVerifying` 推进至 `verifying` 并释放租约；集成测试与独立审计通过后，在 `switchboard_report_run(complete)` 同一数据库事务内携带 `completed_subtasks`，对每个已集成子任务调用共享领域校验 `validateChangeCompletion` 写入绑定 `integrated_sha` 与 `subtask_sha` 的真实逐项验收证据并原子标为 `completed`。[completion.ts](../../src/domain/completion.ts)、[orchestration.ts](../../src/domain/orchestration.ts)、[parallel-runner.ts](../../src/orchestration/parallel-runner.ts)、[engine.ts](../../src/orchestration/engine.ts) | 独立复现脚本 `test-extra-parallel.ts` 通过（两个子任务均 `completed` 且 `open leases: 0`）；Round 2 套件验证每个子任务数据库均存在真实 `verification.result === 'passed'` |

---

## 3. 独立审查报告第 5 节（Standards & Spec）逐项处理结论

| 审查主题 | 核查结论 | 实施措施与验证依据 |
| --- | --- | --- |
| **5.1 运行代次隔离** | **成立并已修复**（原 `update` 允许任意传入更大 `run_epoch` 且未强制校验活跃更新的 `control_version`/`session_id`） | 新增显式 `operation: 'resume'`，仅允许 `resume` 将 `run_epoch` 精确推进 `+1` 并绑定新 `executor_session_id`；普通 `update`/`complete` 严格要求 `run_epoch === existing.run_epoch`（不匹配报 `RUN_STALE_EPOCH`）、必填 `control_version`、校验 `session_id === existing.executor_session_id`（旧会话报 `STALE_SESSION`）及受管理任务主租约。已在 `orchestration-stability-r2-e2e.ts` Section 5 实测验证 |
| **5.2 完成证据一致性** | **成立并已修复**（原 `workflow_steps` 唯一键不含 `run_epoch` 会覆盖旧代次；`complete` 过滤 `status='completed'` 会忽略更新的失败步骤；`plan_review` 未校验 `verdict === 'approve'`；未校验 `task_definition_version`） | 新增迁移 `013_orchestration_step_history_and_versions.sql`，唯一约束改为 `(run_id, run_epoch, phase, attempt, subtask_id)` 并新增 `task_definition_version`；`complete` 按时间序取每必填阶段的**最新**步骤，强制校验 `status='completed'`、双版本一致（目标与任务定义版本）、`plan_review.verdict === 'approve'`（否则 `PLAN_REVIEW_REQUIRED`）、`testing.overall_passed && missing_criteria_indices.length === 0` 及精确 40 位 `candidate_sha === reviewed_sha`。核实同长度验收文案变更已递增 `goal.definition_version` |
| **5.3 完整完成请求持久化** | **成立并已修复**（原 `pending_completion` 仅存 3 个摘要字段，无法在未到达服务端崩溃后零重复调用重放） | 在 [journal.ts](../../src/orchestration/journal.ts) 持久化完整 `pending_completion`（含稳定 `request_id`、完整 `test_report`、`delivery`、`completed_subtasks`、版本号与 `candidate_sha`）；`resume` 先核对服务端状态及工作树/版本/范围，未提交时直接以原 `request_id` 重放 `completeRunAtomically`，0 次重复模型调用。已通过 TCP 代理丢弃 `complete` 请求的真实 E2E 验证 |
| **5.4 断点恢复可靠性** | **成立并已修复**（原恢复循环遇到任一子任务 `implementing` 即跳过全部并行实现，且未保留集成工作树） | 抽取 [state-reconstruct.ts](../../src/orchestration/state-reconstruct.ts)，并行模式仅当全部计划子任务均 `integrated`/`completed` 才标记实现完成；恢复时复用已有 `worktree_path` 与 `parallel_subtasks`，已完成 `verifying`/`integrated` 的子任务绝不重复调用模型；保留已消耗预算、尝试号与控制记录 |
| **5.5 工程质量与职责拆分** | **成立并已整理** | 从 `engine.ts` 抽离 4 个职责清晰的小模块：[process-tree.ts](../../src/orchestration/process-tree.ts)、[control-sync.ts](../../src/orchestration/control-sync.ts)、[state-reconstruct.ts](../../src/orchestration/state-reconstruct.ts)、[parallel-runner.ts](../../src/orchestration/parallel-runner.ts)，清理未使用导入与冗余分支，保留全部对外接口兼容 |

---

## 4. 数据库迁移与兼容性说明

- 新增迁移文件：[migrations/013_orchestration_step_history_and_versions.sql](../../migrations/013_orchestration_step_history_and_versions.sql)（同步更新 [schema.ts](../../src/db/schema.ts)）：
  - `workflow_runs` 与 `workflow_steps` 新增 `task_definition_version INT NOT NULL DEFAULT 1`；
  - 删除旧唯一约束 `workflow_steps_unique_attempt`，新增按当前 schema 作用域幂等创建的 `workflow_steps_unique_epoch_attempt UNIQUE (run_id, run_epoch, phase, attempt, subtask_id)`（修复了多 Schema 环境下 `pg_constraint` 全局查找漏建约束的隐患）。
- **兼容性验证**：
  - 空库从 `001 → 013` 全量迁移：通过。
  - `011 → 012 → 013` 增量升级（`test:orchestration-repair`）：通过。
  - `012 → 013` 增量升级（`test:orchestration-stability-r2`）：通过。
  - 历史迁移 `001..012` 未做任何修改。

---

## 5. 新增自动化测试与全量验证结果

### 新增/更新测试清单

- [scripts/orchestration-stability-r2-e2e.ts](../../scripts/orchestration-stability-r2-e2e.ts)（已通过 `npm run test:orchestration-stability-r2` 纳入 `npm run verify`）：覆盖 R04（3 层进程树取消）、R05（暂停→连续 2 次纠正→恢复）、R06（恢复越界检查 + 重命名 + 悬空符号链接）、R07（暂停退出后取消同步 + 立即重启 + 迟到取消保护）、R08/R09（2 余量/1 余量/0→1 释放余量 + 子任务真实证据 `completed`）、Section 5（禁止普通更新升代次、`STALE_SESSION`、`PLAN_REVIEW_REQUIRED`、更新失败测试失效旧通过、跨代步骤历史并存、同长度验收改词升版本、TCP 代理丢弃 `complete` 后的完整 `pending_completion` 零模型调用重放、`012 → 013` 增量迁移）。
- [tests/helpers/mock-acp-server.mjs](../../tests/helpers/mock-acp-server.mjs)：新增 `MOCK_ACP_PARALLEL_MODE=1` 确定性双子任务并行夹具。

### 验证命令与退出码

| 命令 | 退出码 | 结果摘要 |
| --- | --- | --- |
| 6 项独立复现脚本（隔离 `/tmp` 副本运行 `custom-cancel`、`review-pause correct/cancel`、`check-scope`、`check-capacity`、`test-extra-parallel`） | `0` | **6/6 全部通过**（基线 `7d9186c` 为 0/6 全部失败） |
| `for i in 1 2 3; do npm run test:orchestration-stability-r2; done` | `0` | **连续 3/3 次全部通过**（耗时 `1m35s`，无偶发竞态） |
| `npm run typecheck` | `0` | 0 类型错误 |
| `npm run lint` | `0` | 0 警告/错误 |
| `npm test` | `0` | 19 个单测文件 / 81 项单元测试全通过 |
| `npm run test:orchestration-repair` | `0` | Round 1 全部 12 项回归保持通过（含 `011 → 012 → 013`） |
| `npm run verify` | `0` | **全量 29 步全部通过**（耗时 `3m6s`，含全部后端、账号隔离、安全压测、可靠性、运行时故障、全部 Chromium E2E、Round 1 与 Round 2 协同回归） |

---

## 6. 尚未验证能力与残留风险

1. **尚未执行真实官方模型验证**：
   - 真实 `agy acp`（Gemini Neon / Hydrogen / Helium）与真实 `codex app-server`（GPT）的在线握手、模型发现、只读工具拦截、长工具调用下的真实进程组中断响应耗时，以及真实多模型并行试跑。
   - 公司 GPT API（保持默认 `enabled: false`）在真实网关下的连通性。
2. **残留关注点**：
   - 若外部工具在测试或 Agent 内部刻意调用 `setsid()` 主动脱离进程组，POSIX 进程组信号（`-pgid`）无法覆盖逃逸会话；Linux 下进一步彻底隔离需要 cgroup v2，目前按“确认进程组清空 + 无法确认进 `recovery_required`”提供最高用户态保障。
   - 并行 0 余量等待超时默认 120s（可通过 `SWITCHBOARD_ORCH_CAPACITY_WAIT_MS` 调整），超时后会安全暂停于 `waiting_input` 而不标 `failed`。

---

## 7. 后续真实模型试运行建议

1. 审阅本轮 5 个本地原子提交（可先再次由独立审查 Agent 抽检），确认无误后再授权推送远端与对目标数据库执行 `npm run db:migrate`（应用迁移 `013`）。
2. 在同一操作系统环境就绪官方 `agy` 与 `codex` CLI 并完成官方登录，使用独立临时测试仓库运行 `npm run orch -- doctor --online --cwd <隔离仓库>` 校验真实模型名与能力。
3. 获授权后执行首轮真实串行试跑（Neon 规划 → GPT 审方案 → Hydrogen/Helium 实现 → 本地批准测试 → GPT 盲审），并在隔离仓库演练一次真实 `pause → correct → resume` 与一次真实 `cancel`。
