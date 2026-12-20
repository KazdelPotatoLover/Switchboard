# Agent 2：重复工作协调、用户否定与反向知识

直接实现代码。先读 `AGENTS.md`、产品说明、对话驱动改造计划、`00-common.md` 和已交付的 `docs/implementation/conversation-entry.md`。

## 启动与范围

只能从已经合入 Agent 1 的准确 SHA 创建 `codex/conversation-2-knowledge` worktree。若入口文档或实现还不存在，先只读分析，不能自己实现另一个 begin_work。

与 Agent 3、5 并行，但只有你能继续修改服务端。范围是 `src/domain/`、`src/db/schema.ts`、`src/mcp/server.ts`、必要的 `src/app.ts`，新迁移 `006_collaboration_feedback.sql`，自己的测试和 `docs/implementation/knowledge-coordination.md`。不改客户端、前端、package 或 README。

## 产品结果

一人说“这个方向不可行”，其 Agent 可以发布有来源和条件的反馈，其他相关 Agent 自动读取；两人独立提出相关需求时，Agent 发现联系、确认分工或复用，减少实际重复投入。人不用转述，网页不用审批。

## 实施顺序

1. 先实现 `switchboard_record_feedback`，严格遵循共同字段约定。尽量扩展 Findings 而不是另造无法被既有搜索读到的知识池。按条件保存据称来源、否定/失败状态、reason（未知为 null）、适用条件、SHA/证据与纠正引用。数据库报告来源是 agent_report，不能声称服务器认证了某个人说过这句话。
2. 用户判断、测试失败、Agent 假设分开表达。用户没有提供原因就记录未知，不伪造测试结果。失败测试需要真实命令/结果等证据；无证据时只能作为判断或假设记录。用户偏好不能变成全项目永久禁令。
3. 保留 completed/abandoned/cancelled 工作上的后续反馈；校验本人参与关系而非必须仍持执行租约。若带受控 runtime，旧 epoch 仍要拒绝。跨项目/仓库引用拒绝。
4. 扩展查询，使 begin_work、get_context、search_findings、看板 Findings 都能读到相关反馈、来源、条件和纠正链。当前 get_context 偏同 Goal；要补同项目相关工作历史，不能因两个用户各自生成 Goal 而错过知识。限制结果数量，保留分页，不返回整个仓库原始聊天。
5. 实现 `switchboard_record_feedback_use`，记录本人工作对反馈的 adopted/not_applicable/retest/refuted 及理由和证据。反驳别人的结论允许保留引用与证据；撤销或覆盖他人的原记录不允许。原作者可以声明撤销/替代，保留旧记录。
6. 实现 `switchboard_record_relation`。工作必须在同项目，排除自引用，验证 Session 所有者与参与关系。保留提出者、理由和证据；合作只有对应工作成员作出一致的回应才显示确认，不把一方声明当成双方同意。依赖接入现有 dependencies 并检查环，不仅画一条没有执行效果的线。
7. 在现有 repo 事务锁内补认领前的相关工作检查，覆盖 manage_claim 和 start_work(mode=claim) 两条路径，不能让客户端绕过。若有重复候选，返回明确的需要协调信息，让 Agent 读取并记录区分、分工或复用后再尝试。已有有效责任不能被抢走，已确认 same_work 且同伴有有效责任时拒绝重复实现认领。
8. 文件/标题相似只表示候选。`related_but_distinct` / `intentional_parallel` 可以带理由解开误报；分工按确认范围执行。同样的文件不等于同一个需求；不要增加全局文件锁或用字符串相等自动取消请求。关系判断的版本或时效需可检查，范围/需求变化后重新评估，不永久复用旧“无关”判断。
9. 保留当前用户的需求身份。复用别人结果不算自己写了代码，也不能强制把自己的 Goal 取消。提供可追溯的复用关系与覆盖证据；若需要新增结果表示，在接口文档交给集成人说明，不能用伪造 SHA 验收完成。
10. 反馈、关系与采用记录进入可靠事件和审计。现有 findings.published 接收者偏同 Goal/依赖：修正相关跨 Goal 的知识通知，至少保证同项目接入 Agent 能收到可检索的引用通知；不向别的项目推送正文。get_project 增加共同约定的 collaboration 字段，保留原字段和返回含义。

## 必须验证

新增 `scripts/knowledge-coordination-integration.ts` 使用真实 MCP、PostgreSQL 随机 schema。至少覆盖：

- alice 否定方向后，bob 在另一 Goal 的相关工作能读到条件、原因和来源，并记录采用；无关项目读不到。
- 否定原因未知、版本/环境不同、原作者撤销与其他成员反驳；保留可追溯旧记录，无全项目禁令。
- 完成后的反馈仍可发布、检索；他人 Session/旧 runtime/跨项目引用拒绝。
- 相同工作并发登记/认领发现候选并减少重复执行；保留两个请求身份，不存在同一任务的两个有效主责任。
- 两个不同需求涉及同文件，记录区分后可继续；故意并行有理由与证据，不直接吞需求。
- 合作单方提出不算确认，双方回应才确认；依赖阻塞生效，依赖环拒绝。
- 绕过 begin_work 直接 start_work(mode=claim) 或 manage_claim 不能绕过新规则；重试不重复产生反馈、关系和采用记录。
- 知识事件会传到另一相关 Goal 的接入 Session；断线后的未确认事件仍可重读。

运行 typecheck、lint、unit、build、新集成、既有 management/reliability/integration 和 Agent 1 的入口集成。新规则若改变旧测试行为，说明实际语义并更新必要夹具，不删除并发/权限保护断言。

## 交付

交付文档包含三工具真实样例、collaboration/Findings 新字段、关系确认方式、去重门槛、查询与通知范围、错误码和测试结果。明确哪些是 Agent 报告，不能把候选关联测试说成语义去重已经完美。

提交、报告分支 SHA 与接线事项后结束。不要因服务端已支持 feedback 就声称客户端已经自动捕获用户消息。
