# 单人工作台开发记录

管理总览、回收站、待办、自动交接及迁移 018 的启用条件见[管理后台使用说明](admin-console.md)。

对应[开发计划](plans/solo-workspace-and-board.md)，设计基线 `e814fd0`。当前可回放多模型阶段，选择 WSL 文件夹重新打开已授权项目，也可以**确认接入授权来源的新 Git 目录**。普通模式不新增目录权限。网页只检查本机服务端的对话工具，不代表 Codex 已加载工具。客户端注册仍需参照[接入说明](implementation/client-onboarding.md)，不要用强制覆盖来重复安装。

## 实现与复现

| 编号 | 提交 | 结果 |
|---|---|---|
| W01、W03、W04 | `a40fa03` | 先复现只有最近 GPT、没有参与者的失败，再从项目和运行范围内的步骤批量生成摘要。普通 Agent 仍使用客户端上报的信息。 |
| W02 | `4d8cf0f` | 临时 Git 根、一次性数据库、模拟身份。初次运行重新打开用例在预览处得到 404。保留独立的端到端接入门槛。 |
| W03、W06 | `42a5be0` | 历史按开始时间和 ID 倒序翻页；先读指纹再取快照，避免在旧快照上贴新版本。 |
| W05、W06 | `9518911` | Chromium 首屏先复现 0 个阶段而非 5 个。现在用可折叠、可键盘操作的阶段列表表达顺序和返修，原画布保留依赖；点击才获取指定运行详情。 |
| W04–W06 | `ec45bcf`、`5be40dc` | 修复证据与候选不匹配仍显示通过的问题。区分跨代次重试和独立尝试；子任务独立归属，按模型筛选保留同次运行上下文。 |
| W07 | `43c220e` | 默认关闭。显式启动、真实回环连接、同源、管理员会话和防伪值共同限制本机能力。 |
| W08（只读）、W09 | `525b8d8` | 单层目录、面包屑、分页、手动路径及 Git 诊断。先复现接口不存在、授权根位于链接工作树内仍可启动等失败。 |
| W06（项目切换回归） | `aae73c9` | 创建成功后弹窗先关闭，新项目快照随后渲染。浏览器测试等到对应项目选项出现再验证实际选中值，不依赖固定延时。 |
| W11（CLI） | `01ec767` | 复现指定仓库名可以掩盖实际 Git 来源不一致。安装和检查独立读取 origin，不允许用旧仓库名跳过来源检查。 |
| W10 | `3405edd` | 每个本机实例、管理员和原登录范围使用独立索引。目录位置、服务端项目 ID、仓库授权分开保存和核对。 |
| W08、W11、W13、W15（已有连接） | `1a6be5b` | 旧项目首次关联须明确确认。重新校验目录身份、连接、Git 和服务端授权；相同请求可重试，不创建项目，不写入仓库。 |
| W10–W12（范围检查） | `8f4f999` | 不同远程可在同一登录会话中分别确认。项目画板只读，逐次核验授权。最近记录也核对授权指纹；移除不解除绑定。 |
| W12（已有项目） | `d2139fd` | 单层浏览、手动路径、预览、取消、打开和最近项目。确认前展示相对目录、分支、远程、项目 ID 和写入范围；服务在线与客户端连接分开显示。 |
| W11、W13 | `727cacb` | 先复现新来源规则不被接受、缺少预留接口，再增加显式规则、私有创建请求与恢复点，兼容旧索引。 |
| W11、W13 | `6e79e1a` | 先复现新目录只能返回 `unavailable`。确认后沿用项目创建事务，按目录固定身份安装文件，核验本机 MCP 工具；覆盖目标被占用、事务提交后响应丢失及工具检查中断。 |
| W12、W13 | `9c76743` | Chromium 先复现找不到项目名称输入框。现可预览文件、改名、确认并处理安装中断。模拟工具检查失败后重新预览，继续进入原项目。 |
| W14（模拟客户端） | `fd8317a` | 项目级 stdio 桥接、受管 `.codex/config.toml` 与 `AGENTS.md` 合并、服务/身份/工具/客户端加载状态分离；模拟客户端取工具、普通对话登记、撤权断开和重开恢复均通过。 |

