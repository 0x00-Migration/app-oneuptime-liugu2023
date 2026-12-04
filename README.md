# OneUptime for Dopame OS

将开源可观测性平台 **OneUptime** 的核心监控与状态页服务迁移为单应用自包含的 **Dopame OS (ACDE)** 桌面应用：单进程入口统一拉起全部服务，PostgreSQL / Redis / ClickHouse 随包离线运行，不包含 `ee/` 企业版目录，仅迁移核心服务。

---

## 原项目

- **仓库地址**：https://github.com/OneUptime/oneuptime
- **版本**：`v18.2.1`（上游提交 `76065e488b1842ef3f67429744d0f902d553db95`，2026-12-02）
- **许可证**：Apache-2.0（详见根目录 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)，不含企业版 `ee/` 目录）

---

## 改了什么

上游原项目通过 git submodule 固定在 `upstream/`（commit `76065e488b1842ef3f67429744d0f902d553db95`），主仓库不直接修改上游源码树。因上游仓库庞大且赛题要求仅迁核心服务、不含 `ee/`，构建脚本 `scripts/build-all.mjs` 在构建阶段仅从 `upstream/` 暂存核心包 `packages/Common`、`packages/App`（仅保留 `Identity`、`BaseAPI`、`Frontend`、`Workers`、`Telemetry/ProbeIngest`、`Notification` 与 `Accounts`/`Dashboard`/`StatusPage` 三个前端，自动排除 `ee/`、其余非核心 FeatureSet、`Tests/`、`Docs/` 及除 `en.json`/`zh-CN.json` 外的其余 17 份大体积翻译包）和 `packages/Probe`，并按序自动应用 `patches/` 中的 10 个单一职责补丁：

