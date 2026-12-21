# Switchboard 多模型协同：小规模真实模型试运行准备方案

> **文档性质**：本文件仅为**真实模型试运行前的准备与操作手册**。按第四轮稳定性修复边界约束，本文档编写期间**未调用任何真实付费/个人订阅模型**，未接触日常生产或开发数据库，也未修改任何官方客户端。
> **前置基线**：已完成第四轮稳定性修复（R19–R24 + 迁移 `015` + 组合场景 J–Q + `npm run verify` 全量通过）。所有命令、路径与配置键均以本仓库当前真实实现为准。

---

## 1. 试运行前提与安全红线

1. **绝不在日常工作仓库或日常数据库上直接试跑**：必须使用独立的试验 Git 仓库（带本地测试命令）以及独立的 Switchboard 项目与凭据（建议独立隔离服务或独立试验项目）。
2. **保持公司 GPT API 默认关闭**：确认 `.switchboard/orchestration.json` 中 `providers.company_gpt.enabled` 为 `false`，避免误触公司付费接口。
3. **官方账号合规**：仅使用本机同一操作系统环境（Linux / WSL 或 Windows）内已通过官方流程登录的 `agy`（Antigravity CLI）与 `codex`（Codex CLI），不提取或复制任何 OAuth Token / Cookie，不修改官方客户端。
4. **先离线诊断，再在线只读探测，最后小预算写操作**：严格按本文第 15 节的五个阶段逐级推进，每阶段确认无异常后再进入下一阶段。
5. **所有 CLI 命令均在 Switchboard 仓库根目录执行**，通过 `--cwd "$PILOT_REPO"` 指定试验仓库；且先将 `.switchboard/` 加入试验仓库的 `.gitignore`。

---

## 2. Antigravity ACP 本机接入检查

1. 在与 Switchboard 执行器**同一操作系统环境**中确认 `agy` 已安装并在 `PATH` 中：
   ```bash
   which agy
   agy --version
   ```
2. 确认已在官方 Antigravity 客户端完成登录（不要把 Windows 侧登录缓存复制到 WSL2）。
3. Switchboard 通过 [AntigravityACPAdapter](../../src/adapter/antigravity.ts) 启动 `agy acp`（标准 stdio JSON-RPC 2.0），按以下顺序工作：
   - `initialize` → `session/new` → `session/set_config_option`（选择目标模型并核对返回的 `currentValue`）→ `session/prompt` / `session/request_permission` / `session/cancel`。
   - 若真实返回的模型名与配置不符，适配器直接报 `model_mismatch` 并停止，不会静默替换模型。
   - 若遇到额度耗尽或未登录，直接停止并暂停于 `waiting_input`，不会静默切换账号或回退至公司 API。
4. 参考官方配置键（见 [templates/orchestration/config.example.json](../../templates/orchestration/config.example.json)）：
   ```json
   "antigravity": {
     "kind": "antigravity_acp",
     "enabled": true,
     "binary": "agy",
     "args": ["acp"],
     "billing_mode": "subscription"
   }
   ```

---

## 3. Codex 官方客户端接入检查

1. 在同一操作系统环境中确认官方 `codex` CLI 已安装并支持 App Server：
   ```bash
   which codex
   codex --version
   codex app-server --help
   ```
2. 确认已在当前环境完成官方 `codex` 登录。
3. Switchboard 通过 [CodexAppServerAdapter](../../src/adapter/codex-orchestration.ts)（复用 [src/adapter/codex.ts](../../src/adapter/codex.ts)）启动 `codex app-server --listen stdio://`：
   - 对 `plan_reviewer` 与 `auditor` 等 `read_only` 角色严格传入 `sandbox: "read-only"`，绝不传递 `writable_roots`。
   - 对空回复或仅包含压缩检查点的输出直接判定 `invalid_output`，不会误判为审计通过。
4. 默认配置项：
   ```json
   "codex": {
     "kind": "codex_app_server",
     "enabled": true,
     "binary": "codex",
     "args": ["app-server", "--listen", "stdio://"],
     "billing_mode": "subscription"
   }
   ```

---

## 4. 模型发现与实际模型名核对

