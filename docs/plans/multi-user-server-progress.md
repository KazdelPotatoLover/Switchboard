# Switchboard 多用户服务器改造进度记录

基线提交：`233909f`（`feat(board): display reported model names across work and feedback`）
实施计划：[multi-user-server.md](multi-user-server.md)
产品约束：[product-spec.md](../product-spec.md)、[conversation-first-collaboration.md](conversation-first-collaboration.md)

## 总体进度（A1–E3 全部完成）

| 阶段 | 任务 | 状态 | 实现摘要 |
| --- | --- | --- | --- |
| A | A1 权限清单与隔离审计 | 已完成 | `src/domain/permissions.ts` + `tests/permissions.test.ts` 守卫全部 23 个领域 action、22 个 MCP 工具、REST 路由与后台/客户端路径 |
| A | A2 固定夹具与隔离测试入口 | 已完成 | `scripts/multi-user-isolation.ts`（`test:isolation`）复现旧模式同仓串项目并建立 7.1 固定夹具 |
| A | A3 本地文件模式与服务器账号模式严格隔离 | 已完成 | `src/config.ts` `resolveServerConfig` + `tests/config-mode.test.ts` + `scripts/setup.mjs --mode local\|accounts` |
| B | B1 账号/会话/票据/成员/邀请/凭据/审计迁移与运维 CLI | 已完成 | `migrations/009_multi_user_accounts.sql` + `src/cli/admin.ts`（`npm run admin`） |
| B | B2 认证服务（Argon2id/Cookie/CSRF/限流）与接口 | 已完成 | `src/auth/password.ts`、`rate-limit.ts`、`accounts.ts` + `src/app.ts` 认证与 CSRF 中间件 |
| B | B3 账号与项目两级管理 API | 已完成 | `src/auth/projects.ts` + `repo-normalize.ts` + `/api/v1/me/*`、`/api/v1/projects/*` |
| B | B4 服务端认证主体、Agent 凭据与首条双账号端到端流程 | 已完成 | `ActorAuthContext`、`agent_credentials`、MCP 工具按能力过滤、`test:accounts` 通过 |
| C | C1 业务表项目归属/复合外键/幂等键改造与项目上下文统一 | 已完成 | `migrations/010_project_scoping_isolation.sql` 全部业务表 `project_id` + 复合外键 `(project_id, id)` + 事务内权限复核 |
| C | C2 查询、检索、上下文、查重、ETag 与统计全量隔离 | 已完成 | `atlasFingerprint`、`readFindings`、`search`、`knowledge.ts`、`related.ts`、`metrics.ts` 全量按 `project_id` 隔离 |
| C | C3 全量协作写操作校验与人类例外接口权限 | 已完成 | 封堵跨项目 `affected_change_ids` / `feedback.change_id` / `depends_on` / `update_intent`，`resolve_decision` 仅限项目 `owner` 并写审计 |
| C | C4 运行会话/凭据绑定、可靠投递与维护任务按项目隔离 | 已完成 | 修复同账号多客户端互吞通知（改按 `session_id` 排除）、撤权/退组即时释放租约与关闭运行实例、按 `project_id` 加锁维护 |
| C | C5 对照 A1 清单全量开放工具并补齐双模式回归测试 | 已完成 | `test:isolation-full`（T03–T06）与 12 项传统后端回归测试全部通过 |
| D | D1 完整前端多用户工作台 | 已完成 | `public/index.html`、`public/style.css`、`public/app.js` 完整支持注册/登录/重置、我的项目/加入的项目、待处理邀请、成员管理、Agent 一次性凭据签发与撤销、账号安全、深链拦截、切号清屏与移动端布局，`test:accounts-ui` 通过 |
| D | D2 客户端接入向导与模板改造 | 已完成 | `src/client/connection.ts`、`src/client/setup.ts` 绑定 `instance_id` / `user_id` / `membership_id` / `credential_id` / `repo_binding_version`，`accounts` 模式 `AGENTS.md` 去个人化 |
| D | D3 本地桥接日志与受控执行器多上下文隔离 | 已完成 | `src/client/journal.ts`、`src/client/bridge.ts` 检测账号/项目/凭据/绑定变化立即停止自动重放并抛出 `JournalContextMismatchError`；`scripts/agent-runtime.ts` 支持 `SWITCHBOARD_AGENT_TOKEN`；顺带修复 `src/adapter/runtime.ts` `heartbeat()` 竞态；`tests/client-multi-user.test.ts` 通过 |
| D | D4 README、开发文档、部署与使用教程更新 | 已完成 | 新增 `docs/deployment-guide.md`、`docs/user-guide.md`，更新 `README.md`、`docs/development-guide.md`、`docs/mcp-tools.md` |
| E | E1 生产 Dockerfile、Compose、反代示例、env 模板与运维脚本 | 已完成 | `Dockerfile`、`.dockerignore`、`docker-compose.prod.yml`、`deploy/Caddyfile`、`deploy/nginx.conf.example`、`deploy/.env.prod.example`、`deploy/backup.sh`、`deploy/restore.sh`（Compose 与脚本语法已验证） |
| E | E2 旧库导入工具、对账、孤儿/异常隔离与恢复演练 | 已完成 | `src/cli/import-legacy.ts`（`npm run import:legacy`）+ `scripts/legacy-import-drill.ts`（`test:import-drill`） |
| E | E3 CI 接入、T01–T10 综合验收与交付报告 | 已完成 | `.github/workflows/ci.yml` 升级 Node 24、`package.json` `verify` 纳入全部新增多用户与安全并发测试、`scripts/multi-user-security-load.ts`（T09/T10）通过 |

