# Switchboard 单人多模型协同开发与官方客户端接入指南

> 适用定位：个人开发者多模型 AI 编程协同平台（保留已有多用户账号、项目隔离与团队协作能力）。
> 架构原则：**本地执行器是唯一实际调度者**；个人模型账号的登录凭据始终由官方本地客户端管理，Switchboard 服务端只保存脱敏运行记录、记忆与时间线。

## 1. 协同工作流概览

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
```

> **断点恢复、进程树隔离与状态一致性**：
> - 执行器在后台持续维护主任务与并行子任务的会话心跳与租约续期；若因网络中断或会话过期无法向服务端确认完成，本机日志会持久化完整 `pending_completion` 并停留在 `finalizing` 或 `recovery_required`，退出时仅断本地连接不提前关闭服务端会话释放租约，绝不会提前伪造 `completed`。
> - 恢复请求会持久化 `pending_resume` 与已确认的 `confirmed_server_epoch`；若恢复请求丢包或响应丢失，再次 `resume` 先与服务端对账再幂等重试，并自动补传前代未同步事件，绝不会跳过代次或重复派发。若上次执行进程异常崩溃导致模型步骤滞留于 `running`，首次恢复会先核对服务端与工作树并暂停于 `waiting_input`（0 次模型调用），避免静默重复计费。
> - 测试命令与模型子进程运行在独立 POSIX 进程组内；用户取消或暂停时会终止整个子进程树并确认退出后才释放租约（无法确认停止时转入 `recovery_required` 防止双写）；并行编码中断后优先消费用户控制命令，首次暂停/取消即可生效。
> - 在 `paused` / `waiting_input` / `recovery_required` 状态下离线取消时，本地依据持久化服务端登记标记（而非猜测配置文件）决定是否需要服务端确认；若网络或 `.switchboard/connection.json` 暂时异常则保持 `cancelling` 待幂等重试，且不会用旧代次取消误杀已恢复的新运行。
> - 恢复执行、实现后、测试前、审计前与最终交付前均会基于“原授权 ∩ 本机最新允许目录 ∖ 禁止目录”执行统一工作树范围校验（同步收窄主任务与并行子任务授权，覆盖已提交、暂存、未暂存、未跟踪、重命名与符号链接）；发现越界文件时保留用户现场并阻断自动完成。
> - 任意阶段（规划、方案审查、编码、测试、审计、修复）收到 `correct` 需求纠正均会统一停止旧写者、同步服务端版本并立即失效旧计划/实现/测试/审计，以最新目标重新规划。
> - 初次启动、断点恢复与并行子任务共享项目容量排队机制（不修改项目既有并发上限）：即便 0 余量也会在 `queued` 退避等待并响应暂停/取消，名额释放后自动推进；并行子任务在服务端登记于 `workflow_run_subtasks` 权威归属表，最终交付事务仅核验并完成属于本运行的已集成子任务。
> - 进程退出后可通过 `npm run orch -- resume` 或对话中的 `switchboard_run_control(resume)` 拉起独立恢复进程：若服务端已提交完成或存在已持久化的有效 `pending_completion`，零重复模型调用直接对账/重放；否则通过显式 `resume` 递增 `run_epoch`、保留跨代历史与已消耗预算继续推进（暂停恢复不消耗修复预算）。

---

## 6. 网页工作台查看与隐私边界

打开 Switchboard 工作台并点击顶栏的 **「协同」** 标签，可随时观察（无需在网页手动建单或维护任务）：

- **运行与时间线**：查看每个阶段的实际模型（未核验时显示「模型未确认」）、耗时、预算使用、测试命令退出码、审计问题与定位、候选分支/SHA 与最终交付摘要。
- **模型与角色**：展示最近一次运行上报的脱敏提供商、角色与权限配置（不含本机路径与密钥）。
- **使用统计**：展示真实统计的运行数、首次通过率、返修次数、审计命中与各模型平均耗时；订阅或接口未提供 Token / API 费用时一律显示「未知」，绝不编造数字。
- **共享项目隐私**：在多人共享项目中，详细运行报告与时间线默认仅对发起人本人可见（其他成员返回 403 提示）。
