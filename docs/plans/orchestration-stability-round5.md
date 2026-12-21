# Switchboard 多模型协同第五轮独立复验修复报告（R25–R30 + 迁移 016 + Standards #1–#5）

## 1. 复验基线与本轮提交

- **独立复验基线**：`935c35d`（详见独立复验报告 `Switchboard-935c35d-review.md` 与复现包 `Switchboard-935c35d-repro.zip`）。
- **本轮本地原子提交（均在 `main`）**：
  1. `117f413` — `fix(domain): add same-project composite FKs in migration 016 and mark abandoned subtask changes`
  2. `ed3703c` — `fix(orchestration): harden completion retries, parallel replan/repair, cancel stop, epoch seq, and memory sync`
  3. `2ae397f` — `test(orchestration): add Round 5 stability suite for R25-R30 and harden R3/R4 test cleanup`
  4. 本提交 — `docs: add Round 5 stability report and document sync-memory and R25-R30 fixes`

---

## 2. R25–R30 与 `audit-scope` 状态同步问题修复清单

| 编号 | 级别 | 基线 `935c35d` 实测故障 | 根因与修复 | 关键代码位置 |
| --- | --- | --- | --- | --- |
| **R25** | **P0** | 完成请求 #1 发送前断连并收窄目录至 `docs`，重试 #2 仍将修改 `src/app.ts` 的候选交付为 `completed` | 原权限校验在重试循环外部仅执行一次。修复后将 `refreshEffectiveScope` + `verifyCandidateWorktreeScope` 移入完成重试循环，**每次发送前**均复核最新目录权限与候选差异（若服务端已确认 `completed` 则仅对账不重发）；越界时清空 `pending_completion` 并进入 `waiting_input` | [engine.ts](../../src/orchestration/engine.ts) |
| **R26** | **P0** | 并行任务暂停后通过 `switchboard_manage_work` 更新父任务验收至第 2 版，恢复后沿用旧第 1 版子任务直接完成 | `claimed.definitionChanged` 与 `verifyRequirementFreshBeforeModel` 虽置 `resumeForcedReplan=true`，但未放弃并清空 `journal.parallel_subtasks`。修复后抽离 `abandonStaleParallelSubtasks` 统一在 `correct`、恢复定义变化、模型前漂移检测时放弃旧子任务绑定并清空列表；服务端在 `subtask_binding.status='abandoned'` 时同步将旧子任务 `changes.status` 置为 `abandoned`；Stage 5 完成前额外校验子任务 `goal_definition_version` | [engine.ts](../../src/orchestration/engine.ts)、[orchestration.ts](../../src/domain/orchestration.ts) |
| **R27** | **P0** | 断网取消后处于 `recovery_required` 且 `writer_stop_confirmed=false`，重复调用 `cancel` 覆盖为 `writer_stop_confirmed=true` 并取消服务端任务 | `controller.ts` 仅凭 `!isPidAlive(owner_pid)` 就覆盖已有 `pending_server_cancel` 并置 `writer_stop_confirmed=true`。修复后对 `writer_stop_confirmed===false` 的运行严格拒绝重复取消，保留 `recovery_required`、`writer_stop_confirmed=false` 与原 `request_id`；对已确认停机的重复离线取消亦保留原稳定 `request_id`；CLI 遇到 `recovery_required` 不再调用 `sync-cancel` | [controller.ts](../../src/orchestration/controller.ts)、[orchestrate.ts](../../src/cli/orchestrate.ts)、[control-sync.ts](../../src/orchestration/control-sync.ts) |
| **R28** | **P1** | 恢复请求在服务端提交成功（epoch 2, seq 1）后响应及紧接着的查询一并丢包，重启恢复报 `EVENT_SEQ_GAP: Out-of-order event seq 10; expected 2` | 接管已提交恢复路径使用 `Math.max(journal.last_event_seq, maxNewSeq)` 误将第 1 代末序号 `9` 带入第 2 代。修复后接管 `remoteEpoch` 时严格仅基于当前代次（`run_epoch === remoteEpoch`）事件计算 `last_event_seq` | [engine.ts](../../src/orchestration/engine.ts) |
| **R29** | **P1** | 并行子任务全部集成后测试失败、批准第 1 轮返修并在返修中暂停，恢复时跳过 `repairing` 直接重测并报预算耗尽 | `state-reconstruct.ts` 对 `parallel_split` 返回 `hasImplementedCurrentVersion = hasParallelImpl` 时漏掉 `&& !approvedInterruptedRepair`，且未将 `parallel_split` 的主工作树 `repairing` 步骤纳入重建。修复后串行与并行集成后返修统一遵循 `&& !approvedInterruptedRepair`，保留失败上下文且不重复扣预算 | [state-reconstruct.ts](../../src/orchestration/state-reconstruct.ts) |
| **R30** | **P1** | 发布 Finding 请求丢包但完成请求成功，日志停留在 `completed` 且残留未同步记忆，后续 `resume` 因终态被拒 | 新增独立幂等 CLI 子命令 `npm run orch -- sync-memory --cwd <repo> --run-id <uuid>`（`syncCompletedRunMemoryWrites`），并在 `engine.resume()` 中对 `completed` 且含未同步 `pending_memory_writes` 的运行执行零模型调用、不递增代次的幂等补传（保持 `completed` 终态，使用确定性 `requestId: item.id` 保证单次写入；全量同步后的 `resume` 仍按终态拒绝） | [control-sync.ts](../../src/orchestration/control-sync.ts)、[orchestrate.ts](../../src/cli/orchestrate.ts)、[engine.ts](../../src/orchestration/engine.ts) |
| **`audit-scope` 状态同步竞态** | **补充根因修复** | 复验表中 `audit-scope` 偶发本机 `waiting_input` 而服务端仍停在 `code_review` | `engine.ts` 的 `try { ... } finally { await closeSession(); }` 内存在 54 处未 `await` 的 `return pauseForUser(...)` / `return handleCapacityWaitAbort(...)`，导致 `finally` 在 `pauseForUser` 调用 `safeSync` 期间提前关闭 MCP HTTP 连接（`McpError -32000: Connection closed`）。全部修正为 `return await ...` 后，`audit-scope` 连续 5/5 次本机与服务端均严格同步为 `waiting_input` | [engine.ts](../../src/orchestration/engine.ts) |