## 本机启动与操作

1. 准备可信的 WSL Linux 开发环境、独立测试数据库和临时 Git 仓库。使用 `local` 模式、`127.0.0.1` 监听、允许 `127.0.0.1` Host、无反向代理。只为指定的 `human` 凭据设置 `local_admin: true`，不要在仓库连接文件中分配权限。
2. 只浏览时运行 `npm run dev -- --solo-workspace --folder-root=/绝对路径/授权目录`；需要项目级桥接时增加 `--solo-bridge`。授权根不能是文件系统根、用户主目录或某个工作树的子目录。仅浏览不会读取旧连接、创建索引或提供确认接口。
3. 如需打开已有项目，在服务端 `SWITCHBOARD_AUTH_FILE` 对应管理员条目增加下列字段（仅示例，保留原身份、散列与过期时间）。为本机实例生成稳定的专用 UUID；`project_id`、`repo`、`agent_member`、`token_env_var` 取自这个项目已核对过的身份。`remote` 使用含主机名的规范化 Git 来源，无远程时明确填 `null`。多个项目分别列出，不从网页接收授权范围。

```json
{
  "local_admin": true,
  "local_workspace": {
    "instance_id": "89564838-677e-4da9-b01b-4b434f9509f3",
    "projects": [{
      "project_id": "7ec73ead-632d-4f72-bcfc-1598ac24bcc5",
      "repo": "team/app",
      "remote": "example.invalid/team/app",
      "agent_member": "codex",
      "token_env_var": "SWITCHBOARD_AGENT_TOKEN"
    }]
  }
}
```

4. 由可信启动器提供上面列出的 Agent 环境变量，必须匹配有效的服务端 Agent 凭据、成员和仓库。不要把值写入仓库或浏览器。准备当前用户独占的已存在目录（`0700`），不得位于 Git 仓库内，也不得与授权根互相包含。以下命令假定已配置隔离的 `DATABASE_URL`，且示例私有目录尚不存在：

```bash
mkdir -m 700 "$HOME/.switchboard-solo"
npm run dev -- --solo-workspace --folder-root="$HOME/project/personal" --solo-state="$HOME/.switchboard-solo"
```

5. 登录后选择“打开文件夹”，逐层进入或粘贴 WSL 路径。预览后核对目录与项目，首次点“确认关联并打开”，之后可从最近项目点“打开已有项目”。选择“返回登录项目列表”退出该视图。取消预览不写入；移除只隐藏最近项。重启时省略全部三个参数即可关闭，不删除历史和索引。

### 首次接入与恢复

在上述可信管理员的 `local_workspace` 内增加可选的 `new_projects`。没有已有项目时保留 `projects: []`。以下两个示例分别授权**无远程**和**指定主机与路径**；仅保留需要的条目，并在服务端提供相符的、有效的独立 Agent 身份与环境变量。省略或清空 `new_projects` 即不授予新接入能力。

```json
{
  "new_projects": [
    { "remote": null, "repo": "local/demo", "agent_member": "codex", "token_env_var": "SWITCHBOARD_LOCAL_TOKEN" },
    { "remote": "example.invalid/team/demo", "repo": "example.invalid/team/demo", "agent_member": "codex", "token_env_var": "SWITCHBOARD_TEAM_TOKEN" }
  ]
}
```

