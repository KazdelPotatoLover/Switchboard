# Switchboard 生产部署与运维指南

> 适用模式：`SWITCHBOARD_AUTH_MODE=accounts`（单服务器自托管多用户部署）。
> 本地单团队开发请参考 [README](../README.md) 的本地开发章节，本指南不修改你的本机开发配置。

## 1. 部署架构

生产环境使用 Docker Compose 在单台 Linux 服务器上运行：

- **Reverse Proxy（Caddy 或 Nginx）**：监听公网 `80/443`，负责 TLS 终止，向内转发至仅绑定回环地址的 Switchboard 应用（默认 `127.0.0.1:3000`）。
- **Switchboard App (`app`)**：Node.js 24 LTS 非 root 容器，以 `SWITCHBOARD_AUTH_MODE=accounts` 启动，负责网页工作台、REST API、Streamable HTTP MCP (`/mcp`) 和后台维护循环。
- **PostgreSQL 16 (`db`)**：仅在 Docker 内部网络可见，不暴露公网或宿主机端口，数据保存在持久化卷 `pgdata`。
- **一次性运维容器（`migrate` / `admin`）**：使用 Compose `tools` profile 按需运行，负责数据库迁移、签发注册/重置票据、禁用用户和紧急移交所有权。

编程 Agent 仍在开发者各自的电脑上运行，通过 HTTPS 连接 `https://<your-domain>/mcp`。

## 2. 服务器前提条件

- Linux 服务器（推荐 2 vCPU / 2–4 GiB RAM 起步，可支撑 10+ 账号、20+ 项目小团队试用）
- Docker Engine 24+ 与 Docker Compose v2
- 指向本机公网 IP 的域名（例如 `switchboard.example.com`）与放行 `80/443` 的防火墙
- 可在宿主机运行 Caddy / Nginx 作为 HTTPS 反向代理（或将该服务接入你已有的 TLS 代理）

## 3. 准备环境变量

从模板复制生产环境变量文件（**切勿提交到 Git**）：

```bash
cp deploy/.env.prod.example .env.prod
chmod 600 .env.prod
```

编辑 `.env.prod`，至少修改以下配置：

| 变量 | 说明 | 示例 |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | 强随机数据库密码（建议 `openssl rand -hex 24`） | `<random-48-hex>` |
| `SWITCHBOARD_AUTH_MODE` | 生产必须固定为 `accounts` | `accounts` |
| `SWITCHBOARD_PUBLIC_ORIGIN` | 公开 HTTPS Origin（含协议，无尾部斜杠） | `https://switchboard.example.com` |
| `SWITCHBOARD_ALLOWED_HOSTS` | 允许访问的 Hostname 列表（不含协议和端口） | `switchboard.example.com` |
| `SWITCHBOARD_TRUST_PROXY` | 反向代理部署必须为 `true` | `true` |
| `SWITCHBOARD_SECURE_COOKIES` | HTTPS 部署必须为 `true` | `true` |
| `SWITCHBOARD_BIND_IP` / `SWITCHBOARD_PORT` | 宿主机监听地址，保持仅回环 | `127.0.0.1` / `3000` |
| `SWITCHBOARD_LOG_LEVEL` | 日志级别 | `info` |

> **安全边界**：`accounts` 模式下不要挂载或配置 `SWITCHBOARD_AUTH_FILE`；服务端会显式拒绝在账号模式下回退到文件令牌，也不会在缺失必要配置时静默降级。

## 4. 构建、迁移并启动服务

```bash
# 1. 启动 PostgreSQL 并等待健康检查通过
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --wait db

# 2. 构建镜像并执行数据库迁移（按 001..010 顺序幂等执行）
docker compose -f docker-compose.prod.yml --env-file .env.prod --profile tools run --rm --build migrate

# 3. 启动 Switchboard 应用服务
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --wait app
```

检查服务健康和就绪状态：

```bash
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:3000/ready
```

- `GET /health`：检查进程存活（不查数据库）。
- `GET /ready`：检查数据库连通性、最新迁移版本与实例 `auth_mode` 一致性，正常返回 `200 {"ok":true,"auth_mode":"accounts",...}`。

