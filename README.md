# bt-tracker

一个可部署的 BitTorrent Tracker，可运行在 **Cloudflare Workers** 或 **Replit/Node.js** 上。

## ✨ 功能特性

| 功能 | 说明 |
|------|------|
| 🌐 **HTTP/HTTPS Tracker** | 标准 `/announce` 和 `/scrape` 接口，返回标准 bencode 响应 |
| 👥 **Peer 联邦聚合** | 配置多个外部 tracker，客户端 announce 时自动向上游查询并将返回的有效 peer 与本地 peer 去重合并 |
| ⏱️ **预算驱动并发聚合** | 上游查询并发且受 8s 预算约束；平台差异由 adapter 注入（Node 受控并发 / Cloudflare 单轮 ≤40 上游）；死上游不会拖垮整体响应 |
| 🖥️ **网页管理面板** | `/dashboard` 提供可视化管理：统计卡片、外部 tracker 列表、种子列表、用量提醒 |
| 📅 **今日 Tracker 使用情况** | 面板自动刷新，只显示当天成功使用过的外部 tracker（含最后使用时间），并提供全部 tracker 的使用状态徽标 |
| 📥 **Tracker List URL 批量导入** | 支持从纯文本 Tracker List URL（每行一个 tracker，如 ngosang/trackerslist 的 `trackers_best.txt`）一次性获取并导入；也可手动粘贴多行 URL |
| 🔄 **Tracker List 自动更新（订阅）** | 配置 Tracker List URL 与更新间隔（默认 24 小时），系统到期自动拉取并合并/替换列表，无需手动导入；面板提供「立即更新」 |
| 🩺 **上游可用性自动判定** | 按失败次数自动降级/禁用失效上游：1 小时内 5 次无合规响应 → 12 小时不请求；7 天内 3 次 → 30 天不请求；180 天内 3 次 → 停止服务并禁用，180 天后删除 |
| 🎚️ **上游优先级调度** | 每个 tracker 初始优先级 1（1–100），按优先级从低到高扇出；返回 peer → +1，合法但无 peer → +2，无合规结果 → +5；每日首个请求把昨日优先级最大的 5%（含边界同值）标记为长期不可用并重置全部优先级为 1 |
| 🗄️ **Cloudflare D1 存储** | 绑定 `BT_DB` 后，高频数据（torrents/peers、tracker 优先级/健康/使用记录、告警、订阅）全部走 D1，不再受 KV 免费版写入限额约束 |
| 📋 **Tracker List 导出** | 一键复制已启用 tracker 列表，或导出 `trackers.json` / `trackers.txt` |
| 🔐 **Dashboard 密码鉴权** | 配置密码后，`/dashboard` 与全部 `/admin/*` 接口使用 HTTP Basic Auth 保护；`/announce`、`/scrape`、`/stats` 保持公开 |
| 🔔 **用量提醒 (Alerts)** | 可为 `peers` / `torrents` / `announces` / `scrapes` 设定阈值，超过时通过 Webhook 或日志通知 |
| 📦 **导入/导出** | 管理后台支持 JSON 格式的种子/peer 状态导出与导入（支持 `?merge=false`） |
| 💾 **持久化** | Cloudflare KV（Worker）或 JSON 文件（Replit/Node） |
| 🚀 **一键部署** | 支持 Replit 一键部署和 Cloudflare Workers 一键部署 |

## 项目结构

```
bt-tracker/
├── public/
│   ├── dashboard.html      # 网页管理面板（单文件，无需构建，唯一数据源）
│   └── _routes.json        # Cloudflare Pages Functions 路由白名单
├── functions/
│   └── [[path]].js         # Cloudflare Pages Functions 入口（适配 onRequest）
├── src/
│   ├── bencode.js          # bencode 编解码（Node + Cloudflare Worker 通用）
│   ├── store.js            # 存储层：MemoryStore / KvStore（CF KV），纯运行时无关代码
│   ├── file-store.js       # FileStore（Node/Replit 文件持久化）
│   ├── tracker.js          # Tracker 核心：announce/scrape/stats/admin/预算驱动聚合/提醒
│   ├── adapters/
│   │   ├── common.js       # 上游请求公共实现（并发池、超时、bencode 解析、udp 过滤）
│   │   ├── node.js         # Node/Replit adapter（受控并发 20-30）
│   │   └── cloudflare.js   # Cloudflare adapter（单次 ≤40 上游、≤6 连接、跳过 udp）
│   ├── tracker-list.js     # 纯文本 Tracker List URL 抓取与解析（批量导入用）
│   ├── tracker-list-sync.js # Tracker List 订阅：到期判断、自动合并/替换、请求驱动刷新
│   ├── tracker-health.js    # 上游可用性状态机（暂时/长期不可用、停止服务、删除）
│   ├── tracker-priority.js  # 上游优先级调度（初始 1，范围 1–100，扇出排序、+1/+2/+5 与每日 5% 清理）
│   ├── d1-store.js          # Cloudflare D1 存储后端（高频数据，替代 KV）
│   ├── server.js           # Node.js HTTP 服务器入口（Replit）
│   ├── worker.js           # Cloudflare Workers 入口（CLI / Git 部署）
│   ├── auth.js             # Dashboard/Admin HTTP Basic 鉴权（Workers 与 Node 共用）
│   ├── dashboard-html.js   # 【自动生成】dashboard.html 作为 ESM 字符串
│   └── worker-bundle.js    # 【自动生成】单文件 Worker 打包（网页控制台粘贴部署）
├── scripts/
│   ├── build.mjs           # 生成 dashboard-html.js 与 worker-bundle.js
│   ├── cf-deploy.mjs       # 通过 Cloudflare API 部署（可选设置 DASHBOARD_PASSWORD）
│   ├── test.mjs            # 运行 test/ 下的单元测试
│   └── e2e-smoke.mjs       # Node 端到端冒烟测试（鉴权 + 黑洞上游 + 批量导入/导出）
├── test/                   # node:test 单元测试（聚合、adapter、路由、鉴权、Tracker 管理）
├── .replit                 # Replit 运行配置
├── package.json            # Node 入口 (npm start → src/server.js)
├── wrangler.toml           # Cloudflare Workers 部署配置
├── wrangler.pages.toml     # Cloudflare Pages 部署配置
└── README.md               # 本文件
```

> `src/dashboard-html.js` 和 `src/worker-bundle.js` 由 `npm run build` 从
> `public/dashboard.html` 与 `src/*.js` 自动生成，请不要手动修改；修改页面后重新构建即可。

> **用途声明**：本项目**不是通用代理**，仅用于 BitTorrent Tracker 的 announce 聚合
> （把客户端 announce 转发给配置的上游 tracker 并合并返回的 peer）。请仅在合法、
> 授权场景下部署，遵守 Cloudflare / Replit 的服务条款。

### 本地开发与构建