- 每个来源只允许一条规则。`null` 不匹配来源不明、多远程或带重写的仓库。规则适用于**授权根内所有匹配目录**；仅授予拟接入项目需要的根和范围。相同来源的克隆各自建项目，不自动合并。`local` 令牌仍是仓库级权限，并非新的项目级令牌；不同安全边界应配置独立仓库范围和凭据。规则不授权导入其他已有项目，私有索引还必须有本次接入记录。移除规则会同时停用依赖它的本机重开和画板读取，不撤销原有令牌本身。
- 选择 Git 根目录，预览时核对 Git 来源、目录、项目名及文件列表。点击“接入此文件夹”后才会创建项目。首次写入 `.switchboard/.gitignore`、`.switchboard/codex-mcp.toml`（HTTP 兼容片段）、`.switchboard/connection.json`，不含令牌值；启用桥接时再合并受管 `.codex/config.toml` 和 `AGENTS.md` 块，保留已有 MCP 与自定义内容，不修改信任、初始化 Git 或启动模型。已有 `.switchboard` 必须为当前用户私有目录（`0700`）。遇到同名文件、链接、损坏或不安全权限时停止，不强制覆盖。
- 确认后先保存创建请求，再执行事务；响应丢失时复用服务端生成的幂等键。项目创建成功后保存原项目 ID，安装时只接受本次恢复点对应的确切内容，按预览补缺失文件。验证本机 `/mcp` 的工具、身份和项目状态后才保存最近记录并打开画板。`client_unverified` 表示未核实普通客户端，不能据此声称 stdio 编排可用。
- 中断时先按提示检查本机授权、服务、私有目录和冲突文件；保留原实例、启动端口、目录与私有索引，选择“重新预览 → 继续接入”。刷新后也可重新选择原目录。若授权或目录身份已变化，不能自动改绑。不要删除索引、原文件或数据库项目来重试。异常退出留下索引锁时先停止该实例并核查锁的归属，程序不会自动抢锁。

### 本机 HTTP 客户端

管理员可在服务端 `local_workspace` 内显式设置 `"manage_clients": true`，默认关闭。仅支持 `projects` 中的明确授权；使用「打开文件夹」进入项目后，打开「接入 → 客户端管理」。每个客户端使用独立名称，实际成员标识带随机后缀。签发后仅显示一次完整的 `Authorization` 值（包含 `Bearer ` 前缀），复制到本机 HTTP 客户端，地址为工作台同源的 `/mcp`。不要将密钥放进仓库、截图或对话。遗失时撤销再签发；撤销不删除历史或解除其他客户端的连接。

凭据只在本机回环的 MCP 接口生效，限普通对话、查询、认领和进度工具，不可用于网页登录或编排。索引只存哈希，最长 30 天，每项目最多 32 个。每次认证检查管理员与 Agent 授权及项目状态；local 是仓库级身份，同仓库存在其他项目（含归档）时暂停使用，仍可从原项目撤销。隐藏最近记录不撤销凭据。已有 stdio 配置和文件凭据不在该列表中。

## 接口和权限

