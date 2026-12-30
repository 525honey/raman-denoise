/* ============================================================
   server.js · 静态站点 + LLM 后端代理 + 登录访问控制（零第三方依赖）
   ------------------------------------------------------------
   职责：
   1. 托管本目录下的静态网页（index.html / css / js ...），未登录时只返回登录页
   2. /api/auth/*      登录 / 登出 / 状态 / 改密码（签名 Cookie 会话，账号存 data/users.json）
   3. /api/ai/status   返回密钥配置状态（绝不返回密钥本身）
   4. /api/ai/config   管理员配置 / 解锁服务端密钥（口令派生 AES-256-GCM 加密）
   5. /api/ai/analyze  代理转发 chat/completions（支持多模态 content 数组），服务端附加 Authorization
   6. /api/library/search  可选：转发云端谱库检索（LIBRARY_API_URL）
   7. /api/denoise     可选：转发后端去噪服务（DENOISE_API_URL）
   密钥只存在于服务端内存与加密配置文件 data/server-config.json，不入库、不下发浏览器。
   ============================================================ */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'server-config.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSION_SECRET_FILE = path.join(DATA_DIR, 'session-secret');
const MAX_BODY = 256 * 1024;
const MAX_UPSTREAM = 2 * 1024 * 1024;

// 登录会话（Cookie 签名 ticket）
const AUTH_ENABLED = process.env.AUTH_ENABLED !== '0' && process.env.AUTH_ENABLED !== 'false';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000; // 7 天
const DEFAULT_USER = 'admin';
const DEFAULT_PASS = 'admin123';
const DEFAULT_MAX_TOKENS = 2048;

const PROVIDERS = {
  deepseek: { name: 'DeepSeek', url: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' },
  openai:   { name: 'OpenAI',   url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
  custom:   { name: '自定义兼容接口', url: '', model: '' }
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.ico':  'image/x-icon',
  '.md':   'text/plain; charset=utf-8'
};

/* ---------- 密钥存储与加解密 ---------- */

// 零依赖读取项目根目录下的 .env（已存在的真实环境变量优先级更高，不会被覆盖）
(function loadDotEnv() {
  const envFile = path.join(ROOT, '.env');
  if (!fs.existsSync(envFile)) return;
  try {
    fs.readFileSync(envFile, 'utf8').split(/\r?\n/).forEach(line => {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) return;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    });
  } catch (e) {
    console.error('[ai-proxy] 读取 .env 失败:', e.message);
  }
})();

// 运行时内存中的明文密钥：{ provider: { apiKey, baseUrl, model } }
const runtime = {};
let store = null;

function loadStore() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      store = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('[ai-proxy] 读取服务端配置失败:', e.message);
  }
}

function saveStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}

/* ---------- 登录账号与访问控制（Cookie 签名会话） ---------- */

let users = null;          // { [username]: { salt, hash, display, createdAt } }
let sessionSecret = null;  // HMAC 密钥（持久化在 data/session-secret）
const loginAttempts = new Map(); // key(ip|user) -> { count, lockedUntil }

function loadUsers() {
  if (users) return users;
  if (fs.existsSync(USERS_FILE)) {
    try { users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); }
    catch (e) { console.error('[auth] 读取 users.json 失败:', e.message); users = {}; }
    return users;
  }
  users = {};
  // 首次启动：用 AUTH_USER / AUTH_PASS（或默认 admin / admin123）创建初始账号
  const name = String(process.env.AUTH_USER || DEFAULT_USER).trim();
  const pass = String(process.env.AUTH_PASS || DEFAULT_PASS);
  users[name] = makeUser(pass, name);
  saveUsers();
  console.log('[auth] 已创建初始账号: ' + name + (process.env.AUTH_PASS ? '（口令来自 AUTH_PASS 环境变量）' : '（默认口令 admin123，请尽快在 .env 中修改）'));
  return users;
}

function saveUsers() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = USERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(users, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, USERS_FILE);
}

function makeUser(pass, display) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pass), Buffer.from(salt, 'hex'), 32).toString('hex');
  return { salt, hash, display: display || '', createdAt: new Date().toISOString() };
}

