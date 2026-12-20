# 日常客户端一次接入实现说明（A1）

接入脚本已通过 SDK 集成测试，真实普通对话仍需单独验收。参见 [docs/plans/collaboration-optimization.md](../plans/collaboration-optimization.md)（A1）与 [docs/plans/agent-prompts/03-client-onboarding.md](../plans/agent-prompts/03-client-onboarding.md)。

## 1. 本地连接文件格式（Version 1）

路径：`<workspace>/.switchboard/connection.json`（目录 `0700`、文件 `0600`，原子写入，请在目标仓库忽略 `.switchboard/`，**严禁保存令牌、聊天记录或源码**）。

```json
{
  "version": 1,
  "server_url": "http://127.0.0.1:3000/mcp",
  "project_id": "<project-uuid>",
  "repo": "KazdelPotatoLover/switchboard",
  "member": "codex",
  "token_env_var": "SWITCHBOARD_AGENT_TOKEN"
}
```

## 2. 导出接口（供 A2 本地桥接直接复用）

- [src/client/connection.ts](../../src/client/connection.ts)：
  - `connectionSchema`、`ConnectionConfig`、`parseConnection`、`readConnection`、`writeConnection`、`removeConnection`
  - `detectGitRemoteRepo`、`parseGitRemoteSlug`、`isSwitchboardIgnored`、`sanitizeSecret`
  - `loadOrCreateConversation`、`saveConversation`、`startOrReuseIntent`（按 `conversation_key` 存储在 `.switchboard/client-sessions/<uuid>.json`，供能提供对话标识的客户端集成使用）
- [src/client/setup.ts](../../src/client/setup.ts)：
  - `MANAGED_START` / `MANAGED_END`（`<!-- SWITCHBOARD:MANAGED:START -->` / `<!-- SWITCHBOARD:MANAGED:END -->`）
  - `probeSwitchboardServer`、`runClientSetup`、`runClientCheck`、`runClientRevoke`
  - `installAgentsBlock`、`removeAgentsBlock`、`hasManagedAgentsBlock`、`renderCodexTomlSnippet`、`codexAddCommand`

## 3. 命令行用法

在安装好依赖的 Switchboard 根目录运行，令牌由当前 shell 的环境变量提供。

```bash
TARGET=/absolute/path/to/your-repo

# 首次接入（自动识别 git remote、校验身份与项目、生成 .switchboard/connection.json、.switchboard/codex-mcp.toml 与受管 AGENTS 块）
npm run client:setup -- --cwd "$TARGET" --server http://127.0.0.1:3000/mcp --token-env SWITCHBOARD_AGENT_TOKEN

# 首次接入多项目仓库时用 --project 指定项目，重复安装加 --force 即可复用原选择
npm run client:setup -- --cwd "$TARGET" --server http://127.0.0.1:3000/mcp --project <uuid> --force

# 检查连接、工具能力与受管块状态
npm run client:setup -- check --cwd "$TARGET"

# 撤销接入（移除 connection.json 与受管块，保留原 AGENTS.md 内容）
npm run client:setup -- revoke --cwd "$TARGET"
```

## 4. 能力边界与后续接线

- 本阶段提供**直接 HTTP MCP 模式**，已验证本机 `codex-cli 0.177.3` 的 `codex mcp add --url ... --bearer-token-env-var ...` 命令格式。
- 直接 HTTP 模式下，MCP 服务本身不监听客户端聊天消息；登记、续租和反馈同步依赖模型遵循受管规则块。需要断线队列补传与本地持久日志时，见 A2（stdio → HTTP MCP 桥接）。
