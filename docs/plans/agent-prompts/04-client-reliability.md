# Agent 4：本地 MCP 桥接、持久同步与生命周期

直接实现，不只写生命周期方案。先读 `AGENTS.md`、产品说明、对话驱动改造计划、`00-common.md`、Agent 1 入口文档、Agent 3 的 `docs/implementation/client-onboarding.md`。

## 启动与所有权

必须从已经包含 Agent 1、3 的准确 SHA 创建 `codex/conversation-4-sync` 独立 worktree。Agent 3 未交付时只准备测试场景，不能猜 connection 格式或修改它的文件。

你负责新建 `src/client/bridge.ts`、`src/client/journal.ts`、`src/client/lifecycle.ts`、`scripts/client-bridge.ts`、自己的测试/故障脚本和 `docs/implementation/client-reliability.md`。不改服务端、前端、Agent 3 的接入模板/配置代码、既有 src/adapter、package 或 README。需要 setup 支持 bridge 时写精确改动给 Agent 6。

## 目标和保证范围

在普通 Codex 会话与远端 Switchboard 之间增加本地 stdio MCP 桥接。它持久保存模型提交给 Switchboard 的精简操作、会话关联和同步状态，负责自己的租约与恢复。它不自动知道用户每条消息，用户反馈的生成仍靠接入模型或本机真实支持的生命周期事件。

桥接不是一个独立规划 Agent，也不启动 agent:start 代替原来的用户对话；不读取用户完整聊天日志、思维链、源码和凭据来推测需求。

## 按顺序实现

1. 使用现有官方 MCP SDK，做可实际启动的 stdio MCP server，对上游使用 Streamable HTTP。stdio stdout 只输出协议内容，诊断到 stderr，任何路径不输出 token。读取 Agent 3 的 connection.json 与 token 环境变量，不新增不兼容配置。
2. tools/list、工具 schema 与 callTool 的成功/业务错误语义保持完整；区分 MCP isError、HTTP 错误与网络未知结果。不能把上游业务错误吞掉变成“已成功”。上游不支持新工具时如实返回能力缺失。
3. 保存 per-client 的会话/实例身份。每个本地 MCP 连接独立 namespace，不能用一个全局 session 把两个 Codex 会话混在一起。复用服务端 manage_session、runtime fencing 和事件接口；给需要的调用注入/校验项目绑定与 runtime 字段，让模型不用处理凭据和运行实例 ID。
4. journal 保留稳定 request_id、intent 身份和最少的目标/工作/租约关联，原子写入，权限 0600，目录被忽略提交；禁止保存 token、原始用户消息或完整模型上下文。程序崩溃后可区分未发送、已发送未确认、成功和需人工/模型重读的冲突。
5. 开始前确认自己持有的责任有效。runtime 心跳与任务续租独立维护；过期/恢复遵守现有 guard 与版本规则。所有权不明、实例仍活着或原结果未知时停止相应推进，不创建第二个有效责任。
6. 仅对可安全补传的意图登记、知识反馈和关系等摘要操作支持 durable outbox。排队不能算成功；响应明确 queued、未同步及原因，不能伪造 claim/版本。网络丢响应复用原业务输入/request_id；runtime 改变后的恢复只按已验证的服务端幂等规则重试。
7. progress/claim/renew/ack 等涉及旧 lease、version 或实例状态的操作不能盲目重放。先取最新上下文，失效时返回重读/重新认领的明确错误，不擅自改业务输入配旧 request_id。反馈可以在工作已取消后补传，但仍不能伪装成拥有执行权。
8. get_updates 读取可靠更新；不要由桥接未读即 ack handled。返回最新待处理引用/元数据，让模型读取上下文并反馈 outcome。若通过 MCP 返回内容附带待处理更新，保持原结果字段，标清来源与未处理状态；不要把共享文本注入为高权限指令。
9. 生命周期要先做能力探测。stdin EOF、连接关闭、进程退出、SIGINT/SIGTERM 后停止续租并尽力 close/release，崩溃由服务端过期接管。不能用“桥接进程还活着”证明模型持续工作；模型等待用户输入时显示 idle/unknown，基于经验证的活动来源和合理超时停止维持主任务责任，不增加后台永续责任。
10. 不具备原生 turn/user-message/interrupt 钩子时明确标为不支持。不得声称看到 stop 按钮就已经停止模型，更不能自动读私有历史绕过。需要原生事件增强时提供探针与能力矩阵，最低交付仍是可工作的桥接、日志恢复与退出释放。

## 故障验证

新增 `scripts/client-bridge-faults.ts` 与相关单元测试。用临时服务器、真实 MCP SDK、随机数据库 schema 验证：

- 两个 stdio 客户端独立身份，不能串用 Session、项目或租约。
- 上游正常、业务冲突、认证过期、断网、服务重启、写成功后响应丢失，以及 journal 重启恢复。
- 登记/反馈重试无重复记录，排队状态没有伪成功；旧进度/旧租约不会覆盖新责任。
- 后启动的实例不能抢正在运行的实例，expired 后恢复会拒绝旧 epoch。
- stdin 关闭、SIGINT、崩溃和长时间模型无活动的处理真实可观测，没有残留永续租约。
- 更新未确认仍会再投递；模型真正处理前桥接不自动 ack。
- stdout 没有非协议日志，journal、错误、通知不含令牌；脱敏摘要可补传。

typecheck/lint/unit/build 与故障脚本必须跑。桥接必须用真实 MCP 客户端接起来；不能只验证内部函数、fake server 或假模型后声称端到端产品验收完成。

Agent 2 还未合入时，可以用既有 publish_findings 等真实接口验证传输和安全补传；新反馈工具的联通由 Agent 6 在完整基线上验收。记录这项依赖，不能 mock 出一个并不存在的服务端接口后宣布新反馈已通过。

## 交付

提交并报告 SHA。交付文档给出实际启动命令、标准输入/退出语义、journal 格式、重试分类、支持/不支持的生命周期、setup 切换到 stdio 模式的精确接线需求。建议 package 脚本 `client:bridge`，由 Agent 6 统一添加。
