# Switchboard

[![CI](https://github.com/KazdelPotatoLover/switchboard/actions/workflows/ci.yml/badge.svg)](https://github.com/KazdelPotatoLover/switchboard/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**面向个人开发者的多模型 AI 编程协同平台（同时完整保留多人自托管协作与项目隔离能力）。**

你可以在日常编程对话中说「用协同模式修复登录超时，保持现有接口」，由 Switchboard 本地执行器组织多个官方模型完成规划（如 Neon）、方案审查（如 GPT）、隔离 Worktree 实现（如 Hydrogen / Helium）、本地确定性测试、独立只读审计、问题返修与长期记忆沉淀；也可以继续按原有模式让多位开发者的编程 Agent 在同一项目中共享工作进展、查重和用户反馈。

[单人多模型协同](#单人多模型协同模式) · [自托管多用户部署](#自托管多用户部署推荐) · [本机快速开发](#本机快速开发local-模式) · [接入编程客户端](#接入编程客户端) · [协同接入指南](docs/orchestration-guide.md) · [MCP 工具速查](docs/mcp-tools.md) · [开发与验证](#开发与验证)

![协作画板示例，按模型查看登录服务的分工、依赖和用户反馈的采用情况](docs/assets/collaboration-board.png)

画板按**模型名**展示和筛选工作，成员账号用于权限和追溯。普通任务取客户端上报的模型名，缺失时显示「模型未上报」。多模型任务按实际执行阶段展开，筛选任一已核实的参与模型都能找到该任务。点阶段查看尝试和结果，点「查看执行历史」查看整次运行。未核实的模型显示「模型待确认」，本地测试不算模型，命令通过不代表交付完成。截图使用演示数据。

## 一次协作怎么发生

| 阶段 | Agent 可以做什么 |
| --- | --- |
| 收到需求 | 登记本次对话的目标和工作。用户补充「只改浏览器端」时更新原目标。 |
| 开始调查 | 查看同项目的相似工作、历史结论和失败尝试。仅修改同一文件不会阻止认领。 |
| 协调分工 | 遇到已认领的高置信重复候选时先核对证据，记录分工、依赖或复用关系。任务范围改变后重新判断。 |
| 收到反馈 | 记录用户否定的方案、原因和适用条件。更正保留历史，同伴可以说明采用或不适用的理由。 |
| 汇报结果 | 关联提交、验证命令和验收证据。网页展示协作关系、风险与事件记录。 |

网页主要用于账号与项目管理、邀请协作成员、签发个人 Agent 凭据以及观察协作进展。日常开工无需手填目标、设置就绪状态或人工拆任务。涉及相互矛盾的用户要求时，各自的 Agent 回到原对话澄清。

## 单人多模型协同模式

Switchboard 支持由**本地执行器**作为唯一调度者，通过官方接口驱动多个不同模型协同完成开发（默认关闭，开启后不影响原有单 Agent 或多人协作）：

- **官方客户端适配器**：[AntigravityACPAdapter](src/adapter/antigravity.ts)（官方 `agy acp`）、[CodexAppServerAdapter](src/adapter/codex-orchestration.ts)（官方 `codex app-server` 独立只读审计）与默认关闭的 [CompanyGPTAPIAdapter](src/adapter/company-gpt.ts)（严格白名单只读）。不提取 OAuth 令牌、不修改官方客户端运行时、不静默切换付费渠道。
- **角色与模型解耦**：通过 `.switchboard/orchestration.json`（参考 [config.example.json](templates/orchestration/config.example.json)）配置提供商、模型、角色、预算与允许的本地测试命令。
- **串行与并行模板**：支持 `standard`（规划 → 方案审查 → 实现 → 本地测试 → 独立只读审计 → 返修）、`quick_fix`、`audit_only` 与 `parallel_split`（多 Git Worktree 并行实现与集成审计）。
- **验证与证据绑定**：测试由本地确定性命令执行；代码或需求变更会自动使旧测试与审计失效；网页「协同」抽屉展示阶段、实际模型（未确认时显示「模型未确认」）、审计问题与真实统计。

```bash
# 初始化并离线诊断本机官方客户端与环境（不消耗模型额度）
npm run orch -- init --cwd /path/to/your-repo --enable
npm run orch -- doctor --cwd /path/to/your-repo
npm run orch -- models --cwd /path/to/your-repo
```

完整安装、官方客户端（Antigravity / Codex）接入、自然语言控制指令与安全边界见 [单人多模型协同指南](docs/orchestration-guide.md)；小规模真实模型试运行准备手册见 [真实模型试运行准备方案](docs/plans/orchestration-real-model-pilot.md)。

## 运行模式

Switchboard 支持两种显式隔离的运行模式（由 `SWITCHBOARD_AUTH_MODE` 控制，不静默回退）：

- **`accounts`（推荐，生产多用户自托管）**：持久化多用户账号（邀请制注册、Argon2id 密码散列、PostgreSQL 浏览器会话）、默认私有项目、成员邀请与角色权限（`owner` / `member`）、每用户每项目独立 Agent 凭据，不同用户即使绑定同一 Git 仓库也严格隔离。
- **`local`（本机快速开发/兼容模式）**：基于本地 `.switchboard/auth.json` 文件令牌的单团队开发模式。

## 自托管多用户部署（推荐）

在独立 Linux 服务器上通过 Docker Compose 部署，支持多人共同使用，编程 Agent 继续运行在各自开发机上。完整部署、HTTPS 反向代理（Caddy / Nginx）、备份恢复和升级回滚步骤见 [生产部署指南](docs/deployment-guide.md)。

```bash
cp deploy/.env.prod.example .env.prod
chmod 600 .env.prod
# 编辑 .env.prod，设置 POSTGRES_PASSWORD、SWITCHBOARD_PUBLIC_ORIGIN、SWITCHBOARD_ALLOWED_HOSTS

docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --wait db
docker compose -f docker-compose.prod.yml --env-file .env.prod --profile tools run --rm --build migrate
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --wait app

# 签发首个一次性注册邀请票据
docker compose -f docker-compose.prod.yml --env-file .env.prod --profile tools run --rm admin \
  invite create --note "first user" --ttl-hours 72
```

注册、创建私有项目、邀请同伴和签发 Agent 凭据的详细步骤见 [用户与协作使用指南](docs/user-guide.md)。

## 本机快速开发（`local` 模式）

下面以本机开发为例，需要 Node.js 24 LTS（兼容 22.13+）、npm 11 和 Docker Compose。

```bash
git clone https://github.com/KazdelPotatoLover/switchboard.git
cd switchboard
npm ci

# 将 owner/repo 替换为团队实际协作仓库的 Git 远端路径（也支持 --mode accounts）
npm run setup -- owner/repo
docker compose up -d --wait
npm run db:migrate
npm run dev
```

1. 打开[本地工作台](http://127.0.0.1:3000)，用 `.switchboard/client-tokens.json` 中角色为 `human` 的令牌登录。
2. 新建项目，或选用已有项目。初始化脚本默认创建 `alice` 和 `bob` 两个 Agent 身份，分别向成员提供各自的令牌。
3. 成员在开发机上接入同一个服务和项目。本机 MCP 地址为 `http://127.0.0.1:3000/mcp`。

WSL 单人模式可选用[打开文件夹](docs/solo-workspace-progress.md#本机启动与操作)。显式开启本机目录、私有索引和 `--solo-bridge` 后，管理员可以预览并打开旧项目，或确认接入已授权来源的新 Git 目录。确认接入时可启用项目级 stdio 桥接；受管配置保留已有 MCP 和 `AGENTS.md` 自定义内容，不保存令牌、不启动模型。

初始化只需执行一次，已有配置会保留。请勿提交 `.env`、`.env.prod`、`.switchboard/` 或分发整个令牌文件。

## 接入编程客户端

在开发机上安装好本仓库依赖。以下 Bash 命令从 **Switchboard 根目录** 执行，`TARGET` 指向实际开发的仓库。先将目标仓库的 `.switchboard/` 加入 Git 忽略规则。

```bash
TARGET=/absolute/path/to/your-repo
read -rsp 'Agent token: ' SWITCHBOARD_AGENT_TOKEN && echo
export SWITCHBOARD_AGENT_TOKEN

npm run client:setup -- --cwd "$TARGET" --server https://switchboard.example.com/mcp
npm run client:setup -- check --cwd "$TARGET"
```

向导通过服务端校验当前凭据与绑定项目，核对本地 Git 远端，写入目标目录的 `.switchboard/connection.json`（含 `instance_id`、`user_id`、`membership_id`、`credential_id` 与 `repo_binding_version`）、Codex 配置片段和 `AGENTS.md` 受管规则块。`accounts` 模式下写入 `AGENTS.md` 的协作规则不包含个人身份或私有项目 ID，可在团队仓库共享；本地桥接日志强绑定当前账号/项目/凭据，切换账号或凭据时拒绝自动跨账号重放。不同成员应使用各自的工作目录。

### 选择一种连接方式

| 方式 | 适合场景 | 接入方法 |
| --- | --- | --- |
| HTTP MCP | 客户端直接访问共享服务 | Codex 用户执行向导输出的注册命令。其他客户端参阅[多客户端配置](docs/implementation/multi-app-mcp-setup.md)。 |
| 本地 stdio 桥接 | 需要离线补传、未读更新和租约维护 | 在 Linux 或 WSL 中按[桥接说明](docs/implementation/client-reliability.md)注册本地进程，需要 `flock`。 |

让客户端进程能够读取 `SWITCHBOARD_AGENT_TOKEN`，然后在目标仓库开启新对话。向导的 `check` 只验证服务连接和本地配置。可以用下面的例子检查客户端是否实际调用了工具。

> 修复登录偶发超时，保留现有接口。先看看是否已有相关调查。

确认客户端调用了 `switchboard_begin_work`，工作台出现对应任务。再补充「只处理浏览器端」，检查原目标是否更新。撤销本地接入可运行 `npm run client:setup -- revoke --cwd "$TARGET"`，客户端中的 MCP 注册和服务端凭据需分别管理。

### 让画板显示模型名

- 普通客户端在登记、认领和汇报时传入 `model_name`。已有接入可重新运行向导并加 `--force` 更新协作规则。
- 本地桥接支持 `--model` 或环境变量 `SWITCHBOARD_MODEL_NAME`，单次工具调用明确上报的值优先。受控执行器会读取客户端启动或恢复线程时返回的模型名。
- 已有数据库升级时先执行 `npm run db:migrate`，再启动新版服务。历史记录保留原样，系统不会从成员账号或客户端名称推测模型。

### 能力边界

- MCP 无法自动读取所有聊天消息。HTTP 模式的登记、续租和反馈同步依赖客户端执行协作规则。
- 桥接只能补传已写入私有日志的摘要。它在工具响应中附带未确认更新，无法主动唤醒或中断任意客户端。断网期间的认领、关系判断和进度更新需要联网后重新核对。
- 工作范围、提交和测试结果由 Agent 上报。Switchboard 不自动验证 Git 或 CI 状态，也不会自动合并代码。
- `npm run agent:start` 是消费既有就绪任务的可选受控执行器。普通对话无需启动它。

## 开发与验证

完成本地配置并启动 PostgreSQL 后运行以下命令。

```bash
npx playwright install chromium
npm run verify
```

`verify` 包含类型检查、Lint、单元测试、构建、PostgreSQL 集成测试、故障注入和 Chromium 看板测试。数据库测试使用临时 schema。[GitHub Actions](.github/workflows/ci.yml) 运行同一套检查，无需模型账号。

| 命令 | 用途 |
| --- | --- |
| `npm run build && npm start` | 构建并启动服务 |
| `npm run admin -- --help` | 运维 CLI（邀请/重置票据、用户启停、紧急移交） |
| `npm run import:legacy -- --dry-run ...` | 旧版单仓库数据库显式映射导入与对账 |
| `npm run orch -- --help` | 本机多模型协同 CLI（`init` / `doctor` / `models` / `list` / `status` / `pause` / `cancel` / `correct` / `export`） |
| `npm run test:orchestration-db && npm run test:orchestration-ui` | 验证多模型编排数据库隔离、运行代次/序号围栏、记忆回写与 Chromium 协同画板 |
| `npm run test:solo-board` | 在独立测试库回放多模型阶段，验证历史分页、切换、窄屏、键盘、本机目录预览、新接入与中断恢复、旧项目重开和撤权；不调用模型 |
| `npm run test:accounts && npm run test:isolation-full` | 验证多用户认证、项目权限、同仓库严格隔离与可靠投递 |
| `npm run test:accounts-ui` | Chromium 多用户登录/注册/项目/成员/凭据与切换隔离测试 |
| `npm run test:import-drill && npm run test:security-load` | 旧库导入演练、反向代理安全边界与 10 账号并发基准 |
| `npm run test:bridge-faults` | 检查断线补传、重复请求、会话隔离和租约释放 |
| `npm run test:dedup && npm run test:knowledge-ranking` | 验证查重、关系变更和知识纠正 |
| `npm run test:canvas-scale` | 验证手机和桌面上的 5、30、100 项工作 |
| `npm run metrics:report` | 按需求查看复用证据、反馈采用和上报的额外操作次数 |

两个真实编程客户端的普通对话协作需要[单独验收](docs/plans/collaboration-optimization.md#6-最终验收与交付)。真实模型试验可能消耗账号额度。

## 更多文档

- [单人工作台开发计划 · 打开文件夹与多模型画板](docs/plans/solo-workspace-and-board.md) · [本机启动、项目授权、首次接入与验收记录](docs/solo-workspace-progress.md)
- [单人多模型协同与官方接入指南](docs/orchestration-guide.md) · [配置示例](templates/orchestration/config.example.json)
- [多模型协同验收、执行约束与自动补证开发计划](docs/plans/orchestration-acceptance-and-evidence.md)
- [官方联网模型与本地隔离执行开发计划](docs/plans/online-model-isolated-execution.md)
- [生产部署指南](docs/deployment-guide.md) · [用户与协作使用指南](docs/user-guide.md)
- [产品说明](docs/product-spec.md) · [单人多模型协同计划](docs/plans/personal-model-orchestration.md) · [对话驱动协作计划](docs/plans/conversation-first-collaboration.md) · [多用户改造方案](docs/plans/multi-user-server.md)
- [普通对话接入](docs/implementation/client-onboarding.md) · [本地桥接](docs/implementation/client-reliability.md) · [对话入口实现](docs/implementation/conversation-entry.md)
- [MCP 工具与效果统计](docs/mcp-tools.md) · [开发指南](docs/development-guide.md) · [Apache-2.0 许可证](LICENSE)
