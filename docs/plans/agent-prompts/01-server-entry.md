# Agent 1：服务端对话入口与本人需求权限

你要直接实现代码，不只提出方案。先读 `AGENTS.md`、`docs/product-spec.md`、`docs/plans/conversation-first-collaboration.md` 和同目录 `00-common.md`。

## 启动与范围

这是第一项任务，从包含本任务文档的 `main` 准确 SHA 建立 `codex/conversation-1-entry` 分支与独立 worktree。你完成并合入后，Agent 2、3、5 才开始实现。不要调用其他 Agent。

你的所有权是服务端入口：`src/domain/`、`src/db/`、`src/mcp/server.ts`，必要时 `src/app.ts`，新迁移 `005_conversation_entry.sql`，新测试和 `docs/implementation/conversation-entry.md`。不改客户端、前端、package、README 和产品主线。

## 要解决的问题

当前指定项目登记 Goal 默认 backlog，显式 ready 需要项目规划权限。用户在自己的 Agent 中提出请求，仍不能直接形成可执行工作。必须新增一个专门的对话入口，维护本人请求，不让所有成员因此得到全局规划权限。

## 按顺序实现

1. 读懂 `CollaborationService.execute` 的认证上下文、repo advisory lock、脱敏、事务、幂等表与 runtime guard。读 `Management` 的任务、版本和租约规则。新入口必须复用这些机制，不能另外做不受保护的数据库写入。
2. 给 Goal 增加可空的对话来源与稳定身份字段或独立关联表。记录 member、project、conversation_key、intent_key 和 `source: agent_report`；本人身份来自凭据。现有 Goal 不反填成对话来源。
3. 新迁移使用唯一约束防止同一意图换 request_id 重复登记。唯一范围包含 repo、project、member、conversation_key、intent_key。相同请求重试返回原结果；相同意图换 request_id 但内容一致返回原 Goal/Change；内容改变返回 `INTENT_CONFLICT`，不得默默创建第二份。
4. 实现 `00-common.md` 定义的 `switchboard_begin_work`。原子创建本人 Goal（ready）、managed Change（probable、未认领）、本人 Session/参与关系。初始任务的验收与条件映射覆盖登记的验收条目。指定 session_id 时检查所有者、仓库和项目；受控 runtime 时执行原 guard，不能绕过 epoch。
5. 返回固定字段 `goal/change/session_id/claim/related_work/knowledge/next_action`，claim 为 null。同伴候选限本项目；知识不能只查新 Goal，因为它尚无历史。新入口能看到已完成工作的可复用证据；不要为兼容旧行为把既有查询全盘改掉。
6. 实现 `switchboard_update_intent`。仅允许本人对话来源 Goal 的标题、目标、验收和 ready/paused/cancelled；不允许改他人目标或旧人工目标，不支持优先级、日期、里程碑或项目边界。维护 version/definition_version，验收变化使旧验证失效，暂停/取消沿用可靠控制事件与认领门槛。
7. MCP 注册两个真实工具，并修改服务器工作约定：本次用户请求是主线，先登记与读同伴/知识，再认领必要工作。不要继续让普通入口去扫全项目高优先级任务；旧自动推进适配器暂时不改。
8. 只新增对话入口，不改变旧 register_goal 的默认规则和已有角色权限。将最终契约、完整输入/输出样例、错误码、身份规则和验证结果写入你的交付文档，供其他 Agent 读取。

## 必须验证

新增 `tests/conversation-entry.test.ts` 验证输入边界；新增 `scripts/conversation-entry-integration.ts`，参考既有 integration 脚本，使用随机数据库 schema、真实 MCP SDK 和临时服务。

- 项目 `planning_agents=[]` 时 alice 能通过 begin_work 登记自己的 ready Goal 和未认领任务；之后正常读上下文并认领。
- bob 无法修改 alice 的请求；alice 不能用 update_intent 修改旧人工计划、其他仓库/项目数据或全局规划字段。
- 相同 request_id 重试、丢响应重试以及换 request_id 同意图重试都不增加 Goal/Change；不同内容产生可解释冲突。
- 两个并发入口保存各自身份，后一个事务能看到相关工作；不自动合并同名需求，不产生虚假已认领。
- 同一个成员两个不同 conversation/intent 独立记录；不同成员相同 key 不相互覆盖。
- 验收变更后旧验证不能上报完成；暂停/取消阻止新认领；旧 runtime 或旧 lease 仍无法写新进度。
- 001 起的旧数据升级、迁移重复执行不丢记录，既有管理集成仍通过。

运行 typecheck、lint、unit、build、入口集成以及与权限变动有关的 management/reliability 验证。新脚本暂用 `node --env-file=.env --import tsx scripts/conversation-entry-integration.ts`，不要争抢 package.json。

## 停止边界与交付

不要提前实现 Agent 2 的用户反馈、协作确认或跨任务重复认领保护；本任务提供事务内登记与相关候选，文档明确它还不是完整去重。不要声称普通 Codex 已自动捕获消息，客户端由其他任务实现。

提交英文 Conventional Commit。最终报告分支、SHA、实际测试结果、接口文档路径和需要集成人处理的事项，然后结束，不自动开始下一项。