**切勿盲目沿用模板里的占位/默认模型名而不核对真实返回值**，因为 `AntigravityACPAdapter` 与 `CodexAppServerAdapter` 都会核验实际模型名（`model_verified`），不匹配会直接触发 `model_mismatch`。

1. 先执行**零网络、零额度消耗**的离线诊断，确认二进制路径、配置 Schema 与环境变量：
   ```bash
   npm run orch -- doctor --cwd "$PILOT_REPO"
   ```
2. 再显式执行**在线只读探测**（仅握手并调用模型发现，不执行任何编码或写入任务）：
   ```bash
   npm run orch -- doctor --cwd "$PILOT_REPO" --online
   ```
3. 检查输出 JSON 中每个 provider 的：
   - `installed`: `true`
   - `authenticated`: `true`
   - `status`: `"ready"`
   - `discovered_models`: 记录真实返回的模型 `id` / `value`（例如 Antigravity ACP `model` 配置项的实际选项值，以及 Codex `model/list` 返回的 `id`）。
4. 将 `.switchboard/orchestration.json` 中 `models.<profile>.model_id` 校准为 `discovered_models` 中真实存在的精确值，随后执行脱敏摘要核对：
   ```bash
   npm run orch -- models --cwd "$PILOT_REPO"
   ```

---

## 5. Neon、Hydrogen、Helium、GPT 的角色配置方式

在 `$PILOT_REPO/.switchboard/orchestration.json` 中，角色与模型通过 `models` 和 `roles` 解耦映射（参考 [templates/orchestration/config.example.json](../../templates/orchestration/config.example.json)）：

| 逻辑角色 (`roles.*`) | 默认模型配置 (`model_profile`) | 所属提供商 | 权限模式 (`access_mode`) | 职责 |
| --- | --- | --- | --- | --- |
| `planner` | `neon`（Antigravity `Gemini Neon` 或实测发现值） | `antigravity` | `read_only` | 需求分析、架构规划、测试映射与并行拆分 |
| `plan_reviewer` | `gpt`（Codex `gpt-5` 或实测发现值） | `codex` | `read_only` | 独立方案审查，检查范围边界与可测性 |
| `implementer_backend` | `hydrogen`（Antigravity `Gemini Hydrogen` 或实测发现值） | `antigravity` | `workspace_write` | 后端实现、串行默认实现与问题修复 |
| `implementer_frontend` | `helium`（Antigravity `Gemini Helium` 或实测发现值） | `antigravity` | `workspace_write` | 前端/常规实现（串行可通过 `--implementer implementer_frontend` 指定） |
| `auditor` | `gpt`（Codex `gpt-5` 或实测发现值） | `codex` | `read_only` | 独立全新只读线程代码审计与复审 |

安全约束检查要点：
- 所有角色保持 `"allow_fallback": false`（禁止额度不足时静默切模型）。
- `planner`、`plan_reviewer`、`auditor` 保持 `supports_write: false` / `access_mode: "read_only"`。
- `providers.company_gpt.enabled` 保持 `false`。
- 可选扩展：若为提供商显式设置了 `allowed_models` 数组，需同步包含校准后的 `model_id`。

---

## 6. 独立试验仓库准备

建议创建一个体积小、无敏感内容、测试执行在 5 秒内完成的独立试验仓库：

```bash
export PILOT_REPO=/tmp/switchboard-pilot-repo
mkdir -p "$PILOT_REPO/src" "$PILOT_REPO/tests"
cd "$PILOT_REPO"
git init -b main
cat > .gitignore << 'EOF'
.switchboard/
node_modules/
EOF
cat > package.json << 'EOF'
{
  "name": "switchboard-pilot-sample",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test tests/*.test.mjs"
  }
}
EOF
cat > src/math.mjs << 'EOF'
export function add(a, b) {
  return a + b;
}
EOF
cat > tests/math.test.mjs << 'EOF'
import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/math.mjs';

test('add sums two numbers', () => {
  assert.equal(add(1, 2), 3);
});
EOF
git add .
git commit -m "chore: initial pilot repo"
```

在 Switchboard 仓库根目录完成试验项目绑定与协同初始化（假设你已在目标 Switchboard 服务创建了独立的 `pilot` 项目并签发了专用 Agent Token）：

