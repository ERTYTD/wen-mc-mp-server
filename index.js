/**
 * WEN MC 1.18.2 多人联机后端（Node.js + ws）
 *
 * 两个固定服务器，每个上限 100 人：
 *   WORLD1  生存服务器 · 一区
 *   WORLD2  创造服务器 · 二区
 *
 * 职责：
 *  - 房间内玩家加入 / 离开、位置朝向、皮肤与名字中转
 *  - 方块破坏 / 放置状态在房间内同步
 *  - 聊天广播
 *  - 房间内已修改方块在会话期间保留，新加入玩家先收到当前方块快照
 *
 * 启动：node index.js   （端口默认 3000，可用环境变量 PORT 覆盖）
 * 部署：放到任意常驻 Node 环境（VPS / Koyeb / Sealos / Render 等），
 *       对外暴露 wss:// 地址后，把前端 HTML 里的 WS_BASE 改成该地址即可。
 */
'use strict';

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_PLAYERS = 100;

// 两个固定服务器（与前端 serverList 一一对应）
const ROOMS = {
  WORLD1: { code: 'WORLD1', name: '生存服务器 · 一区', max: MAX_PLAYERS, players: new Map(), blocks: new Map() },
  WORLD2: { code: 'WORLD2', name: '创造服务器 · 二区', max: MAX_PLAYERS, players: new Map(), blocks: new Map() }
};

let playerCounter = 0;

const httpServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: Object.fromEntries(Object.values(ROOMS).map(r => [r.code, { name: r.name, players: r.players.size, max: r.max }])) }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('WEN MC multiplayer backend');
});

const wss = new WebSocketServer({ server: httpServer });

// 心跳保活：每 30 秒 ping 一次，无响应的死连接直接 terminate（Render 等平台会在实例替换/维护时断开连接）
const heartbeat = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) { try { ws.terminate(); } catch (e) {} return; }
    ws.isAlive = false;
    if (ws.readyState === 1) { try { ws.ping(); } catch (e) {} }
  });
}, 30000);

function sanitizeName(raw) {
  let s = String(raw == null ? '' : raw).replace(/[<>\"&]/g, '').trim();
  if (!s) s = '玩家';
  return s.slice(0, 16);
}

function publicPlayer(p) {
  return { id: p.id, name: p.name, skin: p.skin, x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch };
}

function roomInfo(room) {
  return { code: room.code, name: room.name, players: room.players.size, max: room.max };
}

function broadcast(room, msg, exceptId) {
  const data = JSON.stringify(msg);
  room.players.forEach((p, id) => {
    if (id === exceptId) return;
    if (p.ws.readyState === 1) p.ws.send(data);
  });
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function leaveRoom(ws) {
  const room = ws._room;
  const id = ws._playerId;
  if (!room || !id) return;
  const p = room.players.get(id);
  if (p) {
    room.players.delete(id);
    broadcast(room, { type: 'playerLeft', id });
    broadcast(room, { type: 'roomInfo', ...roomInfo(room) });
    console.log(`[${room.code}] 离开 ${p.name}(${id}) 在线 ${room.players.size}/${room.max}`);
  }
  ws._room = null;
  ws._playerId = null;
}

wss.on('connection', (ws) => {
  ws._room = null;
  ws._playerId = null;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'joinServer': {
        const room = ROOMS[msg.code];
        if (!room) { send(ws, { type: 'joinError', reason: '服务器不存在' }); return; }
        if (room.players.size >= room.max) { send(ws, { type: 'joinError', reason: '服务器已满（' + room.max + ' 人）' }); return; }

        leaveRoom(ws); // 重复进入时先退出旧房间

        const id = 'p_' + (++playerCounter) + '_' + Math.random().toString(36).slice(2, 8);
        const player = {
          id,
          ws,
          name: sanitizeName(msg.name),
          skin: typeof msg.skin === 'string' ? msg.skin : 'steve',
          x: Number(msg.x) || 0, y: Number(msg.y) || 50, z: Number(msg.z) || 0,
          yaw: Number(msg.yaw) || 0, pitch: Number(msg.pitch) || 0
        };
        // 校验皮肤预设是否合法（前端 SKINS 的 key）
        if (!['steve', 'alex', 'classic'].includes(player.skin)) player.skin = 'steve';

        room.players.set(id, player);
        ws._room = room;
        ws._playerId = id;

        // 当前房间方块快照（[[key, type], ...]）
        const blocks = Array.from(room.blocks.entries());
        send(ws, {
          type: 'joined',
          playerId: id,
          room: roomInfo(room),
          players: Array.from(room.players.values()).map(publicPlayer),
          blocks
        });

        broadcast(room, { type: 'playerJoined', player: publicPlayer(player) }, id);
        broadcast(room, { type: 'roomInfo', ...roomInfo(room) });
        console.log(`[${room.code}] 加入 ${player.name}(${id}) 在线 ${room.players.size}/${room.max}`);
        break;
      }

      case 'updatePlayer': {
        const room = ws._room;
        const p = room && room.players.get(ws._playerId);
        if (!p) return;
        p.x = Number(msg.x) || p.x;
        p.y = Number(msg.y) || p.y;
        p.z = Number(msg.z) || p.z;
        p.yaw = Number(msg.yaw) || 0;
        p.pitch = Number(msg.pitch) || 0;
        broadcast(room, { type: 'playerUpdate', id: p.id, x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch }, p.id);
        break;
      }

      case 'breakBlock': {
        const room = ws._room;
        if (!room) return;
        const key = [Math.floor(msg.x), Math.floor(msg.y), Math.floor(msg.z)].join(',');
        room.blocks.set(key, 0); // 0 = AIR
        broadcast(room, { type: 'blockBroken', x: Math.floor(msg.x), y: Math.floor(msg.y), z: Math.floor(msg.z) });
        break;
      }

      case 'placeBlock': {
        const room = ws._room;
        if (!room) return;
        const x = Math.floor(msg.x), y = Math.floor(msg.y), z = Math.floor(msg.z);
        const blockType = Number(msg.blockType);
        if (!Number.isFinite(blockType)) return;
        room.blocks.set([x, y, z].join(','), blockType);
        broadcast(room, { type: 'blockPlaced', x, y, z, blockType });
        break;
      }

      case 'chat': {
        const room = ws._room;
        const p = room && room.players.get(ws._playerId);
        if (!p) return;
        const text = sanitizeName(msg.message).slice(0, 120);
        if (text) broadcast(room, { type: 'chat', name: p.name, message: text });
        break;
      }
    }
  });

  ws.on('close', () => leaveRoom(ws));
  ws.on('error', () => leaveRoom(ws));
});

// Render 等平台要求绑定 0.0.0.0（全部网卡），端口读 $PORT 环境变量
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`WEN MC multiplayer backend listening on port ${PORT}`);
  console.log('Rooms:', Object.values(ROOMS).map(r => `${r.code}(${r.name}) max=${r.max}`).join(', '));
});

// 优雅退出（响应平台 SIGTERM：先断开所有 WebSocket，再关服务）
function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  clearInterval(heartbeat);
  wss.clients.forEach(ws => { try { ws.close(1001, 'server restarting'); } catch (e) {} });
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
