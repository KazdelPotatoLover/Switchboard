# 多 App 接入指南（Antigravity / Codex / dsh）

本文说明如何把日常使用的三个编程 App 接入同一个本地 Switchboard MCP 服务（`http://127.0.0.1:3000/mcp`），免去网页手动建单与人工传话。

## 1. 启动本地服务与初始化项目

```bash
docker compose up -d --wait
npm run db:migrate
npm run dev
```

打开 `http://127.0.0.1:3000`，使用 `.switchboard/client-tokens.json` 中的 `human` 令牌登录，创建一个项目并复制 `project_id`（一次性操作，后续日常工作无需再到网页录目标或设 `ready`）。

> 建议为三个 App 在 `.switchboard/auth.json` 中使用独立成员名（如 `antigravity`、`codex`、`dsh`，或先复用现有的 `alice`、`bob` 凭据），这样观察看板与 Findings 来源能一眼区分是哪个 App 的工作。

## 2. MCP 客户端配置

三个支持 Streamable HTTP MCP 的客户端均连接同一地址，只需替换各自的 Bearer Token：

```json
{
  "mcpServers": {
    "switchboard": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer <your-agent-token>"
      }
    }
  }
}
```

- **Antigravity**：在 **Plugins / Installed → MCP Servers**（或 `mcp_config.json`）添加上述配置，并将下方“最小协作规则”放入项目 Rules。
- **Codex**：在项目/用户 MCP 配置中添加 `switchboard` HTTP server，并将下方规则加入项目 `AGENTS.md`（或会话系统规则）。
- **dsh**：配置 HTTP MCP server 指向 `http://127.0.0.1:3000/mcp`，并在系统提示词中加入相同规则。

## 3. 最小协作规则（复制到各 App 的项目规则）

```text
本项目接入了共享 MCP 服务 switchboard（project_id=<你的项目UUID>）。
1. 收到用户需求并准备调查或改代码前，先调用 switchboard_begin_work（为当前对话与需求生成稳定 UUID 作为 conversation_key、intent_key，附 likely_scope）。
2. 先阅读返回的 related_work 与 knowledge（历史 Findings/用户否定方向）：
   - 发现范围重叠或相关工作时，用 switchboard_record_relation 标明区分、合作、依赖或复用；
   - 采纳或因条件不适用跳过历史反馈时，用 switchboard_record_feedback_use 记录理由。
3. 确认开工后调用 switchboard_manage_claim 认领任务，按阶段调用 switchboard_report_progress 更新状态与范围；用户纠正、暂停或取消需求时调用 switchboard_update_intent。
4. 遇到重要踩坑、测试失败或用户明确否定某个方向时，立即调用 switchboard_record_feedback 写清原因（未知传 null）与适用条件，避免其他 App 重复踩坑。
5. 如果 switchboard 不可达，不要阻塞正常编码，但向用户说明本次未完成共享查重。
```

## 4. 协作冲突与重试

- `same_work` 和 `collaborates` 需要另一位成员从对方工作回应。双方确认 `same_work` 后，如果同伴的租约仍有效，认领会返回 `SAME_WORK_CLAIMED`。先查看同伴进展并协商复用，租约释放或过期后可重新认领。仅文件重叠不会阻止认领。
- 用 `switchboard_record_relation` 添加 `depends_on` 时，传入当前工作的 `expected_version`。任务已认领时还须传入负责人的 `session_id`、`lease_id` 和 `lease_epoch`。成功后用响应中的 `change.version` 和 `change.definition_version` 更新本地记录。遇到 `STALE_VERSION` 先重新读取上下文。
- 用户反馈通过 `switchboard_record_feedback` 上报。反驳同项目其他成员的发现时用 `refutes_id`，只有原作者能使用 `supersedes_id`。

## 5. 能力边界说明

- 直接 HTTP MCP 模式依赖模型遵守上述规则，MCP 服务器本身不会自动监听各 App 的聊天消息；因此“用户否定”在数据库中标注 `report_source: "agent_report"`。
- 看板展示的进度、范围与验证结论均来自 Agent 上报，不代表代码已自动合并或经过独立 CI 验证。
