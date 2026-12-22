# Switchboard 单人多模型协同开发与官方客户端接入指南

### 联网提案的当前边界

默认 restricted_transport 为 offline_module，不更改原非受限工作流。online_proposal 是**拒绝派发的预检入口**，不是已上线的推理功能。先在目标仓库使用下列离线检查，不要使用 --online：

    npm run orch -- doctor --restricted --transport online_proposal --template standard

检查结果分别列出环境、连接、模板、角色、隔离及授权；单独 doctor 不持有工作授权，返回非零不是授权邀请。仓库配置不能自行放行；本机 SWITCHBOARD_RESTRICTED_TRANSPORT 与项目配置冲突时拒绝。即使都选 online_proposal，也只生成本地阻塞状态，不能使用普通会话、旧服务端或模拟模块绕过。原对话用同一个 run_id 查看或取消，不得追认旧候选。旧离线 v2 和非受限任务请保持原配置；不要切换已登记运行的模式。

Codex 0.179.0 和 agy 1.6.1 只通过断网初始化。真实上线前必须逐项目、逐供应商与角色核实官方登录、子进程与工具边界、最小出站、模型身份、材料授权及新证据版本。升级或策略变化后重新验证。当前允许组合为空。见[能力矩阵、回归和限制](online-model-isolated-execution-progress.md)。

**受限候选 v2**：仅支持 Linux 的 /usr/bin/bwrap、用户命名空间和 /usr/bin/node。每个参与 provider 需由本机用户配置受信任的绝对路径 isolated_stdio_module，模块必须在无网络、无宿主账号、只读运行时中以 stdio 工作；默认示例不启用。联网官方 CLI 不满足此限制。每个测试使用本机批准的 Node 命令。写范围取交集。自动补证 evidence_limits.max_rounds 为 0–2，max_seconds 为 0–30，零禁用；不重置既有消耗。不要用扩大授权、关闭隔离或重建单据来绕过历史证据缺失。

> 适用定位：个人开发者多模型 AI 编程协同平台（保留已有多用户账号、项目隔离与团队协作能力）。
> 架构原则：**本地执行器是唯一实际调度者**；个人模型账号的登录凭据始终由官方本地客户端管理，Switchboard 服务端只保存脱敏运行记录、记忆与时间线。

## 1. 协同工作流概览

v2 支持 standard、quick_fix；audit_only 只读，不能完成开放工作；parallel_split 未适配，注册或接管时拒绝。旧版 status 返回 legacy_diagnosis，不回填历史。明确确认后在原会话用 correct，附 confirm_upgrade=true、conversation_key、完整 acceptance_contract 和纠正理由；旧执行已经写过文件时保留旧候选和缺口，不将新策略倒推至过去。需重做时先由原用户决定。已完成历史仅按原版本展示。

普通并行任务提交 completed_subtasks 时，每个 verification.integration 须带 run_id、change_id、subtask_id、subtask_sha、test_step_id；服务端核对集成候选、最后释放租约的执行者与父目标验收映射。旧客户端缺少此引用时不能完成，不得手填结果或借用其他子任务的测试。保留旧候选和运行，升级执行器后重新核验集成候选。新旧版本协同升级前先暂停新增并行任务。

在接入本地桥接并启用协同配置后，你可以在自己常用的编程对话中直接说：

> 「用协同模式修复登录超时，保持现有接口。」

标准串行模板（`standard`）按以下阶段自动推进：

