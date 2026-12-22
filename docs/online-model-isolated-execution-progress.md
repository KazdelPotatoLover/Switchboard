# 官方客户端与隔离执行：实施与验证记录

## P0 / R01–R04　2026-12-22

**决定：当前组合不支持联网受限派发。** 两个正式二进制均可在无账号、完全断网的独立环境初始化。这不是登录或推理证据。尚无能持续证明官方最小出站、同服务外部动作限制以及工具与账号隔离的执行器。不是断定产品的所有版本均不支持。真实连接 0，推理请求 0，未读写日常登录目录，未接入代理、API 或替代计费渠道。

共同环境：Ubuntu 26.04 / WSL2 Linux 6.18.33.2-microsoft-standard-WSL2，bubblewrap 0.11.1，Node 22.22.1。基线 23ea801，计划 34c5038。仅在临时仓库和一次性 PostgreSQL 16 库做回归。原 pilot 只读核对干净，5c01b4f 仍在；不追认旧证据。三条验收项重放：两项功能、no_merge 和 no_push，原离线隔离探针、A01–03、A05（桥接→后台 CLI→离线 clamp→服务端原子完成）通过。

### 报告一：Codex App Server，plan_reviewer / auditor

2026-12-22 02:18:52 UTC，codex-cli 0.179.0，app-server --listen stdio://，initialize 仅返回 userAgent、codexHome、platformFamily、platformOs 字段，关闭输入后 exit 0。断网生成安装版 JSON schema：thread/start 有 sandbox、approvalPolicy、ephemeral，thread/resume 有 sandbox、approvalPolicy，turn/start 有 sandboxPolicy、approvalPolicy、disabledPluginIds、outputSchema。未从这些字段获得强制禁用一切工具的证明。没有创建、恢复线程或提交回合；实际模型、审查返回及登录恢复未验证。

### 报告二：Antigravity ACP，planner / implementer_backend

2026-12-22 02:18:53 UTC，agy 1.6.1，acp --stdio --process-per-session --disable-telemetry --sandbox --include-default-customizations=false；initialize 声明不提供读写文件和终端，返回 loadSession、promptCapabilities、sessionCapabilities、mcpCapabilities、auth 能力键，exit 0。安装版帮助的终端沙箱、独立配置和会话选项不能证明所有内置动作均经 ACP 审批。未创建会话；Neon 计划、Hydrogen 单条替换、实际模型、登录及刷新未验证。

复现（传入用户已确认的两个本机官方可执行文件的绝对路径，不从仓库运行供应商命令）：

    node --import tsx scripts/official-client-offline-probe.ts /absolute/path/to/codex /absolute/path/to/agy
    node --import tsx src/cli/orchestrate.ts doctor --restricted --transport online_proposal --template standard
    node_modules/.bin/vitest run tests/online-*.test.ts tests/orchestration-engine.test.ts

诊断命令未携带具体任务及材料授权，不能授予执行权；本次基础就绪但 can_dispatch=false，退出 1。断网探针只发送 initialize，丢弃 stderr 和响应原文，不存账户信息。客户端、内核、隔离器、配置、角色、模型或策略变化须重新验证。

### 支持矩阵（两家同判，限上述构建）

|项目|当前结论|证据或缺口|
|---|---|---|
|宿主仓库、项目指令、Git 钩子、个人插件目录、宿主 HOME、终端、外部网络、后代访问同一宿主资源|已强制限制（仅断网探针）|独立挂载、PID 和网络命名空间、空环境、临时 HOME、无控制终端；宿主标记与子进程反例见 B03|
|协议权限请求、扩展开关、终端沙箱选项|仅可观察|握手未见工具请求；不据此认定无工具|
|内建扩展、内置工具、浏览器、远端连接器、内置指令与钩子、内置终端及后代能否访问同一客户端资料|未验证|专用真实登录、重启/刷新、联网动作和会话清理均未实测|
|仅允许必要官方服务且禁止同服务发布、工具取用身份|不支持|本次系统策略只能证明完全断网，不能以无限联网替代|

B01：只给规划方离线模块，修复前仍派发 1 次模拟规划。改为计算整个模板、角色覆盖与实际授权交集后，缺少审计/审查模块时 0 派发、无候选工作树。B02：过期、版本及绑定漂移、自报成功均拒绝。B03：review/plan/replace 三次全新替身环境内固定回显成功，宿主监听命中 0，宿主标记、工具、假账号和环境变量对子进程同样不可达。B04：模拟宿主登录依赖被拒绝；真实登录所需范围未验证。上述不等于真实模型正例。

后续选择：保留离线 v2；或等待/核验官方提供的专用订阅身份、纯文本无工具会话和系统层必要服务白名单，在隔离器可观测其完整生命周期后分别授权真实连接与推理。若需额外账号、付费 API 或改变用户工作流，先单独决策，禁止自动代换。

## P1 / R05–R08　2026-12-22

R05 回归先复现旧引擎进入普通规划分支（cli_not_installed），随后固定本地运行模式。配置 restricted_transport 缺省 offline_module；本机 SWITCHBOARD_RESTRICTED_TRANSPORT 与配置冲突即拒绝。online_proposal 没有普通适配器，不注册旧版服务端、不派发、不建候选，切换模式恢复被拒绝。没有任何配置能放行当前未验证的联网路径。

R06–R08 仅断网启动器和离线协议预演。复用 P0 独立命名空间；不建立任何登录或开放出站。两种一次性协议仅能新建会话；模型不符、未声明请求、取消、边界中断及停机不明均拒收，不能再次派发。预演的停止和边界信号为合成输入，不是生产证明。专用登录、最小出站控制器、官方模型往返及联网进程树停止均未验证，P1 真实出口未通过。按计划仅继续纯本地处理和模拟链路。

