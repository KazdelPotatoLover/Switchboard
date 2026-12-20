# Agent 3：普通 Codex 对话的一次接入

直接实现可用接入。先读 `AGENTS.md`、产品说明、对话驱动改造计划、`00-common.md` 和 Agent 1 的 `docs/implementation/conversation-entry.md`。

## 启动与所有权

从已经合入 Agent 1 的准确 SHA 建立 `codex/conversation-3-client` 独立 worktree。与 Agent 2、5 并行。

你负责新文件 `src/client/connection.ts`、`src/client/setup.ts`、必要的客户端上下文辅助文件、`scripts/client-setup.ts`、`templates/client/`、`tests/client-onboarding.test.ts` 和 `docs/implementation/client-onboarding.md`。不改服务端、前端、已有受控 adapter、package/lockfile/README；Agent 4 的 bridge/journal/lifecycle 文件由其负责。

## 目标

用户一次接入后，在普通 Codex 对话说“修复某问题”，Agent 自动调用共享 MCP、登记自己的请求、查询同伴与知识、认领并维护工作。不能要求日常复制项目 ID、到网页建目标或通过 agent:start 另开一个无人任务执行器。

## 实施步骤

1. 先检查本机实际 Codex 版本与 CLI 帮助、现有项目配置能力，再核对官方文档。若应用 OpenAI Docs 技能，遵循其资料检索顺序。不要猜设置键、stdio/HTTP 参数或不存在的消息 hook，也不改变用户账号、模型、全局权限配置。
2. 实现连接文件的严格解析/写入，使用 `00-common.md` 固定的 version=1 字段。校验 MCP URL、UUID、成员及 repo；错误信息不能输出 token。连接文件没有 token，只引用环境变量。使用临时测试目录，权限 0600/目录 0700，现有配置不静默覆盖。
3. 实现一次性 setup 命令：接收 server/project/member/repo/token-env 等非秘密参数；检查服务器项目与凭据身份是否匹配；生成本地连接文件及可用于本机版本的 Codex MCP 配置。认证令牌从环境读取，不让它进入命令行参数、聊天、日志、Git 或模板。
4. 安装能持续被本项目 Agent 读取的工作约定：仓库 AGENTS 的受管块或经验证的客户端机制，选择一种并实际验证。不覆盖已有 AGENTS；受管块有固定标记，重复安装不叠加，更新只替换自己的块。生成的模板由你维护，安装行为只在 setup 被明确运行时发生。不要直接修改开发仓库现在的 AGENTS 文件。
5. 工作约定必须以本次用户请求为主线：加载项目绑定，开工前 begin_work、读候选和知识、必要时协调、再 claim；保存 goal/change/session/lease/version；查询上下文、续租、阶段更新、真实验证与证据；用户纠正更新本人 intent；用户否定同步条件与原因；普通工程分歧让 Agent 协商，改变用户需求时回到原对话澄清。
6. 接入模板能在 Agent 2 的工具未交付时识别 capabilities/tools/list，不能调用不存在的接口或把反馈丢失写成已同步。可以暂用已存在的 Findings 表达有来源的约束，但必须声明能力边界；Agent 2 合入后使用统一的新工具，不再保留两套互不兼容入口。
7. 给 conversation_key/intent_key 提供明确、可恢复的维护方式：每个实际对话和独立需求独立身份，同一需求重试复用；不能把整个仓库永久当一个 conversation。多个 Codex 对话同目录也不能互相覆盖。如果本机拿不到原生 conversation ID，用生成的 UUID 和已登记关联，在能力说明中如实记录。
8. 用户纠正与新需求必须区分。压缩后先从持久记录/服务器恢复已有 goal/change，不能每轮创建新 Goal。缺少关联时重新查询而不是假装恢复成功。无网络时继续合理开发并说明当前未完成协作，恢复后补查。
9. 这项任务先交直接 HTTP MCP 接入。不要自己加永不退出的后台心跳进程；手动会话的续租靠当前明确工作约定，可靠桥接由 Agent 4 实现。输出一份可验证的 generated config 和完整工作模板，而不只是写“建议给 Agent 这个提示词”。

## 必须验证

- setup 拒绝错误 URL、project/repo/member 不匹配和缺失 token；错误输出不泄露秘密。
- 全新安装、重复安装和更新模板均保留原有 AGENTS，受管块只有一份；连接文件被忽略提交。
- 本机 Codex 真能发现 Switchboard 工具，不用纯配置解析成功替代连接成功。
- 至少一个普通 Codex 对话用真实 MCP 自动创建本人目标和工作，不提前人工 ready、不启动 agent:start；原对话纠正能更新原意图，不产生重复记录。
- 文档明确 HTTP 模式哪些行为取决于模型遵守约定，不能宣称捕获了所有用户消息。不能用自己构造一条 tool call 就声称真实模型自动使用工具。

写单元/临时文件测试。公共检查 typecheck/lint/unit/build，加一个真实客户端接入探针；真实模型仅在隔离夹具中使用当前账号，不改用户实际项目、不推送。如果本机客户端或额度限制阻止验证，保留可复现步骤与明确缺口，不编造通过。

## 给 Agent 4 的交接

文档必须包含连接类型与导出函数签名、setup 的实际启动命令、生成配置路径、安装块标记、上下文身份策略，以及 direct HTTP 模式能力/局限。Agent 4 读取同一 connection.json；不要把未实现的桥接写入默认命令。

交付代码、模板、实际验证结果并提交；报告分支与 SHA。package 脚本命名建议 `client:setup`，具体接线由 Agent 6 完成。