1. **需求登记与记忆检索**：登记目标、验收条件与允许修改范围，检索同项目历史踩坑、用户否定方向与相关工作。
2. **规划（默认 `planner` → Gemini Neon，只读）**：在只读模式下输出结构化实施步骤、预期改动文件、风险与逐条验证方案。
3. **方案审查（默认 `plan_reviewer` → Codex GPT，只读）**：独立核对范围边界、遗漏与可测性；最多退回修订 1 次，仍有阻塞则暂停等待人工决定。
4. **代码实现（默认 `implementer_backend` → Gemini Hydrogen / `implementer_frontend` → Gemini Helium）**：在独立 Git Worktree（候选分支 `codex/run-<短ID>`）内仅修改授权路径，不污染你当前的工作目录。
5. **本地确定性测试（Local Test Runner）**：按你预先允许的命令清单在受限环境变量下真实运行测试，记录退出码与绑定到 `candidate_sha` 的逐项证据（**绝不把模型口头声称的“已通过”当作测试通过**）。
6. **独立只读代码审计（默认 `auditor` → 全新只读 Codex GPT 线程）**：基于真实 `git diff`、原需求、历史约束与测试报告给出结构化审查结论（稳定问题 ID、文件路径、依据与验证方式）。
7. **问题返修与复验**：测试失败或审计退回时，由原实现模型在同一工作树内针对经核实的问题修复，重新测试与审计（测试失败与审计退回共享默认 2 轮返修预算；同一问题无进展重复出现会自动停下防止死循环）。
8. **版本核对与交付沉淀**：最终校验工作树无未计入差异、测试 SHA = 审计 SHA = 候选 HEAD 且需求版本未变更；原子提交运行终态、记录历史反馈采用情况并生成交付报告。**默认保留候选分支供你查看，不自动合并、推送或部署。**

### 可选工作流模板

| 模板 | 说明 |
| --- | --- |
| `standard` | 标准串行：规划 → 方案审查 → 实现 → 本地测试 → 独立只读审计（默认） |
| `quick_fix` | 快速修复：跳过方案审查，直接规划 → 实现 → 本地测试 → 只读审计 |
| `audit_only` | 仅只读审计：不改代码，仅对当前版本执行预设测试与独立只读审计；**绝不会把未完成的工作项越权标为 `completed`**，完成后停在 `waiting_input` 展示审计结论 |
| `parallel_split` | 多模型并行（*已通过模拟模型与真实 Git 多工作树自动化验证，尚未执行真实官方模型并行试跑*）：规划拆分为目录互斥且带依赖顺序的子任务 → 按波次在独立 Worktree 并行实现并逐波集成（后续波次基于前置已集成提交运行）→ 全量测试与统一审计（冲突时中止合并并保留双方分支交由用户决定） |

---

## 2. 官方账号保护与合规边界

Switchboard 严格遵守官方客户端接入边界：

- **不提取** Antigravity 或 Codex 的 OAuth Token、Cookie 或本地密钥缓存。
- **不逆向**官方私有接口，**不修改**官方客户端运行时，**不将个人官号包装成通用 API 代理**。
- 子进程环境通过 `buildSanitizedChildEnv` 自动剥离 `SWITCHBOARD_AGENT_TOKEN`、`DATABASE_URL`、公司 API 密钥及控制通道变量，并注入 `SWITCHBOARD_ORCHESTRATION_SUBAGENT=1` 阻止子 Agent 递归发起编排。
- **额度不足或认证失效时立即暂停**，绝不静默切换其他模型、其他账号或公司付费 API。
- 审计与规划角色默认严格只读；实现角色受工作树目录白名单、符号链接逃逸检查与敏感路径（`.env`、`.git`、`.switchboard`、`.pem`）约束；**不会自动批准所有工具或终端命令**。

---

## 3. 官方客户端接入教程

### 3.1 Google Antigravity (`agy acp`)

1. 在与 Switchboard 执行器**相同的操作系统环境**（Linux / WSL 或 Windows）安装官方 Antigravity CLI，并通过官方登录流程完成认证。
   - 若你在 WSL2 中运行 Switchboard，但仅在 Windows 侧安装了 `agy.exe`，不要跨系统复制登录缓存；请在 WSL 内安装 Linux 版 `agy`，或将执行器与两个官方客户端统一放在同一受支持的操作系统环境中运行。
2. 确认终端可直接执行 `agy --version` 与 `agy acp`。
3. 参考官方文档：
   - ACP 命令：https://antigravity.google/docs/cli/acp/
   - ACP 会话配置：https://antigravity.google/docs/ide/extensions/acp/
   - 模型说明：https://antigravity.google/docs/models/
   - 服务条款：https://antigravity.google/terms/