```bash
# 在 Switchboard 仓库根目录执行
read -rsp 'Pilot Agent Token: ' SWITCHBOARD_AGENT_TOKEN && echo
export SWITCHBOARD_AGENT_TOKEN

# 1. 绑定本地试验仓库（写入 $PILOT_REPO/.switchboard/connection.json）
npm run client:setup -- --cwd "$PILOT_REPO" --server http://127.0.0.1:3000/mcp
npm run client:setup -- check --cwd "$PILOT_REPO"

# 2. 初始化协同配置（权限 0600，自动写入 .switchboard/orchestration.json）
npm run orch -- init --cwd "$PILOT_REPO" --enable
```

编辑 `$PILOT_REPO/.switchboard/orchestration.json` 的 `workspace` 与 `test_commands`（注意**不要在 `args` 中使用 shell 元字符**，如 `|`, `;`, `&`, `(`, `)`, `$`）：

```json
"workspace": {
  "allowed_write_paths": ["src", "tests"],
  "deny_write_paths": [".env", ".switchboard", ".git"],
  "allow_checkpoint_commits": true,
  "branch_prefix": "codex/run-",
  "worktrees_dir": ".switchboard/worktrees"
},
"test_commands": [
  {
    "id": "unit",
    "label": "Node Built-in Unit Tests",
    "command": "node",
    "args": ["--test", "tests/math.test.mjs"],
    "timeout_seconds": 30,
    "env_allowlist": [],
    "covers_all_criteria": true
  }
],
"default_test_command_ids": ["unit"]
```

---

## 7. 最小串行开发任务示例

1. 通过日常编程对话（连接同一试验项目的 MCP）登记一个最小任务，例如：
   - 标题：`Add clamp(value, min, max) helper to src/math.mjs`
   - 验收条件（2 条）：
     1. `src/math.mjs exports clamp(value, min, max) clamping values to [min, max]`
     2. `tests/math.test.mjs verifies clamp below min, inside range, and above max without breaking add()`
   - 若采用对话桥接入口，可直接由桥接触发 `switchboard_run_start`；若采用本机 CLI 显式观测试跑，记录返回的 `change_id` 后执行：
     ```bash
     npm run orch -- exec \
       --cwd "$PILOT_REPO" \
       --change-id "<change-uuid>" \
       --template standard \
       --implementer implementer_backend
     ```
2. 如需测试 `Helium`，将 `--implementer implementer_backend` 换为 `--implementer implementer_frontend`。
3. 如需使用自定义配置文件而不改默认文件，可加 `--config /abs/or/rel/path/to/config.json`（路径会持久化进运行日志，后续 `resume` 自动沿用，并在每次写入/交付边界重新校验权限）。

---

## 8. 模型调用预算与最大修复次数建议

试运行初期建议收紧 `.switchboard/orchestration.json` 中的 `budgets`，降低意外消耗风险：

| 试运行阶段 | `max_minutes` | `max_model_tasks` | `max_plan_revisions` | `max_repairs` | `max_format_repairs_per_step` | `step_timeout_seconds` |
| --- | --- | --- | --- | --- | --- | --- |
| 阶段 2（最小串行） | `15` | `6` | `1` | `0`（首跑建议先设为 `0` 观察一次通过率）或 `1` | `1` | `180` |
| 阶段 3（测试失败 + 1 次修复 + 复审） | `15` | `8` | `1` | `1` | `1` | `180` |
| 阶段 4（暂停 + 改需求 + 恢复） | `20` | `10` | `1` | `1` | `1` | `180` |
| 阶段 5（双文件并行） | `20` | `10` | `1` | `1` | `1` | `240` |

> **R23 预算说明**：
> - `max_repairs: 0` 时，测试失败或审计退回会直接进入 `waiting_input`；在未修改代码且未调高预算前反复执行 `resume` 不会派发任何修复模型调用。
> - `max_repairs: 1` 时，仅允许批准 1 轮修复；若在该轮修复中途 `pause` 再 `resume`，系统复用已批准轮次而不重复扣减；若该轮修复后再次测试失败，预算耗尽并停在 `waiting_input`。

