# Switchboard 单人多模型协同开发进度记录

基线提交：`f99eb74`
实施计划：[personal-model-orchestration.md](personal-model-orchestration.md)
使用与接入教程：[orchestration-guide.md](../orchestration-guide.md)
多用户基线：[multi-user-server-progress.md](multi-user-server-progress.md)

## 当前状态

**A1–E3 全部在当前环境可执行范围内实现并通过自动化验证**（全量 28 步 `npm run verify` 通过，耗时 2m2s，退出码 0）。
真实模型调用与双端在线真机联调按约束未消耗账号额度，已单独标注在下方“尚未真实验证 / 受外部条件限制”清单中。

## 任务状态总览（A1–E3）

| 阶段 | 任务 | 状态 | 实现位置与验证方式 |
| --- | --- | --- | --- |
| A | A1 本机离线诊断与显式在线探测 | 已完成（离线已实测） | `src/orchestration/diagnostics.ts`、`src/cli/orchestrate.ts`（`npm run orch -- doctor [--online]`） |
| A | A2 官方客户端能力核查表 | 已完成（环境限制已记录） | 宿主机 WSL2 实测存在 `codex-cli 0.177.3`（`/home/hjdssj/.local/bin/codex`），Linux PATH 缺少 `agy`（仅 Windows 侧存在）；在线握手探测需在目标环境授权后运行 `npm run orch -- doctor --online` |
| A | A3 统一 `AgentAdapter` 接口、解耦配置与模拟协议进程 | 已完成（已验证） | `src/orchestration/types.ts`、`src/orchestration/config.ts`、`templates/orchestration/config.example.json`、`tests/helpers/mock-acp-server.mjs`、`tests/helpers/mock-codex-server.mjs`、`tests/orchestration-config.test.ts` |
| B | B1 `AntigravityACPAdapter`（官方 `agy acp`） | 已完成（模拟协议已验证，真实 `agy` 待本机安装后验证） | `src/adapter/antigravity.ts`、`src/adapter/env.ts`、`tests/adapters-orchestration.test.ts` |
| B | B2 `CodexAppServerAdapter`（官方 `codex app-server` 显式只读） | 已完成（模拟协议已验证，真实额度调用待授权后验证） | `src/adapter/codex.ts`、`src/adapter/codex-orchestration.ts`、`tests/adapters-orchestration.test.ts` |
| B | B3 Git Worktree、目录白名单、符号链接逃逸检查与确定性测试执行器 | 已完成（真实临时 Git 仓库已验证） | `src/orchestration/workspace.ts`、`tests/workspace-isolation.test.ts` |
| C | C1 数据库迁移 `011`、运行记录服务、权限策略与 REST/MCP 接口 | 已完成（真实 PostgreSQL + MCP 已验证） | `migrations/011_workflow_orchestration.sql`、`src/db/schema.ts`、`src/domain/orchestration.ts`、`src/domain/contracts.ts`、`src/domain/permissions.ts`、`src/domain/service.ts`、`src/mcp/server.ts`、`src/app.ts`、`scripts/orchestration-db-integration.ts` |
| C | C2 串行多模型编排状态机（规划/审查/实现/测试/审计/返修/版本校验/交付） | 已完成（模拟协议 + 真实 Git/PG 已验证） | `src/orchestration/engine.ts`、`src/orchestration/server-reporter.ts`、`tests/orchestration-engine.test.ts` |
| C | C3 本机私有执行日志、`flock` 互斥、代次/控制版本围栏与恢复控制 | 已完成（已验证） | `src/orchestration/journal.ts`、`src/orchestration/controller.ts` |
| C | C4 本机 CLI（`init/doctor/models/list/status/exec/pause/cancel/correct/export`） | 已完成（离线命令已实测） | `src/cli/orchestrate.ts`（`npm run orch`） |
| D | D1 桥接本地控制工具、租约交接保护与防递归 | 已完成（单元测试已验证） | `src/client/bridge.ts`、`templates/client/agents-block.md`、`tests/orchestration-bridge.test.ts` |
| D | D2 纠正重算与长期记忆/反馈采用回写 | 已完成（真实 PG + MCP 已验证） | `src/orchestration/engine.ts`、`src/orchestration/server-reporter.ts`、`scripts/orchestration-db-integration.ts` |
| D | D3 网页工作台「协同」抽屉（运行时间线、脱敏配置、真实统计与隐私边界） | 已完成（真实 Chromium E2E 已验证） | `public/index.html`、`public/style.css`、`public/app.js`、`scripts/orchestration-browser.ts` |
| D | D4 文档更新与 CI/verify 全量集成 | 已完成（已验证） | `docs/orchestration-guide.md`、`README.md`、`docs/development-guide.md`、`docs/mcp-tools.md`、`package.json` |
| E | E1 多模型并行开发（独立 Worktree、目录重叠检测、合并冲突保留双方分支） | 已完成（真实 Git 多 Worktree + 模拟模型已验证） | `src/orchestration/parallel.ts`、`src/orchestration/engine.ts`、`tests/orchestration-engine.test.ts` |
| E | E2 `CompanyGPTAPIAdapter`（默认关闭、项目/模型白名单、只读脱敏、配额上限） | 已完成（模拟 HTTP 网关已验证） | `src/adapter/company-gpt.ts`、`tests/orchestration-engine.test.ts` |
| E | E3 多模板（`standard`/`quick_fix`/`audit_only`/`parallel_split`）与模型效果统计 | 已完成（真实 PG + Chromium UI 已验证） | `src/orchestration/config.ts`、`src/domain/orchestration.ts`、`public/app.js` |