## T01–T10 验收场景核对表

| 编号 | 验收场景 | 自动化入口 | 当前环境结果 | 备注 / 真实环境待核项 |
| --- | --- | --- | --- | --- |
| T01 | 账号注册（邀请票据单次并发消费/过期/撤销）、登录、CSRF、重启会话保持、改密吊销其他会话、恢复吊销全会话 | `npm run test:accounts` | **通过** | 自动化完整覆盖 |
| T02 | 同仓库私有项目隔离（P/Q/S）、精确用户名邀请与并发接受、唯一 owner 退出拦截、两步所有权移交 | `npm run test:accounts` | **通过** | 自动化完整覆盖 |
| T03 | 跨项目直接/间接 ID 探测、`search_findings`、REST `scope=repo`、通用工具接口越权、数据库复合外键阻断 | `npm run test:isolation-full` | **通过** | 自动化完整覆盖 |
| T04 | 同账号多客户端互发通知、跨会话/租约隔离、跨用户目标修改拦截、同账号切换模型名保留历史归属 | `npm run test:isolation-full` | **通过** | 自动化完整覆盖 |
| T05 | 共享项目负向知识采纳、Q/S 同仓知识隔离、双 Agent 协商共识、仅项目 owner 例外裁决 | `npm run test:isolation-full` | **通过** | 自动化完整覆盖 |
| T06 | 成员移出/撤权即时释放租约与关闭 runtime、阻断旧 ETag 304、合法接管、重入不复活旧令牌 | `npm run test:isolation-full` | **通过** | 自动化完整覆盖 |
| T07 | 真实 Chromium 浏览器全流程：注册、私有/共享项目、一次性凭据展示、退出彻底清屏、跨号深链阻断、接受邀请、账号资料、移动端布局、零 `localStorage` 令牌 | `npm run test:accounts-ui` | **通过** | 自动化完整覆盖 |
| T08 | 旧库显式映射导入（`--dry-run`、正式导入、未映射/跨项目隔离、租约释放、重复导入幂等）与恢复后安全失效 | `npm run test:import-drill` + `bash -n deploy/*.sh` | **通过（逻辑演练）** | 未在真实生产 PostgreSQL 容器中执行完整 `pg_dump`/`pg_restore`（遵守不碰运行中本地服务/生产库边界） |
| T09 | 反向代理 `Host`/`Origin` 校验、`Secure`/`HttpOnly`/`SameSite` Cookie、无 `Origin` MCP、`/ready`、登录 429 限流 | `npm run test:security-load` + `docker compose config` | **通过（应用层反代头模拟）** | 真实公网域名 + Let's Encrypt TLS + Caddy/Nginx 端到端转发待真实服务器部署后核查 |
| T10 | 10 账号 / 20 项目 / 10 并发客户端负载基准（读 P95 < 500ms，写 P95 < 1000ms，0 错误） | `npm run test:security-load` | **通过（基准测试）** | 读 P50=108.2ms / P95=168.0ms，写 P50=167.8ms / P95=263.2ms，0 错误；30 分钟持续 soak 压测与真实双人编程客户端对话试用未在当前环境执行 |

