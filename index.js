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

// ===== 全员错误屏（管理台一键让所有玩家屏幕变成报错画面） =====
const NOTICE_FILE = path.join(DATA_DIR, 'notice.json');
let noticeCfg = {
  on: false,
  screen: 'fatal-x',
  title: '无法连接到服务器',
  sub: '请重新登录 Microsoft 账号或 Xbox 账号',
  code: '0x80004005'
};
function loadNotice() {
  try {
    const d = JSON.parse(fs.readFileSync(NOTICE_FILE, 'utf8'));
    if (d && typeof d === 'object') noticeCfg = Object.assign({}, noticeCfg, d);
  } catch (e) {}
}
function saveNotice() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(NOTICE_FILE, JSON.stringify(noticeCfg)); } catch (e) {}
}
loadNotice();

const Store = {
  backend: 'memory',
  mem: new Map(),
  fileData: {},
  timers: new Map(),
  flushTimer: null,

  async init() {
    // 0) 可选：Upstash Redis（REST over HTTPS，免费额度够用，配置最简单）
    //    环境变量：UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
    const upUrl = (process.env.UPSTASH_REDIS_REST_URL || process.env.UPSTASH_URL || '').replace(/\/+$/, '');
    const upTok = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.UPSTASH_TOKEN || '';
    if (upUrl && upTok) {
      this.upUrl = upUrl;
      this.upTok = upTok;
      try {
        await this.upCmd(['PING']);
        // 顺手校验写权限
        await this.upCmd(['SET', 'wen:selftest', String(Date.now())]);
        this.backend = 'upstash';
        console.log('持久层：Upstash Redis 已连接');
        return;
      } catch (e) {
        console.error('Upstash 连接失败，改用其它存储：', e && e.message);
      }
    }

    // 0.5) 可选：GitHub 私有仓库当存档盘（免费平台没有持久磁盘时用这个，重启不丢档）
    //      环境变量：GITHUB_SAVES_REPO=用户名/仓库  GITHUB_SAVES_TOKEN=令牌
    const ghRepo = process.env.GITHUB_SAVES_REPO || '';
    const ghToken = process.env.GITHUB_SAVES_TOKEN || '';
    if (ghRepo && ghToken) {
      this.ghRepo = ghRepo;
      this.ghToken = ghToken;
      this.ghPath = process.env.GITHUB_SAVES_PATH || 'saves.json';
      this.ghBranch = process.env.GITHUB_SAVES_BRANCH || 'main';
      try {
        const text = await this.ghLoad();
        if (text) this.fileData = JSON.parse(text) || {};
        this.backend = 'github';
        console.log('持久层：GitHub 仓库存档（' + ghRepo + '/' + this.ghPath + '，' + Object.keys(this.fileData).length + ' 条已载入）');
        return;
      } catch (e) {
        console.error('GitHub 存档读取失败，改用其它存储：', e && e.message);
      }
    }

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

  // GitHub 存档：读
  async ghLoad() {
    const r = await fetch(`https://api.github.com/repos/${this.ghRepo}/contents/${this.ghPath}?ref=${this.ghBranch}`, {
      headers: { 'Authorization': `Bearer ${this.ghToken}`, 'User-Agent': 'wen-mc-server', 'Accept': 'application/vnd.github+json' }
    });
    if (r.status === 404) { this.ghSha = null; return null; }
    if (!r.ok) throw new Error('github ' + r.status);
    const j = await r.json();
    this.ghSha = j.sha || null;
    return Buffer.from(j.content || '', 'base64').toString('utf8');
  },

  // GitHub 存档：写（内容超过 900KB 就跳过，避免 API 拒收）
  async ghSave(text) {
    if (text.length > 900 * 1024) { console.error('存档过大，跳过本次 GitHub 备份（' + text.length + ' 字节）'); return; }
    const body = {
      message: 'saves: ' + new Date().toISOString(),
      content: Buffer.from(text, 'utf8').toString('base64'),
      branch: this.ghBranch
    };
    if (this.ghSha) body.sha = this.ghSha;
    const r = await fetch(`https://api.github.com/repos/${this.ghRepo}/contents/${this.ghPath}`, {
      method: 'PUT',
      headers: { 'Authorization': `Bearer ${this.ghToken}`, 'User-Agent': 'wen-mc-server', 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!r.ok) throw new Error('github put ' + r.status + ' ' + (await r.text()).slice(0, 120));
    const j = await r.json();
    this.ghSha = (j.content && j.content.sha) || this.ghSha;
  },

  // 执行一条 Redis 命令（仅 Upstash 后端使用，REST 协议）
  async upCmd(cmd) {
    const r = await fetch(this.upUrl, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${this.upTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmd)
    });
    const j = await r.json();
    if (j && j.error) throw new Error('upstash: ' + j.error);
    return j ? j.result : null;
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
    if (this.backend === 'upstash') {
      const v = await this.upCmd(['GET', key]);
      return v === null || v === undefined ? null : v;
    }
    if (this.backend === 'file' || this.backend === 'github') {
      return Object.prototype.hasOwnProperty.call(this.fileData, key) ? this.fileData[key] : null;
    }
    const out = await this.exec('SELECT value FROM kv WHERE key = ?', [key]);
    const row = out && out.results && out.results[0] && out.results[0].rows && out.results[0].rows[0];
    return row ? row[0] : null;
  },

  async put(key, value) {
    if (this.backend === 'memory') { this.mem.set(key, value); return; }
    if (this.backend === 'upstash') { await this.upCmd(['SET', key, value]); return; }
    if (this.backend === 'file') { this.fileData[key] = value; this.scheduleFlush(); return; }
    if (this.backend === 'github') { this.fileData[key] = value; this.scheduleFlush(); return; }
    await this.exec(
      'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      [key, value, Date.now()]
    );
  },

  async del(key) {
    if (this.backend === 'memory') { this.mem.delete(key); return; }
    if (this.backend === 'upstash') { await this.upCmd(['DEL', key]); return; }
    if (this.backend === 'file') { delete this.fileData[key]; this.scheduleFlush(); return; }
    if (this.backend === 'github') { delete this.fileData[key]; this.scheduleFlush(); return; }
    await this.exec('DELETE FROM kv WHERE key = ?', [key]);
  },

  // 全量导出：返回 { key: value(原始字符串) }，用于备份下载
  async dump() {
    if (this.backend === 'memory') return Object.fromEntries(this.mem);
    if (this.backend === 'upstash') {
      const obj = {};
      let cursor = '0';
      do {
        const res = await this.upCmd(['SCAN', cursor, 'MATCH', '*', 'COUNT', '500']);
        cursor = String(res[0]);
        const keys = res[1] || [];
        for (let i = 0; i < keys.length; i += 100) {
          const part = keys.slice(i, i + 100);
          const vals = await this.upCmd(['MGET', ...part]);
          part.forEach((k, idx) => { obj[k] = (vals && vals[idx] !== null) ? vals[idx] : null; });
        }
      } while (cursor !== '0');
      return obj;
    }
    if (this.backend === 'file') return { ...this.fileData };
    if (this.backend === 'github') return { ...this.fileData };
    const out = await this.exec('SELECT key, value FROM kv');
    const rows = (out && out.results && out.results[0] && out.results[0].rows) || [];
    const obj = {};
    rows.forEach(r => { obj[r[0]] = r[1]; });
    return obj;
  },

  // 文件后端：防抖 2 秒批量写盘
  scheduleFlush() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    const delay = this.backend === 'github' ? 20000 : 2000;
    this.flushTimer = setTimeout(() => { this.flushNow(); }, delay);
  },

  // 立即落盘（file 写本地文件 / github 推到仓库）
  flushNow() {
    if (this.backend === 'file') {
      try { fs.writeFileSync(SAVE_FILE, JSON.stringify(this.fileData)); } catch (e) {}
      return;
    }
    if (this.backend === 'github') {
      this.ghSave(JSON.stringify(this.fileData)).catch(e => console.error('GitHub 存档推送失败：', e && e.message));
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
  WORLD1: { code: 'WORLD1', name: '生存服务器 · 一区', max: MAX_PLAYERS, players: new Map(), blocks: new Map(), config: { mode: 'survival', difficulty: 'normal', desc: '' } },
  WORLD2: { code: 'WORLD2', name: '创造服务器 · 二区', max: MAX_PLAYERS, players: new Map(), blocks: new Map(), config: { mode: 'creative', difficulty: 'normal', desc: '' } }
};

// 自建开服器（WEN 开服器）会以编号当房间码：开关打开时，未知房间码自动建房
const AUTO_ROOM = process.env.AUTO_ROOM === '1';
function autoRoom(code) {
  if (!AUTO_ROOM || !code) return null;
  const room = {
    code, name: '自建服务器 ' + code, max: MAX_PLAYERS, players: new Map(), blocks: new Map(),
    config: { mode: 'survival', difficulty: 'normal', desc: '', selfHosted: true }
  };
  ROOMS[code] = room;
  console.log('[自建服] 新房间 ' + code);
  return room;
}

let playerCounter = 0;

const ALLOWED_SAVE_PREFIX = /^(single|room):[A-Za-z0-9_\-一-龥]{1,32}$/;

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Server-Token');
}


// ===== 存储分区（Partition） =====
//  sp/  单人游戏分区：按登录账号 UUID 存取，读写都要账号 api key 校验
//  mp/  多人游戏分区：每个服务器一个凭证，文件名里带同一凭证的存档才允许该服务器读取
const PART_SP = 'sp/';
const PART_MP = 'mp/';

// 两个固定服务器的凭证（可用环境变量覆盖；凭证同时写进多人分区文件名）
const SRV_TOKENS = {
  WORLD1: process.env.SRV_TOKEN_WORLD1 || 'WEN-W1-9d2f4c7a1b6e',
  WORLD2: process.env.SRV_TOKEN_WORLD2 || 'WEN-W2-4b8e6d50a3c7'
};
const MP_INDEX = 'mp:index';   // 多人分区文件名索引（KV 里没有遍历能力，单独存一份列表）

// ===== 玩家购买的服务器（独立于两个默认服务器） =====
// 每个服务器有自己的 code / 凭证 / 有效期 / 配置，存档写进多人分区 mp/<凭证>_world.json
const SERVER_PLANS = {
  beginner: { id: 'beginner', name: '初级服务器', price: 20,  days: 30,   max: 30 },
  medium:   { id: 'medium',   name: '中级服务器', price: 50,  days: 365,  max: 60 },
  super:    { id: 'super',    name: '超级服务器', price: 100, days: 3650, max: 100 }
};
const SRV_INDEX = 'srv:index';
const DYN_SERVERS = new Map();   // code -> 服务器配置记录
const DYN_ROOMS = new Map();     // code -> 运行中的房间

function newSrvCode() { return 'S' + crypto.randomBytes(4).toString('hex').toUpperCase(); }
function newSrvToken(code) { return 'WEN-' + code + '-' + crypto.randomBytes(5).toString('hex'); }
function publicSrv(rec, withToken) {
  const out = {
    code: rec.code, name: rec.name, owner: rec.owner, ownerName: rec.ownerName || '',
    plan: rec.plan, planName: (SERVER_PLANS[rec.plan] || {}).name || rec.plan,
    max: rec.max, mode: rec.mode || 'survival', difficulty: rec.difficulty || 'normal',
    desc: rec.desc || '', avatar: rec.avatar || '', created: rec.created, expires: rec.expires,
    players: DYN_ROOMS.has(rec.code) ? DYN_ROOMS.get(rec.code).players.size : 0,
    expired: Date.now() > (rec.expires || 0)
  };
  if (withToken) out.token = rec.token;
  return out;
}
async function readSrvIndex() {
  const raw = await Store.get(SRV_INDEX);
  if (!raw) return [];
  try { const a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
async function writeSrvRecord(rec) {
  await Store.put('srv:' + rec.code, JSON.stringify(rec));
  const list = await readSrvIndex();
  if (!list.includes(rec.code)) { list.push(rec.code); await Store.put(SRV_INDEX, JSON.stringify(list)); }
}
async function readSrvRecord(code) {
  const raw = await Store.get('srv:' + code);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
function buildDynRoom(rec) {
  const room = {
    code: rec.code, name: rec.name, max: rec.max, players: new Map(), blocks: new Map(),
    token: rec.token, dyn: true,
    config: { mode: rec.mode || 'survival', difficulty: rec.difficulty || 'normal', desc: rec.desc || '', expires: rec.expires }
  };
  DYN_ROOMS.set(rec.code, room);
  return room;
}
function allRooms() { return Object.values(ROOMS).concat(Array.from(DYN_ROOMS.values())); }

function mpFileName(token, tail) {
  return String(token) + '_' + String(tail || 'world.json').replace(/^_+/, '');
}

async function mpReadIndex() {
  const raw = await Store.get(MP_INDEX);
  if (!raw) return [];
  try { const a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
async function mpAddIndex(name) {
  const list = await mpReadIndex();
  if (!list.includes(name)) { list.push(name); await Store.put(MP_INDEX, JSON.stringify(list)); }
}
async function mpListNames() {
  const list = await mpReadIndex();
  return list.filter(n => typeof n === 'string' && n);
}
function srvList() {
  const out = [];
  Object.values(ROOMS).forEach(r => out.push({ code: r.code, name: r.name, token: r.token || '', partition: PART_MP }));
  Object.keys(SRV_TOKENS).forEach(code => {
    if (!ROOMS[code]) out.push({ code, name: code, token: SRV_TOKENS[code], partition: PART_MP });
  });
  DYN_SERVERS.forEach(rec => out.push({
    code: rec.code, name: rec.name, token: rec.token, partition: PART_MP,
    owner: rec.owner, expires: rec.expires, plan: rec.plan
  }));
  return out;
}
function srvTokenValid(token) {
  if (!token) return false;
  if (Object.values(SRV_TOKENS).some(t => t === token)) return true;
  for (const rec of DYN_SERVERS.values()) { if (rec.token === token) return true; }
  return false;
}

// ===== 账号系统 =====
const ADMIN_KEY = process.env.ADMIN_KEY || 'TNT123098';
const ACC_PEPPER = process.env.ACC_PEPPER || 'wen-mc-2026';
const ACC_INDEX = 'acc:index';

// ===== 注册邮箱验证码（零依赖 SMTP 客户端，465 隐式 TLS）=====
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '465', 10);
const SMTP_SECURE = String(process.env.SMTP_SECURE || (SMTP_PORT === 465 ? '1' : '0')) === '1';
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const MAIL_FROM = process.env.MAIL_FROM || SMTP_USER;
const MAIL_NAME = process.env.MAIL_NAME || 'Minecraft JS';
const CODE_TTL_MS = 10 * 60 * 1000;   // 验证码有效期 10 分钟
const CODE_RESEND_MS = 60 * 1000;     // 同一邮箱 60 秒内不可重发
const CODE_ECHO = String(process.env.ACC_CODE_ECHO || '1') === '1';
// Railway 等平台会封锁 SMTP 出站端口，所以优先用 HTTPS 发信通道
// 支持多家（任填一个 key 即可）：brevo / mailjet / smtp2go / elastic / resend
const MAIL_PROVIDER = String(process.env.MAIL_PROVIDER || '').toLowerCase();
const BREVO_API_KEY = process.env.BREVO_API_KEY || '';
const MAILJET_API_KEY = process.env.MAILJET_API_KEY || '';          // 形如 publicKey:privateKey
const SMTP2GO_API_KEY = process.env.SMTP2GO_API_KEY || '';
const ELASTIC_API_KEY = process.env.ELASTICEMAIL_API_KEY || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
// Cloudflare Worker 中转：Worker 用你自己的 QQ 邮箱 SMTP 真正发出（SPF/DKIM 正常，不进垃圾箱）
const MAIL_RELAY_URL = process.env.MAIL_RELAY_URL || '';
const MAIL_RELAY_SECRET = process.env.MAIL_RELAY_SECRET || '';
const BREVO_SENDER = process.env.BREVO_SENDER || MAIL_FROM || SMTP_USER;
const BREVO_SENDER_NAME = process.env.BREVO_SENDER_NAME || MAIL_NAME;

function mailProvider() {
  if (MAIL_PROVIDER) return MAIL_PROVIDER;
  if (MAIL_RELAY_URL) return 'relay';
  if (BREVO_API_KEY) return 'brevo';
  if (MAILJET_API_KEY) return 'mailjet';
  if (SMTP2GO_API_KEY) return 'smtp2go';
  if (ELASTIC_API_KEY) return 'elastic';
  if (RESEND_API_KEY) return 'resend';
  if (SMTP_HOST && SMTP_USER && SMTP_PASS) return 'smtp';
  return '';
}
function mailConfigured() { return !!mailProvider(); }
function codeKeyOf(email) { return 'acc:code:' + String(email || '').trim().toLowerCase(); }
async function readCodeRec(email) {
  const raw = await Store.get(codeKeyOf(email));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

// 简易 IP 限流：10 分钟内最多 10 次发码
const _codeHits = new Map();
function ipAllowCode(ip) {
  const now = Date.now();
  const rec = _codeHits.get(ip) || { n: 0, t: now };
  if (now - rec.t > 10 * 60 * 1000) { rec.n = 0; rec.t = now; }
  rec.n++;
  _codeHits.set(ip, rec);
  if (_codeHits.size > 5000) {
    for (const [k, v] of _codeHits) if (now - v.t > 10 * 60 * 1000) _codeHits.delete(k);
  }
  return rec.n <= 10;
}

function smtpReader(sock) {
  let buf = '';
  let pending = null;
  sock.on('data', d => { buf += d.toString('binary'); pump(); });
  function pump() {
    if (!pending) return;
    const m = /^(\d{3}) [^\r\n]*\r\n/m.exec(buf);
    if (!m) return;
    const end = m.index + m[0].length;
    const resp = buf.slice(0, end);
    buf = buf.slice(end);
    const p = pending;
    pending = null;
    p(resp);
  }
  return {
    read() { return new Promise(res => { pending = res; pump(); }); },
    write(line) { sock.write(line + '\r\n', 'binary'); },
    raw(data) { sock.write(data, 'binary'); }
  };
}

function b64lines(str) {
  const b = Buffer.from(str, 'utf8').toString('base64');
  return b.replace(/(.{76})/g, '$1\r\n');
}

function buildMailMessage(to, subject, text) {
  const fromName = '=?UTF-8?B?' + Buffer.from(MAIL_NAME, 'utf8').toString('base64') + '?=';
  const subj = '=?UTF-8?B?' + Buffer.from(subject, 'utf8').toString('base64') + '?=';
  return [
    'Date: ' + new Date().toUTCString(),
    'From: ' + fromName + ' <' + MAIL_FROM + '>',
    'To: <' + to + '>',
    'Subject: ' + subj,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64lines(text)
  ].join('\r\n');
}

async function connectSmtp(port, secure) {
  const netmod = require('net');
  const tlsmod = require('tls');
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接 SMTP 服务器超时（端口 ' + port + '）')), 12000);
    const opts = { host: SMTP_HOST, port: port };
    const s = secure
      ? tlsmod.connect(Object.assign({ servername: SMTP_HOST }, opts), onOk)
      : netmod.connect(opts, onOk);
    function onOk() { clearTimeout(timer); resolve(s); }
    s.once('error', e => { clearTimeout(timer); reject(e); });
  });
}

async function sendMailOnce(to, subject, text, port, secure) {
  const tlsmod = require('tls');
  let sock = await connectSmtp(port, secure);
  try {
    sock.setTimeout(25000);
    let r = smtpReader(sock);
    const expect = async (first) => {
      const resp = await r.read();
      if (String(resp || '')[0] !== first) throw new Error('SMTP 返回：' + String(resp || '').trim().split('\r\n').pop());
      return resp;
    };
    await expect('2');
    r.write('EHLO wen-mc-server');
    await expect('2');
    if (!secure) {
      r.write('STARTTLS');
      await expect('2');
      const plain = sock;
      sock = await new Promise((resolve, reject) => {
        const sec = tlsmod.connect({ socket: plain, servername: SMTP_HOST }, () => resolve(sec));
        sec.once('error', reject);
      });
      sock.setTimeout(25000);
      r = smtpReader(sock);
      r.write('EHLO wen-mc-server');
      await expect('2');
    }
    r.write('AUTH LOGIN');
    await expect('3');
    r.write(Buffer.from(SMTP_USER, 'utf8').toString('base64'));
    await expect('3');
    r.write(Buffer.from(SMTP_PASS, 'utf8').toString('base64'));
    await expect('2');
    r.write('MAIL FROM:<' + MAIL_FROM + '>');
    await expect('2');
    r.write('RCPT TO:<' + to + '>');
    await expect('2');
    r.write('DATA');
    await expect('3');
    r.raw(buildMailMessage(to, subject, text) + '\r\n.\r\n');
    await expect('2');
    r.write('QUIT');
  } finally {
    try { sock.end(); } catch (e) {}
  }
}

// 通用 HTTPS POST（443 端口，不受 SMTP 端口封锁影响）
function httpsPostJson(hostname, path, headers, obj) {
  const https = require('https');
  const payload = JSON.stringify(obj);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: hostname, port: 443, path: path, method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }, headers)
    }, res => {
      let b = '';
      res.on('data', d => { b += d; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(b);
        reject(new Error(hostname + ' ' + res.statusCode + ': ' + b.slice(0, 200)));
      });
    });
    req.setTimeout(20000, () => req.destroy(new Error(hostname + ' 请求超时')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function httpsPostUrl(url, headers, obj) {
  const https = require('https');
  const payload = JSON.stringify(obj);
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname, port: u.port || 443, path: u.pathname + (u.search || ''), method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }, headers)
    }, res => {
      let b = '';
      res.on('data', d => { b += d; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve(b);
        reject(new Error('relay ' + res.statusCode + ': ' + b.slice(0, 200)));
      });
    });
    req.setTimeout(25000, () => req.destroy(new Error('relay 请求超时')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function sendViaHttpProvider(provider, to, subject, text) {
  if (provider === 'relay') {
    await httpsPostUrl(MAIL_RELAY_URL, { 'x-relay-secret': MAIL_RELAY_SECRET }, { to: to, subject: subject, text: text });
    return { via: 'relay', port: 443 };
  }
  if (provider === 'brevo') {
    await httpsPostJson('api.brevo.com', '/v3/smtp/email', { 'api-key': BREVO_API_KEY, 'accept': 'application/json' }, {
      sender: { email: BREVO_SENDER, name: BREVO_SENDER_NAME },
      to: [{ email: to }],
      subject: subject,
      textContent: text
    });
  } else if (provider === 'mailjet') {
    const auth = Buffer.from(MAILJET_API_KEY, 'utf8').toString('base64');
    await httpsPostJson('api.mailjet.com', '/v3.1/send', { 'authorization': 'Basic ' + auth }, {
      Messages: [{
        From: { Email: BREVO_SENDER, Name: BREVO_SENDER_NAME },
        To: [{ Email: to }],
        Subject: subject,
        TextPart: text
      }]
    });
  } else if (provider === 'smtp2go') {
    await httpsPostJson('api.smtp2go.com', '/v3/email/send', {}, {
      api_key: SMTP2GO_API_KEY,
      sender: BREVO_SENDER,
      to: [to],
      subject: subject,
      text_body: text
    });
  } else if (provider === 'elastic') {
    await httpsPostJson('api.elasticemail.com', '/v4/emails', { 'x-elasticemail-apikey': ELASTIC_API_KEY }, {
      Recipients: [{ Email: to }],
      Content: {
        From: BREVO_SENDER_NAME + ' <' + BREVO_SENDER + '>',
        Subject: subject,
        Body: [{ ContentType: 'PlainText', Content: text }]
      }
    });
  } else if (provider === 'resend') {
    await httpsPostJson('api.resend.com', '/emails', { 'authorization': 'Bearer ' + RESEND_API_KEY }, {
      from: BREVO_SENDER_NAME + ' <' + BREVO_SENDER + '>',
      to: [to],
      subject: subject,
      text: text
    });
  } else {
    throw new Error('未知发信通道：' + provider);
  }
  return { via: provider, port: 443 };
}

// 有 HTTPS 通道 key 就走 443；否则依次尝试 SMTP 端口（隐式 TLS / 587 STARTTLS / 25）
async function sendMail(to, subject, text) {
  const p = mailProvider();
  if (p && p !== 'smtp') return await sendViaHttpProvider(p, to, subject, text);
  const tries = [];
  if (SMTP_SECURE) { tries.push([SMTP_PORT, true], [587, false], [25, false]); }
  else { tries.push([SMTP_PORT, false], [587, false]); }
  let lastErr = null;
  for (const [port, secure] of tries) {
    try {
      await sendMailOnce(to, subject, text, port, secure);
      return { port, secure };
    } catch (e) {
      lastErr = e;
      console.error('[验证码] 端口 ' + port + (secure ? '(TLS)' : '(STARTTLS)') + ' 失败：' + (e && (e.code || e.message)));
    }
  }
  throw lastErr || new Error('所有 SMTP 端口均连接失败');
}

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
    lastLogin: a.lastLogin || 0, logins: a.logins || 0, lastIp: a.lastIp || '',
    cape: a.cape || '', capeAt: a.capeAt || 0, cheatAt: a.cheatAt || 0, cheatEvidence: a.cheatEvidence || ''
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
async function accountByUuid(uuid) {
  if (!uuid) return null;
  const list = await readIndex();
  for (const email of list) {
    const a = await readAccount(email);
    if (a && a.uuid === uuid) return a;
  }
  return null;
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
  allRooms().forEach(room => {
    room.players.forEach(p => { if (p.uuid && p.uuid === uuid) online = true; });
  });
  return online;
}
function sendCapeToUuid(uuid, cape) {
  let pushed = 0;
  allRooms().forEach(room => {
    room.players.forEach(p => {
      if (p.uuid && p.uuid === uuid) {
        pushed++;
        send(p.ws, { type: 'cape', cape: cape || '' });
      }
    });
  });
  return pushed;
}

function kickByUuid(uuid, reason) {
  let kicked = 0;
  allRooms().forEach(room => {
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
// ===== 集群：双机主备（数据走 Turso，同一时刻只有一台接客） =====
const INSTANCE_ID = process.env.INSTANCE_ID ||
  ((process.env.RAILWAY_REPLICA_ID || process.env.HOSTNAME || 'local') + ':' + PORT);
const PUBLIC_HOST = (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, '');
const LEADER_KEY = 'cluster:leader';
const LEADER_TTL = parseInt(process.env.LEADER_TTL || '30000', 10); // 超过这么久没心跳就算挂了
let isLeader = true;          // 单机模式下始终是主
let leaderInfo = null;        // { id, url, at }
let clusterTimer = null;

async function clusterTick() {
  const now = Date.now();
  const mine = { id: INSTANCE_ID, url: PUBLIC_HOST, at: now };

  // Upstash：用 SET NX PX 做原子租约，主节点每 8 秒续约，挂掉 30 秒后租约过期自动被抢
  if (Store.backend === 'upstash') {
    try {
      const ok = await Store.upCmd(['SET', LEADER_KEY, JSON.stringify(mine), 'NX', 'PX', String(LEADER_TTL)]);
      if (ok === 'OK') {
        isLeader = true;
        leaderInfo = mine;
        return;
      }
      const raw = await Store.upCmd(['GET', LEADER_KEY]);
      const cur = raw ? JSON.parse(raw) : null;
      if (cur && cur.id === INSTANCE_ID) {
        isLeader = true;
        leaderInfo = mine;
        await Store.upCmd(['SET', LEADER_KEY, JSON.stringify(mine), 'XX', 'PX', String(LEADER_TTL)]);
      } else {
        isLeader = false;
        leaderInfo = cur;
      }
    } catch (e) {
      // 网络抖动：保持上一次状态，别在两台之间乱跳
    }
    return;
  }

  // Turso / 其它 KV：读-写-回读
  let cur = null;
  try {
    const raw = await Store.get(LEADER_KEY);
    if (raw) cur = JSON.parse(raw);
  } catch (e) {}
  const stale = !cur || now - (cur.at || 0) > LEADER_TTL;
  if (stale || cur.id === INSTANCE_ID) {
    try {
      await Store.put(LEADER_KEY, JSON.stringify(mine));
      await new Promise(r => setTimeout(r, 250));
      const back = JSON.parse((await Store.get(LEADER_KEY)) || 'null');
      leaderInfo = back || mine;
      isLeader = !back || back.id === INSTANCE_ID;
    } catch (e) {
      leaderInfo = cur;
      isLeader = false;
    }
  } else {
    leaderInfo = cur;
    isLeader = false;
  }
}

function startCluster() {
  const shared = Store.backend === 'upstash' || Store.backend === 'turso';
  if (!shared) {
    isLeader = true;
    leaderInfo = { id: INSTANCE_ID, url: PUBLIC_HOST, at: Date.now(), single: true };
    console.log('集群：未配置共享数据库，按单机运行（无主备切换）');
    return;
  }
  clusterTick().catch(() => {});
  clusterTimer = setInterval(() => clusterTick().catch(() => {}), 8000);
  console.log('集群：实例 ' + INSTANCE_ID + '（' + Store.backend + '）' + (PUBLIC_HOST ? ' · ' + PUBLIC_HOST : ''));
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// ===== 后台日志实时推送（QQ 群 / OneBot / 通用 Webhook） =====
const LOG_CFG_KEY = 'cfg:qqlog';
const DEFAULT_LOG_CFG = {
  enabled: false, mode: 'onebot',
  url: '', token: '', group: '',
  webhook: '', appId: '', secret: '', groupOpenid: '',
  monthlyLimit: 4
};
let logCfg = Object.assign({}, DEFAULT_LOG_CFG);
let logCfgLoaded = false;
const logQueue = [];
const LOG_MAX_QUEUE = 300;
let logBusy = false;
let logSeq = 0;
const logStats = { sent: 0, batches: 0, dropped: 0, lastAt: 0, lastError: '' };
let qqTokenCache = { token: '', at: 0, ttl: 0 };

// 接管 console，把每条日志进队列（同时保留原输出到 Railway 面板）
(function hookConsole() {
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  function fmtArg(a) {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch (e) { return String(a); }
  }
  function push(level, args) {
    try {
      let text = args.map(fmtArg).join(' ');
      if (!text) return;
      if (text.length > 700) text = text.slice(0, 700) + '…';
      logQueue.push({ t: Date.now(), level, text });
      while (logQueue.length > LOG_MAX_QUEUE) { logQueue.shift(); logStats.dropped++; }
    } catch (e) {}
  }
  ['log', 'info', 'warn', 'error'].forEach(k => {
    console[k] = (...args) => { push(k, args); orig[k].apply(console, args); };
  });
})();

async function loadLogCfg() {
  if (logCfgLoaded) return;
  logCfgLoaded = true;
  try {
    const raw = await Store.get(LOG_CFG_KEY);
    if (raw) logCfg = Object.assign({}, DEFAULT_LOG_CFG, JSON.parse(raw));
  } catch (e) { /* 首次没有配置 */ }
  startLogTimer();
}
function saveLogCfg() { try { Store.put(LOG_CFG_KEY, JSON.stringify(logCfg)); } catch (e) {} }
function maskVal(v) { if (!v) return ''; const s = String(v); return s.length <= 4 ? '****' : s.slice(0, 4) + '****' + s.slice(-2); }

function logLineText(items) {
  return items.map(it => {
    const d = new Date(it.t);
    const p = n => String(n).padStart(2, '0');
    return '[' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '] ' + it.text;
  }).join('\n');
}

async function httpJson(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
  try {
    const r = await fetch(url, Object.assign({ signal: ctrl.signal }, opts));
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch (e) {}
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + text.slice(0, 120));
    return j || text;
  } finally { clearTimeout(timer); }
}

// 官方主动消息配额（按自然月计）
async function qqQuotaTick() {
  const limit = Number(logCfg.monthlyLimit) || 4;
  if (limit <= 0) return true;
  const ym = new Date().toISOString().slice(0, 7);
  let st = { ym: ym, n: 0 };
  try {
    const raw = await Store.get('cfg:qqlog:quota');
    if (raw) { const o = JSON.parse(raw); if (o && o.ym === ym) st = o; }
  } catch (e) {}
  if (st.n >= limit) return false;
  st.n += 1;
  try { Store.put('cfg:qqlog:quota', JSON.stringify(st)); } catch (e) {}
  return true;
}

// 回调签名：QQ 用 Ed25519，seed 就是机器人 Secret（32 字节 hex）
function qqEd25519Key(secret) {
  const seed = Buffer.from(String(secret || ''), 'hex');
  if (seed.length !== 32) return null;
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  return crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}
function qqVerify(secret, sigHex, ts, raw) {
  try {
    const key = qqEd25519Key(secret);
    if (!key) return false;
    const pub = crypto.createPublicKey(key);
    return crypto.verify(null, Buffer.from(ts + raw), pub, Buffer.from(sigHex, 'hex'));
  } catch (e) { return false; }
}
function readRawBody(req, limit) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > (limit || 4e5)) req.destroy(); });
    req.on('end', () => resolve(body));
  });
}
async function qqSendPassive(groupOpenid, msgId, content) {
  const token = await qqOfficialToken();
  logSeq += 1;
  return httpJson('https://api.sgroup.qq.com/v2/groups/' + encodeURIComponent(groupOpenid) + '/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'QQBot ' + token, 'X-Union-Appid': logCfg.appId },
    body: JSON.stringify({ content: String(content).slice(0, 4000), msg_type: 0, msg_id: msgId, msg_seq: logSeq })
  });
}