1. **移除已裁剪的非核心 FeatureSet 导入与挂载**（对应 [patches/0001-prune-non-core-featuresets.patch](./patches/0001-prune-non-core-featuresets.patch)）：在 `packages/App/Index.ts` 中移除 `Docs`、`APIReference`、`Install`、`MCP`、`Workflow`、`Runbook` 的静态导入与初始化分支，仅启用核心功能集并以 Community Edition（无 `ee/`）启动。
2. **Docker 硬编码路径改为运行时相对路径**（对应 [patches/0002-relative-runtime-paths.patch](./patches/0002-relative-runtime-paths.patch)）：修改 `packages/App/FeatureSet/Frontend/Index.ts`、`packages/Common/Server/API/StatusPageAPI.ts`、`UserAPI.ts`、`UserOnCallLogTimelineAPI.ts` 与 `packages/Common/Server/Utils/StartServer.ts`，将 `/usr/src/app/...` 与 `/usr/src/Common/...` 改为基于 `__dirname` / `process.cwd()` 的相对路径，并对已裁剪的 `Admin`/`PublicDashboard` 前端按存在性条件挂载。
3. **Express 显式绑定回环地址**（对应 [patches/0003-express-bind-host.patch](./patches/0003-express-bind-host.patch)）：在 `packages/Common/Server/Utils/Express.ts` 中支持 `BIND_HOST=127.0.0.1`，确保 `App` 与 `Probe` 绝不监听 `0.0.0.0`。
4. **PostgreSQL 支持 AF_UNIX 套接字连接**（对应 [patches/0004-postgres-unix-socket.patch](./patches/0004-postgres-unix-socket.patch)）：在 `packages/Common/Server/Infrastructure/Postgres/DataSourceOptions.ts` 与 `PostgresAdminConnection.ts` 中支持 `DATABASE_UNIX_SOCKET_DIR`，让 `pg` / TypeORM 直接走 Unix Socket，零 TCP 端口。
5. **Redis 与 BullMQ 支持 AF_UNIX 套接字连接**（对应 [patches/0005-redis-unix-socket.patch](./patches/0005-redis-unix-socket.patch)）：在 `packages/Common/Server/Infrastructure/Redis.ts` 中支持 `REDIS_UNIX_SOCKET`，切换为 `path` 模式的纯 AF_UNIX 连接。
6. **允许关闭 Telemetry 固定端口监听**（对应 [patches/0006-telemetry-disable-fixed-ports.patch](./patches/0006-telemetry-disable-fixed-ports.patch)）：在 `packages/App/FeatureSet/Telemetry/Index.ts` 中支持 `DISABLE_GRPC_SERVER=true` 与 `MQTT_INGEST_ENABLED=false`，避免启动时占用固定端口 `4317`/`1883`。
7. **探针允许本机回环探测与单机核心轮询模式**（对应 [patches/0007-probe-loopback-and-core-only.patch](./patches/0007-probe-loopback-and-core-only.patch)）：在 `packages/Common/Server/Utils/DataSource/EgressGuard.ts` 新增 `PROBE_ALLOW_LOOPBACK_MONITORS=true` 允许内置 `Local Probe` 探测本机测试接口；在 `packages/Probe/Index.ts` 与 `Jobs/Monitor/FetchList.ts` 新增 `PROBE_CORE_MONITORS_ONLY=true`，仅运行核心监控与心跳任务并采用防漂移 15s 轮询，跳过 VMware/OpenStack/XCP-ng/SNMP/Syslog/NetFlow 等非核心重型采集。
8. **懒加载 `isolated-vm` 并移除可选原生依赖 `msnodesqlv8`**（对应 [patches/0008-lazy-isolated-vm-and-drop-msnodesqlv8.patch](./patches/0008-lazy-isolated-vm-and-drop-msnodesqlv8.patch)）：修改 `packages/Common/Server/Utils/VM/VMRunner.ts`、`packages/Common/package.json` 与 `packages/Probe/package.json`，避免构建阶段原生 C++ V8 ABI 编译失败。
9. **按需懒加载 `SchemaMigrations`、`DataMigrations`、`Workers` 与 OpenAPI 预热**（对应 [patches/0009-lazy-migrations-and-workers.patch](./patches/0009-lazy-migrations-and-workers.patch)）：修改 `packages/Common/Server/Infrastructure/Postgres/DataSourceOptions.ts`、`packages/App/API/AdminHealth.ts` 与 `packages/App/Index.ts`，仅在一次性迁移进程 `Migrate.js`（`RUN_DATABASE_MIGRATIONS_ON_BOOT=true`）或管理员按需查询健康接口时才加载 1,276 份 PostgreSQL Schema 迁移与 Workers 数据迁移文件，在单机桌面常驻模式下跳过非核心 SaaS 后台定时任务加载，并通过 `DISABLE_OPENAPI_PREWARM=true` 关闭启动后 5 秒同步生成全量 OpenAPI 规范导致的事件循环阻塞与 ~200 MB 内存尖峰（`/api/openapi/spec` 仍支持按需懒生成），确保整套服务稳定运行在 Dopame OS 1 GiB 沙箱配额内。
10. **Dopame OS 无重启跨前端页内软跳转**（对应 [patches/0010-soft-navigate-acde.patch](./patches/0010-soft-navigate-acde.patch)）：在 `packages/Common/UI/Utils/Navigation.ts` 中优先调用壳页提供的 `__ONEUPTIME_SOFT_NAVIGATE__` 原位切换 `/accounts`、`/dashboard`、`/status-page` 前端，避免 Dopame OS 1.2.3 在顶层整页跳转时给后台 `server.js` 发送 `SIGTERM` 触发重启。
11. **ACDE 适配层与构建打包**：
   - `server.ts` + `adapter/`（`types.ts`、`process-utils.ts`、`services.ts`、`proxy.ts`、`api-handlers.ts`、`local-probe.ts`、`test-endpoint.ts`）：统一编排入口（固定适配 `acdev 1.2.3`，配置 `backend.lifetime: "app"` 保证页间跳转与刷新期间后台服务持续运行不重启；由 `acde-listen.js` 将 `listen(3000)` 映射至 `$ACDE_APP_SOCKETS/3000.sock`），自动检测 Dopame OS `bwrap` 真实持久化挂载点，逐包顺序离线解压至 `~/.cache/acde/apps/oneuptime/runtime/<buildId>/`（零 `xz` 运行时依赖）、随机密钥持久化（`secrets.json`）、一次性 `Migrate.js` 迁移解耦、进程内 `Local Probe`（直连原生 `/probe-ingest/*` 协议）与 `Test Endpoint`、Nginx 等价路由重写（`/identity`、`/status-page-api/` 等）与 WebSocket（`/realtime`）反向代理，退出时先停应用再对 PostgreSQL 发送 `SIGINT`（Fast Shutdown）实现毫秒级无残留优雅关闭。
   - `adapter/desktop-bar.ts` 与 `public/acde-actions-bridge.js`：为无地址栏的 ACDE 窗口注入语义化顶栏导航条（`Back`、`Dashboard`、`Open Link` 分享链接入口）、同源 `_blank` 链接窗口内打开、4 个内置新功能面板，以及随 `.acde/web/acde-actions-bridge.js` 静态分发的 `acde:actions` 总管调用桥接模块（在 `<head>` 中优先加载以保证冷启动与页间跳转后即时响应）。
   - `scripts/prepare-binaries.mjs` 与 `scripts/build-all.mjs`：在 `bun install --frozen-lockfile` 的 `postinstall` 阶段自动从 `upstream/` 暂存核心包、按序应用 `patches/*.patch` 并构建精简版 OneUptime 前后端（若克隆时未带 `--recursive` 会自动浅拉取 `upstream/`），将所有随包数据库与运行时统一打包为 `.tar.gz`（经 `backend.files: ["runtime-bundle/_oneuptime_bundle"]` 打入 `.acde/backend/`），并将 `Accounts`/`Dashboard`/`StatusPage` 的 ES 模块构建产物同步至 `public/{accounts,dashboard,status-page}/dist/`（经 `acdev build` 打入 `.acde/web/` 满足 Dopame OS `libacde` 对 `<script type="module">` 本地静态文件的加载约束）。