## 最终全量自动化验证记录

- 命令：`npm run verify`（包含 26 个检查与测试步骤，全部通过，总耗时 1m52s，退出码 0）：
  - `typecheck`、`lint`、`vitest`（14 个测试文件 / 56 项单元测试）、`build`
  - 新增多用户与部署测试：`test:isolation`、`test:accounts`、`test:isolation-full`、`test:import-drill`、`test:security-load`、`test:accounts-ui`
  - 原有回归测试（零退化）：`test:integration`、`test:management`、`test:knowledge`、`test:conversation`、`test:onboarding`、`test:bridge-faults`、`test:dedup`、`test:knowledge-ranking`、`test:truncation`、`test:perf`、`test:reliability`、`test:runtime-faults`、`test:ui`、`test:management-ui`、`test:canvas-scale`
- 部署配置静态校验：
  - `bash -n deploy/backup.sh deploy/restore.sh`：通过
  - `docker compose -f docker-compose.prod.yml --env-file deploy/.env.prod.example config --quiet`：通过

## 现状偏差与方案调整记录

1. **Argon2id 实现与 Node 版本**：采用 Node 24.7+ 原生 OpenSSL `crypto.argon2`（Argon2id, `m=19456, t=2, p=1`，约 28ms，零原生编译依赖），Node 22.x 回退 OWASP `scrypt` 并在登录时自动升级哈希。生产 `Dockerfile` 与 `.github/workflows/ci.yml` 均升级至 Node 24 LTS。
2. **`projects.repo` 兼容未绑定状态**：保留 `projects.repo` 为 `TEXT NOT NULL DEFAULT ''` 兼容 `local` 模式，新增 `repo_normalized TEXT`（未绑定为 `NULL`）、`repo_binding_version INT NOT NULL DEFAULT 0`（0=未绑定）与 `authz_version INT NOT NULL DEFAULT 1`。
3. **`scripts/integration.ts` 清理顺序**：`010` 迁移给 `domain_events` 与 `mutation_requests` 增加了 `project_id` 外键，因此调整了测试 `finally` 删除顺序（先删 `events`/`mutations` 再删 `projects`）。
4. **`src/adapter/runtime.ts` 心跳竞态修复**：修复原有 `heartbeat()` 在等待锁前提前捕获 `this.busy` 导致偶发上报过时状态的问题。

## 当前环境无法完成 / 上线前待人工确认项

1. **真实双人外部编程客户端对话验收**：需在真实多用户服务器上，由两位开发者分别在各自开发机的编程客户端（如 Codex）通过普通对话验证登记、查重、协调与反馈采用（参考 `docs/plans/collaboration-optimization.md`）。
2. **真实公网 Linux 服务器 HTTPS 端到端验收**：需在目标服务器配置 `.env.prod`、DNS 与 Caddy/Nginx TLS 证书，执行实际 `docker compose -f docker-compose.prod.yml up`，并演练一次真实的 `./deploy/backup.sh` 与 `./deploy/restore.sh`。
3. **30 分钟持续并发稳定性压测**：当前已通过 T10 并发基准（10 账号 / 20 项目 / 10 客户端），上线高负载前可按需在预发环境补充长时 soak 测试。
4. **GitHub 推送确认**：所有改动仅在本地 `main` 按原子 commit 提交，未执行 `git push`，待用户审阅确认后推送。