4. Switchboard 的 `AntigravityACPAdapter`（[src/adapter/antigravity.ts](../src/adapter/antigravity.ts)）通过官方 `agy acp` 标准 stdio JSON-RPC 2.0 协议调用 `initialize` → `session/new` → `session/set_config_option`（选择并核验实际返回的模型名）→ `session/prompt` / `session/request_permission` / `session/cancel`。若返回的实际模型与请求不一致，会直接报 `model_mismatch` 而非静默替代。

### 3.2 OpenAI Codex (`codex app-server`)

1. 在同一操作系统环境安装官方 Codex CLI，并使用官方登录完成认证。
2. 确认终端可执行 `codex --version` 及 `codex app-server --help`。
3. 参考官方文档：
   - Codex App Server：https://developers.openai.com/codex/app-server/
   - 非交互模式：https://developers.openai.com/codex/noninteractive/
4. Switchboard 的 `CodexAppServerAdapter`（[src/adapter/codex-orchestration.ts](../src/adapter/codex-orchestration.ts)）复用 [src/adapter/codex.ts](../src/adapter/codex.ts) 的 stdio 通道，对只读审查/审计角色显式下发 `sandbox: "read-only"` 且不授予任何 `writable_roots` 或共享 `.git` 写权限；遇到仅包含上下文压缩检查点或空回复时直接判定为 `invalid_output`，绝不误判为审计通过。

### 3.3 公司 GPT API（可选，默认严格关闭）

- `CompanyGPTAPIAdapter`（[src/adapter/company-gpt.ts](../src/adapter/company-gpt.ts)）默认 `enabled: false`。
- 在你正式确认公司允许的项目、接口地址、模型名、数据脱敏与费用规则之前，**保持默认关闭即可**。
- 启用时强制校验：`read_only: true`、`allowed_project_ids` 白名单（未列出的个人项目会被直接拒绝发送）、`allowed_models` 白名单、发送前自动敏感信息脱敏、单次运行请求上限，且永不作为个人订阅额度的自动回退通道。

---

## 4. 初始化配置与本机诊断

所有命令在 Switchboard 仓库根目录执行，`$TARGET` 为你要协同开发的业务仓库目录（先将 `.switchboard/` 加入 `$TARGET/.gitignore`）：

```bash
TARGET=/absolute/path/to/your-repo

# 1. 在目标仓库生成私有协同配置（权限 0600，默认 enabled=false，加 --enable 显式开启）
npm run orch -- init --cwd "$TARGET" --enable

# 2. 执行离线诊断（不发网络请求、不消耗任何模型额度）
npm run orch -- doctor --cwd "$TARGET"

# 3. 确认已安装并登录官方 CLI 后，按需显式执行在线握手与模型发现检查
npm run orch -- doctor --cwd "$TARGET" --online

# 4. 查看脱敏后的提供商、模型与角色映射
npm run orch -- models --cwd "$TARGET"
```

配置模板见 [templates/orchestration/config.example.json](../templates/orchestration/config.example.json)。你可以自由替换 `models` 与 `roles` 映射（例如把 `implementer_backend` 改为其他模型或调整 `budgets`、`test_commands`、`workspace.allowed_write_paths`），无需修改任何业务逻辑代码。

> **逐项验收映射与无提交模式说明**：
> - 在 `test_commands` 中可为每条批准命令配置 `covers_criteria`（例如 `[0, 1]`）或 `covers_all_criteria: true`；当某条验收条件缺少批准命令映射时，执行器会明确指出缺失的验收索引并暂停在 `waiting_input`，绝不复用无关命令假报完成。
> - 当 `workspace.allow_checkpoint_commits` 设为 `false` 时，执行器**不会创建任何本地检查点提交**；在测试与只读审计通过且工作树指纹（`worktree_fingerprint`）一致后，保留独立工作树并在 `waiting_input` 交付待确认补丁供你手工审阅与提交。

---

## 5. 日常对话与 CLI 使用方式

