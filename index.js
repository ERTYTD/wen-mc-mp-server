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
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_PLAYERS = 100;

// ===== 持久层（KV） =====
// 优先级：Turso 云库（可选） → 文件持久化（Railway 持久卷 / 本地目录） → 内存（重启即丢）
//   Turso: 环境变量 TURSO_URL + TURSO_TOKEN（不配则跳过）
//   文件：DATA_DIR 目录（默认 /data，本地开发可设 ./data），存档写在 saves.json
const DATA_DIR = process.env.DATA_DIR || '/data';
const SAVE_FILE = path.join(DATA_DIR, 'saves.json');

const Store = {
  backend: 'memory',
  mem: new Map(),
  fileData: {},
  timers: new Map(),
  flushTimer: null,

  async init() {
    // 1) 可选：Turso(SQLite) 云数据库，配置了就优先用
    const url = process.env.TURSO_URL;
    const token = process.env.TURSO_TOKEN;
    if (url && token) {
      this.base = url.replace(/\/+$/, '');
      this.token = token;
      try {
        await this.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)');
        this.backend = 'turso';
        console.log('持久层：Turso 云端数据库已连接');
        return;
      } catch (e) {
        console.error('Turso 连接失败，改用其它存储：', e && e.message);
      }
    }

    // 2) 文件持久化（挂了 Railway 持久卷到 /data 后，重启/重新部署不丢）
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      if (fs.existsSync(SAVE_FILE)) {
        this.fileData = JSON.parse(fs.readFileSync(SAVE_FILE, 'utf8')) || {};
      }
      this.backend = 'file';
      console.log('持久层：文件存储（' + SAVE_FILE + '）');
      return;
    } catch (e) {
      console.error('文件存储不可用，回退内存：', e && e.message);
    }

    // 3) 内存（临时）
    this.backend = 'memory';
    console.log('持久层：内存（重启后存档不保留）');
  },

  // 执行一条 SQL（仅 Turso 后端使用）
  async exec(sql, args = []) {
    if (this.backend !== 'turso') return;
    const res = await fetch(`${this.base}/v2/pipeline`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ statements: [{ sql, args }] })
    });
    if (!res.ok) throw new Error('Turso HTTP ' + res.status);
    return res.json();
  },

  async get(key) {
    if (this.backend === 'memory') return this.mem.has(key) ? this.mem.get(key) : null;
    if (this.backend === 'file') {
      return Object.prototype.hasOwnProperty.call(this.fileData, key) ? this.fileData[key] : null;
    }
    const out = await this.exec('SELECT value FROM kv WHERE key = ?', [key]);
    const row = out && out.results && out.results[0] && out.results[0].rows && out.results[0].rows[0];
    return row ? row[0] : null;
  },

  async put(key, value) {
    if (this.backend === 'memory') { this.mem.set(key, value); return; }
    if (this.backend === 'file') { this.fileData[key] = value; this.scheduleFlush(); return; }
    await this.exec(
      'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      [key, value, Date.now()]
    );
  },

  // 全量导出：返回 { key: value(原始字符串) }，用于备份下载
  async dump() {
    if (this.backend === 'memory') return Object.fromEntries(this.mem);
    if (this.backend === 'file') return { ...this.fileData };
    const out = await this.exec('SELECT key, value FROM kv');
    const rows = (out && out.results && out.results[0] && out.results[0].rows) || [];
    const obj = {};
    rows.forEach(r => { obj[r[0]] = r[1]; });
    return obj;
  },

  // 文件后端：防抖 2 秒批量写盘
  scheduleFlush() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      try { fs.writeFileSync(SAVE_FILE, JSON.stringify(this.fileData)); }
      catch (e) { console.error('存档写盘失败', e && e.message); }
    }, 2000);
  },

  // 退出前把文件后端未落盘的数据写一次
  flushNow() {
    if (this.backend === 'file') {
      try { fs.writeFileSync(SAVE_FILE, JSON.stringify(this.fileData)); } catch (e) {}
    }
  },

  // 防抖落库：房间方块变更后延迟批量保存
  scheduleSave(key, serialize) {
    if (this.timers.has(key)) clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(async () => {
      try { await this.put(key, JSON.stringify(serialize())); } catch (e) { console.error('存档失败', key, e && e.message); }
    }, 5000));
  }
};

