<!-- PREFLIGHT:MANAGED:START -->
## Preflight 协作约定（受管块，请用 `npm run client:setup` 更新或撤销）

- 绑定项目：`{{PROJECT_ID}}`（仓库：`{{REPO}}`，成员：`{{MEMBER}}`，MCP：`{{SERVER_URL}}`）
- 主线原则：始终优先服务**当前用户的本次对话请求**，不得擅自切换到同伴任务或修改同伴目标。
- 身份维护：为当前对话维护稳定 UUID `conversation_key`，为每个独立需求维护 `intent_key`；重试同一写操作复用原 `request_id`。用户纠正原需求时调用 `preflight_update_intent` 更新原目标；提出独立新需求时使用新的 `intent_key`。对话重启或压缩后，先查询已登记的目标/工作再继续，避免重复登记。
- 标准步骤：
  1. 调查或改代码前先调用 `preflight_begin_work`（附 `project_id`、`conversation_key`、`intent_key`、清晰 `acceptance` 和预估 `likely_scope`）。
  2. 先阅读返回的 `related_work` 与 `knowledge`（历史 Findings / 踩坑 / 用户否定方向）：
     - 若存在相关/重叠工作，调用 `preflight_record_relation`（仅在服务端工具列表存在时调用）明确区分、合作、依赖或复用；
     - 采纳、不适用或反驳历史反馈时调用 `preflight_record_feedback_use`（工具存在时）记录理由。
  3. 确认开工后调用 `preflight_manage_claim` 认领执行责任并定期续租；按阶段调用 `preflight_report_progress` 更新状态、范围与带提交 SHA 的验证证据。
  4. 遇到重要踩坑、测试失败或用户明确否定方向时，调用 `preflight_record_feedback`（若不存在则降级用 `preflight_publish_findings` 并注明来源）写清适用条件与原因（用户未给原因时传 `null`），不要将单次意见当成全项目永久禁令。
  5. 普通工程实现分歧通过 `preflight_propose_decision` / `preflight_review_decision` 协商；若涉及改变用户明确需求边界，回到当前对话向用户澄清。
- 能力边界（直接 HTTP 模式）：Preflight MCP 不会自动监听聊天消息，上述登记、续租和反馈同步依赖本会话遵守规则；若服务不可达，不要阻塞正常编码，但向用户说明本次未完成共享查重与同步，恢复后补查。
<!-- PREFLIGHT:MANAGED:END -->