---

## 服务

### 随包带的（全部由 `server.ts` 统一拉起与回收，数据一律写入 `$ACDE_APP_DATA`）

| 服务 | 版本 | 通信方式 | 说明 |
| --- | --- | --- | --- |
| **PostgreSQL** | `16.4`（嵌入式便携 Linux x64） | **AF_UNIX**：`$ACDE_APP_SOCKETS/.s.PGSQL.<port>` | 启动参数 `-h "" -c listen_addresses=`，零 TCP 端口；数据目录 `$ACDE_APP_DATA/data/postgres`，首次自动 `initdb` 并建库 `oneuptimedb`。 |
| **Redis** | `7.4.2`（Linux x64 精简编译） | **AF_UNIX**：`$ACDE_APP_SOCKETS/redis.sock`（10 字节） | 启动参数 `--port 0 --unixsocket ...`，零 TCP 端口；AOF 持久化在 `$ACDE_APP_DATA/data/redis`。 |
| **ClickHouse** | `26.3.77.6-lts`（官方单文件静态版，含内置 Keeper） | **127.0.0.1 动态空闲端口**（HTTP / Native / Keeper / Raft） | `@clickhouse/client` 仅支持 HTTP/TCP；配置 `<listen_host>127.0.0.1</listen_host>`，数据目录 `$ACDE_APP_DATA/data/clickhouse`，内置单节点 `oneuptime` 集群。 |
| **Node.js 运行时** | `24.14.0`（Linux x64） | — | 仅携带 `bin/node`，用于确定性运行预编译的 OneUptime App 与 Probe。 |
| **OneUptime App + Workers** | `18.2.1`（Community Edition） | **127.0.0.1 动态空闲端口**（`BIND_HOST=127.0.0.1`） | 单进程提供注册登录、CRUD API、前端页面（`Accounts`/`Dashboard`/`StatusPage`）、数据库自动迁移与后台任务队列，`HOST=acde.local`。 |
| **OneUptime Probe** | `18.2.1` | **127.0.0.1 动态空闲端口**（`BIND_HOST=127.0.0.1`） | 自动注册为全局探针 `Local Probe`，开启内网与回环探测，关闭 Syslog/NetFlow/SNMP 固定端口监听。 |
| **内置 HTTP 测试靶机** | 内置 Node 子进程 | **127.0.0.1 持久化动态端口** | 供应用内一键演练 HTTP 监控与故障模拟；首次分配的端口会持久化在 `$ACDE_APP_DATA/secrets.json` 并在重启后优先复用，确保已建监控持续有效。 |

- **外部入口**：ACDE 后端监听 `PORT=3000`（经 `acde-listen.js` 自动映射为 `$ACDE_APP_SOCKETS/3000.sock`），整棵进程树零 `0.0.0.0` / `::` 监听端口。

### 现场安装的

- 无。所有依赖服务（PostgreSQL、Redis、ClickHouse、Node.js、OneUptime App & Probe）均随包离线自带，在干净 Dopame OS 上安装本应用后即可独立运行，无需额外装数据库、改配置或手动敲命令。

