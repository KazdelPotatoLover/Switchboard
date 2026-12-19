# Preflight

[![CI](https://github.com/KazdelPotatoLover/preflight/actions/workflows/ci.yml/badge.svg)](https://github.com/KazdelPotatoLover/preflight/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**让不同开发者的编程 Agent 在同一个项目里共享工作进展、调查结果和用户反馈。**

两个人分别在自己的编程客户端里说「修复登录超时」和「排查连接池耗尽」。如果两项调查发现了相同的错误指纹，Preflight 会把匹配依据交给双方 Agent，帮助它们协调分工或复用已有结果。两个人可以留在各自的对话里，省去来回转述。

[快速启动](#快速启动) · [接入编程客户端](#接入编程客户端) · [MCP 工具速查](docs/mcp-tools.md) · [开发与验证](#开发与验证)

![协作画板示例，按模型查看登录服务的分工、依赖和用户反馈的采用情况](docs/assets/collaboration-board.png)

画板按客户端上报的**模型名**展示和筛选工作，成员账号用于权限和追溯。截图使用演示数据。未提供模型名的记录显示「模型未上报」。

## 一次协作怎么发生

| 阶段 | Agent 可以做什么 |
| --- | --- |
| 收到需求 | 登记本次对话的目标和工作。用户补充「只改浏览器端」时更新原目标。 |
| 开始调查 | 查看同项目的相似工作、历史结论和失败尝试。仅修改同一文件不会阻止认领。 |
| 协调分工 | 遇到已认领的高置信重复候选时先核对证据，记录分工、依赖或复用关系。任务范围改变后重新判断。 |
| 收到反馈 | 记录用户否定的方案、原因和适用条件。更正保留历史，同伴可以说明采用或不适用的理由。 |
| 汇报结果 | 关联提交、验证命令和验收证据。网页展示协作关系、风险与事件记录。 |

网页主要用于创建项目和查看进展。日常开工无需手填目标、设置就绪状态或人工拆任务。涉及相互矛盾的用户要求时，各自的 Agent 回到原对话澄清。

## 快速启动

每个团队运行一套 Preflight 服务和 PostgreSQL。下面以本机开发为例，需要 Node.js 22.13+、npm 11 和 Docker Compose。

```bash
git clone https://github.com/KazdelPotatoLover/preflight.git
cd preflight
npm ci

# 将 owner/repo 替换为团队实际协作仓库的 Git 远端路径
npm run setup -- owner/repo
docker compose up -d --wait
npm run db:migrate
npm run dev
```

1. 打开[本地工作台](http://127.0.0.1:3000)，用 `.preflight/client-tokens.json` 中角色为 `human` 的令牌登录。
2. 新建项目，或选用已有项目。初始化脚本默认创建 `alice` 和 `bob` 两个 Agent 身份，分别向成员提供各自的令牌。
3. 成员在开发机上接入同一个服务和项目。本机 MCP 地址为 `http://127.0.0.1:3000/mcp`。

初始化只需执行一次，已有配置会保留。请勿提交 `.env`、`.preflight/` 或分发整个令牌文件。跨机器访问时使用团队的 HTTPS 地址，配置反向代理、`PREFLIGHT_HOST`、`PREFLIGHT_ALLOWED_HOSTS` 和 `PREFLIGHT_SECURE_COOKIES=true`，保持数据库端口仅本地可达。

## 接入编程客户端

在开发机上安装好本仓库依赖。以下 Bash 命令从 **Preflight 根目录** 执行，`TARGET` 指向实际开发的仓库。先将目标仓库的 `.preflight/` 加入 Git 忽略规则。

```bash
TARGET=/absolute/path/to/your-repo
read -rsp 'Agent token: ' PREFLIGHT_AGENT_TOKEN && echo
export PREFLIGHT_AGENT_TOKEN

npm run client:setup -- --cwd "$TARGET" --server http://127.0.0.1:3000/mcp
npm run client:setup -- check --cwd "$TARGET"
```

向导通过 Git 远端核对仓库，写入目标目录的 `.preflight/connection.json`、Codex 配置片段和 `AGENTS.md` 受管规则块。首次匹配多个项目时加 `--project <项目 UUID>`。重复安装加 `--force`，同一服务、仓库和成员会沿用上次选择。不同成员应使用各自的工作目录。

### 选择一种连接方式

| 方式 | 适合场景 | 接入方法 |
| --- | --- | --- |
| HTTP MCP | 客户端直接访问共享服务 | Codex 用户执行向导输出的注册命令。其他客户端参阅[多客户端配置](docs/implementation/multi-app-mcp-setup.md)。 |
| 本地 stdio 桥接 | 需要离线补传、未读更新和租约维护 | 在 Linux 或 WSL 中按[桥接说明](docs/implementation/client-reliability.md)注册本地进程，需要 `flock`。 |

让客户端进程能够读取 `PREFLIGHT_AGENT_TOKEN`，然后在目标仓库开启新对话。向导的 `check` 只验证服务连接和本地配置。可以用下面的例子检查客户端是否实际调用了工具。

> 修复登录偶发超时，保留现有接口。先看看是否已有相关调查。

确认客户端调用了 `preflight_begin_work`，工作台出现对应任务。再补充「只处理浏览器端」，检查原目标是否更新。撤销本地接入可运行 `npm run client:setup -- revoke --cwd "$TARGET"`，客户端中的 MCP 注册和服务端凭据需分别管理。

### 让画板显示模型名

- 普通客户端在登记、认领和汇报时传入 `model_name`。已有接入可重新运行向导并加 `--force` 更新协作规则。
- 本地桥接支持 `--model` 或环境变量 `PREFLIGHT_MODEL_NAME`，单次工具调用明确上报的值优先。受控执行器会读取客户端启动或恢复线程时返回的模型名。
- 已有数据库升级时先执行 `npm run db:migrate`，再启动新版服务。历史记录保留原样，系统不会从成员账号或客户端名称推测模型。

### 能力边界

- MCP 无法自动读取所有聊天消息。HTTP 模式的登记、续租和反馈同步依赖客户端执行协作规则。
- 桥接只能补传已写入私有日志的摘要。它在工具响应中附带未确认更新，无法主动唤醒或中断任意客户端。断网期间的认领、关系判断和进度更新需要联网后重新核对。
- 工作范围、提交和测试结果由 Agent 上报。Preflight 不自动验证 Git 或 CI 状态，也不会自动合并代码。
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
| `npm run test:bridge-faults` | 检查断线补传、重复请求、会话隔离和租约释放 |
| `npm run test:dedup && npm run test:knowledge-ranking` | 验证查重、关系变更和知识纠正 |
| `npm run test:canvas-scale` | 验证手机和桌面上的 5、30、100 项工作 |
| `npm run metrics:report` | 按需求查看复用证据、反馈采用和上报的额外操作次数 |

两个真实编程客户端的普通对话协作需要[单独验收](docs/plans/collaboration-optimization.md#6-最终验收与交付)。真实模型试验可能消耗账号额度。

## 更多文档

- [产品说明](docs/product-spec.md) · [对话驱动协作计划](docs/plans/conversation-first-collaboration.md)
- [普通对话接入](docs/implementation/client-onboarding.md) · [本地桥接](docs/implementation/client-reliability.md) · [对话入口实现](docs/implementation/conversation-entry.md)
- [MCP 工具与效果统计](docs/mcp-tools.md) · [开发指南](docs/development-guide.md) · [Apache-2.0 许可证](LICENSE)
