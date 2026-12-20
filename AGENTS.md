# 仓库协作约定

## 产品方向

Switchboard 是多人、多 Agent 开发同一项目的共享协作层。需求入口是人各自使用的编程 Agent 对话；Agent 自动登记目标和工作、发现重复或依赖、协调分工，并共享成功经验、失败尝试与用户否定的原因和适用范围。默认人之间不交换工作信息，不能把人工转述当作协作机制。

网页的常规写操作限于创建项目和绑定仓库，其余内容以观察和追溯为主。不要把网页填写目标、设置 ready、拆任务、维护进度或人工计划审批作为日常开工前提。Agent 维护自己用户请求衍生的工作，不因此获得修改同伴需求或项目全局边界的权限。

实现与验收优先普通客户端对话中的自动协作。`agent:start` 消费预先登记任务的受控循环属于已有实现，不能单独证明目标体验成立。MCP 本身不自动获得用户消息；仅靠提示词的接入不能声称可靠捕获了所有用户反馈。产品目标与当前能力须明确区分，详见 [产品说明](docs/product-spec.md)和[对话驱动协作改造计划](docs/plans/conversation-first-collaboration.md)。

## 快速迭代工作流

当前快速迭代阶段默认在 `main` 开发和提交，不为每次变更新建分支或要求 PR。已在功能分支完成并验证的变更，优先通过 fast-forward 合入 `main`，保留原有提交历史。

用户明确要求隔离开发、分支或 PR 时遵循其要求。推送按用户当前授权执行；推送前同步远端并检查分歧，运行相关验证，不跳过仓库保护规则，不使用 force push。

## Git 提交格式

使用 Conventional Commits，标题格式为：

```text
<type>(<scope>): <英文简短描述>
```

`scope` 可选，省略时写作 `<type>: <英文简短描述>`。标题使用英文，简洁描述这次提交的实际变更；必要时在正文补充原因和验证结果。

常用 `type`：

- `feat`：新增功能。
- `fix`：修复缺陷。
- `docs`：文档变更。
- `refactor`：不改变功能行为的代码重构。
- `test`：测试变更。
- `chore`：工程配置、依赖或维护工作。

`scope` 使用受影响的模块名称，例如 `mcp`、`board`、`auth`。

示例：

```text
feat: add shared MCP collaboration MVP
fix(auth): reject expired credentials
docs: document commit message conventions
```

提交前检查变更范围，运行与变更相关的验证，并确认没有包含凭据或本地运行文件。已有提交不因采用此格式而自动改写；推送使用正常 push，不使用 force push。
