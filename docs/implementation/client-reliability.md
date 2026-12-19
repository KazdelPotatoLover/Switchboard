# 本地 stdio→HTTP MCP 桥接与可靠同步说明（A2）

状态：已实现并通过故障注入验收。依据 [docs/plans/collaboration-optimization.md](../plans/collaboration-optimization.md)（A2）与 [docs/plans/agent-prompts/04-client-reliability.md](../plans/agent-prompts/04-client-reliability.md)。

## 1. 启动命令

复用 A1 生成的 `.preflight/connection.json` 与对应环境变量令牌：

```bash
export PREFLIGHT_AGENT_TOKEN="<agent-token>"
npm run client:bridge -- --cwd /path/to/repo [--client-id <uuid>] [--heartbeat-ms 25000] [--idle-ms 600000]
```

Codex CLI 如需切到 stdio 桥接模式，可注册：

```bash
codex mcp add preflight -- node --import tsx /path/to/preflight/scripts/client-bridge.ts --cwd /path/to/repo
```

stdout 严格只输出 MCP JSON-RPC 协议帧，诊断日志全部走 stderr 且自动脱敏令牌。

## 2. 持久 Journal 与操作分类

每个桥接实例按独立 `client_id`（UUID）保存私有日志 `.preflight/bridge-journals/<client_id>.json`（权限 `0600`，原子写入，仅存脱敏摘要与 `request_id`，严禁存令牌、聊天记录或源码）。

- **允许离线排队与原 ID 补传（Safe Summary Outbox）**：
  - `preflight_begin_work`、`preflight_record_feedback`、`preflight_record_relation`、`preflight_record_feedback_use`、`preflight_publish_findings`
  - 断网或服务端提交后丢响应时，持久化原业务输入与 `request_id`，返回显式 `{ queued: true, synced: false }`（绝不伪造认领成功）；重连后使用原 `request_id` 重放，由服务端幂等表保证零重复记录；遇到 4xx 业务冲突记为 `conflict` 不无限重试。
- **禁止离线伪造或盲目重放（Stateful No-Replay）**：
  - `preflight_report_progress`、`preflight_manage_claim`、`preflight_ack_updates`、`preflight_update_intent`、`preflight_propose_decision`、`preflight_review_decision`
  - 断网时显式返回 `isError: true`（`OFFLINE_STATEFUL_REJECTED`），提示模型继续本地编码并在恢复后重读上下文再操作。

## 3. 生命周期与诚实能力边界

- **退出释放**：监听 stdin EOF、`SIGINT`、`SIGTERM`，停止续租并尽力释放当前租约及关闭服务端 runtime。
- **防僵尸租约**：仅依据真实的 MCP 工具调用刷新活跃时间；超过 `--idle-ms`（默认 10 分钟）无模型调用即自动释放主任务租约并上报 `state: waiting`，绝不拿桥接进程存活冒充模型仍在写代码。
- **未支持能力声明**：`native_turn_hooks: false`、`native_user_message_hooks: false`、`native_interrupt_hooks: false`——桥接不读取客户端私有聊天历史，仅可靠同步模型实际发出的摘要工具调用。