---

## 安装与使用 / 差异与已知问题

### 1. 目标系统与环境要求

- **目标评测与运行系统**：**Dopame OS 1.2.3 稳定版**（Linux `x86_64`，运行时零额外系统依赖，随包压缩包全部采用 `.tar.gz`，仅依赖基础 `tar`）。
- **构建阶段依赖**：Bun `>= 1.4`、`acdev`（已固定为 `1.2.3`）、`git`、`curl`、`tar`、`xz`、`gcc`、`make`、`python3`（仅构建随包二进制与应用包时需要，运行时完全离线自包含）。

### 2. 构建与打包

```bash
git clone --recursive https://github.com/0x00-Migration/app-oneuptime-liugu2023.git
cd app-oneuptime-liugu2023

# 自动从 upstream/ 暂存核心包并打入 patches/*.patch，下载/编译随包数据库与运行时，构建前后端
bun install --frozen-lockfile

# 检查配置与能力声明
acdev check --platform linux

# 产出可安装的 ACDE 应用包到 .acde/
acdev build
```

### 3. 安装与运行

- **在 Dopame OS 桌面安装并打开**：
  ```bash
  acdev install
  ```
  安装后直接从桌面点击 **OneUptime** 图标启动即可。(若安装后未发现图标，重启系统后即可发现)
- **开发调试模式运行**：
  ```bash
  acdev dev          # 有图形桌面时直接打开窗口
  acdev dev --headless # 无图形界面时后台运行
  ```
- **直接独立验证已构建的后端包（模拟 ACDE 运行时）**：
  ```bash
  mkdir -p /tmp/ou-sock /tmp/ou-data
  (cd .acde/backend && \
    ACDE_APP_ID=oneuptime \
    ACDE_APP_DATA=/tmp/ou-data \
    ACDE_APP_SOCKETS=/tmp/ou-sock \
    PORT=3000 NODE_ENV=production \
    bun --preload ./acde-listen.js ./server.js)
  ```
  待 `curl --unix-socket /tmp/ou-sock/3000.sock http://acde.local/__acde/status` 返回 `"ready": true` 后，可运行一键端到端验收脚本：
  ```bash
  RUNTIME=$(ls -d /tmp/ou-data/runtime/* | head -n 1)
  "$RUNTIME/node/bin/node" scripts/e2e-verify.cjs /tmp/ou-sock/3000.sock "$RUNTIME/oneuptime"
  ```

### 4. 启动耗时与数据持久化说明

- **首次启动**：需要按序解压随包压缩包（`Node.js` / `PostgreSQL` / `Redis` / `ClickHouse` / `OneUptime`）、初始化 PostgreSQL 数据目录并执行全套 PostgreSQL Schema 迁移与 ClickHouse 分析表/物化视图创建，约需 **1–2 分钟**（2 核低配环境约 2–4 分钟）。期间应用窗口会展示实时启动进度页（自动轮询 `/__acde/status` 显示解压进度与 5 项服务状态，不会白屏），就绪后自动跳转至 `/accounts` 账号页（点击 **Sign up.** 进入 `/accounts/register` 注册，已有会话时自动进入 `/dashboard`）。
- **关闭再打开（数据不丢）**：应用自动检测 Dopame OS 沙箱挂载点——在真实 Dopame OS `bwrap` 沙箱中自动将全部持久化数据（PostgreSQL 数据库、Redis AOF、ClickHouse 数据表、随机生成的加密/探针密钥与测试靶机端口 `secrets.json`、日志）写入持久化磁盘目录 `~/.local/share/acde/storage/app-oneuptime`，并将解压后的运行时缓存写入 `~/.cache/acde/apps/oneuptime/runtime`（绝不写入内存 `tmpfs`）；在 `acdev dev` 开发模式下写入 `$ACDE_APP_DATA`。关闭窗口退出后重新打开应用，无需重新解压和迁移，约 **30–60 秒** 就绪，原账号、项目、监控（包括指向内置测试接口的监控）、故障、值班策略与状态页全部保留。
- **内存占用自适应**：PostgreSQL `shared_buffers`、ClickHouse 内存上限与 Node.js V8 堆大小会根据 cgroup / 宿主机有效内存上限自动调整。在 Dopame OS 1.2.3 的 `1024 MiB` 单应用 cgroup 沙箱内（有效内存 ≤ 1.5 GiB 时），ClickHouse 仅在首次启动 `Migrate.js` 迁移阶段拉起并在迁移完成后自动退出待命（以 OneUptime 原生 `CLICKHOUSE_CONNECT_NON_FATAL=true` 运行），释放 ~645 MB 内存与 113 个线程给 Dashboard WebView 与 OneUptime App，确保监控、故障、值班、状态页等全部核心功能流畅运行且不触发 cgroup `memory.high` 限流；在 >1.5 GiB 环境或设置 `ENABLE_CLICKHOUSE=true` 时 ClickHouse 常驻运行。