验证：R05 引擎定向 1 项、适配器/桥接/配置/协议及隔离 30 项、typecheck、lint、独立库 A05 通过。

## P2 / R09–R11　2026-12-22

纯本地材料与提案模块（未开放实际外发）：以供应商、角色、授权正文、读写清单和 Git 基线派生快照与文件 ID。只传 payload，拒绝未跟踪、链接、脏文件、私密路径或识别出的敏感内容。自动过滤不能替代人工材料授权。只允许已发清单内按 ID 补充，不接受任意路径。只读产物沿用现有严格模式；替换只允许实现角色、现有非可执行普通文件，最多 2 个、每个 64 KiB，响应流累计 256 KiB，失败不截断、不写入、不重试。

B05–B07 使用独立临时库、合成两文件与私密样本验证：错角色、旧快照、未知/重复/缺失目标、额外命令与文件声明、重复 JSON 键、无效 UTF-8、空内容和超限均拒绝；两家视图隔离。首次测试将 requirement 误匹配为 require 调用，改为精确匹配。24 项、typecheck、lint 通过。真实格式修复、预算计数和发送仍禁止。

## P3 / R12–R17　2026-12-22

仅合成仓库回放。固定程序通过 stdin 收取数据，在断网临时目录改写两份副本；退出后逐字节核验。重新检查调用方提供的工作、会话、租约、版本、授权、停止与取消快照和 Git 文件状态。Git 临时索引构树，校验父提交、完整变化集合和对象，预期空引用 CAS 建立专用 rehearsal 分支，不写用户索引、主分支或源文件。在新的分离工作树中复用只读断网测试器，分别执行追加的原测试和不可修改的基线独立检查。要求 TAP 非空、无跳过、无失败且候选与指纹一致。

B07–B11：确认双文件实际差异、第二文件无效、硬链接、迟到编辑、不同代次和撤权均不部分发布；模拟更新引用后丢失确认，仅核对既有候选，分支漂移拒绝；跳过测试拒绝。首次回归发现旧工作树指纹为 32 位，已按原格式精确校验。复用执行锁，私有回放记录仅含绑定摘要、阶段、SHA 和指纹，不暂存正文。已校验但未构树的中断保守停在 recovery_required，不能重发。

B12：独立 PostgreSQL 上先复现 v2 注册接口接受 config_snapshot 内的联网标志。修复后拒绝联网标志及错版，v2 注册固定 offline_module/2，更新不可覆盖；本地采证、旧模型步骤和上报器也拒绝新模式。B13：旧引擎补证及不可补历史缺口回归通过，未用替身追认历史。70 项、加锁后 5 项复测、typecheck、lint、test:orchestration-db 和 test:orchestration-repair 通过。

限制：回放不从服务器取真实租约或实时策略，不是生产执行入口；传入 fence 只用于测试，不生成 enforced。未启用真实派发、计费恢复、在线证据新版本、自动重放正文或真实审计。原引擎的时限、重试、原子完成不变；断网本地动作不调用模型。

## P4 / R18–R21　2026-12-22

- R18 / B14：先复现桥接错误返回 queued。现按原 change_id 和 run_id 返回 waiting_input、逐角色原因、model_requests=0、wrote=false 及恢复条件。仅本机存储，不启动后台模型进程、不注册旧服务端；幂等重试复用同一运行。显式 allowed_write_paths 单独校验、记入幂等参数并与本机范围相交，空或无权限范围拒绝。切换身份、换模式恢复均拒绝，本机取消不等待不存在的服务端记录。
- R19：画板和协同详情区分能力不支持、待补证、待同步、实际模型与本地测试。联网三个新阶段仅由明确标志驱动，Chromium 只测试合成标志的渲染，不从 implementing 猜测。没有开启联网注册，未注册任务只在原对话可见。旧模式的首屏、自动刷新、重连、切换项目、受限成员、移动端回归通过。
- R20 / B15：一次性 PostgreSQL 中按顺序应用 001–016，插入旧目标，再运行两次 migrate。017 仅一条迁移记录，旧正文可读且没有合成验收契约。继续用原 config_snapshot 存离线方式和证据版本；未增加数据库迁移。旧路径、受限并行拒绝、旧证据不可追认的既有测试继续运行。
- R21：同步指南、示例、本地工具及受管说明。默认关闭，环境与仓库选择冲突即停。另复现并修复配置中途更换模式未使写入策略失效、预检失败误显示基线为候选的问题。

阶段验证：独立库 test:orchestration-db、test:bridge-faults、test:orchestration-ui、20 项桥接/配置/能力定向回归、追加的 3 项预检复测、typecheck、lint、build、npm test（24 个文件，159 项）通过。新阶段没有真实登录、模型服务或线上画板联调证据。

### P3 补充回归：R14 / B11

Node 22.22.1 对空脚本和未注册测试的脚本均会输出以文件路径命名的伪子测试，汇总为 tests 1、pass 1。两条回归修复前均错误通过验收。离线回放现只检查 stdout，除原有计数要求外必须有独立于脚本路径的具名子测试；同名歧义保守拒绝。未变更 v2 命令。提案与工作区 13 项、typecheck、lint 通过。此检查不能替代受信基线和独立验收。

### P4 补充回归：R18 / B14

模拟首次响应丢失后，原 request_id 重试只能取回状态，缺少阻塞依据。现在同一请求或同一工作的新请求命中原运行时，均从当前代次的预检事件回传相同事实；不重复记录、不创建新候选，取消后不再回传旧预检。20 项桥接、能力与配置测试以及 typecheck、lint 通过。