function verifyUser(username, pass) {
  const list = loadUsers();
  const u = list[username];
  if (!u) return false;
  const candidate = crypto.scryptSync(String(pass), Buffer.from(u.salt, 'hex'), 32);
  const a = candidate, b = Buffer.from(u.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function getSessionSecret() {
  if (sessionSecret) return sessionSecret;
  try {
    if (fs.existsSync(SESSION_SECRET_FILE)) {
      sessionSecret = fs.readFileSync(SESSION_SECRET_FILE, 'utf8').trim();
      if (sessionSecret) return sessionSecret;
    }
  } catch (e) { /* 忽略，重新生成 */ }
  sessionSecret = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SESSION_SECRET_FILE, sessionSecret, { mode: 0o600 });
  } catch (e) { console.error('[auth] 保存会话密钥失败:', e.message); }
  return sessionSecret;
}

function signTicket(payloadObj) {
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  return payload + '.' + sig;
}

function readTicket(token) {
  if (!token || token.indexOf('.') < 0) return null;
  const [payload, sig] = token.split('.');
  try {
    const expect = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
    const a = Buffer.from(sig), b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!obj || !obj.u || !obj.exp || obj.exp < Date.now()) return null;
    return obj;
  } catch (e) { return null; }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function getAuth(req) {
  if (!AUTH_ENABLED) return { user: DEFAULT_USER, disabled: true };
  const t = readTicket(parseCookies(req).rdl_sid);
  return t ? { user: t.u } : null;
}

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

function isLockedOut(ip, username) {
  const key = ip + '|' + username;
  const rec = loginAttempts.get(key);
  if (!rec) return false;
  if (rec.lockedUntil && rec.lockedUntil > Date.now()) return true;
  if (rec.lockedUntil && rec.lockedUntil <= Date.now()) { loginAttempts.delete(key); return false; }
  return false;
}

function registerFailure(ip, username) {
  const key = ip + '|' + username;
  const rec = loginAttempts.get(key) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= 5) { rec.lockedUntil = Date.now() + 60 * 1000; rec.count = 0; }
  loginAttempts.set(key, rec);
}

function clearFailures(ip, username) {
  loginAttempts.delete(ip + '|' + username);
}

function serializeUser(u) {
  return { username: u, display: (loadUsers()[u] || {}).display || u };
}

function deriveKey(adminToken, saltHex) {
  return crypto.scryptSync(String(adminToken), Buffer.from(saltHex, 'hex'), 32);
}

function hashOf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function verifyAdmin(adminToken) {
  if (!store || !store.salt || !store.adminHash) return false;
  const candidate = hashOf(deriveKey(adminToken, store.salt));
  const a = Buffer.from(candidate, 'hex');
  const b = Buffer.from(store.adminHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function encryptSecret(plain, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return { iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), enc: enc.toString('hex') };
}

function decryptSecret(entry, key) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(entry.tag, 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(entry.enc, 'hex')),
    decipher.final()
  ]).toString('utf8');
}

function unlockAll(adminToken) {
  if (!store || !store.providers) return [];
  const key = deriveKey(adminToken, store.salt);
  const restored = [];
  Object.keys(store.providers).forEach(p => {
    if (!PROVIDERS[p]) return;
    try {
      const entry = store.providers[p];
      runtime[p] = {
        apiKey: decryptSecret(entry, key),
        baseUrl: entry.baseUrl || PROVIDERS[p].url,
        model: entry.model || PROVIDERS[p].model
      };
      restored.push(p);
    } catch (e) { /* 口令错误或数据损坏，跳过 */ }
  });
  return restored;
}

// 支持通过环境变量预置密钥（优先级最高，适合正式部署）
if (process.env.LLM_API_KEY) {
  runtime.deepseek = {
    apiKey: process.env.LLM_API_KEY,
    baseUrl: process.env.LLM_BASE_URL || PROVIDERS.deepseek.url,
    model: process.env.LLM_MODEL || PROVIDERS.deepseek.model
  };
}
// DeepSeek 专用变量（DEEPSEEK_API_KEY），方便只配一个变量就启用 DeepSeek
if (process.env.DEEPSEEK_API_KEY) {
  runtime.deepseek = {
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseUrl: process.env.DEEPSEEK_BASE_URL || PROVIDERS.deepseek.url,
    model: process.env.DEEPSEEK_MODEL || PROVIDERS.deepseek.model
  };
}
if (process.env.OPENAI_API_KEY) {
  runtime.openai = {
    apiKey: process.env.OPENAI_API_KEY,
    baseUrl: process.env.OPENAI_BASE_URL || PROVIDERS.openai.url,
    model: process.env.OPENAI_MODEL || PROVIDERS.openai.model
  };
}
loadStore();
if (process.env.AI_ADMIN_TOKEN && store) unlockAll(process.env.AI_ADMIN_TOKEN);