### 5. 与原项目的差异及已知限制

- **仅 Community Edition（无 `ee/`）**：按赛题要求不包含企业版目录 `ee/`，SCIM、企业备份、企业计费等能力未包含。
- **核心服务裁剪**：仅保留监控、故障、值班、状态页、日志与追踪（OTLP）核心服务与 `Accounts`/`Dashboard`/`StatusPage` 前端；裁剪了 `Home` 官网、`Docs` 文档、`APIReference`、`AdminDashboard`、`PublicDashboard`、`MobileApp`、`CLI`、`Runner`、`Nginx`、`Workflow`、`Runbook`、`MCP` 以及除 `en`/`zh-CN` 外的其余 17 种语言包。
- **监控探针范围**：内置 `Local Probe` 默认启用 `PROBE_CORE_MONITORS_ONLY=true`，完整支持 HTTP/API/Website/Ping/Port/SSL 等核心监控并允许探测本地 `127.0.0.1` 测试接口；未打包 Chromium/Firefox 浏览器（因此不包含 Synthetic 浏览器合成监控），也未开启 VMware/OpenStack/SNMP/Syslog/NetFlow 采集。
- **外部通知与登录**：未预置 SMTP/Twilio/Slack 等第三方外部通知凭证（可在 Dashboard 设置页自行配置）；首次自托管注册免邮箱验证即可直接登录使用。

---

## 核心功能怎么验

启动应用后，首次打开会显示随包服务启动进度页，待 5 个服务全部变为 `ready` 后自动跳转至 `/accounts` 账号页（点击 **Sign up.** 进入 `/accounts/register` 注册；也可通过自动化脚本 `node scripts/e2e-verify.cjs <3000.sock> <extracted-oneuptime-dir>` 一键验证全流程）：

1. **注册登录**
   - 操作步骤：在 `/accounts/register` 填写邮箱、密码、姓名与公司名并提交注册 → 退出后在 `/accounts/login` 用同一账号重新登录。
   - 应该看到什么：自托管模式下免邮件验证直接注册成功并登录进入 `/dashboard`；重新登录后正常进入控制台，会话 Cookie 同源生效。
2. **新建对测试接口的 HTTP 监控**
   - 操作步骤：在控制台创建项目 → 点击顶栏 **Test Endpoint** 复制内置测试接口地址（如 `http://127.0.0.1:<port>/health`，或填任意本地/公网测试接口）→ 在 **Monitors** 中新建 **API / Website** 类型监控，填写该 URL，保留默认状态规则（`Status Code == 200` 为 `Operational`，`!= 200` 为 `Offline` 并勾选 **Create Incident**）并保存。
   - 应该看到什么：内置全局探针 `Local Probe` 自动在线关联；等待 1 个周期内，测试接口收到真实探测请求（`Probe Hits` 递增），监控状态保持 `Operational`。
3. **监控失败时自动建故障**
   - 操作步骤：点击顶栏 **Test Endpoint** → 点击 **Simulate Failure (500 Error)**（或使你的测试接口返回 `500`）→ 等待内置探针完成下一轮探测。
   - 应该看到什么：监控状态自动切换为 `Offline`，**Incidents** 列表中自动生成一条关联该监控的新故障（如 `<Monitor Name> is offline`）。
4. **建状态页显示监控**
   - 操作步骤：在 **Status Pages** 新建公开状态页 → 在该状态页的 **Resources** 中添加上述 HTTP 监控 → 点击页面链接（或点击顶栏 **Open Link** 输入 `/status-page/<statusPageId>`）打开状态页。
   - 应该看到什么：窗口内直接加载状态页，正常显示该监控名称与实时状态；在测试接口切为 `500` 触发故障后，状态页实时更新为 `Offline` 并展示活跃故障（Active Incident）；点击顶栏 **Dashboard** 或 **Back** 可一键返回控制台。

