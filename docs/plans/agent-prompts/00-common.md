# 并发改造的共同约定

这是六个执行提示词的共同上下文。先读本文，再读自己的任务文件。产品依据是 `docs/product-spec.md` 与 `docs/plans/conversation-first-collaboration.md`，不能把旧 v0.2 的人工计划主线重新做回来。

## 产品验收目标

人创建项目、关联仓库并一次接入后，只在自己的编程 Agent 中提出需求和反馈。Agent 自动维护工作记录、发现同伴、处理重复或依赖、传播成功与失败知识。默认两个用户不相互沟通，也不在网页登记目标、拆任务或填写验收。网页是观察看板。

首次范围：同一部署、一个项目、一个仓库、两个独立成员。不要新增跨仓库、OAuth、Embedding、自动合并、复杂排期或里程碑产品。

## 执行顺序与隔离

1. Agent 1 先实现并验证服务端对话入口，提交后结束。
2. 集成人将 Agent 1 合入 `main`，记录准确 SHA。这是第一轮共同基线。
3. Agent 2、3、5 从该 SHA 创建独立 worktree，并行实现知识协作、客户端接入、观察看板。
4. 集成人先把 Agent 3 合入并记录 SHA，Agent 4 从包含 1、3 的基线实现客户端可靠同步。Agent 2、5 可以继续自己的工作。
5. Agent 6 最后串行整合、修复接口衔接并完成端到端验收。它可以提前在自己的 worktree 阅读和准备测试，但不能提前合并未完成的分支。

用户在这次任务中明确要求并发隔离，适用 `AGENTS.md` 的例外。执行 Agent 自己建立 `codex/conversation-<编号>-<主题>` 分支与独立 worktree，不要在共享 checkout 的 `main` 上并发编辑或提交。先检查当前目录、分支、工作区与已有 worktree；从用户提供的准确共同基线创建隔离目录，不臆测未交付代码。已有合适 worktree 可复用。

worktree 建议放在仓库外的相邻目录；依赖安装与运行文件只留本地，不复制 `.env` 或 token 到版本控制。测试需要数据库时用既有测试的随机 schema 模式，不改变用户正在用的项目数据。不要占用 192.168.77.38 的生产数据做实验。

各分支自行提交，使用 Conventional Commits 英文标题。不推送、不部署、不合并别人的分支、不运行其他真实用户的 Agent、不创建额外子 Agent。最后集成人才负责合入；不能为方便而 squash 或 cherry-pick 丢掉既有分支历史，遇到分叉使用正常 merge，能 FF 时优先 FF。

## 文件所有权

| Agent | 可写范围 | 不能改的共同入口 |
| --- | --- | --- |
| 1 服务端入口 | `src/domain/`、`src/db/`、`src/mcp/server.ts`、必要的 `src/app.ts`、迁移 005、新的入口测试、自己的交付文档 | 客户端、`public/`、`package.json`、README、产品说明 |
| 2 知识与协作 | 基线 1 之后的 `src/domain/`、`src/db/schema.ts`、`src/mcp/server.ts`、必要的 `src/app.ts`、迁移 006、新的协作测试、自己的交付文档 | 客户端、`public/`、`package.json`、README、产品说明 |
| 3 日常客户端接入 | 新建 `src/client/connection.ts`、`src/client/setup.ts`、`scripts/client-setup.ts`、`templates/client/`、自己的测试/接入文档 | 服务端、`public/`、`src/adapter/`、同步桥接文件、`package.json`、README |
| 4 客户端可靠同步 | 新建 `src/client/bridge.ts`、`src/client/journal.ts`、`src/client/lifecycle.ts`、`scripts/client-bridge.ts`、自己的测试/桥接文档 | 服务端、`public/`、Agent 3 的接入文件、`src/adapter/`、`package.json`、README |
| 5 观察看板 | `public/`、`scripts/browser.ts`、`scripts/management-browser.ts`、新的看板浏览器测试、自己的交付文档 | 服务端、客户端、`package.json`、README、产品说明 |
| 6 集成验收 | 最后阶段允许必要的跨模块修复、`package.json`、README、开发说明、验收脚本与记录 | 并行开发期间不改其他 Agent 的分支 |

确需越界时，先在自己的交付文档记下需要集成人接线的具体内容；不要偷偷修改公共入口。模块内合理的新文件允许，新增依赖需写明原因，由 Agent 6 统一处理 package 与 lockfile。尽量使用现有依赖。

## 共同接口约定

以下是这次改造要实现的接口，不是现有工具。Agent 1 固定入口契约，Agent 2 只做向后兼容的扩展。全员以 Agent 1 的 `docs/implementation/conversation-entry.md` 中的最终输入/输出和代码为准；发现偏差交给集成人处理，不各自发明同名接口。

### 服务端入口，Agent 1 负责