// 两个固定服务器（与前端 serverList 一一对应）
const ROOMS = {
  WORLD1: { code: 'WORLD1', name: '生存服务器 · 一区', max: MAX_PLAYERS, players: new Map(), blocks: new Map() },
  WORLD2: { code: 'WORLD2', name: '创造服务器 · 二区', max: MAX_PLAYERS, players: new Map(), blocks: new Map() }
};

let playerCounter = 0;

const ALLOWED_SAVE_PREFIX = /^(single|room):[A-Za-z0-9_\-一-龥]{1,32}$/;

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}


// ===== 账号系统 =====
const ADMIN_KEY = process.env.ADMIN_KEY || 'TNT123098';
const ACC_PEPPER = process.env.ACC_PEPPER || 'wen-mc-2026';
const ACC_INDEX = 'acc:index';

function accKeyOf(email) { return 'acc:' + String(email || '').trim().toLowerCase(); }
function hashPassword(pw) {
  return crypto.createHash('sha256').update(ACC_PEPPER + '|' + String(pw)).digest('hex');
}
function newApiKey() { return 'wen_' + crypto.randomBytes(24).toString('hex'); }
function publicAcc(a) {
  if (!a) return null;
  return {
    email: a.email, username: a.username, uuid: a.uuid, created: a.created,
    api: a.api, banned: !!a.banned, bannedAt: a.bannedAt || 0, bannedReason: a.bannedReason || '',
    lastLogin: a.lastLogin || 0, logins: a.logins || 0, lastIp: a.lastIp || ''
  };
}
async function readAccount(email) {
  const raw = await Store.get(accKeyOf(email));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function writeAccount(acc) {
  await Store.put(accKeyOf(acc.email), JSON.stringify(acc));
}
async function readIndex() {
  const raw = await Store.get(ACC_INDEX);
  if (!raw) return [];
  try { const a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
async function appendIndex(email) {
  const list = await readIndex();
  const e = String(email).toLowerCase();
  if (!list.includes(e)) { list.push(e); await Store.put(ACC_INDEX, JSON.stringify(list)); }
}
function onlineByUuid(uuid) {
  let online = false;
  Object.values(ROOMS).forEach(room => {
    room.players.forEach(p => { if (p.uuid && p.uuid === uuid) online = true; });
  });
  return online;
}
function kickByUuid(uuid, reason) {
  let kicked = 0;
  Object.values(ROOMS).forEach(room => {
    room.players.forEach(p => {
      if (p.uuid && p.uuid === uuid) {
        kicked++;
        send(p.ws, { type: 'banned', reason: reason || '账号已被封禁' });
        try { p.ws.close(4001, 'banned'); } catch (e) {}
      }
    });
  });
  return kicked;
}
function readBody(req, limit) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > (limit || 1e5)) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (e) { resolve({}); } });
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const httpServer = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, store: Store.backend, rooms: Object.fromEntries(Object.values(ROOMS).map(r => [r.code, { name: r.name, players: r.players.size, max: r.max }])) }));
    return;
  }

  // ---- 全量存档导出（备份下载）：GET /api/export[?key=EXPORT_KEY] ----
  if (req.url.match(/^\/api\/export\/?$/)) {
    if (req.method !== 'GET') { res.writeHead(405, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'method not allowed' })); }
    try {
      const exportKey = process.env.EXPORT_KEY;
      if (exportKey) {
        const q = new URL(req.url, 'http://localhost').searchParams.get('key');
        if (q !== exportKey) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'forbidden' })); }
      }
      const saves = await Store.dump();
      const payload = { exportedAt: Date.now(), count: Object.keys(saves).length, saves };
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="mc-saves-${stamp}.json"`
      });
      return res.end(JSON.stringify(payload, null, 2));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e && e.message }));
    }
  }

  // ---- 存档 REST：GET /api/save/:key ；PUT /api/save/:key ----
  const saveMatch = req.url.match(/^\/api\/save\/([A-Za-z0-9_\-一-龥:%]+)$/);
  if (saveMatch) {
    let key;
    try { key = decodeURIComponent(saveMatch[1]); }
    catch { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'invalid key' })); }
    if (!ALLOWED_SAVE_PREFIX.test(key)) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'invalid key' })); }

    if (req.method === 'GET') {
      try {
        const raw = await Store.get(key);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, data: raw ? JSON.parse(raw) : null }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: e && e.message }));
      }
    }

    if (req.method === 'PUT') {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 4e6) req.destroy(); });
      req.on('end', async () => {
        try {
          const parsed = JSON.parse(body || '{}');
          await Store.put(key, JSON.stringify(parsed.data ?? null));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e && e.message }));
        }
      });
      return;
    }
  }


  // ---- 账号系统 REST ----
  const accUrl = new URL(req.url, 'http://localhost');
  const accPath = accUrl.pathname.replace(/\/+$/, '');

  // 注册：POST /api/acc/register { email, password, username }
  if (accPath === '/api/acc/register' && req.method === 'POST') {
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const username = String(body.username || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { ok: false, error: '邮箱格式不正确' });
    if (password.length < 6) return json(res, 400, { ok: false, error: '密码至少 6 位' });
    if (username.length < 2 || username.length > 16) return json(res, 400, { ok: false, error: '用户名需要 2-16 个字符' });
    if (await readAccount(email)) return json(res, 409, { ok: false, error: '该邮箱已注册' });
    const acc = {
      email, username,
      password: hashPassword(password),
      uuid: crypto.randomUUID(),
      api: newApiKey(),
      created: Date.now(),
      banned: false, bannedAt: 0, bannedReason: '',
      lastLogin: Date.now(), logins: 1,
      lastIp: (req.socket && req.socket.remoteAddress) || ''
    };
    await writeAccount(acc);
    await appendIndex(email);
    console.log('[账号] 注册 ' + username + ' <' + email + '>');
    return json(res, 200, { ok: true, account: publicAcc(acc) });
  }

  // 登录：POST /api/acc/login { email, password }
  if (accPath === '/api/acc/login' && req.method === 'POST') {
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const acc = await readAccount(email);
    if (!acc) return json(res, 404, { ok: false, error: '该邮箱还没有注册' });
    if (acc.password !== hashPassword(String(body.password || ''))) return json(res, 401, { ok: false, error: '密码不正确' });
    acc.lastLogin = Date.now();
    acc.logins = (acc.logins || 0) + 1;
    acc.lastIp = (req.socket && req.socket.remoteAddress) || '';
    await writeAccount(acc);
    return json(res, 200, { ok: true, account: publicAcc(acc), banned: !!acc.banned });
  }

  // 查询单个账号：GET /api/acc/get?email=  （前端用来检查是否被封）
  if (accPath === '/api/acc/get' && req.method === 'GET') {
    const email = String(accUrl.searchParams.get('email') || '').trim().toLowerCase();
    const acc = await readAccount(email);
    if (!acc) return json(res, 404, { ok: false, error: '账号不存在' });
    const out = publicAcc(acc);
    out.online = onlineByUuid(acc.uuid);
    return json(res, 200, { ok: true, account: out });
  }

  // 全部账号：GET /api/acc/list?key=ADMIN_KEY
  if (accPath === '/api/acc/list' && req.method === 'GET') {
    if (accUrl.searchParams.get('key') !== ADMIN_KEY) return json(res, 403, { ok: false, error: '管理密钥错误' });
    const list = await readIndex();
    const accounts = [];
    for (const email of list) {
      const acc = await readAccount(email);
      if (!acc) continue;
      const out = publicAcc(acc);
      out.online = onlineByUuid(acc.uuid);
      accounts.push(out);
    }
    accounts.sort((a, b) => (b.created || 0) - (a.created || 0));
    return json(res, 200, { ok: true, accounts, store: Store.backend, total: accounts.length });
  }

  // 封禁 / 解封：POST /api/acc/ban { key, email, banned, reason }
  if (accPath === '/api/acc/ban' && req.method === 'POST') {
    const body = await readBody(req);
    if (String(body.key || '') !== ADMIN_KEY) return json(res, 403, { ok: false, error: '管理密钥错误' });
    const acc = await readAccount(String(body.email || ''));
    if (!acc) return json(res, 404, { ok: false, error: '账号不存在' });
    acc.banned = !!body.banned;
    acc.bannedAt = acc.banned ? Date.now() : 0;
    acc.bannedReason = acc.banned ? String(body.reason || '违反服务器规则').slice(0, 80) : '';
    await writeAccount(acc);
    let kicked = 0;
    if (acc.banned) {
      kicked = kickByUuid(acc.uuid, acc.bannedReason);
      console.log('[账号] 封禁 ' + acc.username + '，踢出在线 ' + kicked + ' 个连接');
    } else {
      console.log('[账号] 解封 ' + acc.username);
    }
    return json(res, 200, { ok: true, account: publicAcc(acc), kicked });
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

// 聊天内容清洗：仅剥离可注入 HTML 的特殊字符，保留中文、字母、数字、
// 标点以及基岩版内置符号（私有区 PUA）等所有可见字符，不做敏感词拦截。
function sanitizeChat(raw) {
  let s = String(raw == null ? '' : raw).replace(/[<>\"&]/g, '');
  return s.slice(0, 256);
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

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'joinServer': {
        const room = ROOMS[msg.code];
        if (!room) { send(ws, { type: 'joinError', reason: '服务器不存在' }); return; }
        if (room.players.size >= room.max) { send(ws, { type: 'joinError', reason: '服务器已满（' + room.max + ' 人）' }); return; }

        // 封禁校验：带账号进来的一律先查库
        if (msg.email) {
          const acc = await readAccount(msg.email);
          if (acc && acc.banned) {
            send(ws, { type: 'banned', reason: acc.bannedReason || '账号已被封禁' });
            try { ws.close(4001, 'banned'); } catch (e) {}
            return;
          }
        }

        leaveRoom(ws); // 重复进入时先退出旧房间

        const id = 'p_' + (++playerCounter) + '_' + Math.random().toString(36).slice(2, 8);
        const player = {
          id,
          ws,
          name: sanitizeName(msg.name),
          skin: typeof msg.skin === 'string' ? msg.skin : 'steve',
          x: Number(msg.x) || 0, y: Number(msg.y) || 50, z: Number(msg.z) || 0,
          yaw: Number(msg.yaw) || 0, pitch: Number(msg.pitch) || 0,
          uuid: typeof msg.uuid === 'string' ? msg.uuid : '',
          email: msg.email ? String(msg.email).toLowerCase() : ''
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
        Store.scheduleSave('room:' + room.code, () => Array.from(room.blocks.entries()));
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
        Store.scheduleSave('room:' + room.code, () => Array.from(room.blocks.entries()));
        broadcast(room, { type: 'blockPlaced', x, y, z, blockType });
        break;
      }

      case 'emote': {
        const room = ws._room;
        const p = room && room.players.get(ws._playerId);
        if (!p) return;
        const slot = Number(msg.slot);
        if (!Number.isInteger(slot) || slot < 0 || slot > 3) return;
        broadcast(room, { type: 'emote', id: p.id, name: p.name, slot }, p.id);
        break;
      }

      case 'chat': {
        const room = ws._room;
        const p = room && room.players.get(ws._playerId);
        if (!p) return;
        const text = sanitizeChat(msg.message);
        if (text) broadcast(room, { type: 'chat', name: p.name, message: text });
        break;
      }
    }
  });

  ws.on('close', () => leaveRoom(ws));
  ws.on('error', () => leaveRoom(ws));
});

// 启动：先初始化持久层并恢复两个房间的已修改方块，再监听端口
async function boot() {
  await Store.init();
  for (const room of Object.values(ROOMS)) {
    try {
      const raw = await Store.get('room:' + room.code);
      if (raw) {
        const entries = JSON.parse(raw);
        if (Array.isArray(entries)) entries.forEach(([k, v]) => room.blocks.set(k, v));
        console.log(`[${room.code}] 恢复存档方块 ${room.blocks.size} 个`);
      }
    } catch (e) { console.error(`[${room.code}] 存档加载失败`, e && e.message); }
  }
  // Render 等平台要求绑定 0.0.0.0（全部网卡），端口读 $PORT 环境变量
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`WEN MC multiplayer backend listening on port ${PORT}`);
    console.log('Rooms:', Object.values(ROOMS).map(r => `${r.code}(${r.name}) max=${r.max}`).join(', '));
  });
}
boot();

// 优雅退出（响应平台 SIGTERM：先断开所有 WebSocket，再关服务）
function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  Store.flushNow();
  clearInterval(heartbeat);
  wss.clients.forEach(ws => { try { ws.close(1001, 'server restarting'); } catch (e) {} });
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
