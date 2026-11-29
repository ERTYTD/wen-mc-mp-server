# WEN MC 1.18.2 联机后端

Node.js + `ws` 的 WebSocket 后端，两个固定服务器，每个上限 100 人。

## 本地运行

```bash
cd mc-mp-server
npm install
PORT=3000 node index.js
```

健康检查：`http://localhost:3000/health`

## 房间

| code   | 名称             | 人数上限 |
|--------|------------------|----------|
| WORLD1 | 生存服务器 · 一区 | 100      |
| WORLD2 | 创造服务器 · 二区 | 100      |

## 部署到公网（Render 免费档）

WebSocket 必须用**常驻容器**托管，不能用纯静态托管。本目录已带 `Dockerfile` 与 `render.yaml` 蓝图：后端读 `$PORT` 环境变量、绑定 `0.0.0.0`，并提供 `GET /health` 健康检查。Render 免费档**免信用卡**，支持入站 WebSocket。

### 第一步：把代码放到 GitHub / GitLab 仓库

1. 在 GitHub 新建一个空仓库，例如 `wen-mc-mp-server`（不要勾选 README / .gitignore）。
2. 本目录文件需要进仓库：`index.js`、`package.json`、`package-lock.json`、`Dockerfile`、`.dockerignore`、`render.yaml`、`README.md`（`node_modules`、`.git` 不要上传）。
   - 有 Git 环境时：

```bash
cd mc-mp-server
git init -b main
git add .
git commit -m "WEN MC multiplayer backend"
git remote add origin https://github.com/<你的账号>/wen-mc-mp-server.git
git push -u origin main
```

   - 没有 Git 环境时，直接在 GitHub 网页仓库点 **Add file → Upload files**，把上面 7 个文件传上去再 Commit。

### 第二步：在 Render 创建 Web 服务