- `GET /api/v1/projects/:id/runs` 每页最多 50 次运行；下一页传 `before=<next_cursor>`，可按 `change_id` 限制范围。游标必须属于同一查询范围。`GET /api/v1/projects/:id/runs/:runId` 支持 ETag；账号模式下非发起人读取详情返回 403，不影响获准查看的公开摘要。
- 画板按每项工作的最新运行投影，不依赖历史第一页。步骤按执行代次、开始时间、ID 排列。已核实模型按供应商和模型 ID 去重；未核实和本地测试不计入模型。没有可信用例数时只显示“命令通过”，不由命令列表推算用例数。
- 使用同源浏览器登录后，`GET /api/v1/local/session` 返回 `data.csrf_token`。后续目录请求都须带 `X-CSRF-Token`。不接受 Bearer、代理转发、普通成员或 Agent。`accounts` 模式不能启用。关闭时路由不存在。
- `GET /api/v1/local/folders` 从授权根开始。可选 `parent_id` 或 `cursor`，不混用。返回 `breadcrumbs`、`folders` 和 `next_cursor`；每页最多 50 个目录。目录标识与会话、路径各层的身份绑定，有效期两分钟，重启后失效。只浏览当前层，不返回文件内容或绝对路径。
- `POST /api/v1/local/projects/inspect` 传 `{folder_id}` 或 `{path}`（授权根内的 WSL 绝对路径或 `~/`），开启索引后也可传 `{recent_id}`，三选一。返回目录类型、分支、分离头、首个提交、嵌套及远程诊断。`remote_status` 的 `local`、`identified`、`unverified` 分别表示未配置远程、识别到单一来源、无法可信识别。匹配已有授权或明确的新来源规则才签发短期 `confirmation_id`。新接入和断点恢复分别返回 `create_project`、`resume_project` 与 `files`（剩余待写入文件）。预览不连接 Git 远程、不执行仓库代码。
- `POST /api/v1/local/projects/open` 接受 `{confirmation_id, request_id}`，两者均为 UUID。仅 `create_project` 可选 `title`（1–200 字符，不能含路径分隔符或控制字符）。两分钟内在原会话重新检查路径各层、Git、连接与授权；重复请求沿用同一请求 ID。成功返回 `project_id`、`title`、`connection_status: client_unverified`，新接入与恢复另有 `tools_checked: true`。已有项目首次关联和再次打开分别为 `associate_existing` 和 `open_existing`，仅更新私有索引（`0600`，加锁、原子替换），不改写项目文件。
- 首次安装文件冲突、并发占用、预留后中断分别返回 `409 LOCAL_SETUP_CONFLICT`、`LOCAL_SETUP_BUSY`、`LOCAL_SETUP_INCOMPLETE`。不返回内部异常、令牌、环境变量名或绝对路径。
- `GET /api/v1/local/projects/recent` 从私有索引读取授权根内、授权仍匹配的历史，只显示相对路径。`DELETE /api/v1/local/projects/recent/:id` 隐藏记录，不解绑、不删除任务。仅显式打开过的项目可通过 `GET /api/v1/local/projects/:id/` 下的 `atlas`、`findings`、`runs`、`runs/:runId` 和 `orchestration/stats` 读取。撤权即拒绝新的读取，原登录身份和非本机接口的权限不扩大。
- 授权不足返回 `403 LOCAL_PROJECT_DENIED`；连接不合法、绑定冲突、索引异常或项目归档分别返回 `409 LOCAL_CONNECTION_INVALID`、`LOCAL_BINDING_CONFLICT`、`LOCAL_INDEX_UNAVAILABLE`、`PROJECT_ARCHIVED`。目录移动或复制后不自动改绑，连接地址指向别处时不尝试访问该地址。
- 输入不合法返回 400，目录不可用或工作树不支持返回 403，目录标识失效、目录身份改变或 Git 元数据不支持返回 409。仅支持同一文件系统、当前用户拥有且有读写进入权限的可见目录；不跟随链接，不支持链接工作树。只读有界 Git 元数据，系统 Git 在仓库外从标准输入解析配置，禁用 include，不执行仓库脚本。预览不检查提交对象完整性，也不是后续写入许可。

## 验收与限制

使用 WSL Ubuntu-26.04、Node 22 和独立可销毁的 PostgreSQL 16。所有数据库命令都显式指定临时 `DATABASE_URL`，使用随机 schema、临时目录和模拟客户端。没有使用真实账号、联网模型或原 Pilot 工作目录。

2026-12-22 验证记录：第一次 `npm run verify` 在模拟暂停后释放租约时出现一次 `LEASE_REQUIRED`，单跑 `npm run test:runtime-faults` 和第二次全量中的该项均通过。未改租约逻辑，尚不能排除偶发失败。第二次全量在创建项目后提前读取了空的选择器值；修正等待条件后，`npm run test:management-ui` 通过。

第三次在 `aae73c9` 上运行 `npm run verify` 全部通过：Vitest 26 个文件、173/173 个测试通过，类型检查、Lint、构建、数据库、隔离、编排、故障注入和 Chromium 回归均通过。当时的独立接入用例在 `POST /api/v1/local/projects/open` 得到 404；本批实现后已并入默认 `test:onboarding`，不再需要 `SOLO_FOLDER_GATE`。

