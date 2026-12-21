# Switchboard 多模型协同故障修复进度报告

- **审计基线**：`4a5c5a0`
- **修复计划**：[orchestration-repair-plan.md](orchestration-repair-plan.md)
- **第二轮稳定性修复报告（R04–R09 + 迁移 013 + 领域/证据/恢复加固）**：[orchestration-stability-round2.md](orchestration-stability-round2.md)
- **第三轮稳定性修复报告（R10–R18 + 迁移 014 + 统一控制/恢复状态机 + 组合场景 A–I）**：[orchestration-stability-round3.md](orchestration-stability-round3.md)
- **第四轮稳定性修复报告（R19–R24 + 迁移 015 + 领域/权限/需求/取消/预算/幂等加固 + 组合场景 J–Q）**：[orchestration-stability-round4.md](orchestration-stability-round4.md)
- **第五轮独立复验修复（R25–R30 + 迁移 016 同项目复合外键 + `sync-memory` + `try/finally` 异步返回值修正 + Standards #1–#5）**：见 [orchestration-stability-round5.md](orchestration-stability-round5.md)
- **小规模真实模型试运行准备方案**：[orchestration-real-model-pilot.md](orchestration-real-model-pilot.md)
- **原进度报告**：[personal-model-orchestration-progress.md](personal-model-orchestration-progress.md)
- **当前总体状态**：**第一轮至第五轮稳定性修复（R01–R30 + 迁移 012–016 + 组合场景 A–Q 与 R25–R30 回归）均已完成并通过自动化验证**；详见 [orchestration-stability-round5.md](orchestration-stability-round5.md)。真实官方模型额度调用按边界约束仍未执行，已编制完整试运行准备方案待人工验收后启动。

---

## 一、三个已复现故障的基线复现与修复前后对比（R01–R03）

在实施任何业务修复前，先基于未修改的 `4a5c5a0` 基线编写了真实入口回归脚本 `scripts/orchestration-repair-e2e.ts`（走真实 `src/cli/orchestrate.ts`、`src/client/bridge.ts`、真实 Hono MCP 服务、隔离 PostgreSQL Schema、可控时钟、真实临时 Git 仓库、模拟 ACP/Codex 子进程与确定性文件屏障），并确认三条故障均在基线上稳定复现。

| 编号 | 复现方法 | 基线 `4a5c5a0` 实际失败结果（修复前） | 修复后验证结果 |
| --- | --- | --- | --- |
| **R01 需求与验收** | `switchboard_begin_work` 登记含两条验收条件的目标（修复 + v1 兼容），通过 `CLI exec --cwd <repo> --change-id <id>` 启动，初始仅配置覆盖第 0 项的测试命令 | **失败**：`R01 FAIL: planner received placeholder "Loaded from Switchboard server"!`；模型缺失真实目标和第 1 条验收，数据库仅 1 条证据却将 2 条验收任务标记为 `completed` | **通过**：规划、实现、审计均收到真实目标与两条验收条件；仅配置 1 条检查时在本地测试阶段明确指出缺失索引 `[1]` 并停在 `waiting_input`（数据库仍非 `completed`）；补齐覆盖第 1 条的批准检查并 `CLI resume` 后，两条验收逐项核验通过并原子完成（`completed`） |
| **R02 运行过期与假完成** | ① 禁用后台心跳并在模拟审计阶段把服务端时钟推进 +121s；② 正常开启心跳，循环 7 次 × +100s = +700s（跨越 120s 运行 TTL 与 600s 租约 TTL） | **失败**：① `CLI exited (1) with stderr="RUNTIME_EXPIRED: Recover the runtime before continuing"`，服务端运行停留在 `code_review`，数据库任务停留在 `verifying`，而本机日志却假报 `completed` | **通过**：① 真正过期时本地立即停止且进入 `recovery_required`（绝不写假 `completed`），服务端与数据库保持非完成状态；② 正常心跳与基于服务端时钟差值的主动续租持续跨越 +700s 并在服务端确认后产生且仅产生 1 条 `workflow.run_completed` 终态事件 |
| **R03 运行中取消** | 模拟 ACP 在收到 `PLAN_ARTIFACT` 后发出就绪信号并等待，由真实 `switchboard_run_control` / 控制器提交 `cancel`，再放行旧规划输出 | **失败**：`R03 FAIL: local journal ended in "completed" instead of cancelled!`；`saveRunJournal()` 覆盖已入队的取消指令，后续编码、测试、审计全部执行并最终标记 `completed` | **通过**：取消命令持久化于独立队列 `<runId>.controls.json`，50ms 实时监听立即中断活动 ACP 回合，下游 Codex 审查/审计调用次数 `0`，本地日志与服务端运行均一致落盘为 `cancelled`，已释放租约 |

---

## 二、F1–F8 任务完成状态与实现清单