## 本机官方客户端能力验证报告

- **宿主机环境**：WSL2 Linux (`6.18.33.2-microsoft-standard-WSL2 x86_64`)、Node.js `v24.19.0`、Git `2.53.0`、`/usr/bin/flock`。
- **`codex`（OpenAI Codex CLI）**：
  - 安装状态：**已安装**（`/home/hjdssj/.local/bin/codex`，`codex-cli 0.177.3`），支持 `app-server --listen stdio://`。
  - 真实模型调用：**未执行**（遵循未获单独授权不消耗真实模型额度约束）。
  - 模拟协议验证：**已通过**（显式只读 `sandbox: "read-only"` 无 `writable_roots`、拒绝写操作、拒绝 checkpoint-only/空响应、模型不符报错、中断取消、用量提取）。
- **`agy`（Google Antigravity CLI）**：
  - 安装状态：**Linux PATH 未安装**（仅 Windows PATH 存在 `/mnt/c/Users/hjdss/AppData/Local/agy/bin`，遵循跨系统不复制登录缓存策略，标为环境受限）。
  - 真实在线验证：**未执行**（需在 WSL 安装 Linux `agy` 或在 Windows 同环境下运行 `npm run orch -- doctor --online`）。
  - 模拟 ACP 协议验证：**已通过**（`initialize`、`session/new`、`configOptions` 发现、`session/set_config_option` 模型核对、模型不符拒判、只读权限拒绝、取消、不支持 `session/load` 降级、环境密钥清洗与防递归标记）。
- **公司 GPT API**：
  - 状态：**默认关闭**（`enabled: false`），等待公司接口地址、协议、模型白名单与数据边界确认；已通过本地模拟 HTTP 网关测试验证白名单隔离、个人项目拦截、只读约束、发送前敏感信息脱敏与请求上限。

## T01–T10 验收矩阵

| 用例 | 验证状态 | 验证依据 |
| --- | --- | --- |
| T01 能力与错误处理（缺 CLI、登录失效、模型不可用/不符、权限拒绝） | **模拟协议 + 离线诊断已通过**；真实 CLI 在线握手待环境齐备后执行 | `tests/adapters-orchestration.test.ts`、`npm run orch -- doctor` |
| T02 正常交付（规划→审方案→实现→真实本地测试→独立只读审计→原子交付） | **真实 Git + 真实 PG/MCP + 模拟模型已通过** | `tests/orchestration-engine.test.ts`、`scripts/orchestration-db-integration.ts` |
| T03 审计有效性（预置缺陷→审计退回→原模型修复→重测复审通过） | **模拟审计已通过**；真实模型盲审命中/误报统计待用户授权后执行 | `tests/orchestration-engine.test.ts` |
| T04 失败与预算（命令失败、测试超时、无效 JSON 仅修 1 次、重复审计问题早停、额度不足、未知费用不填零） | **已通过** | `tests/workspace-isolation.test.ts`、`tests/orchestration-engine.test.ts`、`scripts/orchestration-db-integration.ts`、`scripts/orchestration-browser.ts` |
| T05 版本一致性（测试/审计后修改工作树自动失效重验；中途纠正递增需求版本并重规划） | **真实 Git + 引擎已通过** | `tests/orchestration-engine.test.ts` |
| T06 隔离（只读拒绝写入、禁止子 Agent 递归编排、原工作目录零污染、跨项目/非发起人 403、公司 API 关闭拒绝外发） | **真实 Git + 真实 PG + 模拟协议已通过** | `tests/adapters-orchestration.test.ts`、`tests/workspace-isolation.test.ts`、`tests/orchestration-bridge.test.ts`、`scripts/orchestration-db-integration.ts` |
| T07 可靠性（重复启动去重、`RUN_ALREADY_ACTIVE`、事件 `seq` 缺口拦截、`flock` 单写入者、租约交接保护） | **真实 PG + 本地日志已通过** | `tests/orchestration-bridge.test.ts`、`scripts/orchestration-db-integration.ts` |
| T08 长期记忆（历史用户否定检索、跨模型传递、采用结果回写 `finding_feedback_uses` 且不污染其他项目） | **真实 PG + MCP 已通过** | `scripts/orchestration-db-integration.ts` |
| T09 交互（桥接控制、网页「协同」画板时间线/配置/统计、隐私边界、切号清屏、移动端布局） | **真实 Chromium E2E + 桥接单测已通过** | `scripts/orchestration-browser.ts`、`tests/orchestration-bridge.test.ts` |
| T10 回归（协同关闭时隐藏本地工具，原有单 Agent、桥接、受控执行器、多用户账号与本地模式全套零退化） | **全量 28 步 `npm run verify` 通过（0 失败）** | `npm run verify`（19 个单测文件 / 79 项单测 + 全部 PG/Chromium 回归） |