### 在普通编程对话中使用（需本地 stdio 桥接）

1. 完成常规客户端接入并启用 `.switchboard/orchestration.json`（`"enabled": true`）。
2. 当桥接检测到协同已启用且当前进程不是子 Agent 时，会额外暴露三个**仅在本地处理**的桥接工具：`switchboard_run_start`、`switchboard_run_status`、`switchboard_run_control`（关闭配置时自动隐藏，不影响既有单 Agent 体验）。
3. 常见自然语言指令映射：
   - 「用协同模式开发这个功能」→ `switchboard_begin_work` → `switchboard_run_start`（立即返回 `run_id`，入口 Agent 停止自行改代码）
   - 「查看当前进度 / 审计结果」→ `switchboard_run_status`
   - 「暂停 / 继续 / 取消」→ `switchboard_run_control(pause | resume | cancel)`
   - 「换 Helium 实现 / 换 Hydrogen 实现」→ `switchboard_run_control(switch_role_model)`
   - 「这个方向不对，只改前端，不要动后端」→ 先 `switchboard_update_intent` / `switchboard_record_feedback`，再 `switchboard_run_control(correct)` 使旧方案/测试/审计失效并重算
   - 「让 GPT 审计当前代码」→ `switchboard_run_start(template="audit_only")`

> **能力边界说明**：直接 HTTP MCP 模式下服务端无法启动或监听你电脑上的本地进程；若未使用本地 stdio 桥接，请直接通过下方本机 CLI 操作。

### 本机 CLI 直接运行与故障控制

```bash
# 查看最近本地运行列表
npm run orch -- list --cwd "$TARGET"

# 查看单次运行步骤与事件时间线
npm run orch -- status --cwd "$TARGET" --run-id <run-uuid>

# 暂停 / 恢复 / 取消 / 中途纠正（需传入当前 control_version 防并发覆盖）
npm run orch -- pause --cwd "$TARGET" --run-id <run-uuid> --control-version 1 --reason "需要调整接口"
npm run orch -- resume --cwd "$TARGET" --run-id <run-uuid>
npm run orch -- correct --cwd "$TARGET" --run-id <run-uuid> --control-version 2 --objective "仅改前端表单校验" --scope "public"
npm run orch -- cancel --cwd "$TARGET" --run-id <run-uuid> --control-version 3 --reason "改用其他方案"

# 导出脱敏交付报告
npm run orch -- export --cwd "$TARGET" --run-id <run-uuid>

# 断网取消后在网络恢复时执行幂等服务端对账
npm run orch -- sync-cancel --cwd "$TARGET" --run-id <run-uuid>

# 已完成运行若存在未同步的 Findings / 反馈记忆，网络恢复后执行幂等补传（零模型调用、保持 completed 终态）
npm run orch -- sync-memory --cwd "$TARGET" --run-id <run-uuid>
```

