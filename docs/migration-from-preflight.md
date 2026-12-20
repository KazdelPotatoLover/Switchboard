# 从 Preflight 升级到 Switchboard

项目已从 Preflight 改名为 Switchboard。本文说明已有服务端部署和已接入的客户端仓库如何升级。新部署不需要看本文。

## 改了什么

| 范围 | 旧名 | 新名 | 兼容情况 |
|---|---|---|---|
| MCP 工具 | `preflight_*` | `switchboard_*` | **不兼容**：客户端必须重新执行 `client:setup` |
| MCP 服务名（Codex 配置等） | `preflight` | `switchboard` | 重新执行 `client:setup` 后生效 |
| 环境变量 | `PREFLIGHT_*` | `SWITCHBOARD_*` | 应用进程仍读取旧名，但启动时会在 stderr 提示已弃用。`docker-compose.prod.yml` 内的变量插值**只认新名** |
| 仓库本地私有目录 | `.preflight/` | `.switchboard/` | 如果 `.switchboard/` 不存在，就继续使用 `.preflight/`，并提示已弃用 |
| AGENTS.md 受管块标记 | `PREFLIGHT:MANAGED` | `SWITCHBOARD:MANAGED` | 重新执行 `client:setup` 时会原地替换旧块 |
| 浏览器会话 Cookie | `preflight_session` | `switchboard_session` | 升级后所有用户需要重新登录一次 |
| Docker 卷 / 网络 | `preflight-*` | `switchboard-*` | **不兼容**：需要按下文迁移数据卷 |
| Postgres 默认库名和用户名 | `preflight` | `switchboard` | 只影响新初始化的数据库；已有库保持原名即可 |

## 一、生产服务端（docker-compose.prod.yml）

> [!CAUTION]
> 新的 compose 文件使用 `switchboard-prod-db` 卷。如果没有先迁移数据就直接 `up`，Postgres 会初始化一个**空库**，应用看起来像丢了全部数据。旧卷不会被删除，但请严格按顺序操作。

1. **在旧版本上备份**（拉取新代码之前）：

   ```bash
   POSTGRES_USER=preflight POSTGRES_DB=preflight ./deploy/backup.sh
   ```

2. **停止旧服务**，记下当前的 compose 项目名（默认是部署目录名）和旧卷名：

   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.prod down
   docker volume ls | grep preflight
   # 例如：<旧项目名>_preflight-prod-db、<旧项目名>_preflight-caddy-data、<旧项目名>_preflight-caddy-config
   ```

3. **拉取新代码**，并把 `.env.prod` 里的变量改成新前缀：

   ```bash
   sed -i 's/^PREFLIGHT_/SWITCHBOARD_/' .env.prod
   ```

   `POSTGRES_DB`、`POSTGRES_USER` 和 `DATABASE_URL` **保持旧值**（例如 `preflight`）。数据卷里的数据库名和角色名不会因为 compose 默认值变化而改变。如果确实想改库名，请在迁移完成后单独执行 `ALTER DATABASE ... RENAME` / `ALTER ROLE ... RENAME`，并同步修改 `.env.prod`。

4. **把旧卷数据复制到新卷**。`<新项目名>` 默认是新的部署目录名；如果目录没改名，就和旧项目名相同：

   ```bash
   for v in prod-db caddy-data caddy-config; do
     docker volume create <新项目名>_switchboard-$v
     docker run --rm \
       -v <旧项目名>_preflight-$v:/from:ro \
       -v <新项目名>_switchboard-$v:/to \
       alpine sh -c 'cp -a /from/. /to/'
   done
   ```

5. **构建、迁移并启动**：

   ```bash
   docker compose -f docker-compose.prod.yml --env-file .env.prod up -d postgres
   docker compose -f docker-compose.prod.yml --env-file .env.prod run --rm migrate
   docker compose -f docker-compose.prod.yml --env-file .env.prod up -d app caddy
   ```

6. **验证**：`/ready` 正常，登录后能看到原有项目。确认无误后再清理旧卷：`docker volume rm <旧项目名>_preflight-prod-db ...`。

7. 以后执行 `deploy/backup.sh` / `deploy/restore.sh` 时，如果库名仍是旧值，请显式传入 `POSTGRES_USER` 和 `POSTGRES_DB`，因为脚本默认值已改为 `switchboard`。

如果服务端不是用 compose 部署的，只需要把进程环境变量改成 `SWITCHBOARD_*`（不改也能运行，但会有弃用提示）。

## 二、本地开发环境（docker-compose.yml）

本地开发库的卷从 `preflight-db` 改成了 `switchboard-db`。可以任选一种方式：

- 按第一节第 4 步，把 `<项目名>_preflight-db` 复制到 `<项目名>_switchboard-db`；
- 或者直接重新初始化：删除 `.env` 后重新执行 `npm run setup`。

已有 `.env` 里的 `PREFLIGHT_*` 仍然可用。建议执行 `sed -i 's/^PREFLIGHT_/SWITCHBOARD_/' .env`，并把 `PREFLIGHT_AUTH_FILE=.preflight/auth.json` 一并改成 `.switchboard/auth.json`（同时移动该文件）。

## 三、已接入的客户端仓库

每个接入了服务端的业务仓库都需要做一次：

1. 停止该仓库里正在运行的桥接进程和本地编排（`npm run orch`）。
2. 把私有目录改名，并更新 `.gitignore`：

   ```bash
   mv .preflight .switchboard
   sed -i 's#^\.preflight/#.switchboard/#' .gitignore   # 或手动添加一行 .switchboard/
   git check-ignore -q .switchboard/connection.json && echo ignored
   ```

   如果 `.preflight/worktrees` 下有本地编排留下的 git worktree，移动目录后请在主仓库执行 `git worktree repair .switchboard/worktrees/*`，或先清理这些 worktree 再移动。

3. 把 shell 配置里的令牌变量改成 `SWITCHBOARD_AGENT_TOKEN`（旧名仍可用）。
4. 重新执行 `npm run client:setup -- --server <url> --force`，更新 MCP 服务名、Codex 配置片段和 AGENTS.md 受管块。旧的 `preflight_*` 工具名已经失效，不重新 setup 的客户端无法调用工具。
5. 如果客户端里手工注册过名为 `preflight` 的 MCP 服务（例如 `codex mcp add preflight ...`），先删除，再按 setup 输出的命令重新添加 `switchboard`。