| 编号 | 主题 | 状态 | 核心根因 | 关键修改文件 | 新增/覆盖验证 |
| --- | --- | --- | --- | --- | --- |
| **F1** | 恢复真实需求与启动参数 | **已修复且通过自动化验证** | `src/cli/orchestrate.ts` 构造假 `requirement` 占位符；`controller.ts` 未做 `request_id` 幂等校验且丢弃 `role_overrides`/`expected_requirement_version`；`engine.ts` 未从服务端加载权威 `change.task_acceptance` 与关联上下文 | `src/cli/orchestrate.ts`、`src/orchestration/controller.ts`、`src/orchestration/engine.ts`、`src/orchestration/server-reporter.ts`、`src/orchestration/config.ts`、`src/orchestration/types.ts`、`src/domain/contracts.ts`、`src/domain/orchestration.ts` | `R01` + `F1 edge`（受管理 `task_acceptance` 独立于父目标、旧 `expected_requirement_version` 返回 `STALE_VERSION` 并回收运行名额支持立即重试、启动前已排队取消 0 模型调用、`role_overrides` 透传与 `IDEMPOTENCY_CONFLICT`） |
| **F2** | 统一完成校验与逐项证据 | **已修复且通过自动化验证** | `switchboard_report_progress` 与 `switchboard_report_run(complete)` 完成逻辑分叉；`workspace.ts` 把首条命令结果复制给所有验收项；缺少对模板必填阶段、测试/审计 SHA 对齐、`audit_only` 越权完成及未决阻塞的统一校验 | `src/domain/completion.ts`（新增）、`src/domain/service.ts`、`src/domain/orchestration.ts`、`src/orchestration/workspace.ts`、`src/orchestration/config.ts`、`src/orchestration/types.ts` | `R01` + `F2`（活动编排期间 `switchboard_report_progress(completed)` 被 `ORCHESTRATION_ACTIVE` 拒绝、`update(state='completed')` 被 `VALIDATION_ERROR` 拒绝、`audit_only` 完结被 `AUDIT_ONLY_CANNOT_COMPLETE` 拒绝、缺租约被 `LEASE_REQUIRED` 拒绝、终态被 `RUN_TERMINAL` 保护、逐项命令证据映射与缺失索引定位） |
| **F3** | 心跳、续租与完成确认 | **已修复且通过自动化验证** | 执行器缺少独立后台心跳与租约续期；完成前直接把本地日志写成 `completed`；未按服务端时钟计算续租余量；事件超过 50 条时单批截断 | `src/orchestration/engine.ts`、`src/orchestration/server-reporter.ts`、`src/orchestration/journal.ts` | `R02 part 1/2` + `F3`（+700s 持续心跳与按服务端 `lease_expires_at - runtime_expires_at` 主动续租、过期进 `recovery_required`、`finalizing` + 稳定 `finalize_request_id` 持久化、响应丢失后 `CLI resume` 零重复模型调用对账、65 条事件 2 批顺序同步无缺口、可重试 `pending_memory_writes`） |
| **F4** | 取消、暂停与需求纠正 | **已修复且通过自动化验证** | 控制指令与执行日志共用 `<runId>.json` 导致覆盖丢失；模型/测试运行中无实时控制监听；停止未确认时未隔离写者 | `src/orchestration/journal.ts`、`src/orchestration/controller.ts`、`src/orchestration/engine.ts`、`src/orchestration/workspace.ts`、`src/client/bridge.ts` | `R03` + `F4`（独立 `<runId>.controls.json` 队列与独立 `flock`、50ms 控制监听中断活动 ACP/Codex 回合、测试中取消 257ms 内中止 25s 慢测试子进程且 0 次审计、需求纠正同步服务端并失效旧产物、控制状态区分 `accepted/applied/rejected`、并发完成竞态对账） |
| **F5** | 真实断点恢复执行 | **已修复且通过自动化验证** | `switchboard_run_control(resume)` 仅写入排队命令却不拉起恢复进程；缺少 `CLI resume` 与 `engine.resume()`；未递增 `run_epoch` 封堵旧进程 | `src/orchestration/engine.ts`、`src/orchestration/controller.ts`、`src/cli/orchestrate.ts`、`src/client/bridge.ts`、`src/orchestration/server-reporter.ts` | `F5`（真实 CLI 暂停并进程退出 → 控制器 `resume` 拉起独立后台恢复进程 → `run_epoch` 由 1 升至 2、保留已消耗预算与步骤历史、旧 `run_epoch=1` 写回被 `RUN_STALE_EPOCH` 拒绝） |
| **F6** | 关闭自动提交时的未提交补丁交付 | **已修复且通过自动化验证** | `allow_checkpoint_commits: false` 时工作树脏检查与 SHA 比较冲突，触发无限重测循环或以旧 HEAD 假完成 | `src/orchestration/workspace.ts`、`src/orchestration/engine.ts` | `tests/orchestration-engine.test.ts` F6 用例（引入统一 `computeWorktreeFingerprint`；0 自动提交、0 重复测试循环、交付带指纹的待确认补丁 `waiting_input`、原仓库工作目录零污染） |
| **F7** | 并行依赖、租约与权限范围 | **已修复且通过自动化验证（模拟模型）** | 并行批次未按已集成提交启动后续依赖波次；协调者未在并行阶段释放主租约；目录范围未严格与本机白名单取交集 | `src/orchestration/parallel.ts`、`src/orchestration/engine.ts`、`src/orchestration/server-reporter.ts` | `tests/orchestration-engine.test.ts` F5 & F7 用例（Wave 2 依赖子任务真实读取 Wave 1 已集成文件与提交；并发容量不足时回退串行；目录严格取交集；并行取消统一中断所有子工作树写者） |
| **F8** | 领域权限一致性、重复清理与迁移 012 | **已修复且通过自动化验证** | `src/app.ts` 存在绕过领域层的直接查询；事件/围栏参数构造分散；`workflow_steps` 缺少 `run_epoch` 字段 | `migrations/012_orchestration_step_epoch.sql`（新增）、`src/db/schema.ts`、`src/domain/orchestration.ts`、`src/app.ts`、`src/orchestration/server-reporter.ts` | `F8`（`assertProjectScopeForRead` 与统计归属收回领域层；`runtimeFence`/`leaseFence` 统一封装；空库与 011→012 增量迁移均实测通过） |

