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

## 部署到公网（Koyeb 免费档）

WebSocket 必须用**常驻容器**托管，不能用 serverless。本目录已带 `Dockerfile`，后端读 `$PORT` 环境变量，并提供 `GET /health` 健康检查。

### 第一步：把代码推到 GitHub

1. 在 GitHub 新建一个空仓库，例如 `wen-mc-mp-server`（不要勾选 README）。
2. 在本目录执行：

```bash
git remote add origin https://github.com/<你的账号>/wen-mc-mp-server.git
git push -u origin main
```

### 第二步：在 Koyeb 创建 Web 服务

1. 登录 [Koyeb 控制台](https://app.koyeb.com) → **Create Web Service**。
2. 部署方式选 **GitHub**，首次需授权 Koyeb 的 GitHub App，选中刚推送的 `wen-mc-mp-server` 仓库。
3. Builder 选择 **Dockerfile**（仓库根目录的 `Dockerfile` 会被自动识别）。
4. Instance 选免费档 **Free / nano**（256MB）。
5. 端口：后端监听平台注入的 `PORT` 环境变量，无需手动写死；打开 **Public HTTPS**。
6. 健康检查：协议 **HTTP**，路径填 `/health`。
7. 点 **Deploy**，等待构建部署完成。

### 第三步：拿到联机地址

部署成功后会得到形如 `https://<服务名>.koyeb.app` 的公网地址，对应的 WebSocket 地址是：

```
wss://<服务名>.koyeb.app
```

> 注意：Koyeb 免费档空闲一段时间可能缩容，首个连接会冷启动；有玩家持续在线时会保持唤醒。预期长期百人稳定在线，建议后续升级到付费小实例或换 VPS。

### 备选：用 Koyeb CLI 部署（需要 API Token）

1. 在 Koyeb 控制台 **Account → API → Create New Token** 生成一个访问令牌。
2. 安装 CLI 后用令牌登录，从本目录创建服务：

```bash
koyeb login --token <你的TOKEN>
koyeb apps create --name wen-mc-mp
# 按提示选择 Dockerfile 构建，端口走平台注入的 PORT，健康检查 /health
```

### 第四步：回填前端地址

把上面的 `wss://...` 填进网页前端 `Minecraft-1.18.2-主界面.html` 的 `WS_BASE`：

```js
const WS_BASE = (location.protocol === 'https:')
  ? 'wss://mc.example.com'   // ← 填你的公网后端地址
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
