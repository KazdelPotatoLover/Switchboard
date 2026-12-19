# Preflight

**Air traffic control for coding agents.**

Preflight 是多人使用多个编程 Agent（Antigravity / Codex / dsh 等）开发同一个项目时的共享协作层。成员直接在自己的编程对话中提需求与反馈；Agent 通过 MCP 自动登记工作、发现同伴、减少重复投入、协调分工，并共享成功经验、失败尝试及用户否定的方向与适用条件。网页画板以观察和追溯为主，人的常规写操作只需创建或编辑项目。

当前版本同时支持：
1. **普通对话协作入口（主线）**：通过 `npm run client:setup` 一次接入、`preflight_begin_work` 直接从对话开工（不要求先在网页录入目标或设置 `ready`），配合可选本地 stdio→HTTP 桥接（`npm run client:bridge`）提供断线补传与空闲租约释放。
2. **可选受控执行适配器**：`npm run agent:start` 消费既有就绪目标与依赖，由适配器维护心跳、计划中断、租约核验与会话恢复。

> **能力边界说明**：MCP 协议自身无法截获客户端未暴露的全部用户消息；直接 HTTP 模式依赖模型遵守项目规则，本地桥接只声明“已捕获并写入私有日志的摘要可离线补传”。当前进展、声明文件范围和验证均来自 Agent 上报，尚未实现 Git Observer、CI/GitHub 自动同步、Embedding/向量检索、Policy、文件锁、SSE 推送或自动合并。“已报告完成”不等于代码已合并或通过独立 CI。

## 已实现

- **22 个真实 MCP 工具**（以 `tools/list` 为准），使用带 Bearer 认证的 Streamable HTTP；不同成员连接同一个服务器与 PostgreSQL。
- **普通对话开工与意图维护**：`preflight_begin_work` 原子登记对话来源目标与未认领任务并返回同项目相关工作及相关性排序知识；`preflight_update_intent` 仅允许修改本人对话意图；`npm run client:setup` 识别 Git 远端、校验服务器与项目，并生成可重复更新的受管规则块与客户端连接配置。
- **离线补传与租约维护桥接**：`npm run client:bridge` 提供 stdio→HTTP MCP 桥接、脱敏本地日志（按客户端隔离）、安全幂等队列重放、有状态写操作断线防盲重放，以及空闲/退出自动释放租约。
- **查重、认领期协调与关系有效期**：基于目标/验收、文件与模块、错误指纹、根因发现与已完成结果给出可解释匹配及复用指引；在仓库事务锁内对活跃高置信重复候选返回 `COORDINATION_REQUIRED`（文件重叠本身不阻止认领）；关系记录绑定范围/定义摘要并支持 `supersedes_id` 纠正，保留历史且禁止单方覆盖同伴有效责任。
- **按相关性排序的历史知识**：`preflight_begin_work` 与 `preflight_get_context` 按文件/模块（30%）、错误指纹（25%）、需求验收相似度（20%）、采用/复验/反驳证据（15%）、时间与版本适用性（10%）排序同项目知识（缺失特征记 0 分），明确区分撤回/替代/反驳，保留未知原因 `null`；同时保留按时间游标分页的 `preflight_search_findings`。
- **多人协作画板**：HiDPI HTML5 2D Canvas 观察画板；热点文件（≥3 项活跃工作）自动聚合成单节点使重叠连线呈线性增长 `O(N)`；按协调状态对重叠告警分级（尚未协调 / 等待回应 / 已分工 / 已复用）；提供画板检索定位、成员/模块筛选、热点文件与关系追溯抽屉，以及基于时间感知 ETag 的 `304 Not Modified` 增量轮询。
- **主责任租约与大规模快照正确性**：原子认领、10 分钟租约、续期/释放/过期接管、旧 epoch fencing；项目快照先按项目过滤再分页，暴露明确截断标记与续读提示，汇总计数与目标完成度基于完整数据库事实计算；受控适配器通过 `preflight_get_context` 直接按任务 ID 核验租约。
- **Agent 间工程协商与可靠推进**：每项受影响工作提交方案与证据，一致后自动记录共识；最多三轮分歧或超时转为隔离建议；写操作幂等、乐观版本校验、仓库/项目隔离与凭据脱敏。