---

## 新功能

以下 4 项功能为 Dopame OS 版新增，全部集成在窗口顶栏（`adapter/desktop-bar.ts` + `adapter/api-handlers.ts`），无外部依赖：

1. **内置可控 HTTP 测试靶机（`Test Endpoint`）**
   - **用途**：在应用内自带一个可控的本地 HTTP 测试接口（`http://127.0.0.1:<port>/health`），无需额外部署测试服务即可直接演练 HTTP 监控、延迟告警与故障自动创建。
   - **验证步骤**：点击顶栏 **Test Endpoint** → 复制弹窗中的 **Test Endpoint URL** 创建 HTTP 监控 → 观察弹窗内 `Probe Hits` 计数递增 → 点击 **Simulate Failure (500 Error)**（或 **Simulate Outage (503)** / **Simulate Slow (3000ms)**），确认顶栏徽标变红且监控自动转 `Offline` 并新建故障 → 点击 **Set Healthy (200 OK)** 恢复正常。
2. **一键即时 HTTP 探测诊断（`Quick Probe`）**
   - **用途**：在创建或修改监控前，从本地后端立即对任意 HTTP/HTTPS URL 发起一次真实探测（支持 `GET`/`HEAD`/`POST`），快速查看状态码、往返延迟（ms）、响应头与响应体片段。
   - **验证步骤**：点击顶栏 **Quick Probe** → 输入目标 URL（默认填入内置测试接口 URL）并选择请求方法 → 点击 **Run Probe Check** → 弹窗立即展示实时 HTTP 状态码、耗时毫秒数、响应头 JSON 与响应体预览。
3. **随包服务健康与日志诊断中心（`Stack Health`）**
   - **用途**：实时监控随包 5 大服务（PostgreSQL、Redis、ClickHouse、OneUptime App、HTTP Probe）的运行状态、IPC 通信通道（`unix://` 套接字路径与 `127.0.0.1` 回环地址）、持久化数据目录体积及最近服务日志，支持一键导出 JSON 诊断快照。
   - **验证步骤**：点击顶栏 **Stack Health** → 确认 5 项服务状态均为 `ready`，`postgres` 与 `redis` 显示 `unix://...` AF_UNIX 路径，`clickhouse`/`app`/`probe` 显示 `127.0.0.1` 地址，且底部展示实时日志 → 点击 **Refresh Health** 刷新，或点击 **Download Diagnostics JSON** 下载 `oneuptime-stack-diagnostics.json`。
4. **监控与故障运维简报导出（`Export Report`）**
   - **用途**：聚合当前登录用户所有项目的监控列表、当前状态、故障列表及状态页链接，一键生成可读的 Markdown 与 JSON 运维简报并支持离线下载归档。
   - **验证步骤**：登录并创建至少 1 个项目、监控与状态页后，点击顶栏 **Export Report** → 确认预览区列出项目名称、监控及当前状态、故障及状态、`/status-page/<id>` 路径和统计汇总 → 点击 **Download Markdown** 或 **Download JSON** 保存 `oneuptime-report.md` / `oneuptime-report.json`。

*(另：顶栏的 **Open Link** 按钮为无地址栏窗口提供了站内/分享链接打开入口，可直接粘贴 `/status-page/<id>` 或短链接 `/l/<code>` 跳转；同源 `_blank` 链接自动转为窗口内打开。)*

---

## 总管

- **总管能操作**：
  - 顶栏与全部内置功能面板均采用原生语义化标签（`<header role="banner" aria-label="OneUptime Desktop Navigation">`、`<button>`、`<a href>`、`<label for>`、`<input>`、`<select>`、`role="dialog" aria-modal="true" aria-labelledby`、`aria-live="polite"` 状态文案），所有按钮与输入框均有明确可读名称，无 `div` 模拟按钮。
  - 启动页使用 `<main aria-live="polite">` 与 `role="alert"` 明确以文字展示各服务启动状态与错误原因。
  - `adapter/desktop-bar.ts` 通过节流的 `MutationObserver` 自动为 OneUptime 原页面中缺失可读文字与 `aria-label` 的纯图标按钮及无标签表单输入框补齐语义标签（从 `title`、`placeholder`、`data-testid`、`name` 或 `<svg><title>` 提取），并接管同源 `_blank` 状态页链接为同窗口跳转，使总管 AI 仅靠语义元素即可顺序完成注册登录、建监控、触发故障与查看状态页全流程。