/* ---------- HTTP 工具 ---------- */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function isSafeUrl(raw) {
  try {
    const u = new URL(raw);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname;
  } catch (e) { return false; }
}

function forwardChat(targetUrl, apiKey, payload) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const body = JSON.stringify(payload);
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 60000
    }, res => {
      let out = '';
      res.on('data', c => {
        out += c;
        if (out.length > MAX_UPSTREAM) req.destroy(new Error('上游响应过大'));
      });
      res.on('end', () => {
        let data;
        try { data = JSON.parse(out); }
        catch (e) { data = { error: { message: out.slice(0, 400) || '上游返回非 JSON' } }; }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('timeout', () => req.destroy(new Error('上游请求超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const abs = path.resolve(ROOT, '.' + rel);
  if (!abs.startsWith(ROOT + path.sep) && abs !== ROOT) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  const ext = path.extname(abs).toLowerCase();
  if (!MIME[ext]) { res.writeHead(404); res.end('Not Found'); return; }
  fs.readFile(abs, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not Found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

/* ---------- 路由 ---------- */

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = parsed.pathname;

  if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    res.end(); return;
  }

  // ---------- 登录鉴权 ----------
  // 登录状态：公开
  if (req.method === 'GET' && pathname === '/api/auth/status') {
    const a = getAuth(req);
    sendJson(res, 200, { enabled: AUTH_ENABLED, authenticated: !!a, user: a ? serializeUser(a.user) : null });
    return;
  }
  // 登录
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    try {
      const body = await readJson(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!username || !password) { sendJson(res, 400, { ok: false, error: '请输入账号和密码' }); return; }
      const ip = clientIp(req);
      if (isLockedOut(ip, username)) {
        sendJson(res, 429, { ok: false, error: '尝试次数过多，请 1 分钟后再试' }); return;
      }
      if (!verifyUser(username, password)) {
        registerFailure(ip, username);
        sendJson(res, 401, { ok: false, error: '账号或密码不正确' }); return;
      }
      clearFailures(ip, username);
      const ticket = signTicket({ u: username, exp: Date.now() + SESSION_TTL_MS });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': 'rdl_sid=' + encodeURIComponent(ticket) + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000)
      });
      res.end(JSON.stringify({ ok: true, user: serializeUser(username) }));
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e.message });
    }
    return;
  }
  // 退出登录
  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': 'rdl_sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0'
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  // 修改密码（需已登录）
  if (req.method === 'POST' && pathname === '/api/auth/change-password') {
    const a = getAuth(req);
    if (!a) { sendJson(res, 401, { ok: false, error: '请先登录' }); return; }
    try {
      const body = await readJson(req);
      const oldPass = String(body.oldPassword || '');
      const newPass = String(body.newPassword || '');
      if (newPass.length < 6) { sendJson(res, 400, { ok: false, error: '新密码至少 6 位' }); return; }
      if (!verifyUser(a.user, oldPass)) { sendJson(res, 403, { ok: false, error: '原密码不正确' }); return; }
      const list = loadUsers();
      list[a.user] = makeUser(newPass, list[a.user].display);
      saveUsers();
      sendJson(res, 200, { ok: true, message: '密码已修改' });
    } catch (e) { sendJson(res, 500, { ok: false, error: e.message }); }
    return;
  }
  // 以下所有页面与 API（除登录相关外）均需登录
  if (AUTH_ENABLED) {
    const auth = getAuth(req);
    if (pathname.startsWith('/api/')) {
      if (!auth) { sendJson(res, 401, { error: { message: '未登录或登录已过期，请先登录' } }); return; }
    } else if (!auth) {
      // 未登录访问页面/资源：返回登录页（不暴露任何业务代码）
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(loginPageHtml());
      return;
    }
  }

  // 状态查询：绝不返回密钥
  if (req.method === 'GET' && pathname === '/api/ai/status') {
    sendJson(res, 200, {
      proxy: true,
      hasStoredConfig: !!(store && store.adminHash),
      unlocked: Object.keys(runtime),
      providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, { name: v.name, defaultModel: v.model }])),
      vision: Object.keys(runtime).filter(p => p !== 'deepseek')
    });
    return;
  }

  // 管理员配置 / 重启后解锁
  if (req.method === 'POST' && pathname === '/api/ai/config') {
    try {
      const body = await readJson(req);
      const adminToken = String(body.adminToken || '').trim();
      if (adminToken.length < 6) {
        sendJson(res, 400, { ok: false, error: '管理员口令至少 6 位' }); return;
      }
      const provider = String(body.provider || 'deepseek');
      if (!PROVIDERS[provider]) {
        sendJson(res, 400, { ok: false, error: '不支持的服务商' }); return;
      }

      // 首次设置：初始化口令
      if (!store || !store.adminHash) {
        const salt = crypto.randomBytes(16).toString('hex');
        const key = deriveKey(adminToken, salt);
        store = { salt, adminHash: hashOf(key), providers: {} };
      } else if (!verifyAdmin(adminToken)) {
        sendJson(res, 403, { ok: false, error: '管理员口令不正确' }); return;
      }

      // 仅解锁模式（服务重启后恢复内存密钥，无需重新输入 Key）
      if (!body.apiKey) {
        const restored = unlockAll(adminToken);
        sendJson(res, 200, { ok: true, unlocked: restored, message: '已从服务端加密配置恢复密钥' });
        return;
      }

      const apiKey = String(body.apiKey).trim();
      const baseUrl = String(body.baseUrl || '').trim() || PROVIDERS[provider].url;
      if (provider === 'custom' && !isSafeUrl(baseUrl)) {
        sendJson(res, 400, { ok: false, error: '自定义接口地址不合法' }); return;
      }
      const model = String(body.model || '').trim() || PROVIDERS[provider].model;

      const key = deriveKey(adminToken, store.salt);
      store.providers[provider] = {
        ...encryptSecret(apiKey, key),
        baseUrl,
        model
      };
      saveStore();
      runtime[provider] = { apiKey, baseUrl, model };
      console.log('[ai-proxy] 已更新服务端密钥配置:', provider);

      sendJson(res, 200, {
        ok: true,
        provider,
        unlocked: Object.keys(runtime),
        message: '密钥已加密保存在服务端，浏览器不会获取'
      });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e.message });
    }
    return;
  }

  // 连通性测试：用服务端已保存的密钥发一条最小请求，验证 Key 是否有效（不泄露密钥）
  if (req.method === 'POST' && pathname === '/api/ai/ping') {
    try {
      const body = await readJson(req);
      const provider = String(body.provider || 'deepseek');
      const cfg = runtime[provider];
      if (!cfg) {
        sendJson(res, 503, { ok: false, error: '服务端尚未配置该服务商的 API Key' });
        return;
      }
      const model = String(body.model || '').trim() || cfg.model;
      const t0 = Date.now();
      const upstream = await forwardChat(cfg.baseUrl, cfg.apiKey, {
        model,
        messages: [{ role: 'user', content: '回复两个字：正常' }],
        temperature: 0,
        max_tokens: 16
      });
      if (upstream.status !== 200) {
        const msg = upstream.data && upstream.data.error && upstream.data.error.message;
        sendJson(res, 200, { ok: false, error: msg || ('上游返回 HTTP ' + upstream.status), latency: Date.now() - t0 });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        provider,
        model,
        latency: Date.now() - t0,
        reply: upstream.data && upstream.data.choices && upstream.data.choices[0] && upstream.data.choices[0].message.content || ''
      });
    } catch (e) {
      sendJson(res, 200, { ok: false, error: e.message });
    }
    return;
  }

  // 代理转发：浏览器只发送峰数据，密钥由服务端附加
  if (req.method === 'POST' && pathname === '/api/ai/analyze') {
    try {
      const body = await readJson(req);
      const provider = String(body.provider || 'deepseek');
      const cfg = runtime[provider];
      if (!cfg) {
        sendJson(res, 503, {
          error: { message: '服务端尚未配置该服务商的 API Key，请联系管理员在「服务端密钥配置」中设置' }
        });
        return;
      }
      const messages = body.messages;
      // 多模态：content 允许为字符串或 [{type:'text'|'image_url', ...}] 数组
      const validContent = c => typeof c === 'string' ||
        (Array.isArray(c) && c.length <= 8 && c.every(part => part && (part.type === 'text' || (part.type === 'image_url' && part.image_url && /^data:image\/(png|jpeg|webp);base64,/.test(String(part.image_url.url || ''))))));
      if (!Array.isArray(messages) || !messages.length || !messages.every(m => m && validContent(m.content))) {
        sendJson(res, 400, { error: { message: 'messages 格式不正确' } }); return;
      }
      const model = String(body.model || '').trim() || cfg.model;
      const payload = {
        model,
        messages,
        temperature: typeof body.temperature === 'number' ? body.temperature : 0.3,
        max_tokens: typeof body.max_tokens === 'number' && body.max_tokens > 0 ? Math.min(body.max_tokens, DEFAULT_MAX_TOKENS) : DEFAULT_MAX_TOKENS
      };
      const upstream = await forwardChat(cfg.baseUrl, cfg.apiKey, payload);
      sendJson(res, upstream.status, upstream.data);
    } catch (e) {
      sendJson(res, 502, { error: { message: '代理转发失败：' + e.message } });
    }
    return;
  }

  // ---------- 云端谱库检索（可选代理到外部谱库服务，未配置时前端回退本地库） ----------
  if (req.method === 'POST' && pathname === '/api/library/search') {
    const endpoint = process.env.LIBRARY_API_URL;
    if (!endpoint) {
      sendJson(res, 200, { ok: false, error: '未配置 LIBRARY_API_URL，请使用内置谱库', configured: false });
      return;
    }
    try {
      const body = await readJson(req);
      const u = new URL(endpoint);
      const mod = u.protocol === 'https:' ? https : http;
      const payload = JSON.stringify({ peaks: body.peaks || [], limit: body.limit || 5 });
      const result = await new Promise((resolve, reject) => {
        const r = mod.request({
          hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + u.search, method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          timeout: 20000
        }, resp => {
          let out = '';
          resp.on('data', c => out += c);
          resp.on('end', () => {
            let data; try { data = JSON.parse(out); } catch (e) { data = { raw: out.slice(0, 500) }; }
            resolve({ status: resp.statusCode, data });
          });
        });
        r.on('timeout', () => r.destroy(new Error('云端谱库请求超时')));
        r.on('error', reject);
        r.write(payload); r.end();
      });
      if (result.status !== 200) { sendJson(res, 200, { ok: false, error: '云端谱库返回 HTTP ' + result.status, upstream: result.data }); return; }
      sendJson(res, 200, { ok: true, source: 'cloud', results: result.data.results || result.data });
    } catch (e) {
      sendJson(res, 200, { ok: false, error: '云端谱库检索失败：' + e.message });
    }
    return;
  }

  // ---------- 后端去噪插槽（可选：对接 Python/ONNX 推理服务，未配置时前端用本地算法） ----------
  if (req.method === 'POST' && pathname === '/api/denoise') {
    const endpoint = process.env.DENOISE_API_URL;
    if (!endpoint) {
      sendJson(res, 503, { ok: false, error: '未配置 DENOISE_API_URL，使用本地算法' });
      return;
    }
    try {
      const body = await readJson(req);
      const u = new URL(endpoint);
      const mod = u.protocol === 'https:' ? https : http;
      const payload = JSON.stringify({ model: body.model || 'deep', y: body.y || [], params: body.params || {} });
      const result = await new Promise((resolve, reject) => {
        const r = mod.request({
          hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + u.search, method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          timeout: 60000
        }, resp => {
          let out = '';
          resp.on('data', c => out += c);
          resp.on('end', () => {
            let data; try { data = JSON.parse(out); } catch (e) { data = { raw: out.slice(0, 500) }; }
            resolve({ status: resp.statusCode, data });
          });
        });
        r.on('timeout', () => r.destroy(new Error('去噪服务超时')));
        r.on('error', reject);
        r.write(payload); r.end();
      });
      if (result.status !== 200 || !result.data || !Array.isArray(result.data.y)) {
        sendJson(res, 502, { ok: false, error: '后端去噪服务返回异常' });
        return;
      }
      sendJson(res, 200, { ok: true, y: result.data.y, model: result.data.model || body.model || 'deep' });
    } catch (e) {
      sendJson(res, 502, { ok: false, error: '后端去噪调用失败：' + e.message });
    }
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: { message: 'API 不存在' } }); return;
  }

  serveStatic(req, res, pathname);
});