## 5. 配置 HTTPS 反向代理

### 方案 A：Caddy（推荐，自动签发 Let's Encrypt 证书）

参考 [deploy/Caddyfile](../deploy/Caddyfile)，将 `switchboard.example.com` 替换为你的域名后加载到 Caddy。示例已配置：

- 强制 HTTPS 并透传 `Host`、`X-Forwarded-Proto`、`X-Forwarded-Host`、`X-Forwarded-For`
- 安全响应头（`Strict-Transport-Security`、`X-Content-Type-Options`、`Referrer-Policy`）
- 256 KiB 请求体上限，匹配应用契约

### 方案 B：Nginx

参考 [deploy/nginx.conf.example](../deploy/nginx.conf.example)，配置你的 TLS 证书路径和域名后重载 Nginx。确保保留：

- `proxy_set_header Host $host;`
- `proxy_set_header X-Forwarded-Proto $scheme;`
- `proxy_set_header X-Forwarded-Host $host;`
- `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`
- `client_max_body_size 300k;`

代理上线后验证公开地址：

```bash
curl -fsS https://switchboard.example.com/ready
curl -fsS https://switchboard.example.com/auth/mode
```

> 请勿通过放宽 `SWITCHBOARD_ALLOWED_HOSTS` 或关闭 `SWITCHBOARD_SECURE_COOKIES` 绕过代理配置问题。浏览器写操作会严格校验 `Host`、`Origin` 与 `X-CSRF-Token`；MCP 端点 `/mcp` 允许无 `Origin` 的 CLI/Agent 请求，但会校验 `Host` 和项目级 Agent Bearer Token。

## 6. 运维 CLI：签发注册票据与账号管理

首版采用**邀请制注册**，没有公开自由注册，也没有网页管理员后台。所有运维操作通过一次性 `admin` 容器执行：

### 签发首次注册邀请票据

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod --profile tools run --rm admin \
  invite create --note "alice onboarding" --ttl-hours 72
```

命令会输出一次性 `ticket` 明文与 `expires_at`（服务端仅存 SHA-256 哈希，明文只展示这一次）。将票据通过安全渠道发给对应成员，用户即可在网页的「注册」标签页创建账号。

### 常用运维命令

| 操作 | 命令 |
| --- | --- |
| 列出邀请/重置票据 | `... run --rm admin ticket list` |
| 撤销未使用的票据 | `... run --rm admin ticket revoke <ticket-id>` |
| 签发密码重置票据（忘记密码恢复） | `... run --rm admin reset create --username <username> --ttl-hours 24` |
| 查看全部用户 | `... run --rm admin user list` |
| 禁用用户（立即撤销会话、Agent 凭据、运行实例与租约） | `... run --rm admin user disable --username <username>` |
| 重新启用用户 | `... run --rm admin user enable --username <username>` |
| 紧急移交项目所有权（原 owner 失联时） | `... run --rm admin project transfer-owner --project <project-uuid> --to <new-owner-username>` |

## 7. 数据库备份与恢复

### 备份

使用 [deploy/backup.sh](../deploy/backup.sh)（输出包含 SHA-256 校验文件的压缩逻辑备份，权限自动设为 `0600`）：

```bash
./deploy/backup.sh --env-file .env.prod --out-dir /var/backups/switchboard
```

建议通过宿主机 `cron` 或 `systemd timer` 每日定时备份，并将备份文件加密同步至异地存储。备份包含用户密码哈希、凭据哈希和协作记录，请按敏感数据权限妥善保管。

### 恢复与恢复后安全失效

使用 [deploy/restore.sh](../deploy/restore.sh)：

```bash
# 1. 停止应用写入（保留 db 运行）
docker compose -f docker-compose.prod.yml --env-file .env.prod stop app

# 2. 校验备份 SHA-256、恢复数据库，并自动撤销所有旧 web 会话、活跃 runtime、未释放 lease 与待消费重置票据
./deploy/restore.sh --env-file .env.prod --file /var/backups/switchboard/switchboard-YYYYMMDDTHHMMSSZ.sql.gz

