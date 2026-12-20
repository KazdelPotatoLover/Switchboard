# 对话入口与本人需求权限实现说明（Phase 1）

状态：已实现并验证。依据 [docs/product-spec.md](../product-spec.md) 与 [docs/plans/agent-prompts/01-server-entry.md](../plans/agent-prompts/01-server-entry.md)。

## 1. 数据模型与迁移

新增 [migrations/005_conversation_entry.sql](../../migrations/005_conversation_entry.sql)：

- `goals` 新增 4 个可空列：`origin_source`（仅 `'agent_report'`）、`origin_member`、`conversation_key`（UUID）、`intent_key`（UUID）。
- `CHECK` 约束保证要么全部为空（旧人工或 `switchboard_register_goal` 创建的目标，不反填），要么完整记录对话来源。
- 部分唯一索引 `goals_conversation_intent_idx` 覆盖 `(repo, project_id, origin_member, conversation_key, intent_key) WHERE conversation_key IS NOT NULL AND intent_key IS NOT NULL`，防止换 `request_id` 重复登记同一意图，同时不同成员或不同 `(conversation_key, intent_key)` 彼此隔离。

## 2. 新增 MCP 工具契约

### `switchboard_begin_work`

输入（strict）：
- 必填：`request_id`（UUID）、`project_id`（UUID）、`conversation_key`（UUID）、`intent_key`（UUID）、`title`（≤200）、`objective`（≤2000）、`acceptance`（1..30 条，每条 ≤500）
- 可选：`task_title`（默认同 `title`）、`likely_scope`（仓库相对路径，禁 `..`/绝对路径/`.env`/`.pem`）、`error_fingerprints`、`agent_type`（默认 `'coding-agent'`）、`session_id`、`runtime_id`、`runtime_epoch`

行为：
- 仅限 `agent` 凭据调用；复用 `CollaborationService.execute` 的 repo 事务锁、脱敏、幂等表与 `reliability.guard`。
- 不依赖 `planning_agents` 全局规划授权，直接原子创建：
  1. 本人对话来源 `Goal`（`plan_state = 'ready'`，`origin_source = 'agent_report'`，`origin_member = actor.member`）；
  2. 未认领的 `managed` Change（`status = 'probable'`，覆盖全部 `acceptance` 条件）；
  3. 本人 Session 及参与关系。
- 相同 `request_id` 重试返回原响应；不同 `request_id` 但相同 `(repo, project_id, origin_member, conversation_key, intent_key)` 且内容一致时幂等返回原 `goal/change`；内容变化返回 `INTENT_CONFLICT`（409）。
- 登记本身**不认领**，返回固定结构：
  ```json
  {
    "goal": { "id": "...", "plan_state": "ready", "origin_source": "agent_report", "origin_member": "alice", "conversation_key": "...", "intent_key": "..." },
    "change": { "id": "...", "lifecycle": "managed", "status": "probable", "version": 1 },
    "session_id": "...",
    "claim": null,
    "related_work": [
      { "change_id": "...", "goal_id": "...", "title": "...", "member": "bob", "status": "completed", "relation": "possible_duplicate", "confidence": 0.95, "evidence": [], "declared_scope_overlap": [], "summary": "...", "verification": { "head_sha": "..." } }
    ],
    "knowledge": { "findings": [], "next_cursor": null, "limit": 20 },
    "next_action": "review_context"
  }
  ```
- `related_work` 限定当前项目（含同项目已完成工作及其验证证据，排除 `abandoned`）；`knowledge` 查询当前项目历史 Findings（不局限于新 Goal）。

### `switchboard_update_intent`

输入（strict）：
- 必填：`request_id`（UUID）、`goal_id`（UUID）、`expected_version`（正整数）
- 至少提供一项：`title`、`objective`、`acceptance`、`plan_state`（仅 `'ready' | 'paused' | 'cancelled'`）
- 可选：`runtime_id`、`runtime_epoch`

行为：
- 仅允许维护**本人对话来源 Goal**（`origin_source === 'agent_report' && origin_member === actor.member`）；修改他人目标或旧人工目标返回 `FORBIDDEN`（403）；传入 `priority`/`milestone_id`/`owner`/`due_date` 等全局规划字段返回 `VALIDATION_ERROR`。
- 校验 `expected_version`；修改 `objective` 或 `acceptance` 递增 `definition_version` 使旧任务验证失效；修改为 `paused`/`cancelled` 阻止新认领并沿用 `goal.updated` 可靠控制事件。

## 3. 错误码与边界

- `INTENT_CONFLICT`（409）：相同 `(conversation_key, intent_key)` 换 `request_id` 但内容改变。
- `FORBIDDEN`（403）：非 `agent` 凭据调用、修改他人目标或非对话来源旧目标。
- `PROJECT_ARCHIVED`（409）、`STALE_VERSION`（409）、`SESSION_NOT_FOUND`（404）、`RUNTIME_STALE` / `RUNTIME_EXPIRED` / `RUNTIME_PROJECT_MISMATCH`。
- 边界说明：本阶段提供事务内登记、同项目相关候选与历史知识返回，尚不等价于完整语义去重或客户端自动消息监听；原有 `switchboard_register_goal` 默认规则与角色权限保持兼容。