---

## 三、数据库变更说明

- 新增迁移文件：[migrations/012_orchestration_step_epoch.sql](../../migrations/012_orchestration_step_epoch.sql)
  - 为 `workflow_steps` 表新增 `run_epoch INT NOT NULL DEFAULT 1` 字段，并建立索引 `idx_workflow_steps_run_epoch (run_id, run_epoch, phase, attempt)`。
  - 兼容存量 `011` 数据库：已有步骤行自动回填 `run_epoch = 1`，无需停机重建。
  - 验证方式：已在隔离 PostgreSQL 中分别验证「空库全量迁移 001→012」与「先执行 001→011 再通过 `migrate()` 增量升级至 012」，结果均通过。

---

## 四、新增/更新的自动化回归测试与全量验证结果

### 新增与扩展测试文件

1. [scripts/orchestration-repair-e2e.ts](../../scripts/orchestration-repair-e2e.ts)（已通过 `npm run test:orchestration-repair` 纳入 `npm run verify`）：
   - R01 part 1 & part 2（真实 CLI 入口需求传播 + 缺一项验收拦截 + 补齐后 `resume` 原子完成）
   - R02 part 1 & part 2（模拟时钟 +121s 过期禁假完成 + +700s 持续心跳/主动续租单次完成）
   - R03（规划中取消中断 ACP 回合、0 下游步骤、两端同步 `cancelled`）
   - F1/F4/F5 桥接分离启动（`switchboard_run_start` 透传 `role_overrides` 路由至 `Gemini Helium`、`IDEMPOTENCY_CONFLICT` 冲突拒判）
   - F1 边界（受管理 `task_acceptance` 隔离父目标无关验收、`STALE_VERSION` 拒绝与预检失败名额回收、启动前已排队取消 0 模型调用）
   - F2 & F3 服务端围栏与多批事件（`ORCHESTRATION_ACTIVE`、`VALIDATION_ERROR`、`AUDIT_ONLY_CANNOT_COMPLETE`、`RUN_TERMINAL`、`LEASE_REQUIRED`、65 条事件 2 批顺序同步）
   - F3 完成响应丢失对账（服务端 `completed` + 本地 `finalizing` → `CLI resume` 0 模型调用对账）
   - F4 测试中取消（25s 慢测试子进程在 ~257ms 内中止，0 次审计调用）
   - F5 真实暂停与独立进程恢复（暂停退出 → `applyLocalRunControl(resume)` 拉起独立恢复进程 → `run_epoch` 1→2、旧代次 `RUN_STALE_EPOCH` 拦截）
   - F8 增量迁移验证（001..011 → 012）
2. [tests/orchestration-engine.test.ts](../../tests/orchestration-engine.test.ts)（从 5 项扩至 7 项）：
   - 新增 F6：`allow_checkpoint_commits: false` 交付带 `worktree_fingerprint` 的未提交补丁（0 自动提交、0 重复测试循环、原仓库零污染）
   - 新增 F5 & F7：暂停后 `engine.resume()` 保留预算/代次，且并行 Wave 2 依赖子任务真实读取 Wave 1 已集成文件