/* ---------- 未登录时返回的登录页（不暴露业务页面与脚本） ---------- */
function loginPageHtml() {
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>登录 · Raman Denoise Lab</title><style>' +
    'body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#060b12;color:#e6f1ff;font-family:"Segoe UI","Microsoft YaHei",sans-serif}' +
    '.box{width:340px;max-width:88vw;padding:30px 26px;border:1px solid #16354a;border-radius:14px;background:linear-gradient(180deg,#0b1a26,#081218);box-shadow:0 20px 60px rgba(0,0,0,.55)}' +
    '.tag{font-size:11px;letter-spacing:2px;color:#22d3ee;font-family:Consolas,monospace;margin-bottom:10px}' +
    'h1{margin:0 0 22px;font-size:20px;font-weight:600}' +
    '.f{margin-bottom:14px}.f label{display:block;font-size:12px;color:#8aa3b8;margin-bottom:5px}' +
    '.f input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #1d3a4d;background:#06121b;color:#e6f1ff;font-size:14px;outline:none}' +
    '.f input:focus{border-color:#22d3ee}' +
    'button{width:100%;padding:11px;border:none;border-radius:8px;background:linear-gradient(90deg,#22d3ee,#8b5cf6);color:#04121b;font-weight:700;font-size:14px;cursor:pointer;margin-top:6px}' +
    'button:disabled{opacity:.6;cursor:wait}' +
    '.err{min-height:18px;color:#f87171;font-size:12px;margin-top:10px;font-family:Consolas,monospace}' +
    '.hint{color:#5f7b92;font-size:11px;margin-top:16px;line-height:1.6;font-family:Consolas,monospace}' +
    '</style></head><body>' +
    '<div class="box"><div class="tag">RAMAN DENOISE LAB · ACCESS</div><h1>登录后使用平台</h1>' +
    '<div class="f"><label for="u">账号</label><input id="u" autocomplete="username" placeholder="username"></div>' +
    '<div class="f"><label for="p">密码</label><input id="p" type="password" autocomplete="current-password" placeholder="password"></div>' +
    '<button id="b">登 录</button><div class="err" id="e"></div>' +
    '<div class="hint">默认账号 admin / admin123；可在 .env 中通过 AUTH_USER、AUTH_PASS 修改，或登录后在页面右上角修改密码。</div></div>' +
    '<script>(function(){var u=document.getElementById("u"),p=document.getElementById("p"),b=document.getElementById("b"),e=document.getElementById("e");' +
    'function go(){b.disabled=true;e.textContent="";fetch("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:u.value.trim(),password:p.value})})' +
    '.then(function(r){return r.json().then(function(j){return {ok:r.ok,status:r.status,j:j};});})' +
    '.then(function(x){if(x.ok&&x.j.ok){location.reload();}else{e.textContent=x.j.error||("登录失败 ("+x.status+")");b.disabled=false;}})' +
    '.catch(function(err){e.textContent="网络错误："+err.message;b.disabled=false;});}' +
    'b.addEventListener("click",go);document.addEventListener("keydown",function(k){if(k.key==="Enter")go();});u.focus();})();</script></body></html>';
}

server.listen(PORT, HOST, () => {
  console.log('[ai-proxy] Raman Denoise Lab 已启动: http://' + HOST + ':' + PORT);
  console.log('[ai-proxy] 已解锁服务商:', Object.keys(runtime).join(', ') || '（无，需管理员配置）');
  if (AUTH_ENABLED) {
    loadUsers();
    getSessionSecret();
    console.log('[auth] 访问控制已启用：需登录后才能使用');
  } else {
    console.log('[auth] 访问控制已关闭（AUTH_ENABLED=0）');
  }
  console.log('[ai-proxy] 后端去噪插槽:', process.env.DENOISE_API_URL ? '已配置' : '未配置（用本地算法）', '| 云端谱库:', process.env.LIBRARY_API_URL ? '已配置' : '未配置（用内置库）');
});