```bash
npm start          # 启动 Node/Replit 服务器（http://localhost:3000）
npm run build      # 重新生成 dashboard-html.js 和 worker-bundle.js
npm test           # 单元测试（聚合预算/bootstrap、adapter、worker/bundle 路由、使用统计）
npm run smoke      # 端到端：announce → 上游聚合（含黑洞上游）→ 今日使用统计
```

---

## 🚀 一键部署

### 方案一：Replit（推荐，最简单）

Replit 是最快的上手方式，无需安装任何工具，在浏览器里即可完成部署。

#### 步骤

1. **创建 Replit**
   - 打开 [Replit](https://replit.com/) 并登录。
   - 点击 **“+ Create Repl”**。
   - 选择模板：**Node.js**。
   - Repl 名称任意填写，例如 `bt-tracker`。

2. **上传文件**
   - 将本项目的所有文件上传到该 Repl（或通过 Git 导入）。
   - 确保文件结构如下（关键文件）：
     ```
     .replit
     package.json
     src/server.js
     src/store.js
     src/tracker.js
     src/bencode.js
     public/dashboard.html
     ```

3. **运行**
   - Replit 会自动检测 `.replit` 配置，执行 `npm start` → `node src/server.js`。
   - 点击右侧 **“Run”** 按钮，等待控制台输出：
     ```
     [tracker] listening on http://0.0.0.0:3000
     ```
   - 点击弹出的浏览器窗口，即可访问 Tracker。
   - 管理面板地址：`https://你的-repl-name.你的-用户名.repl.co/dashboard`

4. **持久化数据**
   - 数据自动保存到 `data/` 目录的 JSON 文件（`torrents.json`、`trackers.json`、`alerts.json`）。
   - Replit 免费版的文件系统在 Repl 重启后通常会保留，但建议定期通过 `/admin/export` 备份。

#### 环境变量（可选）

在 Replit 左侧 **Secrets** 或 `.replit` 的 `[env]` 段中设置：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | 监听端口 |
| `TRACKER_INTERVAL` | `1800` | Announce 间隔（秒） |
| `TRACKER_MIN_INTERVAL` | `900` | 最小 announce 间隔（秒） |
| `TRACKER_ID` | `bt-tracker` | Tracker 标识 |
| `TORRENTS_PATH` | `data/torrents.json` | 种子数据文件路径 |
| `TRACKERS_PATH` | `data/trackers.json` | 外部 tracker 配置文件路径 |
| `ALERTS_PATH` | `data/alerts.json` | 提醒规则文件路径 |
| `DASHBOARD_PATH` | `public/dashboard.html` | 管理面板 HTML 路径 |
| `TRACKER_ANNOUNCE_BUDGET_MS` | `8000` | 单次 announce 的上游聚合总预算（毫秒） |
| `TRACKER_UPSTREAM_CONCURRENCY` | `24` | 同时连接的上游数量上限（Node，1–30） |
| `TRACKER_UPSTREAM_TIMEOUT_MS` | `3000` | 单个上游请求超时（毫秒，≤5000 且不超过剩余预算） |
| `DASHBOARD_PASSWORD` | 空 | 设置后保护 `/dashboard` 和所有 `/admin/*`（HTTP Basic Auth）；留空则不启用 |
| `DASHBOARD_USER` | `admin` | Dashboard Basic Auth 用户名 |

---

### 方案二：Cloudflare Workers（适合生产/全球边缘）

Cloudflare Workers 将你的 Tracker 部署到全球边缘节点，访问速度快，且 KV 存储天然持久化。

提供 **两种部署方式**：方式 A 使用 Cloudflare 网页控制台（无需安装任何工具，推荐新手）；方式 B 使用 Wrangler CLI（适合熟悉命令行的用户）。

---

#### 方式 A：通过 Cloudflare 网页控制台部署（无需 CLI，推荐）

无需安装 Node.js、Wrangler 或任何命令行工具，全部在浏览器中完成。

**前置要求**
- 注册 [Cloudflare](https://dash.cloudflare.com/) 账号

**步骤**

1. **创建三个 KV 命名空间**
   - 登录 Cloudflare 控制台：https://dash.cloudflare.com/
   - 进入左侧导航：**Workers & Pages** → **KV**
   - 点击 **“创建命名空间”**，依次创建三个，名称为：
     - `BT_TORRENTS`
     - `BT_TRACKERS`
     - `BT_ALERTS`
   - 创建完成后，记下每个命名空间的 **ID**（在命名空间详情页可查看）。

2. **创建 Worker 并粘贴代码**
   - 进入 **Workers & Pages** → **创建应用程序** → **创建 Worker**
   - 给 Worker 命名（例如 `bt-tracker`），选择免费子域，点击 **“部署”**
   - 在代码编辑器中，**删除所有默认代码**，将 `src/worker-bundle.js` 的完整内容粘贴进去
   - 点击 **“部署”** 按钮

3. **绑定 KV 命名空间**
   - 在 Worker 详情页，进入 **设置** → **绑定变量**
   - 点击 **“添加变量”**，添加三个绑定：
     | 变量名 | KV 命名空间 |
     |--------|-------------|
     | `BT_TORRENTS` | BT_TORRENTS |
     | `BT_TRACKERS` | BT_TRACKERS |
     | `BT_ALERTS` | BT_ALERTS |
   - 保存后，Worker 会自动重新部署。

4. **设置环境变量（可选）**
   - 仍在 **设置** → **变量** → **环境变量**（或“变量”页签）中，可添加：
     | 变量名 | 值 | 说明 |
     |--------|-----|------|
     | `BT_INTERVAL` | `1800` | Announce 间隔（秒） |
     | `BT_MIN_INTERVAL` | `900` | 最小 announce 间隔（秒） |
     | `BT_TRACKER_ID` | `bt-tracker` | Tracker 标识 |
     | `BT_ANNOUNCE_BUDGET_MS` | `8000` | 单次 announce 上游聚合总预算（毫秒） |
     | `BT_UPSTREAM_TIMEOUT_MS` | `2500` | 单个上游请求超时（毫秒，≤5000） |
     | `BT_DASHBOARD_PASSWORD` | （空） | 设置后保护 `/dashboard` 和 `/admin/*`（HTTP Basic Auth） |
     | `BT_DASHBOARD_USER` | `admin` | Dashboard Basic Auth 用户名 |
   - 不填则使用默认值。

5. **访问 Tracker**
   - Worker 部署成功后，控制台会显示类似 `https://bt-tracker.<你的子域>.workers.dev` 的 URL
   - 管理面板：`https://<你的-worker-domain>.workers.dev/dashboard`
   - Tracker 接口：`https://<你的-worker-domain>.workers.dev/announce?...`

---

#### 方式 B：使用 Wrangler CLI 部署（命令行方式）

**前置要求**
- 注册 [Cloudflare](https://dash.cloudflare.com/) 账号
- 安装 [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install/)：
  ```bash
  npm install -g wrangler
  wrangler login
  ```

**步骤**

1. **创建 KV 命名空间**
   ```bash
   wrangler kv:namespace create "BT_TORRENTS"
   wrangler kv:namespace create "BT_TRACKERS"
   wrangler kv:namespace create "BT_ALERTS"
   ```

   每条命令会输出类似：
   ```
   🌀 Created namespace with title "bt-tracker-BT_TORRENTS" and id "abc123def456"
   ```

2. **编辑 `wrangler.toml`**
   将步骤 1 中返回的 ID 填入对应位置：

   ```toml
   name = "bt-tracker"
   main = "src/worker.js"
   compatibility_date = "2024-01-01"

   [vars]
   BT_INTERVAL = "1800"
   BT_MIN_INTERVAL = "900"
   BT_TRACKER_ID = "bt-tracker"

   [[kv_namespaces]]
   binding = "BT_TORRENTS"
   id = "abc123def456"      # <-- 替换为 BT_TORRENTS 的 ID
   preview_id = "abc123def456-preview"

   [[kv_namespaces]]
   binding = "BT_TRACKERS"
   id = "def456ghi789"      # <-- 替换为 BT_TRACKERS 的 ID
   preview_id = "def456ghi789-preview"

   [[kv_namespaces]]
   binding = "BT_ALERTS"
   id = "ghi789jkl012"      # <-- 替换为 BT_ALERTS 的 ID
   preview_id = "ghi789jkl012-preview"
   ```

3. **部署**
   ```bash
   wrangler deploy
   ```

   > 没有安装 Wrangler 时，也可以用仓库自带的 API 部署脚本（无需额外依赖）：
   > ```bash
   > CF_TOKEN=<api-token> CF_ACCOUNT=<account-id> DASHBOARD_PASSWORD=<面板密码> npm run deploy:cf-api
   > ```
   > 脚本会自动创建缺失的 KV 命名空间、上传 Worker、绑定 KV/环境变量并做一次冒烟检查。
   > 设置 `DASHBOARD_PASSWORD` 后会同时写入 `BT_DASHBOARD_PASSWORD` 绑定并对 `/dashboard`、`/admin/*` 启用 Basic Auth；
   > 不设置则保持无鉴权。用户名可用 `DASHBOARD_USER` 指定（默认 `admin`）。

4. **访问**
   - 部署成功后，会显示 `https://bt-tracker.<你的子域>.workers.dev`
   - 管理面板：`https://bt-tracker.<你的子域>.workers.dev/dashboard`
   - Tracker 接口：`https://bt-tracker.<你的子域>.workers.dev/announce?...`

---

### 方案三：Cloudflare Pages（静态站点 + Pages Functions）

Pages 适合把管理面板作为静态站点托管，同时用 Pages Functions 运行 Tracker API。项目已内置所需文件：

- `public/`：静态资源（构建输出目录），包含 `dashboard.html` 与 `_routes.json`
- `functions/[[path]].js`：Pages Functions 入口，复用 `src/worker.js` 的同一套路由逻辑
- `public/_routes.json`：只让 `/announce`、`/scrape`、`/stats`、`/admin/*`、`/dashboard`、`/` 进入 Functions，其余静态资源仍由 Pages CDN 直接返回
- `wrangler.pages.toml`：Pages 的 Wrangler 配置（KV 绑定、变量、`pages_build_output_dir`）

> 注意：一个 Wrangler 配置不能同时包含 `main` 和 `pages_build_output_dir`，
> 因此 Workers 用 `wrangler.toml`，Pages 用 `wrangler.pages.toml`。

#### 方式 A：Git 集成（控制台操作，无需本地 CLI）

1. **创建 KV 命名空间**
   - 进入 **Workers & Pages** → **KV**，创建三个命名空间：`BT_TORRENTS`、`BT_TRACKERS`、`BT_ALERTS`，并记下 ID。

2. **创建 Pages 项目**
   - **Workers & Pages** → **Pages** → **创建项目** → **连接到 Git**，选择 `bt-tracker` 仓库。

3. **配置构建设置**
   - **构建命令**：`npm run build`（重新生成 `src/dashboard-html.js` 与 `src/worker-bundle.js`；若仓库中已提交生成结果，也可留空）
   - **构建输出目录**：`public`
   - **Root 目录**：`/`（默认）

4. **绑定 KV 与变量**
   - Pages 项目 → **设置** → **函数** → **KV 命名空间绑定**，添加：
     | 变量名 | KV 命名空间 |
     |--------|-------------|
     | `BT_TORRENTS` | BT_TORRENTS |
     | `BT_TRACKERS` | BT_TRACKERS |
     | `BT_ALERTS` | BT_ALERTS |
   - 同页面的 **环境变量** 中可选添加 `BT_INTERVAL=1800`、`BT_MIN_INTERVAL=900`、`BT_TRACKER_ID=bt-tracker`、`BT_ANNOUNCE_BUDGET_MS=8000`、`BT_UPSTREAM_TIMEOUT_MS=2500`、`BT_DASHBOARD_PASSWORD=<面板密码>`（设置后启用 Basic Auth）。

5. **部署并访问**
   - 推送到 GitHub 触发自动部署。
   - 管理面板：`https://<项目名>.pages.dev/dashboard`
   - Tracker 接口：`https://<项目名>.pages.dev/announce?...`

#### 方式 B：Wrangler CLI 部署

1. **准备 KV ID**
   - 将 `wrangler.pages.toml` 中的 `id` / `preview_id` 替换为真实 KV 命名空间 ID。

2. **部署**
   ```bash
   npm install -g wrangler
   wrangler login
   npx wrangler pages deploy --config wrangler.pages.toml
   ```

   > 没有安装 Wrangler 时，也可以用仓库自带的 Pages API 部署脚本（无需额外依赖）：
   > ```bash
   > CF_TOKEN=<api-token> CF_ACCOUNT=<account-id> DASHBOARD_PASSWORD=<面板密码> npm run deploy:pages-api
   > ```
   > 脚本会自动创建 Pages 项目、上传 `public/` 资源、打包并上传 `_worker.js`、
   > 配置 KV/环境变量与面板密码，最后输出 `https://<项目名>.pages.dev`。

3. **本地预览（可选）**
   ```bash
   npx wrangler pages dev public --config wrangler.pages.toml
   ```

> **说明**：Pages Functions 使用 `onRequest(context)` 形式，`functions/[[path]].js`
> 会把 `context.request`、`context.env` 转交给 `src/worker.js` 的 `fetch` 处理，
> 因此 Workers / Pages / Node 三种部署行为一致；`context.env` 中的 KV 绑定与变量在
> Pages 项目设置里配置即可。

---

### Docker 部署（可选）

创建 `Dockerfile`：

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY . .
ENV PORT=3000
EXPOSE 3000
CMD ["node", "src/server.js"]
```

构建并运行：

```bash
docker build -t bt-tracker .
docker run -d -p 3000:3000 --name bt-tracker bt-tracker
```

使用 Docker Compose：

```yaml
version: '3'
services:
  bt-tracker:
    build: .
    ports:
      - "3000:3000"
    volumes:
      - ./data:/app/data
    environment:
      - PORT=3000
      - TRACKER_INTERVAL=1800
```

---

## 📖 API 接口

### Tracker 端点

#### `GET /announce`

标准 BitTorrent announce 请求。

| 参数 | 类型 | 说明 |
|------|------|------|
| `info_hash` | string | 种子哈希（20 字节，十六进制或原始） |
| `peer_id` | string | 客户端 ID（20 字节） |
| `ip` | string | 客户端 IP |
| `port` | integer | 客户端端口 |
| `uploaded` | integer | 已上传字节数 |
| `downloaded` | integer | 已下载字节数 |
| `left` | integer | 剩余字节数 |
| `event` | string | `started` / `stopped` / `completed` / 空 |
| `compact` | 0/1 | 是否使用 compact peer 列表（推荐 1） |
| `numwant` | integer | 希望返回的 peer 数量上限 |

响应（bencoded）：
```
d8:completei<数量>e10:incompletei<数量>e8:intervali<秒数>e12:min intervali<秒数>e5:peers<...>e
```

#### `GET /scrape?info_hash=...`

返回一个或所有种子的抓取信息（完整数、不完整数、下载总数）。

#### `GET /stats`

返回 JSON 格式的运行时统计：
```json
{
  "ok": true,
  "trackerId": "bt-tracker",
  "interval": 1800,
  "stats": { "announces": 123, "scrapes": 45, "errors": 0, "startedAt": 1700000000000 },
  "torrents": 5,
  "peers": 12,
  "complete": 3,
  "incomplete": 9,
  "trackers": 2,
  "uptime": 3600000
}
```

### 管理端点（JSON）

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/admin/trackers` | 列出所有外部 tracker |
| `POST` | `/admin/trackers` | 添加外部 tracker `{url, enabled?, note?}` |
| `PATCH` | `/admin/trackers/<url>` | 修改外部 tracker `{enabled?, note?}` |
| `DELETE` | `/admin/trackers/<url>` | 删除外部 tracker |
| `POST` | `/admin/trackers/import` | 批量导入：`{trackers:[url \| {url,enabled?,note?}]}` 或 `{url:"https://.../trackers_best.txt"}`（也支持 `urls` 数组） |
| `GET` | `/admin/trackers/export` | 导出 tracker 列表：默认 JSON；`?format=txt` 每行一个 URL（`?all=1` 含禁用） |
| `GET` | `/admin/alerts` | 列出所有提醒规则 |
| `POST` | `/admin/alerts` | 添加提醒规则 |
| `PATCH` | `/admin/alerts/<id>` | 修改提醒规则 |
| `DELETE` | `/admin/alerts/<id>` | 删除提醒规则 |
| `GET` | `/admin/tracker-links` | 列出启用的外部 tracker 及使用情况（今日是否使用） |
| `GET` | `/admin/export` | 导出所有种子/peer 状态为 JSON |
| `POST` | `/admin/import` | 导入种子/peer 状态（`?merge=false` 跳过已存在） |

#### `/admin/tracker-links` 响应

查询参数：

| 参数 | 说明 |
|------|------|
| `enabled=all` | 同时返回已禁用的 tracker（默认只返回启用的） |
| `date=YYYY-MM-DD` | 按指定日期统计 `usedToday`（默认今天，按服务器本地时区零点计算） |

```json
{
  "ok": true,
  "date": "2026-11-25",
  "trackers": [
    {
      "url": "http://tracker.example.com:6969/announce",
      "enabled": true,
      "note": "公共上游",
      "addedAt": 1700000000000,
      "lastUsedAt": 1700003600000,
      "usedToday": true,
      "usedDate": "2024-11-22T10:33:20.000Z"
    }
  ]
}
```

- 默认只返回 `enabled: true` 的 tracker；`?enabled=all` 返回全部。
- `lastUsedAt`：最近一次成功向上游 tracker 发起请求的时间（毫秒时间戳，0 表示从未使用）。
- `usedToday`：`lastUsedAt` 是否落在「统计日」区间内（统计日默认为今天；`?date=` 可指定）。
- `date`：本次统计使用的日期标签（`YYYY-MM-DD`）。
- 非法 `date`（不是 `YYYY-MM-DD` 或日期不存在）返回 HTTP 400 与 `{ "ok": false, "error": "invalid date, expected YYYY-MM-DD" }`。
- 每次成功的上游 announce 合并都会调用 `touchTracker` 更新该字段。

#### 批量导入 / Tracker List

**从 Tracker List URL 导入**（推荐）`POST /admin/trackers/import`：

Tracker List 是纯文本文件，每行一个 tracker announce URL，例如
[ngosang/trackerslist](https://github.com/ngosang/trackerslist) 的
`https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_best.txt`。

```json
{
  "url": "https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_best.txt",
  "merge": true
}
```

也可以一次传多个来源：`{ "urls": ["https://.../trackers_best.txt", "https://.../trackers_all.txt"] }`。

- 服务端并发抓取来源（最多 5 个，每个 8s 超时、最大 1 MiB），按行解析（忽略空行、`#`/`;` 注释、去重）；
- 解析出的 URL 走与手动导入相同的校验：只接受 `http://` / `https://`，`udp://` / `wss://` 等会进入 `invalid`（原因会写明）；
- 返回字段在手动导入基础上增加：`fetched`（列表解析出的 URL 数）、`sources`（每个来源的 `{url, ok, bytes?, parsed, added?, error?}`）、`truncated`；
- 某个来源失败不影响其他来源；全部失败时返回 HTTP 400 与 `{ ok:false, error, sources }`；
- 单次最多导入 1000 个 URL；已存在 URL 默认更新，`merge:false` (`?merge=false`) 时跳过；Cloudflare KV 部署下整批导入只产生 **1 次写入**；
- 该接口属于 `/admin/*`，建议开启 Dashboard 密码鉴权；服务端只抓取 http(s) 来源，并限制每来源 8s / 1 MiB。

**手动粘贴批量导入**：同样的 `POST /admin/trackers/import`，请求体改为数组：

```json
{
  "trackers": [
    "http://tracker1.example.com:6969/announce",
    "http://tracker2.example.com:6969/announce",
    { "url": "https://tracker3.example.com/announce", "enabled": false, "note": "备用" }
  ],
  "merge": true
}
```

- 返回 `{ ok, imported, updated, skipped, invalid: [{url, reason}], total }`；
- 同一批内重复 URL 会跳过；已存在的 URL 默认更新。

**导出列表** `GET /admin/trackers/export`：

- 默认返回 JSON（`Content-Disposition: attachment; filename="trackers.json"`），包含 `url/enabled/note/addedAt/lastUsedAt`；
- `?format=txt` 返回每行一个 URL 的纯文本（默认仅启用项；`?all=1` 包含禁用项），适合直接复制给客户端。

#### 自动更新 Tracker 列表（订阅）

类似 BitComet 的「每天自动更新 Tracker 服务器列表」：配置订阅源后由系统自动拉取。

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/admin/trackers/sync` | 查看订阅配置与上次结果 |
| `POST` | `/admin/trackers/sync` | 保存配置 `{enabled, urls?|url?, intervalHours?, mode?}` |
| `DELETE` | `/admin/trackers/sync` | 关闭订阅（保留已导入的 tracker） |
| `POST` | `/admin/trackers/sync/refresh` | 立即更新（面板「立即更新」按钮） |

- `intervalHours` 默认 24，范围 1–720；
- `mode`：`merge`（合并到现有列表，默认）或 `replace`（移除上次订阅带入、但新列表里已消失的 tracker；**手动添加的 tracker 永不被自动删除**）；
- 保存配置后 `nextRefreshAt` 置为 0，下一次请求即触发首次拉取。

**Cloudflare 免费版没有 Cron**，因此刷新是**请求驱动**的：每次 `/announce` 会调用一次惰性检查（正常情况下只是一次 KV 读取，未到期立即返回），到期才真正抓取列表。刷新过程复用批量导入的校验与单文档写入，一次刷新约 1 次读 + 1 次写。
Node/Replit 部署同样按需触发，行为一致；也可用 `POST /admin/trackers/sync/refresh` 或面板按钮手动触发。

#### 上游转发诊断

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/admin/upstreams/probe` | 对最多 5 个启用上游发起一次 probe announce，返回每个上游的真实响应 |
| `GET` | `/admin/upstreams/health` | 查看所有上游的健康状态与判定计数 |
| `POST` | `/admin/upstreams/health` | 手动执行一次维护（清理过期冷却、删除已到期 tracker） |

`/stats` 新增 `upstream` 计数（`queried`/`succeeded`/`failed`/`peersReceived`/`peersMerged`/`lastError`/`lastUrls`），用于区分两种故障：
`queried === 0`（没配置上游或未启用）与 `queried > 0 但 peersReceived === 0`（上游可达但对该种子没有 peer）。

#### 上游可用性自动判定

实现于 `src/tracker-health.js`，状态持久化在 tracker 记录的 `health` 字段里（随 tracker 单文档一起读写，不额外占用 KV 额度）。

| 级别 | 触发条件 | 效果 |
|------|----------|------|
| 暂时不可用 | 1 小时内连续 **5** 次无合规响应 | 12 小时内不再请求 |
| 长期不可用 | 7 天内被标记 **3** 次「暂时不可用」 | 30 天内不再请求 |
| 停止服务 | 180 天内被标记 **3** 次「长期不可用」 | 立即 `enabled=false`，180 天后自动删除 |

判定口径：

- **算失败**：HTTP 4xx/5xx、连接超时、域名无法解析、连接被拒/不可达、返回空 body、返回非法 bencode 或 `peers` 字段格式错误。
- **不算失败**：
  - 合法 bencode 但 **peer 为空**（种子没人下载，tracker 是好的）；
  - 合法 bencode 且带 `failure reason`（如「请稍后再试」「retry after 1800 seconds」）——tracker 活着，只是要求延迟；
  - 因预算耗尽/未轮到而 **没有真正发起** 的请求（pending）。

其他行为：
- **无需定时任务**：维护逻辑挂在任意一次 `/announce` 请求上（`maintainUpstreamHealth`），到期冷却会被清理、到期的 stopped tracker 会被删除。
- 处于不可用状态的上游**完全不会进入本轮查询计划**，不再浪费 announce 预算与 Cloudflare 子请求额度。
- 冷却到期后自动恢复为 `ok` 并在下次 announce 重试；升级计数（7 天/180 天窗口）独立按时间窗口老化。
- 面板「🩺 上游可用性」区块显示每个异常上游的状态、`1h 失败 / 7d 标记 / 180d 标记` 计数、恢复/删除时间与最近错误类型。

#### 上游优先级调度

实现于 `src/tracker-priority.js`。与健康状态机独立：健康决定「能否请求」，优先级决定「先请求谁」。

| 规则 | 值 |
|------|-----|
| 初始优先级 | `1`（范围 `1`–`100`；数字越小越优先，数值越大越差） |
| 非 tracker 连接 | 固定 `0`，不参与本调度（本项目只调度 tracker） |
| 扇出顺序 | 优先级**从低到高**（数字越小越先查）；预算不足时优先级高的先占用 |
| 上次返回 peer | `+1` |
| 合法返回但无 peer（含「稍后再试」的 `failure reason`） | `+2` |
| 无合规结果（4xx/5xx、超时、不可达、非法响应） | `+5`；**不再在 100 时禁用**（到 100 只是上限钳制） |

**每日 5% 清理（替代原来的 100 禁用）**：每天**第一个请求**到来时（`handleRequest` 在 announce 前调用 `runDailyPriorityPrune`）：

1. 取昨日参与过评估（`priority > 1`）的 tracker，按优先级从大到小排序；
2. `k = ceil(参与数 × 5%)`，取第 `k` 大的优先级作为阈值；
3. **所有优先级 ≥ 阈值的 tracker** 一并标记为「长期不可用」（即边界处与第 5% 同值的也全部纳入），持续 30 天不请求；
4. 然后**所有** tracker 的优先级重置为 `1`（含从未参与评估的）；
5. 写入 `priority-daily` 标记（按本地日历日），当天后续请求不再重复执行。

注意：
- 从未被请求过的 tracker 优先级保持 1，不参与排名，因此**不会**因为「没人用」而被当成最差清掉。
- 每日清理产生的「长期不可用」是一次正式的 long-term mark，参与健康规则「180 天内 3 次长期不可用 → 停止服务」的累计；同一自然日内的重复标记会去重，不会重复计数。
- **并列保护**：优先级是整数，大列表中很容易出现大量同分（例如 1242 个 tracker 今天都只被请求 1 次，全是 2 分）。若边界同值组超过 `k × 2`，则回退为只取前 `k` 个（确定性排序），避免一天把大量健康 tracker 全部标为长期不可用。该保护由 `DAILY_PRUNE_TIE_MAX_FACTOR` 控制，设为 `0` 可关闭、恢复严格的「同值全部标记」；Cloudflare 部署可用环境变量 `BT_DAILY_PRUNE_TIE_MAX_FACTOR` 覆盖，Node 部署用同名环境变量。
- 首次部署（还没有 `priority-daily` 记录）的第一个请求只把旧版本遗留的优先级统一重置为 1（升级迁移），不做清理。
- 优先级随 tracker 记录持久化（单次 announce 一次读 + 一次批写）；旧数据缺 `priority` 字段按 1 处理。
- 面板「🩺 上游可用性与优先级」显示每个 tracker 的优先级与档位（高 ≤10 / 正常 11–40 / 低 41–99 / 顶格 100）、上次每日清理摘要，并提供「重置优先级」（全部回到 1）。
- API：`GET /admin/upstreams/health` 额外返回 `dailyPrune`（上次清理摘要）与 `fanOutOrder`；`POST /admin/upstreams/priorities/reset` 手动重置。
- 单个 tracker 可用 `PATCH /admin/trackers/<url>` 传 `{ "priority": 30 }` 手动调优（钳制到 1–100）。

#### Cloudflare D1 存储（高频数据）

免费版 KV 按 key 计写入（约 1000 次/天），而一次 announce 会改 torrent、tracker 使用记录与健康/优先级状态等多个文档，很容易触顶。D1 免费版约 10 万行写入 / 500 万行读取每天，更适合这类高频数据。

- **启用方式**：创建 D1 并在 Worker/Pages 绑定变量名 `BT_DB`（见 `wrangler.toml` / `wrangler.pages.toml` 注释）。
- **表结构**：单表 `documents(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`，首次请求自动 `CREATE TABLE IF NOT EXISTS`。
- **文档布局**（行数极少，热路径仍是 1 读 + 1 写）：
  - `torrent:<infoHash>` 每个种子一行
  - `torrent-index` 已知 info_hash 列表
  - `trackers` 全部上游配置（含优先级/健康/使用时间）
  - `alerts`、`sync`、`meta:*`
- **一次性迁移**：检测到 `BT_DB` 后，首次请求自动把 KV 里的 tracker 列表、告警规则、订阅配置复制到 D1 并写 `meta:kv-migrated` 标记（只执行一次）；种子/peer 不迁移，客户端一个 announce 周期内会重新上报。
- 未绑定 `BT_DB` 时仍使用原 KV 逻辑，行为不变。

#### 提醒规则字段

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | string | 提醒唯一标识，如 `peers-high` |
| `metric` | string | 监控指标：`peers` / `torrents` / `announces` / `scrapes` |
| `threshold` | number | 阈值 |
| `comparison` | string | 比较方式：`gt` / `gte` / `lt` / `lte` / `eq` |
| `enabled` | boolean | 是否启用 |
| `webhookUrl` | string | Webhook 通知地址（可选） |
| `email` | string | 联系邮箱（仅写入日志，可选） |
| `cooldownMs` | number | 触发冷却时间（毫秒，默认 3600000 = 1 小时） |

#### curl 示例

> 如果启用了 Dashboard 密码鉴权（`DASHBOARD_PASSWORD` / `BT_DASHBOARD_PASSWORD`），
> 所有 `/admin/*` 请求都需要加 `-u admin:你的密码`（或对应的用户名）。

```bash
# 添加上游 tracker
curl -X POST http://你的-tracker/admin/trackers \
  -H 'Content-Type: application/json' \
  -d '{"url":"http://tracker.example.com:6969/announce","enabled":true,"note":"公共上游"}'

# 批量导入 tracker（每项可为 URL 字符串或对象）
curl -X POST http://你的-tracker/admin/trackers/import \
  -H 'Content-Type: application/json' \
  -d '{"trackers":["http://tracker1.example.com:6969/announce",{"url":"http://tracker2.example.com:6969/announce","note":"备用"}]}'

# 从 Tracker List URL 导入（纯文本，每行一个 tracker URL）
curl -u admin:你的密码 -X POST http://你的-tracker/admin/trackers/import \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_best.txt"}'

# 获取 tracker 列表（纯文本，每行一个 URL）
curl -u admin:你的密码 http://你的-tracker/admin/trackers/export?format=txt

# 导出 tracker 列表（JSON）
curl -u admin:你的密码 http://你的-tracker/admin/trackers/export > trackers.json

# 启用/禁用外部 tracker
curl -X PATCH http://你的-tracker/admin/trackers/http%3A%2F%2Ftracker.example.com%3A6969%2Fannounce \
  -H 'Content-Type: application/json' \
  -d '{"enabled":false}'

# 添加提醒：peer 数大于 100 时触发 Webhook
curl -X POST http://你的-tracker/admin/alerts \
  -H 'Content-Type: application/json' \
  -d '{"id":"peers-high","metric":"peers","threshold":100,"comparison":"gt","webhookUrl":"https://你的-webhook/alert","cooldownMs":300000}'

# 导出备份
curl http://你的-tracker/admin/export > backup.json

# 导入恢复
curl -X POST http://你的-tracker/admin/import -H 'Content-Type: application/json' --data @backup.json
```

### 网页管理面板

访问 `http://你的-tracker/dashboard`：

- **统计卡片**：种子数、Peer 数、上报次数、抓取次数、外部 tracker 数、运行时间
- **外部 tracker 管理**：添加、启用/禁用、删除上游 tracker
- **批量导入**：点击「📥 批量导入」，可从 Tracker List URL（纯文本，每行一个 tracker，例如 ngosang 的 `trackers_best.txt`）直接获取并导入；也可手动粘贴多行 URL（支持 `URL | 备注`）
- **自动更新 Tracker 列表**：在「🔄 自动更新 Tracker 列表」中填写 Tracker List URL、更新间隔与合并/替换方式，勾选启用后由系统按时自动更新；可点「立即更新」手动触发
- **上游可用性**：在「🩺 上游可用性」中查看被自动降级/禁用的上游、失败计数与恢复时间
- **导出 / 复制 Tracker List**：点击「📋 导出 / 复制 Tracker List」，查看/复制已启用 URL 列表，或下载 `trackers.json`
- **用量提醒**：添加/编辑/删除提醒规则，查看最后触发时间
- **种子列表**：查看所有已记录种子的 info hash、peer 数、完成数、时间
- **追踪器链接（今日使用）**：新增「📅 今日使用的外部 Tracker」区块，**只显示今天成功使用过的外部 tracker**，每 30 秒自动刷新并显示最后更新时间
- **外部 tracker 管理表格**：显示全部已启用 tracker 的 ✅/❌ 今日使用状态、最后使用时间、添加时间

面板会自动轮询刷新数据（统计 15 秒、今日使用的 tracker 与 tracker 列表 30 秒）。

### Dashboard 密码鉴权

设置以下任一环境变量即可启用 HTTP Basic Auth（不设置则保持原有无鉴权模式）：

| 运行时 | 密码变量 | 用户名变量（可选） |
|--------|----------|--------------------|
| Cloudflare Workers / Pages | `BT_DASHBOARD_PASSWORD` | `BT_DASHBOARD_USER`（默认 `admin`） |
| Node / Replit | `DASHBOARD_PASSWORD` | `DASHBOARD_USER`（默认 `admin`） |

启用后：

- `/dashboard`、`/dashboard.html` 以及所有 `/admin/*` 接口返回 `401 Unauthorized` 并带 `WWW-Authenticate: Basic`，浏览器会弹出登录框；
- `/announce`、`/scrape`、`/stats` 保持公开，BitTorrent 客户端无需密码；
- 通过 API 部署时可直接传 `DASHBOARD_PASSWORD=...` 给 `npm run deploy:cf-api`，脚本会把密码写成 Worker 绑定并验证未带凭据时返回 401；
- 密码只应通过环境变量/Worker secret 配置，**不要提交到仓库**。务必使用 HTTPS（workers.dev / pages.dev 默认提供）。

---

## 🔧 原理说明

### info_hash / peer_id 的二进制处理（关键修复）

BitTorrent 的 `info_hash` 和 `peer_id` 是 **20 个原始字节**，客户端按字节做百分号编码。此前代码用 `new URL(...).searchParams` 解析查询串，它会按 UTF-8 解码：

```
info_hash=%01%23%45%67%89%AB%CD%EF...   (20 字节)
  -> searchParams 得到的是 20 个字符，但所有 >=0x80 的字节都变成了 U+FFFD
  -> 该哈希被当作 torrent key 存储，并转发给上游 tracker
```

后果：同一个种子的哈希身份被破坏、上游 tracker 收到无效 info_hash、客户端永远拿不到 peer（只有 DHT 能用）。**这正是 BitComet 实测只有 DHT 返回用户的原因。**

现在由 `src/http-query.js` 自行解析查询串，把每个 `%XX` 解成**单字节**并保留为 latin-1 字符（charCode 0–255）：

| 环节 | 处理方式 |
|------|----------|
| 接收 announce | `parseRawQuery()` 保留 20 字节原样，再转成 40 字符 hex 作为存储 key |
| 转发上游 | `buildAnnounceUrl()` 对 `info_hash`/`peer_id` **按字节**百分号编码（不用 `URLSearchParams`） |
| scrape 响应 | `info_hash` 以 `Uint8Array`（20 字节）bencode 输出，不会被 UTF-8 膨胀 |
| 非法长度 | 返回 `invalid info_hash`，不创建垃圾 torrent 条目 |

### 客户端 IP 与 peer 有效性

- Cloudflare 部署时客户端真实 IP 只存在于 `CF-Connecting-IP`；Node 部署时依次读取 `CF-Connecting-IP`、`X-Real-IP`、`X-Forwarded-For`、socket 地址（见 `server.js` 的 `clientIpOf`）。
- 以前缺少该 IP，所有 peer 都被存成 `0.0.0.0`，随后在同一次 announce 里被 `peersToCompact()` 过滤掉 → **响应里的 peer 列表永远为空**。
- 现在 `isUsablePeerAddress()` 会过滤 `0.0.0.0/8`、`127/8`、私有网段、`169.254/16`、CGNAT、组播/保留地址，只向客户端通告可路由的 IPv4 peer。

### 外部 tracker 聚合（预算驱动）

当客户端发起 `/announce` 时，Tracker 会：

1. 在内存中记录/更新本地 peer（一次读取 + 一次写回，减少 KV 操作）；
2. 组装本轮要查询的**启用**上游列表（上次未查完的 `pendingUpstreams` 优先，然后其余启用 tracker）；
3. 通过平台 adapter 发起**并发**批量请求，整体受 `budgetMs`（默认 8000ms，为客户端 ~10s 接收超时留 2s 余量）限制；
4. adapter 返回已 settled 的结果（成功/失败/超时），未能在预算内查询的 URL 作为 pending 持久化；
5. 用简单的 `Set<ip:port>` 去重，合并本地 peer 与上游 peer，按 `numwant` 截断后返回；
6. 只要有任何结果就返回合法 bencode；即使所有上游都超时，也返回「空 peers + 合理 interval」的有效响应，而不是错误。

> 历史问题（本次修复）：此前聚合是 `for...of` + `await` 的串行查询，且 `worker.js` 的
> `externalFetch` 没有超时；N 个死上游会串行累积等待，客户端可能在收到响应前超时。
> 现在 adapter 内部使用 `Promise.allSettled` + 受控并发 + 单请求超时，且 tracker 侧还有一层
> 硬预算竞速兜底；聚合路径中不存在 `Promise.all`，也不存在无边界的串行 `await` 遍历。

#### 平台 adapter（同一套核心逻辑）

| adapter | 文件 | 行为 |
|---------|------|------|
| Node / Replit | `src/adapters/node.js` | 受控并发（默认 24，范围 1–30）+ `Promise.allSettled`；单请求超时默认 3000ms（≤5000 且不超过剩余预算） |
| Cloudflare Workers / Pages | `src/adapters/cloudflare.js` | 单次最多查询 **40** 个上游（免费版子请求上限 50，预留 10 个给 KV/等）；最多 **6** 个并发连接；单请求超时默认 2500ms；跳过 `udp://` |

两者都实现同一接口：

```js
fetchPeersBatch(infoHash, peerParams, upstreamUrls, budgetMs)
  -> { results, pendingUrls, unsupportedUrls, queried, planned }
```

`tracker.js` 里没有任何 `if (isCloudflare)` 平台分支；Node 与 Workers 只是注入不同 adapter。

#### 上游轮转（为什么 1242 个 tracker 不会把 interval 卡在 120s）

如果一次性导入的 tracker 数远大于单次 announce 的查询上限（Cloudflare 免费版 40 个），
「把剩余全部当作 pending」会让 pending 永远清不空：每轮都补进新的 1000+ 个，
`interval` 就会永久停留在 120s，而且每次只重复查询列表头部。

因此现在使用**轮转窗口**（`upstreamCursor` 持久化在每个种子的记录上）：

1. 先查上一轮真正没查完的 pending（预算超时/被砍断的）；
2. 再用游标取至多 `adapter.maxUpstreamsPerCall` 个启用 tracker，游标前进并在末尾回绕；
3. 每轮实际请求数恒等于 adapter 上限，未查到的 tracker **不是 pending**，而是等下一轮轮转进来。

效果：interval 稳定在 1800s（不会长期压低），全部 tracker 仍会被覆盖到。
以 1242 个上游为例，每轮 40 个，约 31 轮（正常 30 分钟间隔下约 15 小时）完成一次全量覆盖。
可用 `node scripts/sim-rotation.mjs` 验证覆盖与间隔行为。

#### 短间隔引导（bootstrap）

当本轮有上游**没查完**（Cloudflare 40 上限截断，或预算耗尽导致部分请求未开始）时：

1. 把未查询的 URL 写入该 infohash 记录的 `pendingUpstreams`；
2. 返回 `interval = 120s`，同时把 `min interval` 降为 ≤120s（保证短间隔对客户端是合规的）；
3. 记录 `bootstrapUntil = now + 5 × 120s`；
4. 客户端约 2 分钟后再次 announce 时，优先查询 pending 上游；
5. pending 清空 **或** bootstrap 窗口过期后，恢复 `DEFAULT_INTERVAL = 1800s`（过期的旧 pending 会被丢弃）。

短间隔只用于「结果不完整」的引导阶段，不会长期把 interval 压在 60–120s。

#### Cloudflare 免费版硬约束（已写入代码）

- **外部子请求 ≤ 50/次**：`cloudflare.js` 硬编码单轮上限 40，其余进 pending，下次 announce 继续；
- **CPU 10ms/次**：Worker 主体不做复杂排序/去重；peer 去重是简单的 `Set<ip:port>`，并且放在 adapter 返回之后；
- **同时连接数 ≤ 6**：Cloudflare adapter 的连接池大小就是 6；
- **UDP Tracker 不可用**：`udp://` 开头 URL 在两种 adapter 中都会直接跳过并打日志（`unsupported`），不进入 fetch 循环、不消耗预算/子请求；
- **用途限定**：本项目不是通用代理，只处理 BitTorrent Tracker 的 announce 聚合，请勿用于其他转发用途。

### 外部 tracker 使用统计（今日使用）

面板中的「📅 今日使用的外部 Tracker」不是靠定时探测，而是记录**真实使用**：

1. 每个外部 tracker 配置里新增 `lastUsedAt`（毫秒时间戳，默认 0 = 从未使用）。
2. `/announce` 聚合上游时，只要某个启用 tracker 的 announce 成功返回（`res.ok === true`），
   就把该 URL 收集到一起，聚合结束后调用一次 `store.touchTrackers(urls)` 批量更新
   `lastUsedAt`；失败或超时的上游不会更新。
3. `GET /admin/tracker-links` 读取所有 tracker，并将 `lastUsedAt` 与「统计日」的
   00:00:00–24:00:00 区间比较，得到 `usedToday`（统计日可用 `?date=YYYY-MM-DD` 指定，
   默认今天）。
4. dashboard 每 30 秒调用一次该接口：只显示 `usedToday === true` 的 tracker，并显示最后使用
   时间；管理表格则通过 `?enabled=all` 拿到全部 tracker（含禁用项）及其今日状态。

「今天」的范围按**服务器本地时区**计算（Node 服务器使用系统时区；Cloudflare Workers 运行时为
UTC）。因此 Workers/Pages 部署下统计日以 UTC 零点切换；如需按其他时区统计，可传
`?date=YYYY-MM-DD` 按该日（服务器本地时间）计算。

存储层：`MemoryStore` / `FileStore` / `KvStore` 都实现了 `touchTracker`，其中 FileStore 会把
变更标记为 dirty 并触发刷盘，KvStore 直接回写对应 KV 键。

### 用量提醒

每次 `/announce` 或 `/scrape` 请求完成后，Tracker 会异步评估所有启用的提醒规则：

- 比较当前指标值与阈值；
- 若触发且超过冷却时间，则向 `webhookUrl` POST 通知 JSON 负载，并在服务端日志中记录；
- 若配置了 `email`，会在日志中输出提醒信息（实际发邮件需自行接入邮件服务）。

### 存储与持久化

- **Replit/Node**：`FileStore` 将数据写入 `data/` 目录下的 JSON 文件，内存缓存 + 定期刷盘（1 秒延迟 + 30 秒周期）。
- **Cloudflare Workers**：`KvStore` 将数据写入三个 KV 命名空间（`BT_TORRENTS`、`BT_TRACKERS`、`BT_ALERTS`），键前缀为 `bt:`。

#### Cloudflare KV 配额优化（写入/读取）

Cloudflare 免费版 KV 的日额度约为 **1000 次写入、10 万次读取**。如果按「一个上游 tracker 一个 KV key」存储：

- 一次导入 1000 个 tracker = **1000 次写入**，直接耗尽当天写入额度；
- 每次 announce 读取 tracker 列表 = 1 次 list + N 次 get（N 为 tracker 数）；
- 每次 announce 成功使用 40 个上游 = **40 次写入**（逐个更新 `lastUsedAt`）。

因此 `KvStore` 现在把全部上游 tracker 存成**单个 JSON 文档**（key `bt:__trackers__`）：

| 操作 | 优化前 | 优化后 |
|------|--------|--------|
| 批量导入 1000 个 tracker | 1000 次写 | **1 次读 + 1 次写** |
| announce 读取 tracker 列表 | 1 list + N get | **1 次读** |
| 标记本轮使用到的上游（1～40 个） | N 次写 | **1 次读 + 1 次写** |
| 单个 tracker 增/删/改 | 1 次写 | 1 次读 + 1 次写 |

- 旧的「一条 tracker 一个 key」布局会在第一次读取时自动迁移为单文档（旧 key 保留但不再读取，不产生删除操作）；
- 空命名空间第一次读取列表时会写入一次空文档标记（仅一次），之后读取只消耗 1 次 get，避免每次 announce 都做 list 探测；
- 单个文档包含全部 tracker 配置与 `lastUsedAt`，1000 条约 100–200 KB，远低于 KV 单值 25 MB 上限；
- 配置与使用时间在同一文档内更新，极端并发写入时以最后一次写入为准（仅影响“最后使用时间/今日使用”的展示，不影响 tracker 是否启用）；
- `MemoryStore`（测试）与 `FileStore`（Node/Replit）行为不变。

---

## ⚠️ 注意事项

1. **上游超时/预算**：单次 announce 的上游聚合总预算默认 8 秒（Node/Workers 一致）；单个上游超时 2.5–3 秒，死上游不会阻塞整体响应。Cloudflare 免费版单次最多查询 40 个上游，未查完的会留到下一次 announce。
2. **Peer TTL**：默认 30 分钟，长时间未 announce 的 peer 会在选择时被过滤。私有网段/回环/`0.0.0.0` 等不可路由地址不会出现在 peer 列表里。
3. **客户端 IP 来源**：Cloudflare 用 `CF-Connecting-IP`；Node/Replit 用 `CF-Connecting-IP` → `X-Real-IP` → `X-Forwarded-For` → socket 地址。若部署在无法传递真实 IP 的代理后面，peer 之间可能无法互相连接。
3. **Cloudflare KV 限制**：单个值上限 25 MB，适合中小规模 tracker；上游 tracker 列表与使用时间已合并为单文档存储，免费版下一次批量导入只占 1 次写入（详见「Cloudflare KV 配额优化」）。大规模使用建议自行扩展存储层。
4. **安全性**：建议设置 `DASHBOARD_PASSWORD`（Node）或 `BT_DASHBOARD_PASSWORD`（Workers/Pages）启用 Dashboard/Admin 的 HTTP Basic Auth；也可继续叠加 Cloudflare Access、Replit 权限或反向代理做更强访问控制。
5. **IPv6**：当前 compact peer 仅支持 IPv4，IPv6 peer 会被过滤。
6. **UDP Tracker**：当前不支持 `udp://` 上游（Cloudflare 标准运行时无 UDP；Node 侧也未实现 dgram），会被跳过并记录日志。
7. **使用范围**：本项目不是通用代理，仅用于 BitTorrent Tracker announce 聚合；请遵守平台服务条款。

---

## 📄 许可证

MIT