| 用例 | 本轮检查 |
|---|---|
| U01–U03 | `npm run test:solo-board`、阶段和构图单测：脱敏的 clamp 回放为 1 项工作、3 个模型、5 个阶段、10 次尝试（4/2/1/1/2）。Neon、Hydrogen 均可筛选，GPT 出现于两个阶段。测试命令通过，独立审计仍待处理。覆盖空状态、未核实、换模、并行子任务和普通任务；不据脱敏夹具推断真实运行情况。 |
| U04–U06 | 画板、编排与画布规模回归检查手动刷新、标签页恢复、重试、陈旧证据、52 条运行分页、延迟响应、100 个任务、长名称、键盘与缩放。截图由 `test:solo-board` 生成到被忽略的 `.switchboard/screenshots/solo-{1440,1024,390}.png`，不提交。 |
| U07、U10、U11、U16 | `npm test -- tests/local-folders.test.ts tests/config-mode.test.ts tests/permissions.test.ts`、`npm run test:solo-board`、`npm run test:accounts-ui`：受限目录、过期与目录调换、链接、特殊文件、只读开关、普通账号隔离；Chromium 逐层浏览、取消、手动输入、确认及撤权刷新。未在 Windows 原生浏览器上实测。 |
| U08、U09、U12、U13（已有连接部分） | `npm test -- tests/client-onboarding.test.ts tests/local-index.test.ts`、`npm run test:onboarding`：同一登录打开两个不同远程和一个无远程项目、同名克隆冲突、确认重试、撤权、索引重启、移除与重新打开。旧 `connection.json` 和 `AGENTS.md` 原样保留。只用临时项目，未在真实 Pilot 上打开或迁移。 |
| U07–U12（首次接入） | `npm run test:onboarding`、`npm run test:solo-board`、索引与配置单测。无远程、同名克隆、错误主机、撤权、目录替换、同请求并发、写入冲突、创建响应丢失、工具未核验和继续接入。三种宽度截图保存在忽略目录 `.switchboard/screenshots/enroll-{1440,1024,390}.png`。 |
| U12–U15（未验收） | stdio 受管配置合并、目录移动后的重新关联、运行占用、真实客户端加载、普通对话演示和模型设置尚未完成。 |

2026-12-22 在 `d2139fd` 上使用一次性 PostgreSQL 16 运行 `npm run verify` 全部通过：Vitest 27 个文件、179/179 个测试通过，类型检查、Lint、构建、数据库、接入、隔离、编排、故障注入和 Chromium 回归均通过。此次接入验收仅覆盖已有项目的授权打开，不代表完成新目录首次安装或真实客户端验证。

本批回归先复现授权目标改变后仍展示旧目录、桌面状态折行。修复后发现管理抽屉边缘错位，恢复顶栏宽度并缩小按钮间距，`npm run test:management-ui`、`npm run test:accounts-ui` 与 `npm run test:solo-board` 均通过。预览截图位于被忽略的 `.switchboard/screenshots/folders-{1440,1024,390}.png`。

2026-12-22 W14 在一次性 PostgreSQL 16 和临时 Git 目录上实现项目级 stdio 桥接、受管配置合并和客户端状态查询。`npm run verify` 全部通过：Vitest 28 个文件、184/184 个测试；类型检查、Lint、构建、数据库、多人隔离、编排、故障注入和 Chromium 回归均通过。集成测试覆盖保留已有 MCP 与 `AGENTS.md` 自定义内容、预览后冲突、同请求幂等、模拟客户端工具加载、普通对话登记、撤权断开、重开恢复和配置篡改保护；验证不涉及真实模型或真实 Codex 对话。全量日志保存在被忽略的 `.switchboard/solo-w14-213b6b21-final.log`。

下一步是完成 W14 的真实 Codex 普通对话验收和 W15 的重新定位、占用与迁移处理。固定目录在模拟客户端验收后已具备试用条件，但未完成普通对话演示前不宣布单人首版可发布。W16–W21 属于第二版。