async function qqOfficialToken() {
  const now = Date.now();
  if (qqTokenCache.token && now - qqTokenCache.at < (qqTokenCache.ttl - 60) * 1000) return qqTokenCache.token;
  const j = await httpJson('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: logCfg.appId, clientSecret: logCfg.secret })
  });
  if (!j || !j.access_token) throw new Error('取 access_token 失败：' + JSON.stringify(j).slice(0, 160));
  qqTokenCache = { token: j.access_token, at: now, ttl: Number(j.expires_in) || 7200 };
  return qqTokenCache.token;
}

async function deliverLog(text) {
  const cfg = logCfg;
  if (cfg.mode === 'onebot') {
    if (!cfg.url) throw new Error('未配置 OneBot 地址');
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.token) headers['Authorization'] = 'Bearer ' + cfg.token;
    const j = await httpJson(cfg.url, {
      method: 'POST', headers,
      body: JSON.stringify({ action: 'send_group_msg', params: { group_id: isNaN(Number(cfg.group)) ? cfg.group : Number(cfg.group), message: text }, echo: 'wen-log' })
    });
    if (j && j.status && j.status !== 'ok' && j.retcode !== 0) throw new Error('OneBot 返回 ' + JSON.stringify(j).slice(0, 160));
    return;
  }
  if (cfg.mode === 'qqbot') {
    if (!cfg.appId || !cfg.secret || !cfg.groupOpenid) throw new Error('未配置 appId / secret / groupOpenid');
    // 官方机器人主动消息有配额（默认每群每月 4 条），超了就只留在面板上
    const quota = await qqQuotaTick();
    if (!quota) { console.log('[日志推送] 官方主动消息配额已用完，本条只留在面板'); return; }
    const token = await qqOfficialToken();
    logSeq += 1;
    const j = await httpJson('https://api.sgroup.qq.com/v2/groups/' + encodeURIComponent(cfg.groupOpenid) + '/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'QQBot ' + token, 'X-Union-Appid': cfg.appId },
      body: JSON.stringify({ content: text.slice(0, 4000), msg_type: 0, msg_seq: logSeq })
    });
    if (j && j.code && j.code !== 0) throw new Error('QQ 接口返回 ' + JSON.stringify(j).slice(0, 160));
    return;
  }
  // 通用 webhook（自建转发、Server酱、企业微信机器人等）
  if (!cfg.webhook) throw new Error('未配置 webhook 地址');
  await httpJson(cfg.webhook, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text, source: 'wen-mc-server', at: Date.now() })
  });
}