- **总管能调用（`acde.config.jsonc` `actions` + `acde:actions`）**：
  - 应用在 `acde.config.jsonc` 的 `actions` 中声明了 **6 个功能**（全部标注 `longRunning: true` 以完整兼容冷启动等待；覆盖核心功能清单的注册登录、HTTP 监控创建、失败自动建故障演练、状态页创建与监控挂载、实时巡检报告与即时 HTTP 探测），并由所有页面及启动页 `<head>` 中加载的本地静态模块 `/acde-actions-bridge.js`（`public/acde-actions-bridge.js`）通过 `acde:actions` 注册对应处理函数（支持最长 600s 冷启动等待、`call.signal` 取消并返回 `cancelled`、`call.progress` 进度汇报、严格入参校验及 `{ ok: true, output }` / `{ error: { code, message } }` 规范返回）：
    1. **`register_or_login`**（`longRunning: true`）：注册新账号或使用已有账号登录并写入同源会话 Cookie（参数：`email`、`password`、`name?`、`companyName?`、`mode?`、`navigateToDashboard?`）。
       - 示例自然语言调用：*“帮我用 admin@example.com 和密码 TestPassword123! 注册并登录 OneUptime。”*
    2. **`create_http_monitor`**（`longRunning: true`）：新建 HTTP(API) 监控并默认开启失败自动建故障（参数：`name`、`url?`、`method?`、`projectId?`、`monitoringInterval?`、`createIncidentOnFailure?`；留空 `url` 自动使用内置测试接口，留空 `projectId` 自动选用或创建默认项目）。
       - 示例自然语言调用：*“帮我给内置测试接口创建一个名为 Local API Health 的 HTTP 监控，监控失败时自动建故障。”*
    3. **`create_status_page`**（`longRunning: true`）：新建状态页并自动挂载指定监控或项目全部监控（参数：`name`、`description?`、`projectId?`、`monitorIds?`、`isPublic?`、`openInWindow?`；返回 `statusPageId`、`/status-page/<id>` 路径和已挂载监控数）。
       - 示例自然语言调用：*“帮我建一个名为 Main Status Page 的公开状态页，把项目里的监控都放上去并打开它。”*
    4. **`set_test_endpoint_mode`**（`longRunning: true`）：控制内置本地 HTTP 测试接口响应状态码与延迟（参数：`statusCode`、`delayMs?`、`resetHits?`；可一键切为 `500` 模拟接口故障触发自动建故障，或切回 `200` 恢复）。
       - 示例自然语言调用：*“把 OneUptime 的内置测试接口状态码改成 500 来模拟接口故障。”*
    5. **`get_observability_report`**（只读 `readOnly`、`longRunning: true`）：查询项目、监控最新状态、自动创建的故障列表、状态页列表与 Markdown/JSON 运维简报（参数：`projectId?`）。
       - 示例自然语言调用：*“查看当前 OneUptime 的监控状态、故障列表和状态页汇总报告。”*
    6. **`run_quick_probe`**（只读 `readOnly`、`longRunning: true`）：对目标 HTTP/HTTPS 接口发起即时探测，返回状态码、延迟（ms）、响应头与响应体预览（参数：`url?`、`method?`）。
       - 示例自然语言调用：*“立即探测一下内置测试接口当前的 HTTP 状态码和响应延迟。”*
  - 本地调试示例（`acdev 1.2.3`）：
    ```bash
    acdev action oneuptime register_or_login '{"email":"admin@example.com","password":"TestPassword123!"}'
    acdev action oneuptime create_http_monitor '{"name":"Test API Monitor"}'
    acdev action oneuptime create_status_page '{"name":"Main Status Page","openInWindow":true}'
    acdev action oneuptime set_test_endpoint_mode '{"statusCode":500}'
    acdev action oneuptime get_observability_report '{}'
    acdev action oneuptime run_quick_probe '{}'
    ```

---

## AI 工具

- 使用 **Claude Code** 辅助完成架构分析、核心服务裁剪迁移、AF_UNIX / 127.0.0.1 通信适配、ACDE 单应用编排、桌面功能开发及端到端自动化验证。