## 本地启动

需要 Node.js **22.13+**、npm **11**、Docker 和 Docker Compose。所有命令在仓库根目录执行。

```bash
# 使用 lockfile 安装依赖；已安装 npm 11 也可以直接 npm ci
npx --yes npm@11 ci

# 生成私有本地配置；可传入其他仓库名
npm run setup -- KazdelPotatoLover/preflight
docker compose up -d --wait
npm run db:migrate
npm run dev
```

工作台：[http://localhost:3000](http://localhost:3000)。MCP 地址：`http://localhost:3000/mcp`。

初始化会生成 `.env`、`.preflight/auth.json` 和 `.preflight/client-tokens.json`，均被 Git 忽略。查看私有的 `client-tokens.json`：`human` 令牌用于工作台登录，各 `agent` 令牌分发给对应成员的编程客户端。初始化拒绝覆盖已有配置。

生产构建与启动：

```bash
npm run build
npm start
```

## 普通对话接入（推荐）

先在工作台创建项目（或直接使用已有项目），然后在目标代码仓库目录运行一次接入向导：

```bash
npm run client:setup -- --server http://127.0.0.1:3000 --token-env PREFLIGHT_AGENT_TOKEN
```

向导会自动识别 Git 远端、验证服务端连通性与工具列表、在多项目时引导选择，并写入：
- `.preflight/connection.json`（仅保存地址、仓库、项目 ID 与令牌环境变量名，不保存明文令牌，权限 `0600`）
- `AGENTS.md` 中的受管协作规则块（保留原有规则，可重复更新或用 `--revoke` 撤销）
- 对应的 Codex CLI / HTTP MCP 配置片段（或可选接入本地可靠桥接 `npm run client:bridge`）

检查连接与撤销接入：

```bash
npm run client:setup -- --check
npm run client:setup -- --revoke
```

详细接入与可靠桥接说明见[普通对话接入文档](docs/implementation/client-onboarding.md)、[客户端可靠桥接说明](docs/implementation/client-reliability.md)与[多客户端配置指南](docs/implementation/multi-app-mcp-setup.md)。

支持 HTTP MCP 的客户端也可直接配置：

```json
{
  "mcpServers": {
    "preflight": {
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer <your-agent-token>"
      }
    }
  }
}
```

跨机器协作时，团队成员连接同一个部署地址；远程运行请配置 `PREFLIGHT_HOST`、`PREFLIGHT_ALLOWED_HOSTS`、HTTPS 反向代理及 `PREFLIGHT_SECURE_COOKIES=true`，切勿将数据库端口暴露到公网。

## MCP 工具列表（22 个）

| MCP 工具 | 用途 |
| --- | --- |
| `preflight_begin_work` | 从用户对话直接登记就绪目标与未认领任务，返回相关工作与相关性排序知识 |
| `preflight_update_intent` | 更新本人对话目标的标题、描述、验收条件或暂停/取消状态 |
| `preflight_record_feedback` | 记录用户否定方向、测试失败或撤回/替代结论，附适用条件与可为空的原因 |
| `preflight_record_relation` | 声明或确认同项目工作关系（含 `supersedes_id` 纠正与依赖检查） |
| `preflight_record_feedback_use` | 记录当前工作对历史知识/否定的采用结果（`adopted` / `not_applicable` / `retest` / `refuted`） |
| `preflight_manage_session` | 订阅项目、心跳、恢复或关闭受控运行实例 |
| `preflight_get_updates` | 读取仍未确认的可靠项目更新 |
| `preflight_ack_updates` | 确认更新处理结果（`handled` / `waiting` / `stopped` / `superseded`） |
| `preflight_get_project` | 查询共享目标、工作、阻塞决策、截断标记与最近动态 |
| `preflight_manage_project` | 人类成员创建或编辑项目及规划授权 |
| `preflight_manage_milestone` | 创建/编辑里程碑、计划日期与归档 |
| `preflight_manage_goal` | 规划者编辑目标、验收、优先级、责任人与计划状态 |
| `preflight_manage_work` | 修改任务定义、子任务验收与同项目依赖 |
| `preflight_manage_claim` | 认领、续期或释放任务主责任租约（含高置信重复协调与 `same_work` 检查） |
| `preflight_search_findings` | 按时间排序与游标分页检索历史知识及纠正链 |
| `preflight_register_goal` | 登记团队目标及验收条件 |
| `preflight_start_work` | 在既有目标下提议/认领子任务，或显式加入已有工作 |
| `preflight_get_context` | 读取目标、相关工作（含已完成复用指引）、相关性排序知识、关系与协商 |
| `preflight_publish_findings` | 发布精简的观察、假设、根因、约束、测试结果或修改摘要 |
| `preflight_report_progress` | 报告阶段、声明文件范围、错误指纹、验证证据与关系反馈 |
| `preflight_propose_decision` | 提出带选项、取舍和影响范围的工程协商 |
| `preflight_review_decision` | 受影响工作提交接受/异议与证据，达成一致后自动记录共识 |

所有写工具必须带 UUID `request_id`，同一操作重试复用该 ID；带乐观锁的操作需提供 `expected_version`。MCP 不提供人类裁决工具。

## 可选：受控自动推进适配器

这是消费既有就绪目标的可选受控运行方式，适合无人值守批处理，但不替代普通对话协作。

```bash
PREFLIGHT_PROJECT_ID=<project-uuid> PREFLIGHT_MEMBER=<member> npm run agent:start
```

适配器为每个成员在 `.preflight/workspaces/` 创建独立 worktree，通过 `preflight_get_context` 直接核验活跃租约，首轮提供精简项目概览、后续轮次只注入当前任务与直接依赖/高相关知识（始终保留暂停/取消、租约变化和未确认更新），并在服务不可达无法确认租约时暂停写入。

## 验证与 CI

全部非真实模型账号验证已收口为单一命令（亦由 `.github/workflows/ci.yml` 在 Node 22.13+、npm 11、PostgreSQL 16 和 Chromium 下运行）：

```bash
npx playwright install chromium
npm run verify
```

`npm run verify` 依次执行：`typecheck`、`lint`、`test`（Vitest 单元测试）、`build`、`test:integration`、`test:management`、`test:knowledge`、`test:conversation`、`test:onboarding`、`test:bridge-faults`、`test:dedup`、`test:knowledge-ranking`、`test:truncation`、`test:perf`、`test:reliability`、`test:runtime-faults`、`test:ui`、`test:management-ui`、`test:canvas-scale`。所有数据库测试均使用随机 schema 并在结束时清理。

查看协作效果脱敏统计（仅统计持久化关系、复用与反馈采用证据，不把候选命中数计为节省次数）：

```bash
npm run metrics:report
```

真实模型端到端试验另行运行 `npm run test:client`、`npm run test:agents`、`npm run test:runtime-real`，会使用本机模型账号额度。模拟客户端与故障注入测试不能替代真实模型试验。

## 文档索引

- [产品说明](docs/product-spec.md)：对话驱动的 Agent 协作定位、知识共享与看板边界。
- [对话驱动协作改造计划](docs/plans/conversation-first-collaboration.md)：演进路线与能力边界。
- [普通对话接入说明](docs/implementation/client-onboarding.md)与[客户端可靠桥接说明](docs/implementation/client-reliability.md)。
- [对话入口实现](docs/implementation/conversation-entry.md)与[多客户端配置指南](docs/implementation/multi-app-mcp-setup.md)。
- [开发说明](docs/development-guide.md)：架构、协议、数据约束与测试。

[Apache-2.0 License](LICENSE)