---

## 9. 查看规划、实现、审计的执行记录与提示词边界

### 9.1 已持久化的结构化记录（推荐首先检查）

1. **本地运行日志与控制队列**：
   - 主日志：`$PILOT_REPO/.switchboard/orchestration-runs/<run_id>.json`
   - 控制队列：`$PILOT_REPO/.switchboard/orchestration-runs/<run_id>.controls.json`
2. **CLI 查询命令**：
   ```bash
   # 列出所有本地运行
   npm run orch -- list --cwd "$PILOT_REPO"

   # 查看单次运行的完整状态、steps、events、pending_controls 与 scope_policy
   npm run orch -- status --cwd "$PILOT_REPO" --run-id "<run-uuid>"

   # 导出脱敏交付报告
   npm run orch -- export --cwd "$PILOT_REPO" --run-id "<run-uuid>"
   ```
3. **关键字段核对**：
   - `steps[]`：每一步的 `run_epoch`、`phase`（`planning` / `plan_review` / `implementing` / `testing` / `code_review` / `repairing`）、`attempt`、`subtask_id`、`role`、`requested_model`、`actual_model`、`model_verified`、`input_version`、`task_definition_version`、`status`、`candidate_sha`、`duration_ms`、`usage`、`artifact_summary`（完整结构化规划/审查/实现/测试/审计 JSON）。
   - `events[]`：时间线事件（含 `requirement.refreshed`、`policy.scope_changed`、`budget.repair_approved`、`run.resume_session_replaced`、`tests.passed`/`tests.failed` 等）。
4. **网页工作台**：打开 Switchboard 顶栏 **「协同」** 标签，查看服务端同步后的阶段时间线、实际模型名、测试退出码、审计问题定位与候选 SHA。

### 9.2 关于“实际发送给模型的完整提示词”的真实边界

- **当前真实实现说明**：出于隐私保护、凭证隔离与日志体积控制，Switchboard 的 `workflow_steps` 和 `.switchboard/orchestration-runs/<run_id>.json` **默认持久化的是每步的输入版本号（`input_version`、`task_definition_version`）、执行角色/模型与结构化输出摘要（`artifact_summary`），并不会将完整原始 Prompt 文本落盘或上传服务端**。
- 提示词构造逻辑位于 [src/orchestration/engine.ts](../../src/orchestration/engine.ts)（规划、方案审查、实现/修复、审计）与 [src/orchestration/parallel-runner.ts](../../src/orchestration/parallel-runner.ts)（并行子任务）。
- 在试运行中如需核对模型是否真正收到了最新需求与失败上下文：
  1. 核对 `steps[].input_version` 与 `steps[].task_definition_version` 是否等于最新服务端版本；
  2. 核对规划步骤 `artifact_summary.steps` / `verification_plan` 及审计步骤 `artifact_summary.reviewed_sha` / `summary` 是否准确反映最新验收与候选提交；
  3. 核对官方客户端自身会话历史（如 Codex 线程记录或 Antigravity 会话日志，若官方客户端保留本地记录）。

---

## 10. 检查模型是否意外重复调用

每次试运行结束后，按以下三处交叉核对：

1. **检查 `budget_usage` 与 `steps[]` 数量一致性**：
   ```bash
   node -e '
     const fs = require("node:fs");
     const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
     const modelSteps = j.steps.filter(s => s.phase !== "testing");
     console.log("state:", j.state, "run_epoch:", j.run_epoch);
     console.log("budget_usage:", j.budget_usage);
     console.log("model steps count:", modelSteps.length);
     console.table(modelSteps.map(s => ({
       epoch: s.run_epoch, phase: s.phase, attempt: s.attempt,
       subtask: s.subtask_id, role: s.role, actual: s.actual_model,
       verified: s.model_verified, status: s.status, ver: `${s.input_version}/${s.task_definition_version}`
     })));
   ' "$PILOT_REPO/.switchboard/orchestration-runs/<run-uuid>.json"
   ```
   - 理想一次通过的 `standard` 串行运行应严格只有 **4 次模型步骤**：`planning(1)` + `plan_review(1)` + `implementing(1)` + `code_review(1)`，且 `budget_usage.model_tasks === 4`、`budget_usage.repairs === 0`。