1. 登录 [Render 控制台](https://dashboard.render.com) → **New + → Web Service**。
2. 部署来源选 **GitHub**（或 GitLab），首次需授权 Render 访问，选中刚推送的 `wen-mc-mp-server` 仓库。
3. 配置项：
   - **Runtime / Language**：Docker（仓库根目录的 `Dockerfile` 会被自动识别）
   - **Name**：`wen-mc-mp-server`（决定公网域名）
   - **Plan**：**Free**（512MB / 0.1 CPU，免信用卡）
   - **Health Check Path**：`/health`（仓库里的 `render.yaml` 已带，若手动创建请填）
   - 端口：后端监听平台注入的 `PORT` 环境变量，无需手动写死
4. 点 **Create Web Service**，等待构建部署完成（日志出现 `listening on port ...` 即成功）。

### 第三步：拿到联机地址

部署成功后会得到形如 `https://wen-mc-mp-server.onrender.com` 的公网地址，对应的 WebSocket 地址是：

```
wss://wen-mc-mp-server.onrender.com
```

浏览器先访问 `https://wen-mc-mp-server.onrender.com/health`，返回 `{"ok":true,...}` 即后端在线。

### Render 免费档注意事项

- **空闲休眠**：15 分钟没有任何 HTTP / WebSocket 流量会自动缩容，下一个连接进来冷启动约 1 分钟；有玩家持续在线时保持唤醒。
- **每月额度**：750 免费实例小时，用完后当月免费服务暂停，次月重置；出站带宽 100GB、构建 500 分钟。
- **状态易失**：免费实例文件系统临时化，重启 / 休眠 / 重新部署后，在线玩家和已修改方块会清空（当前后端本就是内存态）。
- **连接被断开时前端需自动重连**：实例替换、平台维护都会断开 WebSocket，客户端应有重连与退避逻辑。
- 预期长期百人稳定在线，建议后续升级付费小实例或换自有 VPS。

### 第四步：回填前端地址

把上面的 `wss://...` 填进网页前端 `Minecraft-1.18.2-主界面.html` 的 `WS_BASE`：

```js
const WS_BASE = (location.protocol === 'https:')
  ? 'wss://wen-mc-mp-server.onrender.com'   // ← 填你的公网后端地址
  : 'ws://localhost:3000';
```

## 部署到自己的 VPS 云服务器

1. 服务器安装 Node.js 18+（推荐 22），把本目录上传到例如 `/opt/wen-mp-server`。
2. 安装依赖并试跑：

```bash
cd /opt/wen-mp-server
npm install --production
PORT=3000 node index.js
```

3. 用 PM2 常驻运行：

```bash
npm i -g pm2
PORT=3000 pm2 start index.js --name wen-mp
pm2 save && pm2 startup
```

4. 安全组/防火墙放行端口；**注意**：前端网页是 https，浏览器只允许 `wss://`，不能直连 `ws://IP:3000`。需要在前面加一层反向代理并签发证书：
   - Caddy（自动证书）：把域名 `mc.example.com` 反代到 `localhost:3000`；
   - 或 Nginx + Let's Encrypt，代理 `Upgrade` / `Connection` 头以支持 WebSocket。
5. 反向代理生效后，联机地址就是 `wss://mc.example.com`，回填到前端 `WS_BASE`。

## 云端存档持久化

后端内置一个 KV 持久层，按优先级自动选择：

1. **文件持久化（推荐，无需注册外部数据库）**：存档写到数据目录下的 `saves.json`。在 Railway 给服务挂一个**持久卷（Volume）**并挂载到 `/data`，重新部署、重启后存档都不丢；本地开发可用环境变量 `DATA_DIR=./data` 指定目录。
2. **Turso 云数据库（可选）**：配置 `TURSO_URL` + `TURSO_TOKEN` 后优先走 SQLite 云库（海外服务，需能访问其控制台）。
3. **内存（兜底）**：上面都不可用时回退内存，重启即丢。

### 在 Railway 挂持久卷（文件存档生效的关键）

1. 进 Railway 项目 → 该服务 → **Volumes（卷）** → **Create Volume**；
2. 挂载路径填 `/data`（Free 档 0.5GB，足够存档用）；
3. 重新部署后端，启动日志出现 `持久层：文件存储（/data/saves.json）` 即生效。

> 不挂卷的话，`/data` 是容器临时目录，重新部署后存档仍会清空。

### 存档结构（KV，key → JSON）

- `single:<昵称>`：单人世界存档（玩家位置、朝向、时间、重生点、皮肤、改动方块、物品栏）。
- `room:WORLD1` / `room:WORLD2`：两个多人房间的已修改方块快照。

### 存档 REST 接口（前端调用，已带 CORS）

- `GET /api/save/:key` → `{ ok, data }`
- `PUT /api/save/:key`，body `{ data }` → `{ ok }`
- `GET /api/export` → 全量存档打包下载（附件 JSON，含所有 `single:*` 与 `room:*`）。
  - 可选环境变量 `EXPORT_KEY`：配置后导出需带 `?key=<EXPORT_KEY>`，否则 403；不配置则开放下载。

多人房间方块由后端在放置/破坏后防抖 5 秒自动落库，启动时自动恢复；单人世界由前端进入时拉取、退出/切后台/每 30 秒上传。

## 协议（JSON 文本帧）

客户端 → 服务端：

- `joinServer { code, name, skin, x, y, z, yaw, pitch }`
- `updatePlayer { x, y, z, yaw, pitch }`
- `breakBlock { x, y, z }`
- `placeBlock { x, y, z, blockType }`
- `chat { message }`

服务端 → 客户端：

- `joined { playerId, room, players[], blocks[[key, type]] }`
- `playerJoined { player }`
- `playerUpdate { id, x, y, z, yaw, pitch }`
- `playerLeft { id }`
- `blockBroken { x, y, z }`
- `blockPlaced { x, y, z, blockType }`
- `chat { name, message }`
- `roomInfo { code, players, max }`
- `joinError { reason }`