async function flushLogs() {
  if (logBusy || !logCfg.enabled) return;
  if (!logQueue.length) return;
  logBusy = true;
  const items = logQueue.slice(0, 40);
  try {
    // 单条消息别太长：按 1200 字切块
    let buf = '', chunks = [];
    for (const it of items) {
      const line = logLineText([it]);
      if (buf && buf.length + line.length + 1 > 1200) { chunks.push(buf); buf = line; }
      else buf = buf ? buf + '\n' + line : line;
    }
    if (buf) chunks.push(buf);
    for (const c of chunks) await deliverLog('【WEN 后台】\n' + c);
    logQueue.splice(0, items.length);
    logStats.sent += items.length;
    logStats.batches += 1;
    logStats.lastAt = Date.now();
    logStats.lastError = '';
  } catch (e) {
    logStats.lastError = (e && e.message || String(e)).slice(0, 200);
  } finally { logBusy = false; }
}

let logTimer = null;
function startLogTimer() {
  if (logTimer) return;
  logTimer = setInterval(() => { flushLogs(); }, 3000);
}

async function sendLogNow(text) {
  const savedEnabled = logCfg.enabled;
  try {
    await deliverLog(text);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message || String(e)).slice(0, 300) };
  }
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const APP_SITE = process.env.APP_SITE || 'https://raw.githubusercontent.com/ERTYTD/wen-mc-mp-server/main/mc-client/';
let appVerCache = { at: 0, data: null };

// ===== 静态站点托管：直接由本服务提供网页版游戏（不再依赖飞书 doubao.link）=====
const WEB_DIR = path.join(__dirname, 'web');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.mcmeta': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json'
};

function staticResolve(urlPath) {
  let p = urlPath.split('?')[0].split('#')[0];
  try { p = decodeURIComponent(p); } catch (e) {}
  if (p === '/' || p === '') p = '/index.html';
  if (p.endsWith('/')) p += 'index.html';
  const safe = path.normalize(p).replace(/^([.][.][/\\])+/, '').replace(/^[/\\]+/, '');
  const fp = path.join(WEB_DIR, safe);
  if (fp !== WEB_DIR && !fp.startsWith(WEB_DIR + path.sep)) return null;
  return fp;
}

function serveStatic(req, res, urlPath) {
  const fp = staticResolve(urlPath);
  if (!fp) { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('forbidden'); return; }
  fs.stat(fp, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 not found');
      return;
    }
    const ext = path.extname(fp).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const isHtml = ext === '.html';
    const isVer = fp.endsWith('version.json');
    const headers = {
      'Content-Type': type,
      'Cache-Control': isHtml || isVer ? 'no-store' : 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes'
    };
    // Range 支持（音频拖动/边下边播）
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : st.size - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= st.size) end = st.size - 1;
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); res.end(); return; }
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
      headers['Content-Length'] = end - start + 1;
      res.writeHead(206, headers);
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(fp, { start, end }).pipe(res);
      return;
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(fp).pipe(res);
  });
}