2. **核对服务端 `workflow_steps`**：确认服务端步骤数、代次（`run_epoch`）与本机日志完全一致，无同一 `(run_epoch, phase, attempt, subtask_id)` 重复记录。
3. **核对无残留子进程**：
   ```bash
   ps -ef | grep -E 'agy|codex' | grep -v grep
   ```
   运行结束后，由本轮执行器拉起的 `agy acp` / `codex app-server` 子进程应全部退出。

---

## 11. 安全执行暂停、取消与需求纠正

所有写控制命令都需要先从 `status` 获取当前的 `control_version`（防并发覆盖）：

```bash
# 查看当前 control_version 与状态
npm run orch -- status --cwd "$PILOT_REPO" --run-id "<run-uuid>"
```

1. **安全暂停（保留工作树与预算）**：
   ```bash
   npm run orch -- pause \
     --cwd "$PILOT_REPO" \
     --run-id "<run-uuid>" \
     --control-version <n> \
     --reason "人工核查中间产物"
   ```
2. **安全恢复（递增 `run_epoch`、保留已消耗预算与权限上限）**：
   ```bash
   npm run orch -- resume --cwd "$PILOT_REPO" --run-id "<run-uuid>"
   ```
3. **需求纠正或显式修订写权限（触发失效旧产物并重新规划）**：
   ```bash
   npm run orch -- correct \
     --cwd "$PILOT_REPO" \
     --run-id "<run-uuid>" \
     --control-version <n> \
     --objective "仅实现 clamp 边界处理，不改动 add()" \
     --scope "src,tests"
   ```
   - 注意：普通 `resume` 不会扩大已收窄或为空的写入权限；只有显式 `correct --scope ...` 才允许调整授权范围（且仍受本机当前 `workspace.allowed_write_paths` 与 `deny_write_paths` 约束）。
4. **安全取消与断网对账**：
   ```bash
   npm run orch -- cancel \
     --cwd "$PILOT_REPO" \
     --run-id "<run-uuid>" \
     --control-version <n> \
     --reason "中止本次试运行"
   ```
   - 若取消期间发生断网，本机将保持 `cancelling` 并保留 `pending_server_cancel`（绝不伪报 `cancelled`）；待网络恢复后运行幂等对账：
     ```bash
     npm run orch -- sync-cancel --cwd "$PILOT_REPO" --run-id "<run-uuid>"
     ```
   - 确认输出 `synced: true` 且 `state: "cancelled"`。

---

## 12. 工作树与候选提交的人工检查方式

Switchboard **默认不自动合并、不自动推送**。运行完成或暂停后，按以下步骤人工核验候选分支与工作树：

```bash
cd "$PILOT_REPO"

# 1. 确认主仓库工作区零污染
git status --short

# 2. 查看当前关联的隔离 worktree 与候选分支
git worktree list
git branch --list 'codex/run-*'

# 3. 核对候选分支提交历史与完整 diff（<branch> 取自 export 输出的 candidate_branch）
git log --oneline main..<branch>
git diff --stat main..<branch>
git diff main..<branch>

# 4. 在候选 worktree 内亲自复跑测试命令确认结果
cd "$PILOT_REPO/.switchboard/worktrees/<run-dir>"
node --test tests/math.test.mjs
```

---

## 13. 发生异常时的停止与恢复方式