---

## 3. Standards #1–#5 与维护建议处理结论

| 条目 | 处理方式与验证依据 |
| --- | --- |
| **Standards #1**（忽略 `safeSync` 非瞬态错误） | 移除 `engine.ts` 中 `finalizing` 状态同步与恢复后超 100 条旧代事件补传的 `.catch(() => {})`（`safeSync` 内部已区分瞬态断网与服务端显式拒绝）；`finalizing` 被服务端拒绝时清空 `pending_completion` 并转入 `recovery_required` / `waiting_input`（已在 `test:orchestration-stability-r5` 注入 `RUN_STALE_EPOCH` 验证未继续发 `complete`）。 |
| **Standards #2**（迁移 015 同项目复合外键） | 新增增量迁移 [016_orchestration_subtask_composite_fks.sql](../../migrations/016_orchestration_subtask_composite_fks.sql)（不修改已推送的 `015`），将 `changes.parent_run_id` 与 `workflow_run_subtasks.worker_session_id` 升级为同项目复合外键 `FOREIGN KEY (project_id, parent_run_id) REFERENCES workflow_runs(project_id, id) ON DELETE SET NULL (parent_run_id)` 与 `FOREIGN KEY (project_id, worker_session_id) REFERENCES sessions(project_id, id) ON DELETE SET NULL (worker_session_id)`，同步 [schema.ts](../../src/db/schema.ts)；已在 `test:orchestration-stability-r5` 实测数据库层拒绝跨项目写入。 |
| **Standards #3**（测试异常退出等待与进程组回收） | [orchestration-stability-r3-e2e.ts](../../scripts/orchestration-stability-r3-e2e.ts)、[orchestration-stability-r4-e2e.ts](../../scripts/orchestration-stability-r4-e2e.ts) 与 [orchestration-stability-r5-e2e.ts](../../scripts/orchestration-stability-r5-e2e.ts) 统一以 `detached: true` 启动 CLI 子进程，在 `finally` 中向 `-pid` 进程组发送 `SIGKILL` 并 `await` 子进程退出。 |
| **Standards #4**（移除 R3 剩余固定等待） | 将 [orchestration-stability-r3-e2e.ts](../../scripts/orchestration-stability-r3-e2e.ts) 场景 B/E 的固定 `setTimeout` 全部替换为基于状态/事件（`verifying`、`run.waiting_capacity`、控制队列长度）的有上限 `waitForCondition` 轮询，并收紧第四轮报告描述。 |
| **Standards #5**（补齐 R4 断言证据） | 在 [orchestration-stability-r4-e2e.ts](../../scripts/orchestration-stability-r4-e2e.ts) 补齐：场景 P 补传记忆同时检查 ACP 与 Codex 均 0 次调用；过期会话替换改为将可控时钟自然推进 `+130s`（不再手工 `close`）；场景 Q 记录 `q-ready` 中真实模拟写者 PID 并断言 `!isPidAlive(writerPid)` 与服务端状态对齐 `waiting_input`。 |
| **维护建议 #1 & #2** | 在 `engine.ts` 抽离统一 `approveRepairRound` 保留真实触发步骤 ID；在 `server-reporter.ts` 的 `hydrateAuthoritativeRequirementAfterClaim` 中显式校验 `postClaim.change.version >= claimedChangeVersion`。 |

---

## 4. 真实验证结果（隔离 PostgreSQL + 真实 CLI + 模拟 ACP/Codex）

| 验证项 | 结果 | 摘要 |
| --- | --- | --- |
| 修改前基线 `935c35d` 复现（6 项新脚本） | **6/6 稳定复现失败** | `retry-scope`、`retry-parallel-plan`、`retry-cancel`、`retry-response`、`retry-parallel-repair`、`retry-memory` 全部在预期业务断言失败 |
| 修改后全部 12 项独立复现脚本（6 项 R25–R30 + 6 项 R19–R24） | **12/12 全部通过** | `TOTAL_FAILS=0` |
| `r4-check.ts audit-scope` 连续复跑 5 次 | **5/5 两端一致** | 每次均严格输出 `local waiting_input server waiting_input` |
| `npm run test:orchestration-stability-r5` 连续复跑 3 次 | **3/3 全部通过（`2m1s`）** | Migration `016`（含跨项目 FK 拒判）+ R25–R30 + `sync-memory` + Standards #1 零抖动通过 |
| `npm run verify`（全量 **32 步**） | **全部 32 步通过（退出码 `0`，`5m52s`）** | typecheck、lint、19 文件 84/84 单测、build、全部集成/隔离/安全/压测/R01–R30/可靠性/故障注入及 5 项 Chromium E2E 全部通过 |

> **边界说明**：本轮验证继续严格使用隔离数据库与模拟 ACP/Codex 子进程，**未调用任何真实付费/个人订阅模型**；小规模真实模型试运行请按 [orchestration-real-model-pilot.md](orchestration-real-model-pilot.md) 在独立试验仓库分阶段开展。