const httpServer = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // 公网中继状态：GET /api/relay/status?code=WENxxxx
  if (req.url.startsWith('/api/relay/status')) {
    const u0 = new URL(req.url, 'http://localhost');
    const cd = String(u0.searchParams.get('code') || '').trim().toUpperCase();
    const r0 = RELAY_HOSTS.get(cd);
    return json(res, 200, {
      ok: true,
      online: !!(r0 && r0.ws && r0.ws.readyState === 1),
      players: r0 ? r0.sessions.size : 0,
      total: r0 ? r0.total : 0,
      peak: r0 ? r0.peak : 0,
      hosts: RELAY_HOSTS.size
    });
  }

  // ---- 背景音乐代理：/music/... 转发到 jsDelivr（浏览器只跟本域通信，省外链）----
  if (req.url.startsWith('/music/')) {
    const upstream = 'https://fastly.jsdelivr.net/gh/ERTYTD/wen-mc-mp-server@main' + req.url.split('?')[0];
    try {
      const r = await fetch(upstream);
      if (!r.ok) { res.writeHead(r.status, { 'Content-Type': 'text/plain' }); res.end('upstream ' + r.status); return; }
      const headers = {
        'Content-Type': r.headers.get('content-type') || 'audio/ogg',
        'Cache-Control': 'public, max-age=604800',
        'Access-Control-Allow-Origin': '*'
      };
      const len = r.headers.get('content-length');
      if (len) headers['Content-Length'] = len;
      res.writeHead(200, headers);
      const { Readable } = require('stream');
      Readable.fromWeb(r.body).pipe(res);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('music proxy error');
    }
    return;
  }

  // ---- 静态站点：首页 / 版本号 / resources ----
  if (req.method === 'GET' || req.method === 'HEAD') {
    const u = req.url.split('?')[0];
    if (u === '/' || u === '/index.html' || u === '/version.json' ||
        u.startsWith('/assets/') || u === '/skins_data.js' || u === '/capes_data.js' ||
        u === '/favicon.ico' || u === '/manifest.webmanifest' || u === '/sw.js' ||
        u.startsWith('/tinymc/') ||
        u === '/admin.html' || u === '/admin') {
      return serveStatic(req, res, req.url);
    }
  }

  if (req.url === '/health') {
    let mpFiles = 0;
    try { mpFiles = (await mpListNames()).length; } catch (e) {}
    const dynParts = [];
    for (const rec of DYN_SERVERS.values()) {
      const m = await readDynMeta(rec.token).catch(() => null);
      dynParts.push({ code: rec.code, partition: PART_DYN(rec.token), seq: m ? m.seq : 0, lastSnapshotAt: m ? m.lastSnapshotAt : null });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true, store: Store.backend,
      instance: INSTANCE_ID, isLeader, leader: leaderInfo,
      partitions: { singlePlayer: PART_SP, multiplayer: PART_MP },
      dynPartitions: dynParts,
      snapshotInterval: SNAPSHOT_INTERVAL,
      mpFiles,
      rooms: Object.fromEntries(allRooms().map(r => [r.code, { name: r.name, players: r.players.size, max: r.max, token: r.token || '', dyn: !!r.dyn }]))
    }));
    return;
  }

  // ---- 集群状态：客户端用它找当前主机 ----
  if (req.url.startsWith('/api/cluster/leader')) {
    json(res, 200, {
      ok: true,
      me: { id: INSTANCE_ID, url: PUBLIC_HOST },
      leader: leaderInfo,
      isLeader,
      backend: Store.backend
    });
    return;
  }

  // ---- 客户端运行时热更新：优先用本机 web 目录，取不到再代理上游 ----
  if (req.url.startsWith('/api/app/version')) {
    try {
      const body = fs.readFileSync(path.join(WEB_DIR, 'version.json'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(body);
    } catch (e) { /* 落到下面代理 */ }
    const now = Date.now();
    if (!appVerCache.data || now - appVerCache.at > 15000) {
      try {
        const r = await fetch(APP_SITE + 'version.json?_=' + now, { cache: 'no-store' });
        appVerCache = { at: now, data: await r.json() };
      } catch (e) { /* 上游不可达时返回上一次缓存 */ }
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(appVerCache.data || {}));
    return;
  }
  // 资源清单：客户端用来补齐丢失/过期的贴图与音效（在线自动更新）
  if (req.url.startsWith('/api/app/manifest')) {
    const now = Date.now();
    if (!global.__manifestCache || now - global.__manifestCache.at > 30000) {
      const files = [];
      const walk = (dir, rel) => {
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const ent of entries) {
          const abs = path.join(dir, ent.name);
          const r = rel ? rel + '/' + ent.name : ent.name;
          if (ent.isDirectory()) walk(abs, r);
          else if (ent.isFile()) {
            try { const st = fs.statSync(abs); files.push({ p: r, s: st.size }); } catch (e) {}
          }
        }
      };
      walk(WEB_DIR, '');
      let build = 0;
      try { build = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'version.json'), 'utf8')).build || 0; } catch (e) {}
      global.__manifestCache = { at: now, data: { ok: true, build, files } };
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify(global.__manifestCache.data));
  }

  if (req.url.startsWith('/api/app/index')) {
    try {
      const body = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(body);
    } catch (e) { /* 落到下面代理 */ }
    const b = (req.url.match(/[?&]b=(\d+)/) || [])[1] || String(Date.now());
    try {
      const r = await fetch(APP_SITE + 'index.html?v=' + b, { cache: 'no-store' });
      const body = await r.text();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('upstream error');
    }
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

  // ==== 玩家购买的服务器（独立服务器，不属于默认两服） ====
  async function srvAuth(uuid, api) {
    if (!uuid || !api) return null;
    const acc = await accountByUuid(uuid);
    if (!acc || acc.api !== api) return null;
    return acc;
  }

  // 购买一台新服务器：POST /api/srv/create { uuid, api, plan, name }
  if (accPath === '/api/srv/create' && req.method === 'POST') {
    const body = await readBody(req);
    const acc = await srvAuth(String(body.uuid || ''), String(body.api || ''));
    if (!acc) return json(res, 403, { ok: false, error: '登录凭证已失效，请重新登录' });
    const plan = SERVER_PLANS[String(body.plan || '')];
    if (!plan) return json(res, 400, { ok: false, error: '套餐不存在' });
    const mine = Array.from(DYN_SERVERS.values()).filter(r => r.owner === acc.uuid);
    if (mine.length >= 5) return json(res, 400, { ok: false, error: '每个账号最多开 5 台服务器' });
    let code = newSrvCode();
    while (DYN_SERVERS.has(code) || ROOMS[code]) code = newSrvCode();
    const now = Date.now();
    const name = String(body.name || '').trim().slice(0, 24) || (plan.name + ' · ' + acc.username);
    const rec = {
      code, name, owner: acc.uuid, ownerName: acc.username,
      plan: plan.id, max: plan.max, mode: 'survival', difficulty: 'normal', desc: '', avatar: '',
      token: newSrvToken(code), created: now, expires: now + plan.days * 86400000
    };
    DYN_SERVERS.set(code, rec);
    const room = buildDynRoom(rec);
    await writeSrvRecord(rec);
    // 购买成功立刻为这台服务器创建独立分区
    const partition = await createSrvPartition(rec, room);
    console.log('[服务器] ' + acc.username + ' 开通 ' + name + '（' + code + '，' + plan.name + '）');
    return json(res, 200, { ok: true, server: publicSrv(rec, true), plan: plan, partition: partition });
  }

  // 我购买的服务器：GET /api/srv/mine?uuid=&api=
  if (accPath === '/api/srv/mine' && req.method === 'GET') {
    const acc = await srvAuth(accUrl.searchParams.get('uuid') || '', accUrl.searchParams.get('api') || '');
    if (!acc) return json(res, 403, { ok: false, error: '登录凭证已失效，请重新登录' });
    const list = Array.from(DYN_SERVERS.values()).filter(r => r.owner === acc.uuid).map(r => publicSrv(r, true));
    return json(res, 200, { ok: true, servers: list });
  }

  // 修改服务器配置：PUT /api/srv/config { uuid, api, code, name, desc, max, mode, difficulty }
  if (accPath === '/api/srv/config' && req.method === 'PUT') {
    const body = await readBody(req, 4e5);
    const acc = await srvAuth(String(body.uuid || ''), String(body.api || ''));
    if (!acc) return json(res, 403, { ok: false, error: '登录凭证已失效，请重新登录' });
    const rec = DYN_SERVERS.get(String(body.code || ''));
    if (!rec) return json(res, 404, { ok: false, error: '服务器不存在' });
    if (rec.owner !== acc.uuid) return json(res, 403, { ok: false, error: '这不是你的服务器' });
    if (body.name != null) {
      const name = String(body.name).trim().slice(0, 24);
      if (name.length < 2) return json(res, 400, { ok: false, error: '服务器名称至少 2 个字符' });
      rec.name = name;
    }
    if (body.desc != null) rec.desc = String(body.desc).trim().slice(0, 60);
    if (body.max != null) {
      const max = Math.floor(Number(body.max));
      if (!Number.isFinite(max) || max < 5 || max > 100) return json(res, 400, { ok: false, error: '人数上限需要 5-100' });
      rec.max = max;
    }
    if (body.mode != null) {
      if (!['survival', 'creative', 'adventure', 'spectator'].includes(body.mode)) return json(res, 400, { ok: false, error: '游戏模式不合法' });
      rec.mode = body.mode;
    }
    if (body.difficulty != null) {
      if (!['peaceful', 'easy', 'normal', 'hard'].includes(body.difficulty)) return json(res, 400, { ok: false, error: '难度不合法' });
      rec.difficulty = body.difficulty;
    }
    if (body.avatar != null) {
      const av = String(body.avatar);
      if (av === '') rec.avatar = '';
      else if (/^https?:\/\/[^\s]{6,500}$/.test(av)) rec.avatar = av;
      else if (/^data:image\/(png|jpeg|jpg);base64,[A-Za-z0-9+/=]+$/.test(av) && av.length <= 300000) rec.avatar = av;
      else return json(res, 400, { ok: false, error: '头像格式不对，仅支持 PNG / JPG' });
    }
    const room = DYN_ROOMS.get(rec.code);
    if (room) {
      room.name = rec.name;
      room.max = rec.max;
      room.config.mode = rec.mode;
      room.config.difficulty = rec.difficulty;
      room.config.desc = rec.desc;
    }
    await writeSrvRecord(rec);
    return json(res, 200, { ok: true, server: publicSrv(rec, true) });
  }

  // 查看我这台服务器的分区状态：GET /api/srv/partition?uuid=&api=&code=
  if (accPath === '/api/srv/partition' && req.method === 'GET') {
    const acc = await srvAuth(accUrl.searchParams.get('uuid') || '', accUrl.searchParams.get('api') || '');
    if (!acc) return json(res, 403, { ok: false, error: '登录凭证已失效，请重新登录' });
    const rec = DYN_SERVERS.get(String(accUrl.searchParams.get('code') || ''));
    if (!rec) return json(res, 404, { ok: false, error: '服务器不存在' });
    if (rec.owner !== acc.uuid) return json(res, 403, { ok: false, error: '这不是你的服务器' });
    const meta = await readDynMeta(rec.token);
    return json(res, 200, { ok: true, partition: PART_DYN(rec.token), meta, snapshotInterval: SNAPSHOT_INTERVAL });
  }

  // QQ 官方机器人回调：地址校验(op13) / @机器人 拉日志 / 自动记录群 openid
  if (accPath === '/api/qq/callback' && req.method === 'POST') {
    await loadLogCfg();
    const raw = await readRawBody(req, 4e5);
    let ev = {};
    try { ev = JSON.parse(raw || '{}'); } catch (e) {}
    const sig = String(req.headers['x-signature-ed25519'] || '');
    const ts = String(req.headers['x-signature-timestamp'] || '');
    if (logCfg.secret && !qqVerify(logCfg.secret, sig, ts, raw)) {
      console.warn('[QQ] 回调签名校验失败，已拒绝');
      return json(res, 401, { ok: false, error: '签名校验失败' });
    }
    if (ev.op === 13) {
      const plain = String((ev.d && ev.d.plain_token) || '');
      const eventTs = String((ev.d && ev.d.event_ts) || '');
      let signature = '';
      try {
        const key = qqEd25519Key(logCfg.secret);
        if (key) signature = crypto.sign(null, Buffer.from(eventTs + plain), key).toString('hex');
      } catch (e) {}
      return json(res, 200, { plain_token: plain, signature: signature });
    }
    if (ev.t === 'GROUP_AT_MESSAGE_CREATE' || ev.t === 'GROUP_MESSAGE_CREATE') {
      const d = ev.d || {};
      const go = String(d.group_openid || '');
      if (go && go !== logCfg.groupOpenid) {
        logCfg.groupOpenid = go; saveLogCfg();
        console.log('[QQ] 已自动记录群 openid：' + go);
      }
      const txt = String(d.content || '').trim();
      let reply;
      if (/状态|status|在线|人数/i.test(txt)) {
        const rooms = allRooms().map(r => r.code + ' ' + r.name + '：' + r.players.size + '/' + r.max + ' 人');
        reply = '【WEN 后台】服务器状态\n' + rooms.join('\n') +
          '\n日志队列：' + logQueue.length + ' 条｜本月已推送批次：' + logStats.batches + '｜最近错误：' + (logStats.lastError || '无');
      } else if (/帮助|help|命令/i.test(txt)) {
        reply = '【WEN 后台】可用指令\n日志：拉最近 30 条\n状态：看在线人数与队列\n帮助：这条说明';
      } else {
        const recent = logQueue.slice(-30).map(it => logLineText([it])).join('\n');
        reply = '【WEN 后台】最近日志\n' + (recent || '（暂无日志，服务器很安静）');
      }
      try { await qqSendPassive(go, d.id, reply); }
      catch (e) { console.error('[QQ] 被动回复失败：' + (e && e.message)); }
      return json(res, 200, { ok: true });
    }
    return json(res, 200, { ok: true });
  }

  // 管理：日志推送配置 / 状态 / 连通性测试
  if (accPath === '/api/admin/qqlog') {
    const qk = new URL(req.url, 'http://x').searchParams.get('key') || '';
    const hk = req.headers['x-admin-key'] || '';
    let body = {};
    if (req.method === 'POST') body = (await readBody(req, 4e5)) || {};
    if (String(body.key || qk || hk) !== ADMIN_KEY) return json(res, 403, { ok: false, error: '管理密钥错误' });
    if (req.method === 'GET') {
      await loadLogCfg();
      return json(res, 200, {
        ok: true,
        cfg: {
          enabled: logCfg.enabled, mode: logCfg.mode, url: logCfg.url, group: logCfg.group,
          webhook: logCfg.webhook, appId: logCfg.appId,
          token: maskVal(logCfg.token), secret: maskVal(logCfg.secret), groupOpenid: logCfg.groupOpenid
        },
        stats: logStats, queue: logQueue.length
      });
    }
    // POST：局部更新配置
    const fields = ['enabled', 'mode', 'url', 'token', 'group', 'webhook', 'appId', 'secret', 'groupOpenid'];
    fields.forEach(f => {
      if (!(f in body)) return;
      if (f === 'enabled') { logCfg.enabled = !!body.enabled; return; }
      const v = body[f];
      if (typeof v === 'string') {
        if (v.trim() === '' && body.clear) logCfg[f] = '';
        else if (v.trim() !== '') logCfg[f] = v.trim();
      } else if (typeof v === 'number') logCfg[f] = String(v);
    });
    saveLogCfg();
    return json(res, 200, { ok: true, cfg: { enabled: logCfg.enabled, mode: logCfg.mode, url: logCfg.url, group: logCfg.group, webhook: logCfg.webhook, appId: logCfg.appId, token: maskVal(logCfg.token), secret: maskVal(logCfg.secret), groupOpenid: logCfg.groupOpenid } });
  }

  if (accPath === '/api/admin/qqlog/test' && req.method === 'POST') {
    const qk = new URL(req.url, 'http://x').searchParams.get('key') || '';
    const body = (await readBody(req, 4e5)) || {};
    if (String(body.key || qk) !== ADMIN_KEY) return json(res, 403, { ok: false, error: '管理密钥错误' });
    await loadLogCfg();
    const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
    const r = await sendLogNow('【WEN 后台】\n[' + stamp + '] 连通性测试：日志会按这个格式推到群里。');
    return json(res, r.ok ? 200 : 502, Object.assign({ ok: r.ok, mode: logCfg.mode }, r));
  }

  // 管理：清空全部服务器存档，并为每台服务器重新建一个空分区
  // POST /api/admin/reset-worlds { key: ADMIN_KEY }
  if (accPath === '/api/admin/reset-worlds' && req.method === 'POST') {
    const body = (await readBody(req, 4e5)) || {};
    const queryKey = new URL(req.url, 'http://x').searchParams.get('key') || '';
    if (String(body.key || queryKey) !== ADMIN_KEY) return json(res, 403, { ok: false, error: '管理密钥错误' });
    const removedKeys = [];
    // 1) 在线房间先清空内存方块，避免重启后又被写回去
    for (const room of allRooms()) room.blocks.clear();
    // 2) 全量导出 KV，删掉所有服务器相关键（保留账号、单人分区 sp/）
    try {
      const dump = await Store.dump();
      for (const k of Object.keys(dump)) {
        const isServerSave = k.startsWith(PART_MP) || k === MP_INDEX ||
          k.startsWith('room:') || k.startsWith('saves/room');
        if (!isServerSave) continue;
        await Store.del(k);
        removedKeys.push(k);
      }
    } catch (e) { console.error('清空存档失败', e && e.message); }

    // 3) 每台服务器重建独立分区（meta + world.json + world-1.json 空档）
    const partitions = [];
    for (const code of Object.keys(ROOMS)) {
      const room = ROOMS[code];
      const token = SRV_TOKENS[code];
      if (!token) continue;
      await Store.put(dynKeys(token).live, '[]');
      partitions.push({ code, name: room.name, partition: PART_MP + mpFileName(token, 'world.json'), official: true });
    }
    for (const rec of DYN_SERVERS.values()) {
      const room = DYN_ROOMS.get(rec.code) || buildDynRoom(rec);
      room.blocks.clear();
      await createSrvPartition(rec, room);
      partitions.push({ code: rec.code, name: rec.name, partition: PART_DYN(rec.token), official: false });
    }
    // 4) 重建完再清一次多人索引，避免残留旧文件名
    await Store.put(MP_INDEX, JSON.stringify([]));
    console.log('[管理] 已清空服务器存档，重建分区 ' + partitions.length + ' 个，删除键 ' + removedKeys.length + ' 个');
    return json(res, 200, { ok: true, deleted: removedKeys.length, partitions, partitionsCount: partitions.length });
  }

  // 管理：清空服务器上所有单人存档分区（sp/ 前缀）
  if (accPath === '/api/admin/reset-single-saves') {
    const qk = new URL(req.url, 'http://x').searchParams.get('key') || '';
    const bk = (req.method === 'POST' ? ((await readBody(req, 4e5)) || {}).key : '');
    if (String(qk || bk) !== ADMIN_KEY) return json(res, 403, { ok: false, error: '管理密钥错误' });
    const removed = [];
    try {
      const dump = await Store.dump();
      for (const k of Object.keys(dump)) {
        if (!k.startsWith(PART_SP)) continue;
        await Store.del(k);
        removed.push(k);
      }
    } catch (e) { console.error('清理单人存档失败', e && e.message); }
    console.log('[管理] 已清空单人存档 ' + removed.length + ' 条');
    return json(res, 200, { ok: true, deleted: removed.length, keys: removed.slice(0, 20) });
  }

  // 公开服务器列表（含玩家购买的服务器）：GET /api/srv/list
  if (accPath === '/api/srv/list' && req.method === 'GET') {
    const list = Array.from(DYN_SERVERS.values())
      .sort((a, b) => (b.created || 0) - (a.created || 0))
      .map(r => publicSrv(r, false));
    return json(res, 200, { ok: true, servers: list });
  }

  // ==== Bug 反馈（仿 bugs.mojang.com）====
  const BUG_KEY = 'bugs:list';
  const BUG_NEXT_KEY = 'bugs:next';
  const BUG_MAX = 500;
  const bugHits = new Map();
  const bugNow = () => Date.now();
  const bugIdOf = n => 'WEB-' + n;

  async function bugAll() {
    try { const raw = await Store.get(BUG_KEY); const arr = raw ? JSON.parse(raw) : []; return Array.isArray(arr) ? arr : []; } catch (e) { return []; }
  }
  async function bugSave(arr) { try { await Store.put(BUG_KEY, JSON.stringify(arr.slice(0, BUG_MAX))); } catch (e) {} }
  function bugRateOk(ip) {
    const now = bugNow();
    const rec = bugHits.get(ip) || { n: 0, t: now };
    if (now - rec.t > 60 * 1000) { rec.n = 0; rec.t = now; }
    rec.n += 1; bugHits.set(ip, rec);
    return rec.n <= 12;
  }
  const BUG_STATUS = ['open', 'triage', 'confirmed', 'fixed', 'wontfix', 'duplicate'];
  const BUG_SEV = ['crash', 'major', 'minor', 'trivial'];

  if (accPath === '/api/bugs' && req.method === 'GET') {
    const q = String(accUrl.searchParams.get('q') || '').trim().toLowerCase();
    const status = String(accUrl.searchParams.get('status') || '').trim();
    const sort = String(accUrl.searchParams.get('sort') || 'new');
    let arr = await bugAll();
    const all = arr.slice();
    const counts = {};
    BUG_STATUS.forEach(k => counts[k] = 0);
    all.forEach(b => { if (counts[b.status] !== undefined) counts[b.status] += 1; });
    if (status) arr = arr.filter(b => b.status === status);
    if (q) arr = arr.filter(b => (b.id + ' ' + b.title + ' ' + (b.module || '') + ' ' + (b.desc || '')).toLowerCase().includes(q));
    if (sort === 'votes') arr = arr.slice().sort((a, b) => (b.votes || 0) - (a.votes || 0));
    else arr = arr.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return json(res, 200, { ok: true, total: all.length, counts, bugs: arr.slice(0, 120).map(b => ({
      id: b.id, title: b.title, module: b.module, status: b.status, severity: b.severity,
      votes: b.votes || 0, reporter: b.reporter || '匿名玩家', createdAt: b.createdAt,
      comments: (b.comments || []).length, attachments: (b.attachments || []).length, version: b.version || ''
    })) });
  }

  // 彻底清空 /data 下所有文件（含存档、直播状态、视频），仅保留卷系统目录
  if (accPath === '/api/admin/wipe' && req.method === 'POST') {
    const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
    if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
    const fsx = require('fs');
    let removed = 0, freed = 0; const failed = [];
    const rmrf = (p2) => {
      let st = null;
      try { st = fsx.lstatSync(p2); } catch (e) { return; }
      if (st.isDirectory()) {
        let kids = [];
        try { kids = fsx.readdirSync(p2); } catch (e) {}
        kids.forEach(f => rmrf(path.join(p2, f)));
        try { fsx.rmdirSync(p2); } catch (e) {}
      } else {
        freed += st.size;
        try { fsx.unlinkSync(p2); removed++; } catch (e) {}
      }
    };
    let tops = [];
    try { tops = fsx.readdirSync(DATA_DIR); } catch (e) {}
    tops.forEach(f => {
      if (f === 'lost+found') return;
      try { rmrf(path.join(DATA_DIR, f)); } catch (e) { failed.push(f); }
    });
    global.__liveVideo = null;
    global.__wenLive = null;
    global.__liveFrame = null;
    try { fsx.mkdirSync(path.join(DATA_DIR, 'videos'), { recursive: true }); } catch (e) {}
    return json(res, 200, { ok: true, removed, freedMB: +(freed / 1048576).toFixed(1), failed });
  }

  // 运维：列出 /data 与 /data/videos 的文件明细 + 进程内存
  if ((accPath === '/api/admin/ls' || accPath === '/api/admin/mem') && req.method === 'GET') {
    const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
    if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
    const fsx = require('fs');
    const mu = process.memoryUsage();
    const mem = { rssMB: +(mu.rss / 1048576).toFixed(1), heapUsedMB: +(mu.heapUsed / 1048576).toFixed(1), heapTotalMB: +(mu.heapTotal / 1048576).toFixed(1), externalMB: +(mu.external / 1048576).toFixed(1), uptimeMin: +(process.uptime() / 60).toFixed(1) };
    if (accPath === '/api/admin/mem') return json(res, 200, { ok: true, mem });
    const list = (dir) => {
      const out = [];
      let names = [];
      try { names = fsx.readdirSync(dir); } catch (e) { return out; }
      names.forEach(f => {
        try {
          const st = fsx.statSync(path.join(dir, f));
          if (st.isDirectory()) {
            let n = 0, mb = 0;
            try { fsx.readdirSync(path.join(dir, f)).forEach(g => { try { const s2 = fsx.statSync(path.join(dir, f, g)); n++; mb += s2.size; } catch (e) {} }); } catch (e) {}
            out.push({ name: f + '/', dir: true, files: n, mb: +(mb / 1048576).toFixed(2) });
          } else {
            out.push({ name: f, mb: +(st.size / 1048576).toFixed(2), mtime: st.mtimeMs });
          }
        } catch (e) {}
      });
      return out;
    };
    return json(res, 200, { ok: true, mem, data: list(DATA_DIR), videos: list(path.join(DATA_DIR, 'videos')) });
  }

  // ===== Minecraft LIVE 嘉年华 2026 直播页：评论 / 点赞 / 在线人数 =====
  if (accPath.startsWith('/api/live/')) {
    const fsx = require('fs');
    const LIVE_FILE = path.join(DATA_DIR, 'live.json');
    const readLive = () => {
      try {
        const d = JSON.parse(fsx.readFileSync(LIVE_FILE, 'utf8'));
        if (!Array.isArray(d.comments)) d.comments = [];
        if (typeof d.likes !== 'number') d.likes = 0;
        return d;
      } catch (e) { return { comments: [], likes: 0, seq: 0 }; }
    };
    let writeTimer = null;
    const flushLive = (d) => {
      if (writeTimer) return;
      writeTimer = setTimeout(() => {
        writeTimer = null;
        try { fsx.mkdirSync(DATA_DIR, { recursive: true }); fsx.writeFileSync(LIVE_FILE, JSON.stringify(d)); } catch (e) {}
      }, 400);
    };
    const clean = (t, max) => String(t == null ? '' : t).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
    if (!global.__wenLive) global.__wenLive = readLive();
    const liveData = global.__wenLive;

    if (accPath === '/api/live/state' && req.method === 'GET') {
      const now = Date.now();
      return json(res, 200, {
        ok: true,
        likes: liveData.likes,
        comments: liveData.comments.slice(-100),
        online: (function () {
          let n = 0;
          try { for (const k of Object.keys(global.__liveSeen || {})) if (now - global.__liveSeen[k] < 45000) n++; } catch (e) {}
          return Math.max(n, 1);
        })(),
        now
      });
    }

    // 直播推流：管理台每帧 POST 原始 JPEG，观众 GET 最新一帧
    if (accPath === '/api/live/frame') {
      if (req.method === 'POST') {
        const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
        if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
        const buf = await new Promise((resolve) => {
          const chunks = []; let n = 0;
          req.on('data', (c) => { n += c.length; if (n > 2 * 1024 * 1024) { req.destroy(); } else chunks.push(c); });
          req.on('end', () => resolve(Buffer.concat(chunks)));
          req.on('error', () => resolve(Buffer.alloc(0)));
        });
        if (!buf.length) return json(res, 400, { ok: false, error: '空帧' });
        global.__liveFrame = { buf, at: Date.now() };
        if (typeof global.__liveFrameLog !== 'object' || !global.__liveFrameLog) global.__liveFrameLog = { count: 0, since: Date.now() };
        global.__liveFrameLog.count += 1;
        return json(res, 200, { ok: true, bytes: buf.length });
      }
      const f = global.__liveFrame;
      if (!f || Date.now() - f.at > 20000) return json(res, 404, { ok: false, live: false });
      res.writeHead(200, {
        'content-type': 'image/jpeg', 'content-length': f.buf.length,
        'cache-control': 'no-store, no-cache, must-revalidate', 'access-control-allow-origin': '*'
      });
      return res.end(f.buf);
    }

    // ===== 直播视频：管理员上传一段视频，全服玩家按服务器时间同步播放 =====
    const VID_DIR = path.join(DATA_DIR, 'videos');
    const VID_STATE = path.join(DATA_DIR, 'live-video.json');
    const vSave = (v) => {
      try { fsx.mkdirSync(DATA_DIR, { recursive: true }); fsx.writeFileSync(VID_STATE, JSON.stringify(v)); } catch (e) {}
    };
    const vGet = () => {
      if (global.__liveVideo === undefined) {
        try { global.__liveVideo = JSON.parse(fsx.readFileSync(VID_STATE, 'utf8')); } catch (e) { global.__liveVideo = null; }
      }
      return global.__liveVideo;
    };
    const vPos = (v) => (v.playing ? v.basePos + (Date.now() - v.baseTime) / 1000 : v.basePos);

    if (accPath === '/api/live/video' && req.method === 'POST') {
      const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
      if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
      const title = clean(accUrl.searchParams.get('title'), 60) || '直播视频';
      let ext = String(accUrl.searchParams.get('ext') || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4) || 'mp4';
      if (!/^(mp4|webm|m4v|mov|ogv)$/.test(ext)) ext = 'mp4';
      try { fsx.mkdirSync(VID_DIR, { recursive: true }); } catch (e) {}
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const fname = id + '.' + ext;
      const full = path.join(VID_DIR, fname);
      const ws = fsx.createWriteStream(full);
      let n = 0, aborted = false, werr = null;
      ws.on('error', (e) => { werr = e; });
      await new Promise((resolve) => {
        req.on('data', (c) => {
          if (werr) return;
          n += c.length;
          if (n > 500 * 1024 * 1024) { aborted = true; req.destroy(); try { ws.end(); } catch (e) {} resolve(); return; }
          try { ws.write(c); } catch (e) { werr = e; }
        });
        req.on('end', () => { try { ws.end(); } catch (e) {} resolve(); });
        req.on('error', () => { try { ws.end(); } catch (e) {} resolve(); });
      });
      if (werr) {
        try { fsx.unlinkSync(full); } catch (e) {}
        const noSpace = werr && werr.code === 'ENOSPC';
        return json(res, noSpace ? 507 : 500, { ok: false, error: noSpace ? '服务器存储空间已满，先点「清空视频文件」再试' : ('写入失败：' + (werr.message || '')) });
      }
      if (aborted || n < 1024) { try { fsx.unlinkSync(full); } catch (e) {} return json(res, 400, { ok: false, error: '视频为空或超过 500MB' }); }
      const st = { id, file: fname, ext, title, size: n, playing: true, basePos: 0, baseTime: Date.now(), uploadedAt: Date.now() };
      global.__liveVideo = st; vSave(st);
      // 只保留最近 2 个视频文件，其余删掉
      try {
        const keep = [fname];
        const old = String((global.__liveVideoOld || '')).split(',').filter(Boolean);
        old.slice(-1).forEach(f => keep.push(f));
        fsx.readdirSync(VID_DIR).forEach(f => { if (!keep.includes(f)) { try { fsx.unlinkSync(path.join(VID_DIR, f)); } catch (e) {} } });
        global.__liveVideoOld = keep.join(',');
      } catch (e) {}
      return json(res, 200, { ok: true, video: { id, url: '/api/live/video/file?name=' + fname, title, size: n, playing: true, pos: 0 } });
    }

    // 分片上传：大视频切 4MB 一片，避免代理层 502
    if (accPath === '/api/live/video/chunk' && req.method === 'POST') {
      const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
      if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
      const upId = String(accUrl.searchParams.get('id') || '').replace(/[^a-z0-9]/gi, '').slice(0, 32);
      const seq = parseInt(accUrl.searchParams.get('seq') || '0', 10) || 0;
      if (!upId) return json(res, 400, { ok: false, error: 'bad id' });
      try { fsx.mkdirSync(VID_DIR, { recursive: true }); } catch (e) {}
      const tmp = path.join(VID_DIR, 'up_' + upId + '.part');
      let have = 0;
      try { have = fsx.statSync(tmp).size; } catch (e) { have = 0; }
      if (have > 700 * 1024 * 1024) return json(res, 400, { ok: false, error: '视频超过 700MB' });
      const ws = fsx.createWriteStream(tmp, { flags: have ? 'a' : 'w' });
      let n = 0, aborted = false, werr = null;
      ws.on('error', (e) => { werr = e; });
      await new Promise((resolve) => {
        req.on('data', (c) => {
          if (werr) return;
          n += c.length;
          if (n > 12 * 1024 * 1024) { aborted = true; req.destroy(); try { ws.end(); } catch (e) {} resolve(); return; }
          try { ws.write(c); } catch (e) { werr = e; }
        });
        req.on('end', () => { try { ws.end(); } catch (e) {} resolve(); });
        req.on('error', () => { try { ws.end(); } catch (e) {} resolve(); });
      });
      if (werr) {
        const noSpace = werr && werr.code === 'ENOSPC';
        return json(res, noSpace ? 507 : 500, { ok: false, error: noSpace ? '服务器存储空间已满，先点「清空视频文件」再试' : ('写入失败：' + (werr.message || '')) });
      }
      if (aborted) return json(res, 400, { ok: false, error: '单片超过 12MB' });
      let total = have + n;
      try { total = Math.max(total, fsx.statSync(tmp).size); } catch (e) {}
      global.__liveUpAt = Date.now();
      return json(res, 200, { ok: true, seq, added: n, total });
    }

    if (accPath === '/api/live/video/finish' && req.method === 'POST') {
      const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
      if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
      const upId = String(accUrl.searchParams.get('id') || '').replace(/[^a-z0-9]/gi, '').slice(0, 32);
      const title = clean(accUrl.searchParams.get('title'), 60) || '直播视频';
      let ext = String(accUrl.searchParams.get('ext') || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4) || 'mp4';
      if (!/^(mp4|webm|m4v|mov|ogv)$/.test(ext)) ext = 'mp4';
      const tmp = path.join(VID_DIR, 'up_' + upId + '.part');
      let size = 0;
      try { size = fsx.statSync(tmp).size; } catch (e) { return json(res, 400, { ok: false, error: '没有收到分片' }); }
      if (size < 1024) { try { fsx.unlinkSync(tmp); } catch (e) {} return json(res, 400, { ok: false, error: '视频太小' }); }
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const fname = id + '.' + ext;
      try { fsx.renameSync(tmp, path.join(VID_DIR, fname)); } catch (e) {
        try { fsx.copyFileSync(tmp, path.join(VID_DIR, fname)); fsx.unlinkSync(tmp); } catch (e2) { return json(res, 500, { ok: false, error: '保存失败' }); }
      }
      const st = { id, file: fname, ext, title, size, playing: true, basePos: 0, baseTime: Date.now(), uploadedAt: Date.now() };
      global.__liveVideo = st; vSave(st);
      try {
        const keep = [fname];
        fsx.readdirSync(VID_DIR).forEach(f => {
          if (/^up_/.test(f) && Date.now() - (function () { try { return fsx.statSync(path.join(VID_DIR, f)).mtimeMs; } catch (e) { return Date.now(); } })() > 3600 * 1000) { try { fsx.unlinkSync(path.join(VID_DIR, f)); } catch (e) {} }
          if (!keep.includes(f) && !/^up_/.test(f)) { try { fsx.unlinkSync(path.join(VID_DIR, f)); } catch (e) {} }
        });
      } catch (e) {}
      return json(res, 200, { ok: true, video: { id, url: '/api/live/video/file?name=' + fname, title, size, playing: true, pos: 0 } });
    }

    // 清空视频文件（卷满时救急）
    if (accPath === '/api/live/video/purge' && req.method === 'POST') {
      const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
      if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
      let removed = 0, freed = 0;
      try {
        fsx.readdirSync(VID_DIR).forEach(f => {
          try { const st = fsx.statSync(path.join(VID_DIR, f)); freed += st.size; fsx.unlinkSync(path.join(VID_DIR, f)); removed++; } catch (e) {}
        });
      } catch (e) {}
      const v = vGet();
      if (v) { global.__liveVideo = null; vSave(null); }
      return json(res, 200, { ok: true, removed, freedMB: +(freed / 1048576).toFixed(1) });
    }

    if (accPath === '/api/live/video/disk' && req.method === 'GET') {
      const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
      if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
      const out = { ok: true, dataDir: DATA_DIR, videos: { count: 0, mb: 0 }, top: [] };
      try {
        fsx.readdirSync(VID_DIR).forEach(f => {
          try { const st = fsx.statSync(path.join(VID_DIR, f)); out.videos.count++; out.videos.mb += st.size / 1048576; } catch (e) {}
        });
        out.videos.mb = +out.videos.mb.toFixed(1);
      } catch (e) {}
      try {
        const dirs = fsx.readdirSync(DATA_DIR).slice(0, 60);
        let totalMB = 0;
        const items = [];
        dirs.forEach(d => {
          const full = path.join(DATA_DIR, d);
          let st = null;
          try { st = fsx.statSync(full); } catch (e) { return; }
          let mb = 0;
          if (st.isDirectory()) {
            try { fsx.readdirSync(full).forEach(f2 => { try { mb += fsx.statSync(path.join(full, f2)).size; } catch (e) {} }); } catch (e) {}
          } else { mb = st.size; }
          items.push({ name: d, mb: +(mb / 1048576).toFixed(2) });
          totalMB += mb;
        });
        items.sort((a, b2) => b2.mb - a.mb);
        out.totalMB = +(totalMB / 1048576).toFixed(1);
        out.top = items.slice(0, 10);
      } catch (e) {}
      return json(res, 200, out);
    }

    if (accPath === '/api/live/video/file' && req.method === 'GET') {
      const name = String(accUrl.searchParams.get('name') || '').replace(/[^a-zA-Z0-9._-]/g, '');
      if (!name) return json(res, 400, { ok: false, error: 'bad name' });
      const full = path.join(VID_DIR, name);
      let stat;
      try { stat = fsx.statSync(full); } catch (e) { return json(res, 404, { ok: false, error: 'not found' }); }
      const total = stat.size;
      const type = /\.webm$/i.test(name) ? 'video/webm' : /\.ogv$/i.test(name) ? 'video/ogg' : /\.mov$/i.test(name) ? 'video/quicktime' : 'video/mp4';
      const rng = String(req.headers.range || '');
      const m = /^bytes=(\d*)-(\d*)$/.exec(rng.trim());
      if (m && (m[1] || m[2])) {
        let start = m[1] ? parseInt(m[1], 10) : Math.max(0, total - parseInt(m[2], 10));
        let end = m[1] && m[2] ? Math.min(parseInt(m[2], 10), total - 1) : (m[1] ? total - 1 : total - 1);
        if (start >= total) { res.writeHead(416, { 'content-range': 'bytes */' + total }); return res.end(); }
        res.writeHead(206, {
          'content-type': type, 'content-length': end - start + 1,
          'content-range': 'bytes ' + start + '-' + end + '/' + total,
          'accept-ranges': 'bytes', 'cache-control': 'public, max-age=86400',
          'access-control-allow-origin': '*'
        });
        const rs = fsx.createReadStream(full, { start, end });
        rs.on('error', () => { try { res.destroy(); } catch (e) {} });
        return rs.pipe(res);
      }
      res.writeHead(200, {
        'content-type': type, 'content-length': total, 'accept-ranges': 'bytes',
        'cache-control': 'public, max-age=86400', 'access-control-allow-origin': '*'
      });
      const rs2 = fsx.createReadStream(full);
      rs2.on('error', () => { try { res.destroy(); } catch (e) {} });
      return rs2.pipe(res);
    }

    if (accPath === '/api/live/video/state' && req.method === 'GET') {
      const v = vGet();
      if (!v) return json(res, 200, { ok: true, video: null, now: Date.now() });
      return json(res, 200, {
        ok: true, now: Date.now(),
        video: { id: v.id, url: '/api/live/video/file?name=' + v.file, title: v.title, playing: !!v.playing, pos: Math.max(0, vPos(v)), size: v.size }
      });
    }

    if (accPath === '/api/live/video/ctrl' && req.method === 'POST') {
      const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
      if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
      const v = vGet();
      if (!v) return json(res, 400, { ok: false, error: '还没有上传视频' });
      const action = String(accUrl.searchParams.get('action') || '');
      const cur = vPos(v);
      if (action === 'play') { v.basePos = cur; v.baseTime = Date.now(); v.playing = true; }
      else if (action === 'pause') { v.basePos = cur; v.baseTime = Date.now(); v.playing = false; }
      else if (action === 'seek') {
        const p = Math.max(0, parseFloat(accUrl.searchParams.get('pos') || '0') || 0);
        v.basePos = p; v.baseTime = Date.now();
      } else if (action === 'restart') { v.basePos = 0; v.baseTime = Date.now(); v.playing = true; }
      else if (action === 'stop') { global.__liveVideo = null; vSave(null); return json(res, 200, { ok: true, video: null }); }
      else return json(res, 400, { ok: false, error: 'unknown action' });
      vSave(v);
      return json(res, 200, { ok: true, video: { id: v.id, playing: !!v.playing, pos: vPos(v) } });
    }

    if (accPath === '/api/live/audio/state' && req.method === 'GET') {
      const last = global.__liveAudioLast || 0;
      return json(res, 200, {
        ok: true,
        on: Date.now() - last < 2500,
        lastAt: last,
        listeners: (global.__liveAudioListeners || new Set()).size,
        broadcasters: (global.__liveAudioBroadcasters || new Set()).size,
        bytes: global.__liveAudioBytes || 0
      });
    }

    if (accPath === '/api/live/comment' && req.method === 'POST') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      global.__liveSeen = global.__liveSeen || {};
      global.__liveSeen[ip] = Date.now();
      global.__liveLastPost = global.__liveLastPost || {};
      const last = global.__liveLastPost[ip] || 0;
      if (Date.now() - last < 1500) return json(res, 429, { ok: false, error: '发得太快了，歇一下' });
      global.__liveLastPost[ip] = Date.now();
      let data = {};
      try { data = await readBody(req, 4096); } catch (e) { return json(res, 400, { ok: false, error: 'bad body' }); }
      if (!data || typeof data !== 'object') data = {};
      const name = clean(data.name, 16) || '游客';
      const text = clean(data.text, 120);
      if (!text) return json(res, 400, { ok: false, error: '内容为空' });
      if (/(https?:\/\/|www\.)/i.test(text)) return json(res, 400, { ok: false, error: '评论里不能带链接' });
      liveData.seq = (liveData.seq || 0) + 1;
      liveData.comments.push({ id: liveData.seq, name, text, ts: Date.now() });
      if (liveData.comments.length > 300) liveData.comments = liveData.comments.slice(-300);
      flushLive(liveData);
      return json(res, 200, { ok: true, comments: liveData.comments.slice(-100) });
    }

    if (accPath === '/api/live/like' && req.method === 'POST') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      global.__liveSeen = global.__liveSeen || {};
      global.__liveSeen[ip] = Date.now();
      global.__liveLikedIP = global.__liveLikedIP || {};
      if (!global.__liveLikedIP[ip]) {
        global.__liveLikedIP[ip] = true;
        liveData.likes += 1;
        flushLive(liveData);
      }
      return json(res, 200, { ok: true, likes: liveData.likes });
    }

    return json(res, 404, { ok: false, error: 'not found' });
  }

  // ===== 全员错误屏：公开读取（前端每隔 20 秒拉一次） =====
  if (accPath === '/api/notice' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      on: !!noticeCfg.on,
      screen: noticeCfg.screen || 'fatal-x',
      title: noticeCfg.title || '无法连接到服务器',
      sub: noticeCfg.sub || '请重新登录 Microsoft 账号或 Xbox 账号',
      code: noticeCfg.code || '0x80004005',
      ts: Date.now()
    });
  }

  // ===== 全员错误屏：管理员开关 =====
  if (accPath === '/api/admin/notice') {
    const qk = new URL(req.url, 'http://x').searchParams.get('key') || '';
    let body = {};
    if (req.method === 'POST') body = (await readBody(req, 4e5)) || {};
    if (String(body.key || qk || req.headers['x-admin-key'] || '') !== ADMIN_KEY) {
      return json(res, 403, { ok: false, error: '管理密钥错误' });
    }
    if (req.method === 'POST') {
      if ('on' in body) noticeCfg.on = !!body.on;
      if (body.clear) {
        noticeCfg.title = '无法连接到服务器';
        noticeCfg.sub = '请重新登录 Microsoft 账号或 Xbox 账号';
        noticeCfg.code = '0x80004005';
      }
      ['title', 'sub', 'code', 'screen'].forEach((f) => {
        if (typeof body[f] === 'string' && body[f].trim() !== '') noticeCfg[f] = body[f].trim().slice(0, 120);
      });
      saveNotice();
      console.log('[NOTICE] 全员错误屏 -> ' + (noticeCfg.on ? '开启' : '关闭') + ' · ' + noticeCfg.title);
    }
    return json(res, 200, { ok: true, notice: noticeCfg });
  }

  // 迁移用：整包导出 /data（saves.json + bugmedia + 其他文件），带 ADMIN_KEY 才能拉
  if (accPath === '/api/admin/export' && req.method === 'GET') {
    const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
    if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
    const fsx = require('fs');
    const zlibx = require('zlib');
    const only = String(accUrl.searchParams.get('only') || '');
    if (only) {
      const safe = only.replace(/[^a-zA-Z0-9._\-\/]/g, '');
      const full = path.join(DATA_DIR, safe);
      if (!full.startsWith(path.resolve(DATA_DIR))) return json(res, 400, { ok: false, error: 'bad path' });
      if (!fsx.existsSync(full)) return json(res, 404, { ok: false, error: 'not found' });
      const fullBuf = fsx.readFileSync(full);
      const isJson = /\.json$/i.test(safe);
      const rng = String(req.headers.range || '');
      const m = /^bytes=(\d+)-(\d*)$/.exec(rng.trim());
      if (m) {
        const st = parseInt(m[1], 10);
        const en = m[2] ? Math.min(parseInt(m[2], 10), fullBuf.length - 1) : fullBuf.length - 1;
        if (st >= fullBuf.length) { res.writeHead(416, { 'content-type': 'text/plain' }); return res.end('range not satisfiable'); }
        const buf = fullBuf.slice(st, en + 1);
        res.writeHead(206, {
          'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
          'content-length': buf.length,
          'content-range': `bytes ${st}-${en}/${fullBuf.length}`,
          'accept-ranges': 'bytes',
          'x-file-name': encodeURIComponent(safe)
        });
        return res.end(buf);
      }
      const buf = fullBuf;
      res.writeHead(200, {
        'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
        'content-length': buf.length,
        'x-file-name': encodeURIComponent(safe)
      });
      return res.end(buf);
    }
    const files = [];
    (function walk(dir, rel) {
      let list = [];
      try { list = fsx.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const d of list) {
        const r = rel ? rel + '/' + d.name : d.name;
        if (d.isDirectory()) walk(path.join(dir, d.name), r);
        else files.push(r);
      }
    })(DATA_DIR, '');
    const meta = { files: [] };
    for (const rel of files) {
      const full = path.join(DATA_DIR, rel);
      let st;
      try { st = fsx.statSync(full); } catch (e) { continue; }
      if (st.size > 40 * 1024 * 1024) continue;
      meta.files.push({ path: rel, size: st.size, mtime: st.mtimeMs });
    }
    return json(res, 200, { ok: true, dir: DATA_DIR, count: meta.files.length, files: meta.files });
  }

  if (accPath === '/api/admin/bugs' && req.method === 'GET') {
    const k = String(accUrl.searchParams.get('key') || req.headers['x-admin-key'] || '');
    if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
    const arr = (await bugAll()).slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const counts = {};
    BUG_STATUS.forEach(x => counts[x] = 0);
    arr.forEach(b => { if (counts[b.status] !== undefined) counts[b.status] += 1; });
    return json(res, 200, { ok: true, total: arr.length, counts, bugs: arr.map(b => ({
      id: b.id, title: b.title, module: b.module, status: b.status, severity: b.severity,
      votes: b.votes || 0, reporter: b.reporter, createdAt: b.createdAt, updatedAt: b.updatedAt,
      version: b.version, device: b.device, browser: b.browser,
      comments: (b.comments || []).length,
      attachments: (b.attachments || []).map(a => ({ kind: a.kind || 'image', name: a.name, url: a.url || '' }))
    })) });
  }

  if (accPath === '/api/bugs' && req.method === 'POST') {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!bugRateOk(ip)) return json(res, 429, { ok: false, error: '提交太频繁，请稍后再试' });
    const body = await readBody(req, 8e5);
    const title = String(body.title || '').trim().slice(0, 120);
    if (title.length < 4) return json(res, 400, { ok: false, error: '标题太短（至少 4 个字）' });
    const sev = BUG_SEV.includes(body.severity) ? body.severity : 'minor';
    let n = 1;
    try { n = parseInt((await Store.get(BUG_NEXT_KEY)) || '1', 10) || 1; } catch (e) {}
    await Store.put(BUG_NEXT_KEY, String(n + 1));
    const files = Array.isArray(body.attachments) ? body.attachments.slice(0, 6) : [];
    let imgN = 0, vidN = 0;
    const atts = [];
    for (const f of files) {
      if (!f) continue;
      if (f.kind === 'video') {
        if (vidN >= 1) continue;
        const url = String(f.url || '');
        if (!/^\/api\/bug-files\/b[\w.-]+\.(mp4|webm|mov)$/.test(url)) continue;
        vidN++;
        atts.push({ kind: 'video', url, name: String(f.name || 'video.mp4').slice(0, 60) });
      } else {
        if (imgN >= 2) continue;
        if (typeof f.data !== 'string' || f.data.length >= 5e5 || !/^data:image\//.test(f.data)) continue;
        imgN++;
        atts.push({ kind: 'image', name: String(f.name || 'screenshot.png').slice(0, 60), data: f.data });
      }
    }
    const bug = {
      id: bugIdOf(n),
      title,
      module: String(body.module || '游戏本体').slice(0, 40),
      desc: String(body.desc || '').slice(0, 2000),
      steps: String(body.steps || '').slice(0, 2000),
      expected: String(body.expected || '').slice(0, 600),
      actual: String(body.actual || '').slice(0, 600),
      browser: String(body.browser || '').slice(0, 80),
      device: String(body.device || '').slice(0, 80),
      version: String(body.version || '').slice(0, 40),
      severity: sev,
      status: 'open',
      votes: 0,
      voters: [],
      reporter: String(body.reporter || '匿名玩家').trim().slice(0, 24),
      clientId: String(body.clientId || '').slice(0, 64),
      createdAt: bugNow(),
      updatedAt: bugNow(),
      comments: [],
      attachments: atts,
      timeline: [{ at: bugNow(), text: '创建了这个 Bug' }]
    };
    const arr = await bugAll();
    arr.unshift(bug);
    await bugSave(arr);
    console.log('[Bug] 新增 ' + bug.id + ' ' + title);
    return json(res, 200, { ok: true, bug: { id: bug.id, title: bug.title } });
  }

  const bugMatch = accPath.match(/^\/api\/bugs\/(WEB-\d+)(?:\/(vote|comment|status))?$/);
  if (bugMatch) {
    const id = bugMatch[1];
    const action = bugMatch[2] || '';
    const arr = await bugAll();
    const bug = arr.find(b => b.id === id);
    if (!bug) return json(res, 404, { ok: false, error: 'Bug 不存在' });
    if (!action && req.method === 'GET') return json(res, 200, { ok: true, bug });
    if (action === 'vote' && req.method === 'POST') {
      const body = await readBody(req, 1e4);
      const cid = String(body.clientId || '').slice(0, 64);
      if (!cid) return json(res, 400, { ok: false, error: '缺少 clientId' });
      bug.voters = Array.isArray(bug.voters) ? bug.voters : [];
      const voted = bug.voters.includes(cid);
      if (voted) { bug.voters = bug.voters.filter(v => v !== cid); bug.votes = Math.max(0, (bug.votes || 0) - 1); }
      else { bug.voters.push(cid); bug.votes = (bug.votes || 0) + 1; }
      bug.updatedAt = bugNow();
      await bugSave(arr);
      return json(res, 200, { ok: true, votes: bug.votes, voted: !voted });
    }
    if (action === 'comment' && req.method === 'POST') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      if (!bugRateOk(ip)) return json(res, 429, { ok: false, error: '评论太频繁' });
      const body = await readBody(req, 2e4);
      const text = String(body.text || '').trim().slice(0, 1000);
      if (!text) return json(res, 400, { ok: false, error: '评论不能为空' });
      bug.comments = bug.comments || [];
      bug.comments.push({ by: String(body.name || '匿名玩家').slice(0, 24), text, at: bugNow() });
      bug.updatedAt = bugNow();
      await bugSave(arr);
      return json(res, 200, { ok: true, comments: bug.comments.length });
    }
    if (action === 'status' && req.method === 'POST') {
      const body = await readBody(req, 1e4);
      const k = String(body.key || req.headers['x-admin-key'] || accUrl.searchParams.get('key') || '');
      if (k !== ADMIN_KEY) return json(res, 403, { ok: false, error: '需要管理密钥' });
      const st = String(body.status || '');
      if (!BUG_STATUS.includes(st)) return json(res, 400, { ok: false, error: '状态不合法' });
      bug.status = st;
      bug.updatedAt = bugNow();
      bug.timeline = bug.timeline || [];
      bug.timeline.push({ at: bugNow(), text: '状态改为 ' + st });
      await bugSave(arr);
      return json(res, 200, { ok: true, status: st });
    }
    return json(res, 405, { ok: false, error: '方法不支持' });
  }

  const BUG_MEDIA_DIR = path.join(DATA_DIR, 'bugmedia');
  try { fs.mkdirSync(BUG_MEDIA_DIR, { recursive: true }); } catch (e) {}

  if (accPath === '/api/bug-files' && req.method === 'POST') {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (!bugRateOk(ip)) return json(res, 429, { ok: false, error: '上传太频繁，请稍后再试' });
    const body = await readBody(req, 10e6);
    const dataUrl = String(body.data || '');
    const m = dataUrl.match(/^data:(video\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i);
    if (!m) return json(res, 400, { ok: false, error: '只支持 mp4 / webm / mov 视频' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 6 * 1024 * 1024) return json(res, 413, { ok: false, error: '视频太大（上限 6MB，建议录 10 秒以内）' });
    const mime = m[1].toLowerCase();
    const ext = mime.indexOf('webm') >= 0 ? '.webm' : mime.indexOf('quicktime') >= 0 ? '.mov' : '.mp4';
    const fname = 'b' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + ext;
    try { fs.writeFileSync(path.join(BUG_MEDIA_DIR, fname), buf); }
    catch (e) { return json(res, 500, { ok: false, error: '存储失败' }); }
    console.log('[Bug] 视频上传 ' + fname + ' ' + Math.round(buf.length / 1024) + 'KB');
    return json(res, 200, { ok: true, url: '/api/bug-files/' + fname, size: buf.length });
  }

  if (accPath.indexOf('/api/bug-files/') === 0 && req.method === 'GET') {
    const file = path.basename(accPath.slice('/api/bug-files/'.length));
    if (!/^b[\w.-]+\.(mp4|webm|mov)$/.test(file)) return json(res, 404, { ok: false, error: '文件不存在' });
    const full = path.join(BUG_MEDIA_DIR, file);
    if (!fs.existsSync(full)) return json(res, 404, { ok: false, error: '文件不存在' });
    const stat = fs.statSync(full);
    const type = /\.webm$/.test(file) ? 'video/webm' : /\.mov$/.test(file) ? 'video/quicktime' : 'video/mp4';
    const range = String(req.headers.range || '');
    const rm = /bytes=(\d*)-(\d*)/.exec(range);
    if (rm) {
      const start = rm[1] ? parseInt(rm[1], 10) : 0;
      let end = rm[2] ? parseInt(rm[2], 10) : stat.size - 1;
      if (!isFinite(start) || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
        return res.end();
      }
      end = Math.min(end, stat.size - 1);
      res.writeHead(206, {
        'Content-Type': type, 'Content-Length': end - start + 1,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size,
        'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*'
      });
      return fs.createReadStream(full, { start, end }).pipe(res);
    }
    res.writeHead(200, {
      'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*'
    });
    return fs.createReadStream(full).pipe(res);
  }

  // ==== 分区一：单人游戏（按登录账号读取）====
  if (accPath === '/api/sp/load' || accPath === '/api/sp/save') {
    const uuid = String(accUrl.searchParams.get('uuid') || '').trim();
    const api = String(accUrl.searchParams.get('api') || '').trim();
    if (!uuid) return json(res, 400, { ok: false, error: '缺少 uuid' });
    const acc = await accountByUuid(uuid);
    if (!acc) return json(res, 404, { ok: false, error: '账号不存在，请先登录' });
    if (!api || api !== acc.api) return json(res, 403, { ok: false, error: '登录凭证已失效，请重新登录' });
    const key = PART_SP + acc.uuid;
    // 单人存档已改为不上云：写入直接忽略，不再落库
    if (req.method === 'PUT' || req.method === 'POST') {
      return json(res, 200, { ok: true, disabled: true, note: '单人存档不再上传服务器' });
    }
    if (req.method === 'GET') {
      try {
        const raw = await Store.get(key);
        return json(res, 200, { ok: true, partition: 'single-player', data: raw ? JSON.parse(raw) : null });
      } catch (e) { return json(res, 500, { ok: false, error: e && e.message }); }
    }
    if (req.method === 'PUT') {
      const body = await readBody(req, 4e6);
      await Store.put(key, JSON.stringify(body && body.data !== undefined ? body.data : null));
      return json(res, 200, { ok: true, partition: 'single-player' });
    }
    return json(res, 405, { ok: false, error: 'method not allowed' });
  }

  // ==== 分区二：多人游戏（服务器凭证隔离）====
  // 凭证可走 ?token= 或请求头 X-Server-Token；文件名必须含同一凭证才可读
  const srvToken = String(accUrl.searchParams.get('token') || req.headers['x-server-token'] || '').trim();
  if (accPath === '/api/mp/servers' && req.method === 'GET') {
    if (accUrl.searchParams.get('key') !== ADMIN_KEY) return json(res, 403, { ok: false, error: '管理密钥错误' });
    return json(res, 200, { ok: true, partition: 'multiplayer', servers: srvList() });
  }
  if (accPath === '/api/mp/files' && req.method === 'GET') {
    if (!srvTokenValid(srvToken)) return json(res, 403, { ok: false, error: '服务器凭证无效' });
    const all = await mpListNames();
    const names = all.filter(n => n.indexOf(srvToken) === 0 || n.indexOf(srvToken) >= 0);
    return json(res, 200, { ok: true, partition: 'multiplayer', token: srvToken, files: names });
  }
  if (accPath === '/api/mp/file') {
    if (!srvTokenValid(srvToken)) return json(res, 403, { ok: false, error: '服务器凭证无效' });
    let name = String(accUrl.searchParams.get('name') || '').trim();
    if (!name) return json(res, 400, { ok: false, error: '缺少文件名' });
    if (req.method === 'GET') {
      if (name.indexOf(srvToken) < 0) return json(res, 403, { ok: false, error: '文件名与服务器凭证不匹配' });
      const raw = await Store.get(PART_MP + name);
      if (!raw) return json(res, 404, { ok: false, error: '文件不存在' });
      return json(res, 200, { ok: true, partition: 'multiplayer', name, data: raw });
    }
    if (req.method === 'PUT') {
      if (name.indexOf(srvToken) < 0) name = mpFileName(srvToken, name);
      if (!/^[A-Za-z0-9_\-.\u4e00-\u9fa5]{1,120}$/.test(name)) return json(res, 400, { ok: false, error: '文件名不合法' });
      const body = await readBody(req, 4e6);
      await Store.put(PART_MP + name, JSON.stringify(body && body.data !== undefined ? body.data : null));
      await mpAddIndex(name);
      return json(res, 200, { ok: true, partition: 'multiplayer', name });
    }
    return json(res, 405, { ok: false, error: 'method not allowed' });
  }

  // ===== 注册邮箱验证码 =====
  // POST /api/acc/send-code { email } → 发 6 位验证码（10 分钟有效，60 秒内不可重发）
  if (accPath === '/api/acc/send-code' && req.method === 'POST') {
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { ok: false, error: '邮箱格式不正确' });
    if (await readAccount(email)) return json(res, 409, { ok: false, error: '该邮箱已注册，请直接登录' });
    const now = Date.now();
    const prev = await readCodeRec(email);
    if (prev && now - (prev.sentAt || 0) < CODE_RESEND_MS) {
      return json(res, 429, { ok: false, error: '发送太频繁，请 ' + Math.ceil((CODE_RESEND_MS - (now - prev.sentAt)) / 1000) + ' 秒后再试' });
    }
    const ip = (req.socket && req.socket.remoteAddress) || '';
    if (!ipAllowCode(ip)) return json(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' });

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const dev = !mailConfigured();
    let mailed = false;
    let failMsg = '';
    if (!dev) {
      try {
        await sendMail(email, 'Minecraft JS',
          '尊敬的用户您好\n' +
          '您正在注册 Minecraft JS 游戏，验证码是：' + code + '\n' +
          '如果您并没有注册请忽视这封邮件\n' +
          '验证码 10 分钟内有效，请尽快注册，谢谢\n' +
          '—— Minecraft JS 客服团队');
        mailed = true;
      } catch (e) {
        failMsg = String((e && (e.message || e)) || '未知错误');
        console.error('[验证码] 发送失败：' + (e && (e.code ? ('[' + e.code + '] ') : '') + (e.message || String(e))));
      }
    } else {
      console.log('[验证码] 邮件服务未配置，' + email + ' 的验证码是 ' + code);
    }
    await Store.put(codeKeyOf(email), JSON.stringify({ code, exp: now + CODE_TTL_MS, sentAt: now, tries: 0 }));
    const out = { ok: true, mailed, ttl: Math.round(CODE_TTL_MS / 60000) };
    if (!mailed) {
      out.hint = dev
        ? ('邮件服务未配置（SMTP 端口在 Railway 被封；填 BREVO_API_KEY / MAILJET_API_KEY / SMTP2GO_API_KEY / ELASTICEMAIL_API_KEY 任一即可）')
        : ('邮件通道发送失败：' + failMsg.slice(0, 120));
      if (CODE_ECHO) out.devCode = code;
    }
    return json(res, 200, out);
  }

  // 注册：POST /api/acc/register { email, password, username, code }
  if (accPath === '/api/acc/register' && req.method === 'POST') {
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const username = String(body.username || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { ok: false, error: '邮箱格式不正确' });
    if (password.length < 6) return json(res, 400, { ok: false, error: '密码至少 6 位' });
    if (username.length < 2 || username.length > 16) return json(res, 400, { ok: false, error: '用户名需要 2-16 个字符' });
    const code = String(body.code || '').trim();
    const rec = await readCodeRec(email);
    if (!rec) return json(res, 400, { ok: false, error: '请先获取邮箱验证码' });
    if (Date.now() > (rec.exp || 0)) return json(res, 400, { ok: false, error: '验证码已过期，请重新获取' });
    if ((rec.tries || 0) >= 6) return json(res, 400, { ok: false, error: '验证码错误次数过多，请重新获取' });
    if (rec.code !== code) {
      rec.tries = (rec.tries || 0) + 1;
      await Store.put(codeKeyOf(email), JSON.stringify(rec));
      return json(res, 400, { ok: false, error: '邮箱验证码不正确' });
    }
    if (await readAccount(email)) return json(res, 409, { ok: false, error: '该邮箱已注册' });
    await Store.del(codeKeyOf(email));
    const acc = {
      email, username,
      password: hashPassword(password),
      uuid: crypto.randomUUID(),
      api: newApiKey(),
      created: Date.now(),
      banned: false, bannedAt: 0, bannedReason: '',
      cape: '', capeAt: 0,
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

  // 披风：POST /api/acc/cape { key, email, cape }（管理台发放，立即推给在线玩家）
  if (accPath === '/api/acc/cape' && req.method === 'POST') {
    const body = await readBody(req);
    if (String(body.key || '') !== ADMIN_KEY) return json(res, 403, { ok: false, error: '管理密钥错误' });
    const acc = await readAccount(String(body.email || ''));
    if (!acc) return json(res, 404, { ok: false, error: '账号不存在' });
    const cape = String(body.cape || '').trim().slice(0, 24);
    acc.cape = cape;
    acc.capeAt = cape ? Date.now() : 0;
    await writeAccount(acc);
    const pushed = sendCapeToUuid(acc.uuid, cape);
    console.log('[账号] 披风 ' + acc.username + ' → ' + (cape || '（无）') + '，推送 ' + pushed + ' 个连接');
    return json(res, 200, { ok: true, account: publicAcc(acc), pushed });
  }

  // 反作弊上报：POST /api/anticheat/report { email, uuid, api, evidence }
  // 游戏端检测到浏览器外挂扩展（WEN CLIENT）后自动上报，命中即封禁账号，只能由管理台手动解封
  if (accPath === '/api/anticheat/report' && req.method === 'POST') {
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const acc = await readAccount(email);
    if (!acc) return json(res, 200, { ok: false, error: '账号不存在' });
    if (!acc.uuid || String(body.uuid || '') !== acc.uuid) return json(res, 403, { ok: false, error: '账号校验失败' });
    if (!acc.api || String(body.api || '') !== acc.api) return json(res, 403, { ok: false, error: '账号校验失败' });
    const evidence = String(body.evidence || 'WEN CLIENT').slice(0, 160);
    if (!acc.banned) {
      acc.banned = true;
      acc.bannedAt = Date.now();
      acc.bannedReason = '检测到外挂扩展（WEN CLIENT）- 需管理台手动解封';
      acc.cheatAt = Date.now();
      acc.cheatEvidence = evidence;
      await writeAccount(acc);
    }
    const kicked = kickByUuid(acc.uuid, acc.bannedReason || '账号已被封禁');
    console.log('[反作弊] ' + acc.username + ' <' + acc.email + '> 检测到外挂：' + evidence + '，已封禁，踢出 ' + kicked + ' 个连接');
    return json(res, 200, { ok: true, banned: true, kicked, account: publicAcc(acc) });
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

// ==== 房间级背景音乐（全房间同步随机轮播）====
// 时长用 ffprobe 提前量好（秒），服务器据此决定下一首什么时候切
const BGM_TRACKS = [
  ['an_ordinary_day.ogg', 331], ['calm1.ogg', 261], ['calm2.ogg', 202], ['calm3.ogg', 230],
  ['comforting_memories.ogg', 275], ['floating_dream.ogg', 205], ['hal1.ogg', 209], ['hal2.ogg', 188],
  ['hal3.ogg', 191], ['hal4.ogg', 255], ['infinite_amethyst.ogg', 272], ['left_to_bloom.ogg', 343],
  ['nuance1.ogg', 61], ['nuance2.ogg', 70], ['one_more_day.ogg', 279], ['piano1.ogg', 68],
  ['piano2.ogg', 90], ['piano3.ogg', 281], ['stand_tall.ogg', 308], ['wending.ogg', 315],
  ['creative/creative1.ogg', 383], ['creative/creative2.ogg', 332], ['creative/creative3.ogg', 362],
  ['creative/creative4.ogg', 310], ['creative/creative5.ogg', 497], ['creative/creative6.ogg', 515],
  ['nether/nether1.ogg', 259], ['nether/nether2.ogg', 304], ['nether/nether3.ogg', 239], ['nether/nether4.ogg', 280],
  ['nether/crimson_forest/chrysopoeia.ogg', 303], ['nether/nether_wastes/rubedo.ogg', 312],
  ['nether/soulsand_valley/so_below.ogg', 319], ['water/axolotl.ogg', 303], ['water/dragon_fish.ogg', 372],
  ['water/shuniji.ogg', 244], ['end/end.ogg', 905], ['end/boss.ogg', 344], ['end/credits.ogg', 603]
];
function bgmNextTrack(room) {
  if (!room.bgmQueue || !room.bgmQueue.length) {
    // 洗牌，保证一轮内不重复
    const pool = BGM_TRACKS.slice();
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = pool[i]; pool[i] = pool[j]; pool[j] = t;
    }
    if (room.bgmLast && pool[0][0] === room.bgmLast) { pool.push(pool.shift()); }
    room.bgmQueue = pool;
  }
  return room.bgmQueue.shift();
}
function bgmStart(room) {
  const [track, sec] = bgmNextTrack(room);
  const now = Date.now();
  room.bgm = { track, startedAt: now, endsAt: now + Math.round(sec * 1000), duration: sec };
  room.bgmLast = track;
  broadcast(room, { type: 'bgm', track, startedAt: room.bgm.startedAt, endsAt: room.bgm.endsAt, duration: sec });
  console.log(`[${room.code}] 背景音乐：${track}`);
}
function bgmStop(room) {
  room.bgm = null;
  broadcast(room, { type: 'bgmStop' });
}
// 每 10 秒巡检一次：清掉已断开但还挂在房间里的“幽灵”玩家（避免别人一直对空气建语音连接）
setInterval(() => {
  for (const room of allRooms()) {
    try {
      room.players.forEach((p, id) => {
        const ws = p && p.ws;
        if (!ws || ws.readyState !== 1) {
          room.players.delete(id);
          broadcast(room, { type: 'playerLeft', id });
          console.log(`[${room.code}] 清理掉线玩家 ${p && p.name}(${id})`);
        }
      });
    } catch (e) {}
  }
}, 10000);

// 每 4 秒巡检一次：没歌就起一首，放完就换下一首；房间没人就停
setInterval(() => {
  for (const room of allRooms()) {
    try {
      if (room.players.size === 0) { if (room.bgm) { room.bgm = null; } continue; }
      if (!room.bgm) { bgmStart(room); continue; }
      if (Date.now() > room.bgm.endsAt + 2000) bgmStart(room);
    } catch (e) {}
  }
}, 4000);

// ==== 每台玩家服务器独立分区：mp/<服务器凭证>/ ====
// 分区分三种文件：meta.json（分区信息）、world.json（最新存档，兼容读取）、world-<seq>.json（最近一次快照）
const PART_DYN = token => PART_MP + String(token) + '/';
const SNAPSHOT_INTERVAL = Number(process.env.SNAPSHOT_MS) || (5 * 60 * 1000);   // 默认每 5 分钟自动上传一次存档
function dynKeys(token, seq) {
  const base = PART_DYN(token);
  return {
    base,
    meta: base + 'meta.json',
    live: base + 'world.json',
    snap: seq ? base + 'world-' + seq + '.json' : null
  };
}
async function readDynMeta(token) {
  const k = dynKeys(token);
  const raw = await Store.get(k.meta);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

// 购买成功时立刻建分区（meta + 初始空快照），保证分区存在
async function createSrvPartition(rec, room) {
  const k = dynKeys(rec.token);
  const now = Date.now();
  const meta = {
    code: rec.code, name: rec.name, owner: rec.owner || '', token: rec.token,
    partition: k.base, createdAt: rec.created || now, seq: 0,
    lastSnapshotAt: null, lastReason: null, blocks: 0, snapshotInterval: SNAPSHOT_INTERVAL
  };
  await Store.put(k.meta, JSON.stringify(meta));
  await Store.put(k.live, JSON.stringify(Array.from((room && room.blocks ? room.blocks : new Map()).entries())));
  await snapshotSrv(rec, room, 'create');
  console.log('[分区] 已创建 ' + k.base + '（' + rec.code + '）');
  return readDynMeta(rec.token);
}

// 拍一次快照：写 world-<seq>.json 与 world.json，并删掉上一份 world-<seq-1>.json
async function snapshotSrv(rec, room, reason) {
  const token = rec.token;
  if (!token) return null;
  const prev = (await readDynMeta(token)) || { seq: 0 };
  const seq = (prev.seq || 0) + 1;
  const k = dynKeys(token, seq);
  const blocks = room ? Array.from(room.blocks.entries()) : [];
  const payload = {
    code: rec.code, name: rec.name, seq, at: Date.now(), reason: reason || 'auto',
    blocks, count: blocks.length
  };
  await Store.put(k.snap, JSON.stringify(payload));
  await Store.put(k.live, JSON.stringify(blocks));
  // 旧存档删除：只保留最新一份快照
  if (seq > 1) {
    try { await Store.del(dynKeys(token, seq - 1).snap); } catch (e) {}
  }
  const meta = {
    code: rec.code, name: rec.name, owner: rec.owner || '', token,
    partition: k.base, createdAt: prev.createdAt || rec.created || Date.now(), seq,
    lastSnapshotAt: payload.at, lastReason: payload.reason, blocks: blocks.length,
    snapshotInterval: SNAPSHOT_INTERVAL
  };
  await Store.put(k.meta, JSON.stringify(meta));
  return payload;
}

// 房间方块存档写进多人分区：mp/<服务器凭证>_world.json
function scheduleRoomSave(room) {
  const token = room.token || SRV_TOKENS[room.code];
  if (!token) return;
  // 自建服写自己的独立分区，官方两服仍写共用分区
  const key = room.dyn ? dynKeys(token).live : PART_MP + mpFileName(token, 'world.json');
  Store.scheduleSave(key, () => Array.from(room.blocks.entries()));
  if (!room.dyn) {
    mpAddIndex(mpFileName(token, 'world.json')).catch(e => console.error('多人分区索引写入失败', e && e.message));
  }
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

/* ================= Scratch / 通用联机房间（积木编程网站） ================= */
const SCRATCH_ROOMS = new Map(); // code -> { members: Map<sid,{ws,name}>, state:null }
let scratchSidCounter = 0;
const SCRATCH_MAX_STATE = 200 * 1024; // 单条状态/事件上限 200KB

function scratchLeave(ws) {
  const code = ws._scratchRoom, sid = ws._scratchSid;
  if (!code) return;
  const room = SCRATCH_ROOMS.get(code);
  if (room && sid) {
    room.members.delete(sid);
    room.members.forEach((o) => {
      if (o.ws.readyState === 1) { try { o.ws.send(JSON.stringify({ type: 'scratch:member', sid, left: true })); } catch (e) {} }
    });
    if (room.members.size === 0) SCRATCH_ROOMS.delete(code);
  }
  ws._scratchRoom = null;
  ws._scratchSid = null;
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
    // 自建服最后一名玩家离开时补一次快照
    if (room.dyn && room.players.size === 0) {
      const rec = DYN_SERVERS.get(room.code);
      if (rec) snapshotSrv(rec, room, 'empty').catch(e => console.error('离开快照失败', e && e.message));
    }
  }
  ws._room = null;
  ws._playerId = null;
}


/* ================= 公网中继（开服器 → 本后端 → 玩家） =================
 * 开服器不再做 UPnP 端口映射，改为主动连到这里：
 *   开服器：wss://<本后端>/relay/host?code=WENxxxx&email=..&uuid=..&name=..
 *   玩家  ：wss://<本后端>/relay/join?code=WENxxxx
 * 双方都只是「管道」，真正的游戏逻辑仍然跑在开服器本机的后端里。
 */
const RELAY_HOSTS = new Map(); // code -> { ws, code, email, name, at, sessions: Map<sid, playerWs>, total, peak }
let relaySidCounter = 0;
const RELAY_MAX_PLAYERS = 40;

function relayParse(req) {
  try { return new URL(String(req && req.url || '/'), 'http://relay.local').searchParams; }
  catch (e) { return new URLSearchParams(); }
}

// ===== 直播间语音：管理台（广播端）→ 所有玩家（接收端），二进制 PCM 直转 =====
function liveAudioAttach(ws, req) {
  global.__liveAudioListeners = global.__liveAudioListeners || new Set();
  global.__liveAudioBroadcasters = global.__liveAudioBroadcasters || new Set();
  let role = 'listen', key = '';
  try {
    const u = new URL(String(req.url || '/'), 'http://local');
    role = String(u.searchParams.get('role') || 'listen');
    key = String(u.searchParams.get('key') || '');
  } catch (e) {}
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  if (role === 'broadcast') {
    if (key !== ADMIN_KEY) { try { ws.close(4003, 'need admin key'); } catch (e) {} return; }
    global.__liveAudioBroadcasters.add(ws);
    ws.on('message', (raw) => {
      if (typeof raw === 'string') return;
      const buf = raw;
      global.__liveAudioLast = Date.now();
      global.__liveAudioBytes = (global.__liveAudioBytes || 0) + buf.length;
      for (const c of global.__liveAudioListeners) {
        if (c.readyState === 1) { try { c.send(buf, { binary: true }); } catch (e) {} }
      }
    });
    const drop = () => { global.__liveAudioBroadcasters.delete(ws); };
    ws.on('close', drop); ws.on('error', drop);
    try { ws.send(JSON.stringify({ type: 'ready', role: 'broadcast' })); } catch (e) {}
    return;
  }
  global.__liveAudioListeners.add(ws);
  ws.on('message', () => {});
  const drop = () => { global.__liveAudioListeners.delete(ws); };
  ws.on('close', drop); ws.on('error', drop);
  try { ws.send(JSON.stringify({ type: 'ready', role: 'listen' })); } catch (e) {}
}

function relayHostAttach(ws, req) {
  const q = relayParse(req);
  const code = String(q.get('code') || '').trim().toUpperCase();
  const email = String(q.get('email') || '').trim().toLowerCase();
  const uuid = String(q.get('uuid') || '').trim();
  const name = String(q.get('name') || '').slice(0, 40);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  if (!/^[A-Z0-9_-]{3,32}$/.test(code)) {
    send(ws, { t: 'error', reason: '服务器编号不合法' }); try { ws.close(4002, 'bad code'); } catch (e) {}
    return;
  }

  (async () => {
    if (!email) {
      send(ws, { t: 'error', reason: '请先在开服器里登录游戏账号' });
      try { ws.close(4003, 'need login'); } catch (e) {}
      return;
    }
    const acc = await readAccount(email);
    if (!acc) {
      send(ws, { t: 'error', reason: '账号不存在，请重新登录' });
      try { ws.close(4003, 'no account'); } catch (e) {}
      return;
    }
    if (acc.banned) {
      send(ws, { t: 'error', reason: '该账号已被封禁，无法开服' });
      try { ws.close(4001, 'banned'); } catch (e) {}
      return;
    }
    if (uuid && acc.uuid && uuid !== acc.uuid) {
      send(ws, { t: 'error', reason: '账号校验失败，请重新登录' });
      try { ws.close(4003, 'uuid mismatch'); } catch (e) {}
      return;
    }

    const old = RELAY_HOSTS.get(code);
    if (old && old.ws && old.ws.readyState === 1) {
      if (old.email !== email) {
        send(ws, { t: 'error', reason: '这个编号已被别人占用，请换一个编号' });
        try { ws.close(4005, 'code taken'); } catch (e) {}
        return;
      }
      send(old.ws, { t: 'evict' });
      try { old.ws.close(4000, 'replaced'); } catch (e) {}
    }

    const rec = { ws, code, email, name: name || acc.username || email, at: Date.now(), sessions: new Map(), total: 0, peak: 0 };
    RELAY_HOSTS.set(code, rec);
    console.log(`[中继] 开服器上线 ${code}（${email}）`);
    send(ws, { t: 'ready', code, players: 0, max: RELAY_MAX_PLAYERS });

    ws.on('message', raw => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      if (!m || typeof m.t !== 'string') return;
      if (m.t === 'data') {
        const p = rec.sessions.get(m.sid);
        if (p && p.readyState === 1) { try { p.send(String(m.d == null ? '' : m.d)); } catch (e) {} }
      } else if (m.t === 'close') {
        const p = rec.sessions.get(m.sid);
        rec.sessions.delete(m.sid);
        if (p) { try { p.close(1000, 'closed by host'); } catch (e) {} }
      } else if (m.t === 'kick') {
        // 服主把人踢下线
        const p = rec.sessions.get(m.sid);
        rec.sessions.delete(m.sid);
        if (p) { try { p.close(4009, 'kicked'); } catch (e) {} }
      }
    });

    ws.on('close', () => {
      if (RELAY_HOSTS.get(code) === rec) RELAY_HOSTS.delete(code);
      rec.sessions.forEach(p => { try { p.close(4003, 'host offline'); } catch (e) {} });
      rec.sessions.clear();
      console.log(`[中继] 开服器下线 ${code}`);
    });
    ws.on('error', () => {});
  })().catch(e => { console.error('[中继] 开服器接入失败', e && e.message); });
}

function relayJoin(ws, req) {
  const q = relayParse(req);
  const code = String(q.get('code') || '').trim().toUpperCase();
  const rec = RELAY_HOSTS.get(code);
  if (!rec || !rec.ws || rec.ws.readyState !== 1) {
    send(ws, { type: 'joinError', reason: '这台服务器的开服器没有在线（编号 ' + (code || '?') + '）' });
    setTimeout(() => { try { ws.close(4004, 'host offline'); } catch (e) {} }, 60);
    return;
  }
  if (rec.sessions.size >= RELAY_MAX_PLAYERS) {
    send(ws, { type: 'joinError', reason: '这服人满了（' + RELAY_MAX_PLAYERS + ' 人）' });
    setTimeout(() => { try { ws.close(4007, 'full'); } catch (e) {} }, 60);
    return;
  }

  const sid = 's' + (++relaySidCounter) + Math.random().toString(36).slice(2, 6);
  rec.sessions.set(sid, ws);
  rec.total++;
  rec.peak = Math.max(rec.peak, rec.sessions.size);
  send(rec.ws, { t: 'open', sid, ip: (req.socket && req.socket.remoteAddress) || '' });
  send(rec.ws, { t: 'players', n: rec.sessions.size });
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    if (rec.ws.readyState !== 1) return;
    try { rec.ws.send(JSON.stringify({ t: 'data', sid, d: raw.toString() })); } catch (e) {}
  });
  const drop = () => {
    if (rec.sessions.get(sid) === ws) {
      rec.sessions.delete(sid);
      if (rec.ws.readyState === 1) {
        try { rec.ws.send(JSON.stringify({ t: 'close', sid })); } catch (e) {}
        try { rec.ws.send(JSON.stringify({ t: 'players', n: rec.sessions.size })); } catch (e) {}
      }
    }
  };
  ws.on('close', drop);
  ws.on('error', drop);
}

wss.on('connection', (ws, req) => {
  // 公网中继通道：/relay/host（开服器）与 /relay/join（玩家），不走房间逻辑
  const _relayPath = String((req && req.url) || '/');
  if (_relayPath.startsWith('/relay/host')) return relayHostAttach(ws, req);
  if (_relayPath.startsWith('/relay/join')) return relayJoin(ws, req);
  if (_relayPath.startsWith('/live-audio')) return liveAudioAttach(ws, req);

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
        // 从机：把玩家引导到当前主机，别在这边开第二份世界
        if (!isLeader && leaderInfo && leaderInfo.url && leaderInfo.url !== PUBLIC_HOST) {
          send(ws, { type: 'redirect', url: leaderInfo.url, reason: '当前实例为备用节点' });
          return;
        }
        const room = ROOMS[msg.code] || DYN_ROOMS.get(msg.code) || autoRoom(String(msg.code || '').slice(0, 32));
        if (!room) { send(ws, { type: 'joinError', reason: '服务器不存在' }); return; }
        if (room.dyn && room.config && room.config.expires && Date.now() > room.config.expires) {
          send(ws, { type: 'joinError', reason: '该服务器已到期，请联系服主续费' }); return;
        }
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
        // 房间第一个人进来就开一首，之后所有人共用一个播放列表
        if (room.players.size === 1 && !room.bgm) { try { bgmStart(room); } catch (e) {} }

        // 当前房间方块快照（[[key, type], ...]）
        const blocks = Array.from(room.blocks.entries());
        send(ws, {
          type: 'joined',
          playerId: id,
          room: roomInfo(room),
          config: room.config || null,
          players: Array.from(room.players.values()).map(publicPlayer),
          blocks,
          music: room.music || null,   // 进服时正在放的唱片，直接从对应进度接着放
          bgm: room.bgm ? { track: room.bgm.track, startedAt: room.bgm.startedAt, endsAt: room.bgm.endsAt, duration: room.bgm.duration } : null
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
        scheduleRoomSave(room);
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
        scheduleRoomSave(room);
        broadcast(room, { type: 'blockPlaced', x, y, z, blockType });
        break;
      }

      case 'sound': {
        const room = ws._room;
        const p = room && room.players.get(ws._playerId);
        if (!p) return;
        const pre = (msg.pre === 'dig' || msg.pre === 'step') ? msg.pre : null;
        if (!pre) return;
        const mat = String(msg.mat || '').toLowerCase().replace(/[^a-z_]/g, '').slice(0, 16);
        if (!mat) return;
        const x = Number(msg.x), y = Number(msg.y), z = Number(msg.z);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
        // 频率限制：每人每秒最多 20 条音效
        const now = Date.now();
        if (!p._sndTs || now - p._sndTs > 1000) { p._sndTs = now; p._sndCount = 0; }
        if (++p._sndCount > 20) return;
        broadcast(room, { type: 'sound', id: p.id, name: p.name, pre, mat, x, y, z }, p.id);
        break;
      }

      case 'music': {
        const room = ws._room;
        const p = room && room.players.get(ws._playerId);
        if (!p) return;
        const key = String(msg.key || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 24);
        if (!key) return;
        const x = Number(msg.x), y = Number(msg.y), z = Number(msg.z);
        room.music = {
          key, x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0, z: Number.isFinite(z) ? z : 0,
          startedAt: Date.now(), playerId: p.id, playerName: p.name
        };
        broadcast(room, {
          type: 'music', id: p.id, name: p.name, key,
          x: room.music.x, y: room.music.y, z: room.music.z, startedAt: room.music.startedAt
        }, p.id);
        break;
      }

      case 'musicStop': {
        const room = ws._room;
        if (!room) return;
        room.music = null;
        broadcast(room, { type: 'musicStop' });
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

      // 语音信令中转：offer / answer / candidate 只发给同房间的目标玩家
      // 语音广播：广播端发 PCM 帧，服务器原样转发给同房间所有其他人（接收端不用做任何操作）
      case 'voice': {
        const room = ws._room;
        const p = room && room.players.get(ws._playerId);
        if (!p || typeof msg.data !== 'string') return;
        if (msg.data.length > 8000) return;           // 单帧上限，防滥用
        const now = Date.now();
        p.voiceWin = p.voiceWin || { t: now, n: 0 };
        if (now - p.voiceWin.t > 1000) { p.voiceWin.t = now; p.voiceWin.n = 0; }
        if (++p.voiceWin.n > 80) return;              // 每秒最多 80 帧
        const out = JSON.stringify({ type: 'voice', from: p.id, seq: msg.seq || 0, data: msg.data });
        room.players.forEach((other) => {
          if (other.id === p.id) return;
          if (other.ws.readyState === 1) other.ws.send(out);
        });
        break;
      }

      case 'rtc': {
        const room = ws._room;
        const p = room && room.players.get(ws._playerId);
        if (!p || !msg.to) return;
        const target = room.players.get(String(msg.to));
        if (!target || target.id === p.id) return;
        send(target.ws, { type: 'rtc', from: p.id, data: msg.data || null });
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

      // ===== Scratch 积木编程网站：通用房间转发 =====
      case 'scratch:join': {
        const code = String(msg.code || '').slice(0, 24).toUpperCase();
        if (!code) return;
        scratchLeave(ws);
        let room = SCRATCH_ROOMS.get(code);
        if (!room) { room = { members: new Map(), state: null }; SCRATCH_ROOMS.set(code, room); }
        const sid = 's_' + (++scratchSidCounter) + '_' + Math.random().toString(36).slice(2, 6);
        const name = sanitizeName(msg.name || '玩家');
        room.members.set(sid, { ws, name });
        ws._scratchRoom = code;
        ws._scratchSid = sid;
        send(ws, {
          type: 'scratch:joined', sid, code, state: room.state,
          members: Array.from(room.members, ([id, m]) => ({ sid: id, name: m.name }))
        });
        room.members.forEach((o, id) => {
          if (id !== sid && o.ws.readyState === 1) { try { o.ws.send(JSON.stringify({ type: 'scratch:member', sid, name, left: false })); } catch (e) {} }
        });
        break;
      }
      case 'scratch:state': {
        const room = ws._scratchRoom && SCRATCH_ROOMS.get(ws._scratchRoom);
        if (!room) return;
        if (typeof msg.state === 'object' && msg.state != null) {
          if (JSON.stringify(msg.state).length > SCRATCH_MAX_STATE) return;
          room.state = msg.state;
        }
        const payload = { type: 'scratch:state', sid: ws._scratchSid, state: room.state };
        room.members.forEach((o, id) => {
          if (id !== ws._scratchSid && o.ws.readyState === 1) { try { o.ws.send(JSON.stringify(payload)); } catch (e) {} }
        });
        break;
      }
      case 'scratch:event': {
        const room = ws._scratchRoom && SCRATCH_ROOMS.get(ws._scratchRoom);
        if (!room) return;
        if (msg.event != null && JSON.stringify(msg.event).length > SCRATCH_MAX_STATE) return;
        const payload = { type: 'scratch:event', sid: ws._scratchSid, event: msg.event ?? null };
        room.members.forEach((o, id) => {
          if (id !== ws._scratchSid && o.ws.readyState === 1) { try { o.ws.send(JSON.stringify(payload)); } catch (e) {} }
        });
        break;
      }
      case 'scratch:chat': {
        const room = ws._scratchRoom && SCRATCH_ROOMS.get(ws._scratchRoom);
        if (!room) return;
        const text = sanitizeChat(msg.message);
        if (!text) break;
        const me = room.members.get(ws._scratchSid);
        const payload = { type: 'scratch:chat', sid: ws._scratchSid, name: (me && me.name) || '', message: text };
        room.members.forEach((o) => {
          if (o.ws.readyState === 1) { try { o.ws.send(JSON.stringify(payload)); } catch (e) {} }
        });
        break;
      }
    }
  });

  ws.on('close', () => { leaveRoom(ws); scratchLeave(ws); });
  ws.on('error', () => { leaveRoom(ws); scratchLeave(ws); });
});

// 启动：先初始化持久层并恢复两个房间的已修改方块，再监听端口
async function boot() {
  await Store.init();
  loadLogCfg();
  // 恢复玩家购买的服务器：配置 + 多人分区里的方块存档
  try {
    const codes = await readSrvIndex();
    for (const code of codes) {
      const rec = await readSrvRecord(code);
      if (!rec) continue;
      DYN_SERVERS.set(rec.code, rec);
      const room = buildDynRoom(rec);
      // 先读该服务器自己的分区，读不到再兼容旧的共用分区
      let raw = await Store.get(dynKeys(rec.token).live);
      if (!raw) raw = await Store.get(PART_MP + mpFileName(rec.token, 'world.json'));
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          const entries = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.blocks) ? parsed.blocks : []);
          entries.forEach(([k, v]) => room.blocks.set(k, v));
        } catch (e) {}
      }
      // 没有分区信息就补建一个（老服务器升级上来）
      if (!(await readDynMeta(rec.token))) await createSrvPartition(rec, room);
      await mpAddIndex(mpFileName(rec.token, 'world.json'));
    }
    if (DYN_SERVERS.size) console.log('已恢复玩家服务器 ' + DYN_SERVERS.size + ' 台');
  } catch (e) { console.error('玩家服务器恢复失败', e && e.message); }
  for (const room of Object.values(ROOMS)) {
    room.token = SRV_TOKENS[room.code] || room.token || '';
    try {
      let raw = room.token ? await Store.get(PART_MP + mpFileName(room.token, 'world.json')) : null;
      if (!raw) raw = await Store.get('room:' + room.code);   // 兼容旧分区
      if (raw) {
        const entries = JSON.parse(raw);
        if (Array.isArray(entries)) entries.forEach(([k, v]) => room.blocks.set(k, v));
        if (room.token) await mpAddIndex(mpFileName(room.token, 'world.json'));
        console.log(`[${room.code}] 恢复存档方块 ${room.blocks.size} 个（凭证 ${room.token}）`);
      }
    } catch (e) { console.error(`[${room.code}] 存档加载失败`, e && e.message); }
  }
  // 每 5 分钟给每台玩家服务器自动上传一次存档（只保留最新一份，旧的删除）
  setInterval(async () => {
    for (const rec of DYN_SERVERS.values()) {
      try { await snapshotSrv(rec, DYN_ROOMS.get(rec.code), 'auto'); }
      catch (e) { console.error('[分区] 自动存档失败 ' + rec.code + '：' + (e && e.message)); }
    }
  }, SNAPSHOT_INTERVAL);
  console.log('自动存档：每 ' + Math.round(SNAPSHOT_INTERVAL / 60000) + ' 分钟一次');

  startCluster();

  // Render 等平台要求绑定 0.0.0.0（全部网卡），端口读 $PORT 环境变量
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`WEN MC multiplayer backend listening on port ${PORT}`);
    console.log('Rooms:', Object.values(ROOMS).map(r => `${r.code}(${r.name}) max=${r.max}`).join(', '));
  });

  // 备用端口：Railway 自定义域名的 Target Port 可能被设成 8080/3000，
  // 这里同时监听常见端口，避免选错端口导致 502；WebSocket 升级也转发给同一个 wss。
  const ALT_PORTS = String(process.env.ALT_PORTS || '8080,3000')
    .split(',').map(s => parseInt(s.trim(), 10))
    .filter(p => p > 0 && p !== PORT);
  for (const ap of ALT_PORTS) {
    const alt = http.createServer(httpServer.listeners('request')[0]);
    alt.on('upgrade', (req, socket, head) => httpServer.emit('upgrade', req, socket, head));
    alt.on('error', (e) => console.log(`备用端口 ${ap} 未启用：${e && e.code}`));
    alt.listen(ap, '0.0.0.0', () => console.log(`备用端口已监听 ${ap}`));
  }
}
boot();

// 优雅退出（响应平台 SIGTERM：先断开所有 WebSocket，再关服务）
async function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  // 关服前给所有自建服补一份快照
  for (const rec of DYN_SERVERS.values()) {
    try { await snapshotSrv(rec, DYN_ROOMS.get(rec.code), 'shutdown'); } catch (e) {}
  }
  if (Store.backend === 'github') { try { await Store.ghSave(JSON.stringify(Store.fileData)); } catch (e) {} }
  Store.flushNow();
  clearInterval(heartbeat);
  wss.clients.forEach(ws => { try { ws.close(1001, 'server restarting'); } catch (e) {} });
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
