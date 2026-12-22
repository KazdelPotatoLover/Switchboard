# Switchboard MCP 工具速查

受限本地候选：begin_work 的 acceptance_contract v2 保留原索引，功能规则列 command_ids，执行限制分别列 no_push、no_merge 或 write_scope。仅执行器在 code_review / finalizing 以 update 幂等追加 evidence，complete 的 verification.rule_refs 引用所有规则，criteria 各自引用对应子集；缺少任一项返回 VERIFICATION_REQUIRED。不能用普通进度、模型判断或事后快照替代。

允许等待的客户端跟踪同一 run_id；补证不要求用户重发指令。纠正用原会话、原工作和最新 expected_control_version，提供原因与新规则。仅独立需求使用新 intent_key。等待同步不计完成，先 inspect，再决定是否重放同一请求。网页只观察与追溯，不授权执行。

下表对应 HTTP 接口。可用工具和参数以 `tools/list` 为准：在 `accounts` 模式下，`/mcp` 仅接受项目级 Agent Bearer Token，且按当前凭据能力动态过滤 `tools/list`（普通 Agent 凭据不暴露项目管理工具，仅当项目 `owner` 为该凭据开启规划权限时才暴露 `switchboard_manage_milestone` 与 `switchboard_manage_goal`）。本地桥接自行维护会话，隐藏 `switchboard_manage_session`。完整字段约束见[输入定义](../src/domain/contracts.ts)与[权限策略清单](../src/domain/permissions.ts)。

| MCP 工具 | 用途 |
| --- | --- |
| `switchboard_begin_work` | 从用户对话直接登记就绪目标与未认领任务，返回相关工作与相关性排序知识 |
| `switchboard_update_intent` | 更新本人对话目标的标题、描述、验收条件或暂停/取消状态 |
| `switchboard_record_feedback` | 记录用户否定方向、测试失败或撤回/替代结论，附适用条件与可为空的原因 |
| `switchboard_record_relation` | 声明或确认同项目工作关系（含 `supersedes_id` 纠正与依赖检查） |
| `switchboard_record_feedback_use` | 记录当前工作对历史知识/否定的采用结果（`adopted` / `not_applicable` / `retest` / `refuted`） |
| `switchboard_manage_session` | 订阅项目、心跳、恢复或关闭受控运行实例 |
| `switchboard_get_updates` | 读取仍未确认的可靠项目更新 |
| `switchboard_ack_updates` | 确认更新处理结果（`handled` / `waiting` / `stopped` / `superseded`） |
| `switchboard_get_project` | 查询共享目标、工作、阻塞决策、截断标记与最近动态 |
| `switchboard_manage_project` | 人类成员创建或编辑项目及规划授权 |
| `switchboard_manage_milestone` | 创建/编辑里程碑、计划日期与归档 |
| `switchboard_manage_goal` | 规划者编辑目标、验收、优先级、责任人与计划状态 |
| `switchboard_manage_work` | 修改任务定义、子任务验收与同项目依赖 |
| `switchboard_manage_claim` | 认领、续期或释放任务主责任租约（含高置信重复协调与 `same_work` 检查） |
| `switchboard_search_findings` | 按时间排序与游标分页检索历史知识及纠正链 |
| `switchboard_report_run` | 本地多模型执行器上报脱敏协同运行状态、步骤实际模型归属、代次/序号围栏事件与原子完成 |
| `switchboard_register_goal` | 登记团队目标及验收条件 |
| `switchboard_start_work` | 在既有目标下提议/认领子任务，或显式加入已有工作 |
| `switchboard_get_context` | 读取目标、相关工作（含已完成复用指引）、相关性排序知识、关系与协商 |
| `switchboard_publish_findings` | 发布精简的观察、假设、根因、约束、测试结果或修改摘要 |
| `switchboard_report_progress` | 报告阶段、声明文件范围、错误指纹、验证证据与关系反馈 |
| `switchboard_propose_decision` | 提出带选项、取舍和影响范围的工程协商 |
| `switchboard_review_decision` | 受影响工作提交接受/异议与证据，达成一致后自动记录共识 |