| 异常现象 | 本地状态 (`state`) | 正确处理方式 |
| --- | --- | --- |
| 真实模型额度不足或认证失效 | `waiting_input` | 按 `waiting_reason` 检查官方客户端额度或重新登录；**不要强行绕过限制**；确认恢复后再执行 `npm run orch -- resume` |
| 执行器运行中修改了配置或权限收窄导致越界 | `waiting_input` | 先检查工作树改动与 `.switchboard/orchestration.json` 权限配置；如属预期调整，修复配置或执行 `correct --scope ...` 后再 `resume` |
| 完成请求发送时网络中断或响应丢失 | `finalizing`（保留 `pending_completion`） | 网络恢复后直接运行 `npm run orch -- resume --cwd "$PILOT_REPO" --run-id "<run-uuid>"`（零重复模型调用重放/对账） |
| 执行器进程异常崩溃且存在 `running` 步骤 | 首次 `resume` 会先停在 `waiting_input` | 先按第 12 节检查工作树 `HEAD` 与未提交文件；确认无重复副作用后再执行第二次 `resume` 继续 |
| 取消/暂停期间无法确认子进程已停止，或会话/租约权威丢失 | `recovery_required` | 先用 `ps -ef` 确认无残留 `agy`/`codex`/测试子进程（必要时手工结束隔离进程），检查工作树状态后选择 `resume` 或 `cancel` + `sync-cancel` |
| 取消时断网导致服务端未确认 | `cancelling`（保留 `pending_server_cancel`） | 恢复网络后运行 `npm run orch -- sync-cancel --cwd "$PILOT_REPO" --run-id "<run-uuid>"` |
| 任务已完成但有未同步的 Findings / 反馈记忆 | `completed`（`pending_memory_writes` 中有 `synced: false`） | 恢复网络后运行 `npm run orch -- sync-memory --cwd "$PILOT_REPO" --run-id "<run-uuid>"`（零模型调用、幂等补传并保持 `completed` 终态） |

---

## 14. 分阶段试运行执行路径（5 个阶段）

### 第一阶段：只读能力检查与模型发现（零代码改动）
- **目标**：验证 `agy acp` 与 `codex app-server` 在本机真实认证、握手与模型发现。
- **操作**：
  1. 执行 `npm run orch -- doctor --cwd "$PILOT_REPO"`（离线通过）。
  2. 执行 `npm run orch -- doctor --cwd "$PILOT_REPO" --online`（记录真实 `discovered_models`）。
  3. 校准 `.switchboard/orchestration.json` 中的 `model_id` 后执行 `npm run orch -- models --cwd "$PILOT_REPO"`。
  4. 可选：登记一个只读审计任务，以 `--template audit_only` 验证 GPT 只读审计与 `waiting_input` 安全停止（不改任何代码、不越权 `completed`）。
- **通过门槛**：两个官方客户端 `authenticated: true`、`status: "ready"`，无 `model_mismatch`，零工作区写入。

### 第二阶段：单文件小需求串行开发（`standard`）
- **目标**：跑通 Neon 规划 → GPT 审方案 → Hydrogen 实现 → 本地 `node --test` → GPT 独立审计 → 原子交付。
- **操作**：按第 7 节执行 `clamp()` 小需求，`max_repairs` 设为 `0`（或 `1`）。
- **通过门槛**：
  - 4 个模型步骤全部 `model_verified: true` 且 `actual_model` 与配置一致；
  - `budget_usage.model_tasks === 4`（无意外重复调用）；
  - `git status --short` 在主仓库为空，候选分支 `git diff main..<branch>` 仅修改 `src/math.mjs` 与 `tests/math.test.mjs`；
  - 本机日志、服务端运行与数据库任务均为 `completed` 且 0 残留租约。

### 第三阶段：测试失败、一次修复及 GPT 再审计
- **目标**：验证真实测试失败后能精准把 `Failing Test Report` 传给实现模型，仅消耗 1 次修复预算并通过 GPT 复审。
- **操作**：
  1. 配置 `budgets.max_repairs: 1`。
  2. 准备一个带明确边界用例（例如 `tests/math.test.mjs` 预先包含一条针对 `clamp` 反转区间或 NaN 处理的失败测试，或由需求明确要求修复已有失败断言）的小任务并运行 `standard`。
- **通过门槛**：
  - 首次测试失败后记录 `budget.repair_approved`（`round: 1`），`repairing` 步骤完成后复跑测试通过、GPT 重新审计通过；
  - `budget_usage.repairs <= 1`，不存在越权超额修复；
  - 若人为将 `max_repairs` 设为 `0` 且测试失败，连续 `resume` 两次验证实际修复模型调用次数为 `0`。