3. [tests/helpers/mock-acp-server.mjs](../../tests/helpers/mock-acp-server.mjs) 与 [tests/helpers/mock-codex-server.mjs](../../tests/helpers/mock-codex-server.mjs)：
   - 新增非侵入式提示词日志（`MOCK_*_PROMPT_LOG`）与基于文件屏障的确定性同步原语（`MOCK_*_WAIT_ON` / `MOCK_*_READY_FILE` / `MOCK_*_RELEASE_FILE`）。

### 本轮最终验证命令与退出码

| 命令 | 结果 | 退出码 | 摘要 |
| --- | --- | --- | --- |
| `npm run typecheck` | 通过 | `0` | 0 类型错误 |
| `npm run lint` | 通过 | `0` | 0 ESLint 警告/错误 |
| `npm test` | 通过 | `0` | 19 个单测文件，81/81 项全部通过（含 2 项新增 F5/F6/F7 单测） |
| `npm run test:orchestration-db` | 通过 | `0` | DB 迁移、单活围栏、事件顺序、原子完成、ETag 304、隐私隔离、统计与记忆采纳通过 |
| `npm run test:orchestration-repair` | 通过 | `0` | 12/12 项真实 CLI/桥接/PG/Git/模拟模型 E2E 回归全部通过（耗时 33s） |
| `npm run test:orchestration-ui` | 通过 | `0` | 真实 Chromium 协同抽屉 E2E 与移动端布局通过 |
| `npm run verify` | **全量通过** | `0` | 全部 28 步（含编译、全部集成/隔离/账号/安全/压测/可靠性/运行时故障/全部 Chromium E2E）零失败，耗时 `2m39s` |

---

## 五、交接给下一位审计者的最小证据对照

| 场景 | 自动化验证证据位置与关键观测 |
| --- | --- |
| **R01** | `scripts/orchestration-repair-e2e.ts`（`R01 part 1/2`）：模拟 ACP/Codex 日志校验不含 `Loaded from Switchboard server`、包含真实目标与两条验收；缺第 1 条映射时本地进入 `waiting_input` 且数据库非 `completed`；补齐后 `CLI resume` 完成并产出 2 条验收证据 |
| **R02** | `scripts/orchestration-repair-e2e.ts`（`R02 part 1/2`）：+121s 无心跳过期时本地 `recovery_required`、服务端与 DB 均非 `completed`；+700s 正常心跳与主动续租下服务端确认完成且仅 1 条 `workflow.run_completed` 事件；`F3 lost-response` 证明 `finalizing` 响应丢失后 `resume` 0 次重复模型调用对账 |
| **R03** | `scripts/orchestration-repair-e2e.ts`（`R03` + `F4 mid-test cancel`）：独立控制队列记录 `applied`、活动 ACP 回合收到中断、下游 Codex 计数为 `0`、两端均为 `cancelled`；25s 慢测试子进程取消后 ~257ms 内中止且 0 次审计 |
| **F5–F8** | `scripts/orchestration-repair-e2e.ts` + `tests/orchestration-engine.test.ts`：暂停退出后 `resume` 递增 `run_epoch` 1→2 并拒绝旧代次（`RUN_STALE_EPOCH`）；`allow_checkpoint_commits: false` 产生 0 次提交与 `waiting_input` 指纹补丁；Wave 2 依赖子任务读取 Wave 1 真实提交文件；迁移 011→012 增量升级与全量 28 步 `npm run verify` 全部通过 |

---

## 六、尚未完成真实模型验证与仍存风险

1. **受外部环境与本轮约束限制，尚未执行真实模型验证**：
   - 真实 `agy acp`（Gemini Neon / Hydrogen / Helium）在线握手、模型发现、只读权限拦截与中断行为（当前 Linux/WSL PATH 未安装 `agy`，且本轮按约束不消耗真实额度）。
   - 真实 `codex app-server`（GPT）在真实仓库中执行方案审查与代码盲审的命中率、结构化 JSON 遵循率与中断行为。
   - 公司 GPT API 在真实网关下的连通性（保持默认 `enabled: false`）。
2. **仍需关注的剩余风险**：
   - **真实客户端子进程中断延迟差异**：模拟 ACP/Codex 对 `session/cancel` 与 `turn/interrupt` 响应在百毫秒级；真实官方客户端在长工具调用或网络阻塞时可能需要更长退避时间，超时（5s）后会按设计进入 `recovery_required` 防止双写，首次真实试用需验证实际中断耗时。
   - **并行子任务在真实服务端项目并发配额下的大规模压测**：当前并行多波次依赖合并已在真实 Git Worktree + 模拟模型下验证，但真实多模型并行消耗额度与真实服务端并发槽位竞争仍需在授权后的真实试跑中观察。
   - **未推送远端**：所有修复按原子提交保存在本地 `main`，待独立审计复核及用户确认后再执行推送。