> **断点恢复、权限安全、进程树隔离与状态一致性（第四/五轮稳定性加固）**：
> - **认领后权威需求重读与并行重拆**：无论是初次排队等待还是断点恢复重新认领，获得执行名额后都会从服务端重新读取同一份一致性需求快照（含父目标与任务定义双版本、标题、目标描述、验收条目及映射），且在进入规划、实现与审计模型调用前再次核验是否发生需求漂移，绝不把新版版本号拼接到旧验收文本上；并行任务在暂停或运行期间若父任务定义发生变更，会自动放弃过期的旧子任务并按新需求重新规划拆分。
> - **权限来源隔离与运行期动态校验**：运行日志严格区分原始授权（`original_paths`）、显式修订授权（`authorized_paths`）、本机最新允许/禁止目录与最终有效权限；空交集明确表示为不可写（`effective_empty: true`），连续 `resume` 不会自动扩大权限，唯有显式 `correct --scope` 可修订授权。在启动、模型写入前/后、检查点提交前、并行子任务启动与集成前、测试前、审计前/后、最终完成**及每一次完成重试**和 `pending_completion` 重放前均会重读最新本机写权限配置（支持 `--config` 自定义路径，配置缺失/损坏时 fail-closed 阻断交付；运行中不会顺带切换模型、测试命令或预算）。
> - **活动/离线统一取消对账与未确认停机保护**：编码或任意阶段断网取消时，先持久化取消意图（含稳定 `request_id` 与本地写者停机确认标记），未获服务端确认前保持 `cancelling` 与 `pending_server_cancel`，绝不虚假报 `cancelled`；网络恢复后通过 `sync-cancel` 幂等对账，服务端已 `completed` 或被新执行器接管时尊重既有事实；若无法确认本地写者停止（`writer_stop_confirmed = false`），系统转入 `recovery_required` 且后续重复 `cancel` / `sync-cancel` 不会覆盖未确认状态或释放服务端租约。
> - **严格修复预算与失败上下文恢复**：严格区分“已批准但中断的修复轮次”与“尚未获批的新测试/审计失败”（串行与并行集成后返修一致适用）；修复预算耗尽后反复 `resume` 不会派发修复模型（用户手工修复工作树后可直接复测通过）；已批准修复中断后继续执行不会重复扣减预算，并完整保留失败测试报告与审计问题上下文。
> - **恢复请求幂等、跨代序号连续与已完成记忆补传**：恢复请求持久化 `pending_resume`（含稳定 `request_id`、会话句柄与载荷快照），丢包重试优先复用原会话与 `request_id`；若服务端已提交但响应及后续查询丢失，接管时严格按当前代次重置事件序号避免 `EVENT_SEQ_GAP`；原会话自然过期时记录 `run.resume_session_replaced` 并在同一目标代次上安全替换；超过 100 条的旧代次事件分批补传不丢失；已完成运行若遗留未同步 Findings/反馈，可通过 `sync-memory`（或 `resume` 兼容路径）零模型调用幂等补传且保持 `completed` 终态。
> - **并行子任务真实归属与同项目复合外键**：并行子任务由 `switchboard_start_work(workflow_run_id, subtask_id)` 原子写入 `changes.parent_run_id` 与 `workflow_run_subtasks`（迁移 `016` 在数据库层增加同项目复合外键约束），普通运行上报无法伪造或替换归属，同目标独立任务不会被误结算；服务端仅基于权威 `state = 'finalizing'` 移交租约，拒绝客户端自报 `finalizing` 提前释放活动写者租约。
> - **小规模真实模型试运行准备**：首次接入真实官方 `agy` / `codex` 客户端前，请先阅读 [真实模型试运行准备方案](plans/orchestration-real-model-pilot.md)。

---

### 模型等待、自动重试与人工恢复

本机执行器把客户端启动、初始化、会话创建、等待首个有效事件和活动间隔分别计时。旧配置不必迁移；可在项目私有配置顶层添加 `resilience`，按需覆盖[默认参数](../templates/orchestration/config.example.json)。计时和重试由 [model-step.ts](../src/orchestration/model-step.ts) 统一执行。

| 参数 | 默认值 | 触发条件 |
|---|---:|---|
| `startup_ms` | 10000 | 进程未启动 |
| `initialize_ms` | 30000 | 官方客户端未完成协议初始化 |
| `session_ms` | 60000 | 创建会话、选择模型或创建线程未完成 |
| `first_response_ms` | 120000 | 本次调用未出现有效输出或工具事件 |
| `idle_ms` | 90000 | 上一次有效活动之后未再收到输出或新的工具状态 |
| `max_retries` | 2 | 每个步骤允许的额外故障重试次数；设为 0 关闭 |
| `backoff_ms` | 2000 | 退避基数，每次翻倍，加 0–25% 随机延迟 |

默认值与范围以 [config.ts](../src/orchestration/config.ts) 为准。`budgets.step_timeout_seconds` 是整步上限，包含握手、等待、退避与格式修复。旧版本把它用于每次 prompt，升级后不要把它当空闲时间。`max_minutes` 累计执行时间，暂停后恢复沿用已用时间；`max_model_tasks` 在每次发出模型请求之前扣减，握手失败不计一次推理。此计数不等于供应商账单，供应商在请求内部的重试可能不可见。

