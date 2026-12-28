/* ============================================================
   server.js · 静态站点 + LLM 后端代理（零第三方依赖）
   ------------------------------------------------------------
   职责：
   1. 托管本目录下的静态网页（index.html / css / js ...）
   2. /api/ai/status   返回密钥配置状态（绝不返回密钥本身）
   3. /api/ai/config   管理员配置 / 解锁服务端密钥（口令派生 AES-256-GCM 加密）
   4. /api/ai/analyze  代理转发 chat/completions，由服务端附加 Authorization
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
const MAX_BODY = 256 * 1024;
const MAX_UPSTREAM = 2 * 1024 * 1024;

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

  // 状态查询：绝不返回密钥
  if (req.method === 'GET' && pathname === '/api/ai/status') {
    sendJson(res, 200, {
      proxy: true,
      hasStoredConfig: !!(store && store.adminHash),
      unlocked: Object.keys(runtime),
      providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, { name: v.name, defaultModel: v.model }]))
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
      if (!Array.isArray(messages) || !messages.length || !messages.every(m => m && typeof m.content === 'string')) {
        sendJson(res, 400, { error: { message: 'messages 格式不正确' } }); return;
      }
      const model = String(body.model || '').trim() || cfg.model;
      const payload = {
        model,
        messages,
        temperature: typeof body.temperature === 'number' ? body.temperature : 0.3
      };
      const upstream = await forwardChat(cfg.baseUrl, cfg.apiKey, payload);
      sendJson(res, upstream.status, upstream.data);
    } catch (e) {
      sendJson(res, 502, { error: { message: '代理转发失败：' + e.message } });
    }
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: { message: 'API 不存在' } }); return;
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log('[ai-proxy] Raman Denoise Lab 已启动: http://' + HOST + ':' + PORT);
  console.log('[ai-proxy] 已解锁服务商:', Object.keys(runtime).join(', ') || '（无，需管理员配置）');
});