### 第四阶段：暂停、修改需求、恢复
- **目标**：验证真实模型在运行中被安全暂停、需求修改后重规划、以及恢复不重复计费或扩大权限。
- **操作**：
  1. 启动一个串行任务，在观察到规划完成进入实现（或实现进行中）时执行 `npm run orch -- pause`。
  2. 确认运行安全进入 `paused` 且无残留活动子进程。
  3. 通过 `switchboard_manage_work` 更新任务验收（或通过 `npm run orch -- correct` 调整目标/范围）。
  4. 执行 `npm run orch -- resume`，观察 `run_epoch` 从 `1` 升至 `2`，以最新定义完成重规划、实现、测试与审计。
- **通过门槛**：
  - 暂停耗时可控且未进入异常双写；
  - 恢复后所有下游步骤 `input_version` / `task_definition_version` 均对齐最新定义；
  - 最终交付以最新定义版本完成，无旧代次残留租约。

### 第五阶段：两个互不重叠文件的并行开发（`parallel_split`）
- **目标**：验证真实多模型（如 Hydrogen 负责 `src/format.mjs`、Helium 负责 `src/validate.mjs`）在独立 Worktree 并行实现、按序集成、统一测试与 GPT 整体审计。
- **操作**：
  1. 准备 2 个互不重叠模块的明确需求与各自单元测试，配置 `workspace.allow_checkpoint_commits: true`。
  2. 执行 `npm run orch -- exec --cwd "$PILOT_REPO" --change-id "<change-uuid>" --template parallel_split`。
- **通过门槛**：
  - 规划拆分出两个目录/文件互斥的子任务；
  - 两个子任务各自在独立 Worktree 完成并集成到集成工作树，服务端 `workflow_run_subtasks` 与 `changes.parent_run_id` 完整对应；
  - 全量测试与 GPT 审计通过，父子任务原子完成，0 残留租约与子进程。

---

## 15. 试运行成功标准

全部满足以下条件方可视为小规模真实模型试运行通过：

1. 五个阶段按序完成，无静默模型替换（`model_verified` 全为 `true`）、无跨权限写入、无静默切换公司 API。
2. 每次运行的本机日志状态、服务端 `workflow_runs.state` 与 `changes.status` 严格一致，结束后项目活跃租约数为 `0`。
3. 无意外重复模型调用，`budget_usage` 与 `steps[]` 严格吻合。
4. 暂停、恢复、纠正、取消（含断网后的 `sync-cancel`）均能在真实客户端中断下正确收敛，无残留 `agy`/`codex`/测试进程。
5. 所有候选改动隔离在 `codex/run-*` 分支与 `.switchboard/worktrees/` 中，主工作目录始终干净。

---

## 16. 试运行失败后的清理与回退方案

若任一阶段失败或需要彻底重置试验现场，按以下步骤安全清理（**仅针对试验仓库 `$PILOT_REPO`，绝不操作日常业务仓库**）：

```bash
# 1. 若有未确认取消的运行，先对账释放服务端租约
npm run orch -- list --cwd "$PILOT_REPO"
# 对仍未结束的 run_id 执行取消与对账：
# npm run orch -- cancel --cwd "$PILOT_REPO" --run-id "<run-uuid>" --control-version <n> --reason "pilot cleanup"
# npm run orch -- sync-cancel --cwd "$PILOT_REPO" --run-id "<run-uuid>"

# 2. 检查并确认没有由试验启动的孤儿模型进程
ps -ef | grep -E 'agy|codex' | grep -v grep

# 3. 清理试验仓库内的隔离 worktree 与候选分支
cd "$PILOT_REPO"
git worktree list
# 对每个 .switchboard/worktrees/* 条目执行：
# git worktree remove --force "$PILOT_REPO/.switchboard/worktrees/<dir>"
git worktree prune
git branch --list 'codex/run-*' | xargs -r git branch -D

# 4. 如需撤销试验仓库的本地 Switchboard 接入（在 Switchboard 仓库根目录执行）
# npm run client:setup -- revoke --cwd "$PILOT_REPO"

# 5. 若试验仓库完全是一次性 /tmp 目录，确认无需要保留的日志后再删除
# rm -rf "$PILOT_REPO"
```

服务端清理：可在 Switchboard 网页工作台将试验项目的对应任务标记放弃或归档整个试验项目，并在账号设置中吊销试验专用 Agent 凭据，不影响任何日常项目与数据。