- 只读阶段优先使用内置文件工具和执行器提供的已跟踪文件名。Shell、网络、永久授权、不明或受保护路径仍然拒绝。空白消息、心跳、用量、重复工具状态和思维链不会续期。自动恢复仅针对客户端报告的可恢复失败或本机计时器到期，不读取供应商私有日志来触发重试。
- 权限拒绝或工具失败后若已得到有效结果，可继续；否则在预算内重建只读会话。空输出与 JSON 错误分开。仅非空且未通过结构校验的响应进入格式修复，复用任务、验收条件和完整 Schema，次数受 `max_format_repairs_per_step` 限制。鉴权、配额、模型不可用或身份不匹配需人工处理。
- 写请求已发出时，即使未观察到差异也不会自动重发。确认进程已停、检查候选工作树及已有修改后，再决定是否恢复原运行。无法确认停机时保持 `recovery_required`。不要手改日志、删除工作树或重复执行 `exec`。
- `status` 返回 `stop_unconfirmed: true` 时，重启执行器、重复取消或对账都不会解除保护。**仅在人工确认原执行器及其子进程已全部停止后**，执行 `npm run orch -- confirm-stop --cwd "$TARGET" --run-id "$RUN" --control-version <最新版本号>`。此命令只记录确认，不调用模型。按返回的 `next` 处理：有待取消请求时执行 `sync-cancel`；否则核对候选改动和预算后再决定是否 `resume`。
- 只读步骤异常退出也会核对工作树。若停止后仍有 `read_only_check_pending: true`，先检查候选分支及未跟踪文件。只有工作树与该步骤开始前的指纹一致，执行器才会继续；它不会代你删除或覆盖残留文件。
- 恢复时若本机预算已变更，时间线用 `run.budget_changed` 记录新旧上限，已用次数与时间照常累计。CLI 列表、详情、导出和控制都核对项目及连接身份；切换项目后，使用原绑定查看旧运行。
- 匿名桥接重启后，原对话可用已登记的需求键，或原会话与工作 ID 找回上下文、补发反馈。只有唯一匹配且可加锁的同身份日志能恢复。旧版已标记 `conflict` 的反馈不会无条件重放；核对原工作后，用原请求 ID 和相同参数重发。此操作与已完成运行的 `sync-memory` 不同。

## 6. 网页工作台查看与隐私边界

在原对话中调用 `switchboard_run_status` 查看 `progress` 和 `retries`，网页在协同抽屉可见时自动刷新。最近观测的是客户端协议事件，不代表模型内部进度。没有事件时不能断言模型在思考、执行工具或已挂起。MCP 无法唤醒已经关闭的客户端。

打开 Switchboard 工作台并点击顶栏的 **「协同」** 标签，可随时观察（无需在网页手动建单或维护任务）：

- **运行与时间线**：查看每个阶段的实际模型（未核验时显示「模型未确认」）、耗时、预算使用、测试命令退出码、审计问题与定位、候选分支/SHA 与最终交付摘要。
- **工作卡片**：当前有有效租约、运行代次与阶段匹配、模型身份已核实，才显示为当前模型。等待输入、暂停或新会话尚未核实时，卡片显示同次运行「最近」确认的模型。没有确认记录时显示「模型待确认」。测试进程名、请求的模型和成员账号都不作模型身份依据。重启服务并刷新网页即可使用已保存的步骤记录，无需重跑模型或改写历史数据。
- **模型与角色**：展示最近一次运行上报的脱敏提供商、角色与权限配置（不含本机路径与密钥）。
- **使用统计**：打开此页时才查询统计。请求次数包含实际派发的重试和格式修复，不含握手失败或本地测试。成功、失败和平均耗时按步骤计算。Token 汇总只包含已知用量，缺报次数另列；未提供的费用显示「未知」。旧记录缺少请求计数时按每个模型步骤一次估算。
- **共享项目隐私**：在多人共享项目中，详细运行报告与时间线默认仅对发起人本人可见（其他成员返回 403 提示）。