# 3. 确保迁移与当前代码版本一致，重新启动应用
docker compose -f docker-compose.prod.yml --env-file .env.prod --profile tools run --rm migrate
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --wait app
```

> 恢复脚本默认执行**恢复后安全失效**：强制所有浏览器重新登录、清空恢复前的陈旧运行时和租约锁，避免旧客户端重放陈旧状态。如怀疑备份时间点后存在凭据泄露，请同步通知项目所有者在网页轮换/撤销 Agent 凭据。

## 8. 升级与回滚流程

> [!IMPORTANT]
> 从改名前的 Preflight 版本升级时，Docker 卷名和环境变量前缀都已变化，必须先按 [从 Preflight 升级到 Switchboard](migration-from-preflight.md) 迁移数据卷，再执行下面的常规升级。

### 常规升级

1. 先执行完整数据库备份（`./deploy/backup.sh`）。
2. 拉取新版本代码并构建镜像：`docker compose -f docker-compose.prod.yml --env-file .env.prod build app migrate`。
3. 停止旧 `app`，运行增量迁移：`docker compose -f docker-compose.prod.yml --env-file .env.prod stop app && docker compose -f docker-compose.prod.yml --env-file .env.prod --profile tools run --rm migrate`。
4. 启动新 `app` 并核查 `/ready` 与关键项目加载。

### 回滚

PostgreSQL 迁移文件按版本单调递增，不提供自动向下迁移：

1. 停止新版本 `app`。
2. 切回上一个已验证的 Git 提交或镜像标签。
3. 如果新版本包含不可逆 schema 变更，使用升级前的备份执行 `./deploy/restore.sh`。
4. 启动旧版本镜像并验证 `/ready`。

## 9. 从旧版单仓库数据迁移（可选）

如果此前运行过单团队文件令牌版 Switchboard（001–008 schema），可以使用显式映射工具将选定项目迁移到全新的 `accounts` 实例，**禁止直接对线上旧库就地切换后静默混合数据**：

1. 在目标 `accounts` 实例启动并完成迁移后，先通过 `admin invite create` 为原团队成员注册好账号。
2. 编写 JSON 映射文件（如 `legacy-map.json`），明确每个要迁入的 `project_id` 归属的 `owner_username`、协作 `member_usernames`，以及项目内旧成员名到新用户名的映射：

```json
{
  "version": 1,
  "projects": {
    "11111111-1111-4111-8111-111111111111": {
      "owner_username": "alice",
      "repo": "org/service-a",
      "member_usernames": ["bob"]
    }
  },
  "members": {
    "11111111-1111-4111-8111-111111111111": {
      "alice": "alice",
      "bob": "bob"
    }
  }
}
```

3. 先执行 `--dry-run` 审查导入计数和隔离清单（未映射项目、跨项目会话、孤立决策会被显式列入 `quarantined`，绝不猜归属）：

```bash
npm run import:legacy -- \
  --source-url "$LEGACY_DATABASE_URL" \
  --target-url "$NEW_DATABASE_URL" \
  --map legacy-map.json \
  --dry-run
```

4. 确认核对报告无误后去掉 `--dry-run` 执行正式导入（可重复执行，幂等跳过已导入记录）。
5. 迁移策略刻意排除旧文件令牌、旧浏览器会话、旧 `planning_agents` 授权与旧幂等缓存，并自动释放旧未过期租约；导入后由成员在网页为各项目签发新的 Agent 凭据。

## 10. 上线前安全检查清单

- [ ] `.env.prod` 权限为 `0600` 且未提交到 Git
- [ ] `SWITCHBOARD_AUTH_MODE=accounts`、`SWITCHBOARD_TRUST_PROXY=true`、`SWITCHBOARD_SECURE_COOKIES=true`
- [ ] `SWITCHBOARD_ALLOWED_HOSTS` 仅包含正式域名，不含 `*` 或多余内网别名
- [ ] PostgreSQL 未映射宿主机公网端口，密码为高熵随机值
- [ ] HTTPS 证书有效，HTTP 自动跳转到 HTTPS
- [ ] 已演练一次备份与恢复流程（`deploy/backup.sh` + `deploy/restore.sh`）
- [ ] 已验证两个不同账号绑定同一 Git 仓库时的项目数据完全隔离
