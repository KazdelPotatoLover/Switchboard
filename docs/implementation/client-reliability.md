# 本地 stdio → HTTP MCP 桥接

桥接运行在开发机上。它通过标准输入输出连接编程客户端，通过 HTTP 访问团队的 Switchboard 服务。请先完成[本地接入配置](client-onboarding.md)，确保目标仓库已有 `.switchboard/connection.json`。

## 注册与运行

Linux 和 WSL 需要 Node.js、npm 和 `flock`（util-linux）。在 Switchboard 根目录执行，`TARGET` 为目标仓库绝对路径。请让客户端向子进程提供连接文件指定的令牌环境变量。使用同一服务名时，先检查现有 HTTP 注册，避免重复配置。

```bash
TARGET=/absolute/path/to/your-repo
codex mcp add switchboard -- npm --silent --prefix "$PWD" run client:bridge -- --cwd "$TARGET"
```

也可以在支持 stdio 的客户端中配置以下启动命令。用实际路径替换示例值。`--silent` 用于防止 npm 的启动提示混入协议输出。

```bash
npm --silent --prefix /absolute/path/to/switchboard run client:bridge -- --cwd /absolute/path/to/your-repo
```

启动参数还包括 `--client-id <UUID>`、`--heartbeat-ms 25000` 和 `--idle-ms 600000`。诊断写入 stderr。

## 模型标注

客户端能提供实际模型名时，优先在每次写工具调用中传入 `model_name`。固定使用单个模型的桥接进程可以用 `--model "模型名"` 指定默认值，或由父进程传入 `SWITCHBOARD_MODEL_NAME`。优先级为单次调用、命令行参数、环境变量。这些设置只用于展示，不会修改推理配置。离线补传沿用原始请求记录的模型。

## 多对话与重启

日志位于目标仓库的 `.switchboard/bridge-journals/<client_id>.json`，权限为 `0600`。同一台机器上，桥接用独立锁文件防止多个进程同时写同一份日志。不要删除运行中实例的锁文件。

- **客户端能提供稳定的对话标识**时，可为每个对话指定独立的 `--client-id`。同一对话重启时复用该 UUID，桥接会重新核验原会话。上一个进程仍持有锁时，新进程会拒绝启动。不要把一个固定 UUID 放在所有对话共用的配置中。
- **未指定标识**时，每次启动创建独立会话。联网后检查同目录、同仓库、同项目和同成员的匿名日志，按原会话补传未发送摘要。新对话不会继承旧租约。升级前无匿名标记的日志，可用文件名中的 UUID 作为 `--client-id` 单独恢复。
- `client_id` 用于定位桥接日志。业务上的 `conversation_key` 和 `intent_key` 由客户端维护，重试同一写操作须复用 `request_id`。

## 断线与补传

| 操作 | 断线后的处理 |
| --- | --- |
| `switchboard_begin_work`、`switchboard_record_feedback`、`switchboard_record_feedback_use`、`switchboard_publish_findings` | 首次发送与补传使用同一份脱敏输入和请求 ID。离线响应包含 `queued: true` 和 `synced: false`。业务冲突保留在日志里供核查。 |
| 认领、续租、进度、关系判断、意图修改、协商和通知确认 | 返回失败，恢复后先读最新上下文。对双方任务范围重新判断后再提交关系。旧版本日志中的待发关系会被标为 `REFRESH_CONTEXT_REQUIRED`。 |

仅共享必要的脱敏摘要。不要把原始聊天、完整代码、凭据或 diff 放入工具输入。服务端按请求 ID 保证同一业务操作幂等。桥接无法恢复从未收到的消息。

## 同伴更新和租约

桥接在心跳和成功的普通工具调用后查询未确认更新，随工具响应返回 `pending_updates`。Agent 在认领、实施和验证前应调用 `switchboard_get_updates`，按目标或任务读取最新上下文，处理后再用 `switchboard_ack_updates` 确认。未确认的通知可以再次读取。没有客户端消息钩子时，桥接无法主动打断正在进行的推理。

`switchboard_manage_claim` 和 `switchboard_start_work(mode=claim)` 都由当前桥接会话维护租约。默认 10 分钟没有工具调用就尝试释放，正常退出也会释放并关闭运行实例。异常退出时由服务端到期机制接管。工具活动时间只能反映最近一次调用。