- 新工具 `switchboard_begin_work`：输入 `request_id`、`project_id`、`conversation_key`、`intent_key`、`title`、`objective`、`acceptance`，以及可选 `task_title`、`likely_scope`、`error_fingerprints`、`agent_type`、`session_id` 和已有 runtime 字段。两个 key 是客户端维护的 UUID，不是原始聊天或用户个人信息。
- 首次调用原子形成本人对话来源的 Goal、managed Change 和参与 Session，Goal 直接可执行；不授予全局规划权限。初始任务承接全部当前验收条件，需要拆分时沿用既有任务工具。
- 返回 `goal`、`change`、`session_id`、`claim: null`、`related_work`、`knowledge`、`next_action: "review_context"`。登记本身不认领、不开始实现；读同伴与知识后使用现有 `switchboard_manage_claim`。没有有效租约不能进入实现。
- 用户来源用身份凭据确定并持久化关联；来源只能表述为 Agent 报告。意图身份由 repo、project、member、conversation_key、intent_key 组成，数据库唯一约束或等效持久约束防止换 request_id 重复登记。相同 key 改内容返回冲突，提示使用更新工具。
- 新工具 `switchboard_update_intent`：输入 `request_id`、`goal_id`、`expected_version`，以及可选 `title`、`objective`、`acceptance`、`plan_state`（仅 ready/paused/cancelled）和 runtime 字段。只允许维护本人对话来源 Goal；不得借此编辑旧人工计划、他人请求、项目边界、优先级、日期和里程碑。改验收会使旧任务验证失效，沿用现有定义版本规则。
- 原有工具和旧数据保持兼容。不要直接把所有旧 register_goal 改为 ready。

### 知识与联系，Agent 2 负责

- 新工具 `switchboard_record_feedback`：输入 `request_id`、`change_id`、`session_id`、`content`、`reason`（可为 null）、`conditions`、`basis`（user_feedback/test_failure/agent_hypothesis）、`disposition`（rejected/failed/retracted/superseded）、可选 `head_sha`、`evidence`、`refutes_id`、`supersedes_id` 与 runtime 字段。返回 `{ finding }`。复用 Findings 的查询与引用机制；`basis` 表示据称来源，服务端报告来源仍为 `agent_report`。
- 新工具 `switchboard_record_relation`：输入 `request_id`、`change_id`、`session_id`、`other_change_id`、`relation`（same_work/related_but_distinct/not_related/intentional_parallel/depends_on/collaborates/reuses）、`rationale`、可选 `evidence` 与 runtime 字段。返回 `{ relation }`，包含提出者、确认状态与来源。第一次提出不代表对方已经同意。
- 知识的使用反馈复用新的 `switchboard_record_feedback_use`：输入 `request_id`、`change_id`、`session_id`、`finding_id`、`outcome`（adopted/not_applicable/retest/refuted）、`rationale`、可选 `evidence` 与 runtime 字段。返回 `{ feedback_use }`。记录一次真实采用，不凭调用次数声称收益。
- 三个接口都要验证本人参与 Session 与项目/仓库隔离；证据不能伪造。反馈允许在已完成、取消或放弃的本人参与工作上追加，不要求仍持有执行租约；旧 runtime 的写入仍受 fencing 限制。
- `switchboard_get_project` / `/api/v1/atlas` 增加 `collaboration: { relations: [], feedback_uses: [] }`。Knowledge/Findings 查询返回新反馈字段；保留旧字段。Agent 5 对缺失扩展字段降级为空，不能显示“确认合作”或“已自动同步”作为默认值。
- 新反馈返回在 `finding.feedback`：`basis`、`disposition`、`reason`、`conditions`、`head_sha`（可空）、`report_source: "agent_report"`、`reported_by`（服务端凭据成员）。沿用顶层 content/evidence/created_at/纠正引用；旧 finding 无 feedback 时正常展示。反馈 kind 按据称来源分别用 user_feedback/failed_attempt/hypothesis，不混淆测试与判断。
- 新关系最少返回 `id/from_change_id/to_change_id/member/relation/rationale/evidence/status/created_at`，status 为 proposed/confirmed/declared。collaborates 等双方承诺未回应时 proposed；本人声明的无关、复用或依赖可 declared，不能冒充双方承诺。采用记录最少返回 `id/change_id/finding_id/member/outcome/rationale/evidence/created_at`。Agent 2 可追加字段，不改这些字段含义。

### 本地连接文件，Agent 3 定义，Agent 4 消费

版本 1 的 `.switchboard/connection.json` 使用固定字段：`version: 1`、`server_url`（完整 HTTP MCP URL）、`project_id`、`repo`（服务器授权的仓库标识）、`member`、`token_env_var`（默认 SWITCHBOARD_AGENT_TOKEN）。不存 token、聊天和源码。文件在使用方工作目录，权限尽可能 0600，必须忽略提交。

一次接入产生可持久加载的工作约定，不要求每次复制提示词或项目 ID。Agent 3 交付直接 HTTP 模式；Agent 4 增加使用同一连接文件的 stdio MCP 桥接模式。Agent 6 统一添加 npm scripts 与用户入口。不能把桥接进程伪装成掌握了 Codex 所有消息的监听器。

## 验证与交付格式

运行与修改有关的检查；公共代码变动至少 `npm run typecheck`、`npm run lint`、`npm test`、`npm run build`，再运行本任务专项验证。现有需 PostgreSQL 的脚本沿用独立 schema。没有环境时写出命令和具体缺失条件，不能写“全部通过”。不要为了通过测试删除原有重要断言或用 mock 取代协议、数据库和真实模型验收。

每个执行 Agent 最后给出：分支与提交 SHA、改动文件、真实运行的命令与结果、接口样例、已知限制，以及交给 Agent 6 的精确接线事项。交付文档使用自己任务指定的路径，避免争抢 README。不得只交方案、TODO、占位实现或没有验证的截图。