## 关键技术决策与现状调整

1. **ACP 模型选择采用稳定规范 `session/set_config_option`**：按当前 ACP 规范，`session/new` 返回 `configOptions`（`category: "model"` / `"thought_level"`），通过 `session/set_config_option` 切换并严格比对返回值，避免依赖已弃用的 `session/set_model`。
2. **受控执行器运行时围栏统一透传**：`McpOrchestrationReporter` 开启受控会话后在所有 `switchboard_report_run`、`switchboard_record_feedback_use`、`switchboard_publish_findings` 调用中自动携带 `runtime_id` 与 `runtime_epoch`，确保与既有 `CollaborationService` 运行时围栏机制完全一致。
3. **未提交修改检测排除 `.switchboard/` 私有运行目录**：`inspectRepoBaseline` 忽略 Switchboard 自身的 `.switchboard/` 目录，防止尚未提交 `.gitignore` 时被自身锁文件误报脏工作区，同时严格拦截任何真实用户未提交业务文件。
4. **共享项目运行报告隐私隔离**：REST 详情接口 `GET /api/v1/projects/:id/runs/:runId` 对非发起人返回 403，网页前端展示明确隐私提示；列表接口仅展示脱敏进度摘要，不泄露本地路径与个人配置。

## 尚未真实验证 / 需用户介入事项

1. **在同操作系统环境补齐 `agy` CLI**：在 WSL2 内安装 Linux 版 `agy` 并完成官方登录（或在 Windows 侧运行执行器），随后执行 `npm run orch -- doctor --online` 验证 Neon / Hydrogen / Helium 实际公布模型名。
2. **授权后执行首轮真实模型串行试跑**：使用隔离测试仓库，按计划第 6 节“第一轮真实试用”执行一次消耗真实额度的 Neon → GPT → Hydrogen/Helium → 本地测试 → GPT 盲审全流程，并记录真实模型命中率与耗时。
3. **公司 GPT API 接入前提**：待确认公司授权项目 UUID、网关地址、模型白名单与合规数据范围后，再在 `.switchboard/orchestration.json` 中显式启用 `company_gpt`。
4. **Git 推送确认**：全部变更仅按原子提交保存在本地 `main`，待用户审阅确认后再推送到远端 GitHub。

---

## 审计复核与 F1–F8 修复修订记录（基线 `4a5c5a0` 之后）

> 说明：以下修订保留上方原始记录不变，按真实入口独立审计结果实事求是补充基线 `4a5c5a0` 暴露的覆盖盲区以及 F1–F8 修复后的最新结论。详见 [多模型协同故障修复进度报告](orchestration-repair-progress.md)。

- **原 T02 修订**：基线 `4a5c5a0` 的 `scripts/orchestration-db-integration.ts` 直接向 `OrchestrationEngine` 注入完整 `requirement`，绕过了 `CLI exec` 与桥接入口，导致 `R01`（占位需求 `"Loaded from Switchboard server"` 与单条证据误标 2 条验收完成）未被捕获。经 **F1 + F2** 修复后，已通过真实 CLI + 真实 PG/MCP + 模拟模型回归测试（`scripts/orchestration-repair-e2e.ts`）验证：各阶段均收到权威需求与逐项验收，证据不足时阻断完成，补齐后方允许原子交付。
- **原 T05 修订**：基线未覆盖 `allow_checkpoint_commits: false` 场景下的指纹一致性与真实服务端需求版本同步。经 **F4 + F6** 修复后，已补充无自动提交补丁交付（`worktree_fingerprint` 绑定、0 重复测试循环）与服务端同步纠正测试。
- **原 T07 修订**：基线未在真实 CLI 进程中模拟长时间模型运行跨越 120s/600s TTL（`R02`）及运行中控制指令覆盖（`R03`），且 `resume` 未真正拉起恢复进程。经 **F3 + F4 + F5** 修复后，已补齐持续心跳与服务端相对时钟主动续租（+700s 验证）、`finalizing` 先落盘后对账、独立 `<runId>.controls.json` 队列与 50ms 实时中断、以及真实后台 `resume` 递增 `run_epoch` 封堵旧进程（`RUN_STALE_EPOCH`）。
- **原 T09 修订**：基线 `src/app.ts` 存在直接查库权限校验且并行依赖波次未验证真实前置提交读取。经 **F7 + F8** 修复后，运行读取与统计归属校验统一收回领域层，新增迁移 `012_orchestration_step_epoch.sql`（空库与 011→012 增量升级均通过），并补齐 Wave 2 读取 Wave 1 集成文件验证；全量 28 步 `npm run verify`（已纳入 `npm run test:orchestration-repair`）退出码 `0`。
- **真实模型状态保持诚实标记**：上述修复均基于隔离 PostgreSQL、真实 Git 仓库、真实 CLI/桥接进程与**模拟 ACP/Codex 子进程**通过自动化验收；**真实官方 `agy` / `codex` 模型调用与并行真实模型联调仍待用户单独授权后执行**。