所有写工具必须带 UUID `request_id`，同一操作重试复用该 ID。带乐观锁的操作需提供 `expected_version`。MCP 不提供人类裁决工具。

### 本地桥接专属协同控制工具（仅本机启用时暴露，不透传服务端）

当目标仓库的 `.switchboard/orchestration.json` 设置 `"enabled": true` 且当前进程并非被编排的子 Agent（`SWITCHBOARD_ORCHESTRATION_SUBAGENT !== '1'`）时，本地 stdio 桥接额外提供以下 3 个工具：

| 本地桥接工具 | 用途 |
| --- | --- |
| `switchboard_run_start` | 为已通过 `switchboard_begin_work` 登记的 `change_id` 启动本地多模型协同运行，立即返回 `run_id`（拒绝入口仍持有主租约时启动）。可传用户显式授权的非空 allowed_write_paths，只能缩小范围；likely_scope 不是授权。联网预检未通过返回 waiting_input 和 preflight，不启动工作进程。 |
| `switchboard_run_status` | 查询本地协同运行阶段、各步骤实际模型、预算使用、候选分支与增量事件 |
| `switchboard_run_control` | 提交 `pause` / `resume` / `cancel` / `correct` / `switch_role_model` 控制指令（要求 `expected_control_version`） |

## 模型名与成员身份

写工具支持可选的 `model_name`，填写客户端当前提供的模型名称或 ID，最长 100 个字符。模型未知时省略。客户端切换模型后，应在下一次写操作中提供新值。同一操作重试时保持原参数。

| 字段 | 含义 | 示例 |
| --- | --- | --- |
| `model_name` | 调用方上报的推理模型，供画板展示和筛选 | `GPT-5` |
| `agent_type` | 客户端或运行环境 | `codex-app-server` |
| `member` | 凭据绑定的成员（`accounts` 模式下由服务端从 `user_id`/`membership_id` 派生用户名，用于权限与历史归属） | `alice` |

在 `accounts` 模式下，MCP 响应的 `meta` 同时返回 `instance_id`、`auth_mode`、`user_id`、`username`、`membership_id`、`credential_id`、`project_id`、`repo` 和 `repo_binding_version`，供 `client:setup` 与本地桥接核验身份、防止跨账号或跨项目重放。同一用户可以同时运行多个 Agent 客户端/模型，服务端按 `session_id` 而非仅按成员名路由可靠更新，不同客户端互不吞掉对方的通知或绕过租约检查。

会话保留最近上报的模型。任务在登记、认领和汇报进度时记录模型，换人认领时按新会话更新。反馈、采用记录和协商答复保留发布时的模型。旧版客户端无需提供此字段，未上报时无法确认模型身份。

## 记录协作效果

`switchboard_report_progress` 可以附带可选字段 `collaboration_effect`，跟随当次进度事件入库。只记录本阶段新增的观察，重试同一操作时复用原请求 ID。以下片段可放入已有进度请求。

```json
{
  "collaboration_effect": {
    "extra_user_actions": 0,
    "avoided_work": [
      {
        "step": "investigation",
        "evidence": { "description": "复用同伴记录的连接池耗尽复现步骤，省去了重新采集请求日志的调查。" }
      }
    ]
  }
}
```

- `extra_user_actions` 记录用户为协调工作额外执行的操作次数。明确观察到没有额外操作时填 0，未知时省略。
- `avoided_work` 列出实际省去的重复调查（`investigation`）或实现（`implementation`），每项附脱敏证据。仅命中候选或声明复用关系时不要填入。
- 从 Switchboard 根目录运行 `npm run metrics:report -- owner/repo <project-uuid>`，按目标查看上报的次数、证据、复用来源和反馈采用情况。无次数记录时返回 `null`。总计只包含有记录的观察，覆盖范围见 `requirements_with_action_counts`。

联网隔离尚未通过时，switchboard_run_status 的 preflight 记录角色阻塞原因、model_requests、wrote 和 recovery。入口一次性告知，不轮询等待模型。未向服务端注册的运行不在共享画板伪造进度，可用原运行及控制版本本地取消，不能以其他模式恢复。无真实模型或外发授权时不要执行联网诊断。
