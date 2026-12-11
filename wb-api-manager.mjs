#!/usr/bin/env node
/**
 * WorkBuddy API 管理器  v2.3
 * 单文件 · 零依赖 · 用 Node.js 运行（WorkBuddy 自带或系统 Node 均可）
 *
 * 用法：
 *   node wb-api-manager.mjs          交互菜单
 *   node wb-api-manager.mjs --daemon 后台代理（自启调用）
 *   node wb-api-manager.mjs --status 查看状态
 *   node wb-api-manager.mjs --test   测试所有已配置 API
 *   node wb-api-manager.mjs --probe <base> <key> [proxy] [responses|chat] [模型ID,模型ID]
 *   node wb-api-manager.mjs --add-direct <base> <key> <模型列表> [proxy|-] [wire] [显示名]
 *   node wb-api-manager.mjs --add <base> <key> <渠道> <模型列表> [proxy|-] [wire] [显示名]
 *   node wb-api-manager.mjs --rename <模型ID或名称> <新显示名>  只改备注名，不影响模型运行
 *   node wb-api-manager.mjs --delete <模型ID或名称,ID或名称>
 *   node wb-api-manager.mjs --test-models [序号|1,3|all]  测试已配置模型
 *   node wb-api-manager.mjs --proxy    代理一键开关（运行则停，停则启）
 *   node wb-api-manager.mjs --setup    安装自启+桌面入口+启动代理
 *   node wb-api-manager.mjs --install  目标机器一键初始化（用当前 Node 路径）
 *   node wb-api-manager.mjs --package [输出目录]  生成可分享的安装包
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import url from 'node:url';
import readline from 'node:readline/promises';
import { spawn, execFileSync } from 'node:child_process';
const REG = 'reg.exe';

// ───────────────────────── 路径常量（全部自适应，便于迁移） ─────────────────────────
// SELF 用脚本自身真实路径；NODE 用当前运行它的 node —— 换机器、换目录都能跑
const SELF = url.fileURLToPath(import.meta.url);
const NODE = process.execPath;
const HOME = os.homedir();
const WB = path.join(HOME, '.workbuddy');
const MODELS_FILE = path.join(WB, 'models.json');
const CFG_FILE = path.join(WB, 'api-manager.json');
const PID_FILE = path.join(WB, 'api-manager.pid');
const STARTUP = path.join(HOME, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
const AUTO_CMD = path.join(STARTUP, 'WB-API-Proxy.cmd');   // 旧版启动文件夹方式（已弃用）
const AUTO_VBS = path.join(STARTUP, 'WB-API-Proxy.vbs');   // 旧版隐藏方式（已弃用）
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = 'WB-API-Proxy';
function autostartEnabled() {
  // 配置文件里的 autostart 是权威标记（避免 reg.exe 不可用时误判）
  try {
    const cfg = loadCfg();
    if (typeof cfg.autostart === 'boolean') return cfg.autostart;
  } catch {}
  try {
    const r = execFileSync(REG, ['query', RUN_KEY, '/v', RUN_NAME], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return r.includes(RUN_NAME);
  } catch {
    return fs.existsSync(AUTO_CMD) || fs.existsSync(AUTO_VBS); // 兼容旧版
  }
}
// 桌面目录：先读注册表（支持重定向到任意盘），再遍历各盘符兜底
function getDesktopDir() {
  try {
    const r = execFileSync(REG, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', 'Desktop'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = r.match(/(?:REG_EXPAND_SZ|REG_SZ)\s+(.+)$/m);
    if (m) {
      const raw = m[1].trim();
      const resolved = raw.replace(/%([^%]+)%/g, (_, k) => process.env[k] || (k === 'USERPROFILE' ? HOME : ''));
      if (resolved && fs.existsSync(resolved)) return resolved;
    }
  } catch {}
  const name = path.basename(HOME);
  const drives = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const candidates = [path.join(HOME, 'Desktop'), ...drives.map((d) => path.join(`${d}:`, 'Users', name, 'Desktop'))];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}
const DESKTOP_CMD = path.join(getDesktopDir(), 'WB-API管理器.cmd');
const DEFAULT_PORT = 38991;

// ───────────────────────── 输出工具 ─────────────────────────
const useColor = process.stdout.isTTY !== false;
const C = useColor
  ? { r: '\x1b[31m', g: '\x1b[32m', y: '\x1b[33m', b: '\x1b[34m', c: '\x1b[36m', d: '\x1b[90m', B: '\x1b[1m', z: '\x1b[0m' }
  : { r: '', g: '', y: '', b: '', c: '', d: '', B: '', z: '' };
const out = (s = '') => console.log(s);
const ok = (s) => out(`${C.g}✓${C.z} ${s}`);
const warn = (s) => out(`${C.y}!${C.z} ${s}`);
const err = (s) => out(`${C.r}✗${C.z} ${s}`);
const dim = (s) => `${C.d}${s}${C.z}`;
const maskKey = (k = '') => k.length > 14 ? `${k.slice(0, 8)}…${k.slice(-4)}` : (k ? '****' : '(空)');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────── 配置读写 ─────────────────────────
function loadCfg() {
  try {
    const d = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    if (!d.providers) d.providers = {};
    if (!d.proxyPort) d.proxyPort = DEFAULT_PORT;
    if (d.proxy === undefined) d.proxy = ''; // 新机器默认直连；需要代理时在菜单里设置
    return d;
  } catch {
    return { proxyPort: DEFAULT_PORT, proxy: '', providers: {} };
  }
}
function saveCfg(d) {
  fs.mkdirSync(WB, { recursive: true });
  fs.writeFileSync(CFG_FILE, JSON.stringify(d, null, 2) + '\n', 'utf8');
}
function loadModels() {
  try {
    const d = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8'));
    return Array.isArray(d) ? d : (d.models || []);
  } catch {
    return []; // 目标机器可能还没有 models.json
  }
}
function saveModels(models) {
  fs.mkdirSync(WB, { recursive: true });
  let bak = '(原文件不存在，已新建)';
  if (fs.existsSync(MODELS_FILE)) {
    bak = `${MODELS_FILE}.bak.${Date.now()}`;
    fs.copyFileSync(MODELS_FILE, bak);
  }
  fs.writeFileSync(MODELS_FILE, JSON.stringify(models, null, 2) + '\n', 'utf8');
  return bak;
}

// ───────────────────────── 出站代理 / HTTP 工具 ─────────────────────────
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

// 出站代理优先级：渠道单独指定 > 全局配置；空字符串表示直连
function getProxyUrl(cfg, provider) {
  const v = provider && Object.prototype.hasOwnProperty.call(provider, 'proxy') ? provider.proxy : cfg.proxy;
  return typeof v === 'string' && v.trim() ? v.trim() : '';
}

// HTTP CONNECT 隧道（本机 v2rayN / Clash 等）
function tunnel(targetUrl, proxyUrl, timeout) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const p = new URL(proxyUrl);
    const port = u.port || (u.protocol === 'https:' ? 443 : 80);
    const headers = { Host: `${u.hostname}:${port}` };
    if (p.username) {
      const user = decodeURIComponent(p.username);
      const pass = decodeURIComponent(p.password);
      headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
    }
    const preq = http.request({
      hostname: p.hostname,
      port: p.port || 80,
      method: 'CONNECT',
      path: `${u.hostname}:${port}`,
      headers,
      timeout,
    });
    const proxyHint = `出站代理 ${proxyUrl} 不可用（请启动 v2rayN/Clash，或在菜单 5 → 4 改代理/留空直连）`;
    preq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`${proxyHint}：CONNECT 返回 HTTP ${res.statusCode}`));
        return;
      }
      if (u.protocol !== 'https:') { resolve(socket); return; }
      const tlsSocket = tls.connect({ socket, servername: u.hostname });
      tlsSocket.once('secureConnect', () => resolve(tlsSocket));
      tlsSocket.once('error', reject);
    });
    preq.on('timeout', () => preq.destroy(new Error(`${proxyHint}：连接超时`)));
    preq.on('error', (e) => reject(new Error(`${proxyHint}：${e.message}`)));
    preq.end();
  });
}

// 统一发起请求：必要时先走 CONNECT 隧道，再复用同一个 socket
function makeRequest(targetUrl, { method = 'GET', headers = {}, body, timeout = 60000 } = {}, proxyUrl = '') {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(targetUrl); } catch (e) { reject(e); return; }
    const doRequest = (socket, requestTimeout = timeout) => new Promise((resolveReq, rejectReq) => {
      const lib = u.protocol === 'https:' ? https : http;
      const opts = {
        hostname: u.hostname,
        port: u.port || undefined,
        path: (u.pathname || '/') + (u.search || ''),
        method,
        headers,
        timeout: requestTimeout,
      };
      if (socket) {
        // agent:false 会忽略 createConnection，必须显式给一个复用隧道 socket 的 Agent
        const agent = new lib.Agent({ keepAlive: false });
        agent.createConnection = () => socket;
        opts.agent = agent;
      }
      const req = lib.request(opts, (res) => resolveReq({ req, res }));
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', rejectReq);
      if (body) req.write(body);
      req.end();
    });
    if (!proxyUrl || LOCAL_HOSTS.has(u.hostname)) {
      doRequest().then(resolve, reject);
      return;
    }
    tunnel(targetUrl, proxyUrl, Math.min(timeout, 20000))
      .then((socket) => doRequest(socket).then(resolve, reject))
      .catch((tunnelErr) => {
        // 代理软件没开或连不上时自动降级直连，并把两边原因都报出来
        doRequest(null, Math.min(timeout, 20000)).then(resolve, (directErr) => {
          reject(new Error(`${tunnelErr.message}；自动直连也失败：${directErr.message}`));
        });
      });
  });
}

async function httpRequest(targetUrl, opts = {}, proxyUrl = '') {
  const { res } = await makeRequest(targetUrl, opts, proxyUrl);
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return { status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') };
}

// 把 /v1/xxx 后缀安全拼到可能已含 /v1 的 baseUrl 上
function endpointUrl(base, suffix) {
  const u = new URL(base);
  const bp = u.pathname.replace(/\/+$/, '');
  if (!bp || bp === '/') return u.origin + suffix;
  const rel = suffix.replace(/^\/v1\/?/, '');
  return u.origin + bp + '/' + rel;
}

// 把可能不带 /v1 的 Base URL 规范成 WorkBuddy 可直接使用的地址
function directBaseUrl(base) {
  const u = new URL(base);
  const bp = u.pathname.replace(/\/+$/, '');
  return u.origin + (bp && bp !== '/' ? bp : '/v1');
}

// ───────────────────────── SSE 工具 ─────────────────────────
async function httpSse(targetUrl, { headers = {}, body, timeout = 60000 } = {}, proxyUrl = '') {
  const { res } = await makeRequest(targetUrl, { method: 'POST', headers, body, timeout }, proxyUrl);
  return new Promise((resolve) => {
    let buf = '';
    const events = [];
    const parse = (line) => {
      if (!line.startsWith('data: ')) return;
      const raw = line.slice(6).trim();
      if (!raw || raw === '[DONE]') return;
      try { events.push(JSON.parse(raw)); } catch {}
    };
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) parse(line);
    });
    res.on('end', () => { parse(buf); resolve({ status: res.statusCode || 0, events }); });
  });
}

// ───────────────────────── API 探测 ─────────────────────────
function responseText(events) {
  let text = '';
  for (const e of events) {
    const ro = e.response;
    if (!ro) continue;
    for (const o of ro.output || []) {
      if (o.type !== 'message') continue;
      for (const c of o.content || []) if (c.type === 'output_text' && typeof c.text === 'string') text += c.text;
    }
    if (typeof ro.output_text === 'string') text += ro.output_text;
  }
  return text;
}
function chatText(events) {
  let text = '';
  for (const e of events) {
    const c = e.choices?.[0]?.delta?.content;
    if (typeof c === 'string') text += c;
  }
  return text;
}
// 只回 OK 的探测必须真的拿到简短回复；部分站点 Responses 返回 200 但内容是「请换客户端」提示
function looksOk(text) {
  if (!text) return false;
  const s = text.trim();
  if (/(non-standard client|not supported|unsupported|switch to|invalid api key|quota exceeded|insufficient balance|temporarily unavailable|UpstreamResponseCode|How to fix|Request ID:|server issue)/i.test(s)) return false;
  return /\bOK\b/i.test(s) || s.length <= 60;
}

async function probeApi(baseUrl, apiKey, proxyUrl = '', forceWire = '', manualModels = []) {
  const base = baseUrl.replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  const r = { base, proxy: proxyUrl || '(直连)', models: [], manualModels: [], chat: null, responses: null, tools: false, needSanitize: false, notes: [], wire: null };

  // 1) 模型列表
  try {
    const resp = await httpRequest(endpointUrl(base, '/v1/models'), { headers, timeout: 30000 }, proxyUrl);
    if (resp.status === 200) {
      const d = JSON.parse(resp.text);
      r.models = (d.data || []).map((m) => m.id).filter(Boolean);
      if (!r.models.length) r.notes.push('模型列表为空（Key 有效但未分配模型？请到平台控制台确认；另外注意 Base URL 要填 API 地址，不是网站首页地址）');
    } else {
      r.notes.push(`/v1/models → HTTP ${resp.status}`);
    }
  } catch (e) {
    r.notes.push(`/v1/models 失败：${e.message}`);
  }

  // 手动指定的模型 ID 优先：很多中转站 /v1/models 返回空，但对话接口完全可用
  const manual = (Array.isArray(manualModels) ? manualModels : []).map((s) => String(s).trim()).filter(Boolean);
  r.manualModels = manual;
  const candidates = manual.length ? manual.slice(0, 3) : r.models.slice(0, 3);
  if (!candidates.length) candidates.push('gpt-4o-mini');
  if (manual.length) r.notes.push(`使用手动指定的模型 ID 探测：${manual.slice(0, 3).join(', ')}`);
  const tryResponses = forceWire !== 'chat';
  const tryChat = forceWire !== 'responses';
  if (!tryResponses) r.responses = { skipped: true };
  if (!tryChat) r.chat = { skipped: true };
  if (forceWire === 'chat') r.notes.push('已按手动指定只测 Chat Completions');
  if (forceWire === 'responses') r.notes.push('已按手动指定只测 Responses');

  // 2) Responses 协议（流式；逐个模型尝试，避免单模型临时故障误判整个渠道）
  let respEvents = [];
  if (tryResponses) {
    for (const model of candidates) {
      try {
        const rp = await httpSse(endpointUrl(base, '/v1/responses'), {
          headers, timeout: 45000,
          body: JSON.stringify({ model, input: '只回复 OK', max_output_tokens: 16, stream: true }),
        }, proxyUrl);
        respEvents = rp.events;
        const text = responseText(rp.events);
        if (process.env.WB_DEBUG_PROBE) console.error(`[debug] responses model=${model} text=${JSON.stringify(text.slice(0, 300))}`);
        const done = [...rp.events].reverse().find((e) => e.response && e.type?.startsWith('response.'));
        const robj = done?.response;
        const evErr = rp.events.find((e) => e.type === 'error' || e.error);
        if (rp.status === 200 && robj && robj.status !== 'failed' && !robj.error && !evErr && looksOk(text)) {
          r.responses = { ok: true, model };
          const det = robj.usage?.input_tokens_details || {};
          for (const key of ['cache_write_tokens_details', 'cache_creation_tokens_details']) {
            if (det[key] && typeof det[key] === 'object' && !Array.isArray(det[key])) r.needSanitize = true;
          }
          break;
        }
        r.responses = { ok: false, status: rp.status, error: text ? `返回内容异常：${text.slice(0, 90)}` : (evErr?.message || evErr?.error?.message || robj?.error?.message || `HTTP ${rp.status}（${rp.events.length} events）`) };
      } catch (e) {
        r.responses = { ok: false, error: e.message };
      }
    }
  }

  // 3) Chat Completions 协议（自动模式下 Responses 可用则跳过）
  let chatEvents = [];
  if (tryChat) {
    for (const model of candidates.slice(0, 2)) {
      try {
        const rp = await httpSse(endpointUrl(base, '/v1/chat/completions'), {
          headers, timeout: 45000,
          body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复 OK' }], max_tokens: 16, stream: true, stream_options: { include_usage: true } }),
        }, proxyUrl);
        chatEvents = rp.events;
        const text = chatText(rp.events);
        const evErr = rp.events.find((e) => e.error);
        if (rp.status === 200 && looksOk(text) && !evErr) {
          r.chat = { ok: true, model };
          break;
        }
        r.chat = { ok: false, status: rp.status, error: text ? `返回内容异常：${text.slice(0, 90)}` : (evErr?.error?.message || evErr?.message || `HTTP ${rp.status}（${rp.events.length} events）`) };
      } catch (e) {
        r.chat = { ok: false, error: e.message };
      }
    }
  }

  // 4) 选择协议：两者都可用时优先 Chat（WorkBuddy 对 Chat 的兼容性更好）
  const preferChat = !!r.chat?.ok && forceWire !== 'responses';
  if (forceWire === '' && r.chat?.ok && r.responses?.ok) r.notes.push('两种协议均可用，优先选用 Chat Completions');
  r.wire = preferChat ? 'chat' : (r.responses?.ok ? 'responses' : (r.chat?.ok ? 'chat' : null));

  // 5) 工具调用：单独发一个带 tools 的流式请求
  const reuse = r.wire === 'chat' ? chatEvents : (r.wire === 'responses' ? respEvents : []);
  r.tools = reuse.some((e) =>
    e.type === 'response.function_call_arguments.done' ||
    e.response?.output?.some?.((o) => o.type === 'function_call') ||
    e.choices?.[0]?.delta?.tool_calls?.length
  );
  if (!r.tools && r.wire) {
    const m = r.wire === 'chat' ? r.chat?.model : r.responses?.model;
    const isResp = r.wire === 'responses';
    const tools = isResp
      ? [{ type: 'function', name: 'get_weather', description: '获取天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]
      : [{ type: 'function', function: { name: 'get_weather', description: '获取天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];
    const body = isResp
      ? { model: m, input: '查询上海天气，必须使用工具', max_output_tokens: 200, stream: true, tools }
      : { model: m, messages: [{ role: 'user', content: '查询上海天气，必须使用工具' }], max_tokens: 200, stream: true, tools };
    try {
      const rp = await httpSse(endpointUrl(base, isResp ? '/v1/responses' : '/v1/chat/completions'), { headers, timeout: 45000, body: JSON.stringify(body) }, proxyUrl);
      r.tools = rp.events.some((e) =>
        e.type === 'response.function_call_arguments.done' ||
        e.response?.output?.some?.((o) => o.type === 'function_call') ||
        e.choices?.[0]?.delta?.tool_calls?.length ||
        JSON.stringify(e).includes('get_weather')
      );
    } catch {}
  }

  return r;
}

function printProbe(r) {
  out(`  ${dim('端点')}  ${r.base}`);
  out(`  ${dim('出站')}  ${r.proxy || '(直连)'}`);
  out(`  ${dim('模型')}  ${r.models.length ? r.models.slice(0, 12).join(', ') + (r.models.length > 12 ? ` …共 ${r.models.length} 个` : '') : '(未获取到)'}`);
  const line = (label, v) => {
    if (v?.skipped) { out(`  ${dim(label)}  ${dim('未测试')}`); return; }
    out(`  ${dim(label)}  ${v?.ok ? `${C.g}可用${C.z}` : `${C.r}不可用${C.z}`}${v && !v.ok ? `  ${dim(v.error || `HTTP ${v.status}`)}` : ''}`);
  };
  line('Responses', r.responses);
  line('Chat', r.chat);
  out(`  ${dim('工具调用')}  ${r.tools ? `${C.g}支持${C.z}` : `${C.y}未检出${C.z}`}`);
  out(`  ${dim('字段清洗')}  ${r.needSanitize ? `${C.y}需要（上游 usage 含对象字段）${C.z}` : `${C.g}不需要${C.z}`}`);
  if (r.notes.length) out(`  ${dim('备注')}  ${r.notes.join('; ')}`);
}

// ───────────────────────── 代理核心 ─────────────────────────
function sanitize(v) {
  if (Array.isArray(v)) return v.map(sanitize);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, val] of Object.entries(v)) {
      if ((k === 'cache_write_tokens_details' || k === 'cache_creation_tokens_details') && val && typeof val === 'object' && !Array.isArray(val)) {
        o[k] = Object.values(val).reduce((s, n) => s + (typeof n === 'number' ? n : 0), 0);
      } else {
        o[k] = sanitize(val);
      }
    }
    return o;
  }
  return v;
}
function sanitizeLine(line) {
  if (!line.startsWith('data: ')) return line;
  const raw = line.slice(6).trim();
  if (!raw || raw === '[DONE]') return line;
  try { return 'data: ' + JSON.stringify(sanitize(JSON.parse(raw))); } catch { return line; }
}

function findRoute(modelName, cfg) {
  const list = Object.entries(cfg.providers)
    .filter(([, p]) => p.channelSuffix && modelName.endsWith(p.channelSuffix))
    .sort((a, b) => b[1].channelSuffix.length - a[1].channelSuffix.length);
  if (!list.length) return null;
  const [id, p] = list[0];
  return { id, provider: p, upstreamModel: modelName.slice(0, -p.channelSuffix.length) };
}

function startProxyServer() {
  const cfg = loadCfg();
  const port = cfg.proxyPort || DEFAULT_PORT;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      let payload = null;
      try { payload = JSON.parse(body.toString('utf8')); } catch {}

      let route = null;
      if (payload && typeof payload.model === 'string') {
        route = findRoute(payload.model, cfg);
        if (route) {
          payload.model = route.upstreamModel;
          body = Buffer.from(JSON.stringify(payload), 'utf8');
        }
      }
      if (!route) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `未知渠道：${payload?.model || '(无 model 字段)'}。请检查 api-manager.json 中的 channelSuffix 配置。` }));
        return;
      }

      const upstreamUrl = endpointUrl(route.provider.baseUrl, req.url);
      const u = new URL(upstreamUrl);
      const headers = { ...req.headers, host: u.host };
      delete headers['content-length'];
      const sanitizeOn = route.provider.sanitize !== false;

      makeRequest(upstreamUrl, { method: req.method, headers, body, timeout: 120000 }, getProxyUrl(cfg, route.provider))
        .then(({ res: upRes }) => {
          const ct = upRes.headers['content-type'] || '';
          const h = { ...upRes.headers };
          delete h['content-length'];
          delete h['transfer-encoding'];
          res.writeHead(upRes.statusCode || 502, h);

          if (ct.includes('text/event-stream')) {
            let buf = '';
            upRes.setEncoding('utf8');
            upRes.on('data', (chunk) => {
              buf += chunk;
              const lines = buf.split('\n');
              buf = lines.pop() || '';
              for (const line of lines) res.write((sanitizeOn ? sanitizeLine(line) : line) + '\n');
            });
            upRes.on('end', () => {
              if (buf) res.write((sanitizeOn ? sanitizeLine(buf) : buf) + '\n');
              res.end();
            });
          } else {
            const bs = [];
            upRes.on('data', (c) => bs.push(c));
            upRes.on('end', () => {
              const raw = Buffer.concat(bs).toString('utf8');
              let text = raw;
              if (sanitizeOn) { try { text = JSON.stringify(sanitize(JSON.parse(raw))); } catch {} }
              res.end(text);
            });
          }
        })
        .catch((e) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: `上游请求失败：${e.message}` }));
          } else {
            res.end();
          }
        });
    });
  });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      err(`端口 ${port} 已被占用，代理可能已在运行。`);
    } else {
      err(`代理启动失败：${e.message}`);
    }
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
    out(`${C.g}代理已启动${C.z}  http://127.0.0.1:${port}/v1  (PID ${process.pid})`);
  });
}

// ───────────────────────── 进程管理 ─────────────────────────
async function proxyAlive() {
  try {
    const r = await httpRequest(`http://127.0.0.1:${loadCfg().proxyPort || DEFAULT_PORT}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', timeout: 1500,
    });
    return r.status === 400; // 400 = 代理在跑但不认识模型
  } catch {
    return false;
  }
}
function startDaemon() {
  const child = spawn(NODE, [SELF, '--daemon'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return child.pid;
}
function stopDaemon() {
  try {
    const pid = fs.readFileSync(PID_FILE, 'utf8').trim();
    execFileSync('taskkill', ['/PID', pid, '/F'], { stdio: 'ignore' });
    fs.unlinkSync(PID_FILE);
    return true;
  } catch {
    return false;
  }
}

// 重启代理并等到新进程就绪（新配置的渠道才会被加载）。
// 关键：stopDaemon 删掉 PID 文件、startDaemon 写入新 PID，必须等新 PID 出现才算重启完成，
// 否则紧接着测试会打到旧进程，误以为新渠道没生效。
async function restartDaemon(timeoutMs = 8000) {
  stopDaemon();
  startDaemon();
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await proxyAlive()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

// ───────────────────────── 自启 / 快捷方式 ─────────────────────────
function installAutostart(scriptPath = SELF, nodePath = NODE) {
  // 注册表 Run 键方式：开机直接调 --launch，脚本内部 detached + windowsHide 拉起真后台，
  // 全程没有 CMD 窗口；也不受启动文件夹"禁止写入脚本文件"的安全策略限制。
  // --launch 让代理脱离启动进程，避免注册表项把 node 卡在启动阶段。
  const value = `"${nodePath}" "${scriptPath}" --launch`;
  try {
    execFileSync(REG, ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', value, '/f'], { stdio: 'ignore' });
  } catch (e) {
    return { ok: false, msg: `写入注册表失败：${e.message}` };
  }
  // 清理旧版启动文件夹文件，并写入权威标记
  for (const p of [AUTO_CMD, AUTO_VBS]) {
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
  }
  const cfg = loadCfg();
  cfg.autostart = true;
  saveCfg(cfg);
  return { ok: true, path: `注册表 ${RUN_KEY} → ${RUN_NAME}` };
}
function uninstallAutostart() {
  let done = false;
  try { execFileSync(REG, ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], { stdio: 'ignore' }); done = true; } catch {}
  for (const p of [AUTO_VBS, AUTO_CMD]) {
    try { if (fs.existsSync(p)) { fs.unlinkSync(p); done = true; } } catch {}
  }
  const cfg = loadCfg();
  cfg.autostart = false;
  saveCfg(cfg);
  return true;
}
function installDesktopShortcut(scriptPath = SELF, nodePath = NODE) {
  const desktop = getDesktopDir();
  if (!fs.existsSync(desktop)) return { ok: false, msg: '找不到桌面目录' };
  const cmd = path.join(desktop, 'WB-API管理器.cmd');
  const content = `@echo off\r\n"${nodePath}" "${scriptPath}"\r\necho.\r\npause\r\n`;
  fs.writeFileSync(cmd, content, 'utf8');
  return { ok: true, path: cmd };
}

// ───────────────────────── 交互菜单 ─────────────────────────
function banner() {
  out('');
  out(`${C.c}${C.B}  ┌────────────────────────────────────────────┐${C.z}`);
  out(`${C.c}${C.B}  │        WorkBuddy API 管理器   v2.3          │${C.z}`);
  out(`${C.c}${C.B}  └────────────────────────────────────────────┘${C.z}`);
}

async function menu() {
  const cfg = loadCfg();
  const models = loadModels();
  const channels = Object.keys(cfg.providers).length;
  const alive = await proxyAlive();
  out('');
  out(`  ${dim('代理')} ${alive ? `${C.g}● 运行中${C.z}` : `${C.r}○ 未运行${C.z}`}   ${dim('已配置')} ${models.length} 个模型   ${dim('代理渠道')} ${channels} 个   ${dim('端口')} ${cfg.proxyPort}`);
  out(`  ${dim('快捷入口')} ${fs.existsSync(DESKTOP_CMD) ? `${C.g}已安装${C.z}` : `${C.y}未安装${C.z}`}   ${dim('开机自启')} ${autostartEnabled() ? `${C.g}已开启${C.z}` : `${C.y}未开启${C.z}`}`);
  out('');
  out('  [1] 添加 API（探测端点 + 配置向导）');
  out('  [2] 管理已配置 API（查看 / 测试 / 删除）');
  out(`  [3] ${alive ? '关闭' : '启动'}代理（一键开关）`);
  out('  [4] 代理服务管理（启动 / 停止 / 重启）');
  out('  [5] 系统设置（自启 / 桌面入口 / 出站代理）');
  out('  [6] 打包迁移（生成安装包给同事）');
  out('  [0] 退出');
  out('');
}

async function ask(rl, q, def = '') {
  const a = (await rl.question(`${q}${def ? ` ${dim(`[${def}]`)}` : ''}: `)).trim();
  return a || def;
}

async function mList(rl) {
  const models = loadModels();
  const cfg = loadCfg();
  out('');
  out(`  ${C.B}当前 models.json（${models.length} 条）${C.z}`);
  out(`  ${'─'.repeat(72)}`);
  models.forEach((m, i) => {
    const ch = cfg.providers[m.url?.includes('127.0.0.1') ? Object.keys(cfg.providers).find((k) => m.id?.endsWith(cfg.providers[k].channelSuffix)) || '-' : '-'];
    out(`  ${String(i + 1).padStart(2)}. ${m.name}`);
    out(`      ${dim('ID')} ${m.id}`);
    out(`      ${dim('URL')} ${m.url}   ${dim('Key')} ${maskKey(m.apiKey)}   ${dim('渠道')} ${ch}`);
  });
  out(`  ${'─'.repeat(72)}`);
}

// 合并入口：查看 / 测试 / 删除 已配置 API
async function mManageModels(rl) {
  const models = loadModels();
  if (!models.length) {
    warn('  当前没有配置任何模型，请先选 [1] 添加 API');
    return;
  }
  const cfg = loadCfg();
  out('');
  out(`  ${C.B}已配置 API（${models.length} 条）${C.z}`);
  out('  ' + '─'.repeat(72));
  models.forEach((m, i) => {
    const route = modelRoute(m, cfg);
    const ch = route.channel || '-';
    out(`  ${String(i + 1).padStart(2)}. ${m.name}`);
    out(`      ${dim(`ID ${m.id}  |  URL ${m.url}  |  Key ${maskKey(m.apiKey)}  |  ${route.wire} / ${route.viaProxy ? '代理' : '直连'} / 渠道 ${ch}`)}`);
  });
  out('  ' + '─'.repeat(72));
  out('  [1] 测试可用性（单个 / 多选 / 全部）');
  out('  [2] 修改显示名称（只改备注名，不影响运行）');
  out('  [3] 删除 API');
  out('  [0] 返回');
  const a = await ask(rl, '  选择', '0');
  if (a === '1') await mTestConfigured(rl);
  else if (a === '2') await mRename(rl);
  else if (a === '3') await mDelete(rl);
}

async function askProxy(rl, cfg) {
  return (await ask(rl, '  出站代理（如 http://127.0.0.1:7890；留空直连）', cfg.proxy || '')).trim();
}
async function askWire(rl) {
  out('    协议：[1] 自动探测  [2] Responses  [3] Chat Completions');
  const a = await ask(rl, '  选择', '1');
  return a === '2' ? 'responses' : a === '3' ? 'chat' : '';
}

async function mTest(rl) {
  out('');
  const base = await ask(rl, '  Base URL（如 https://ai.xxx.com/v1）');
  if (!base) { warn('已取消'); return; }
  const key = await ask(rl, '  API Key');
  if (!key) { warn('已取消'); return; }
  const proxy = await askProxy(rl, loadCfg());
  const forceWire = await askWire(rl);
  out('');
  out(`  ${dim('正在探测，可能需要 10~60 秒…')}`);
  try {
    const r = await probeApi(base, key, proxy, forceWire);
    out('');
    out(`  ${C.B}探测结果${C.z}`);
    out(`  ${'─'.repeat(72)}`);
    printProbe(r);
    out(`  ${'─'.repeat(72)}`);
    if (!r.wire) err('  该端点没有可用的对话协议，无法添加。');
    else ok(`  可用协议：${r.wire === 'responses' ? 'openai-responses' : 'Chat Completions'}`);
  } catch (e) {
    err(`  探测失败：${e.message}`);
  }
}

// 写入 models.json（及代理渠道表）；交互向导与命令行共用
function commitAdd({ cfg, direct, base, key, proxy, wire, needSanitize, chosen, suffix, customName, toolAns, imgAns, reasonAns }) {
  const models = loadModels();
  let kept;
  if (!direct) {
    cfg.providers[suffix] = {
      baseUrl: base.replace(/\/+$/, ''),
      channelSuffix: `-${suffix}`,
      wire,
      sanitize: needSanitize,
      apiKey: key,
      proxy,
      addedAt: new Date().toISOString().slice(0, 19),
    };
    saveCfg(cfg);
    const channelIdEnd = `-${suffix}`;
    kept = models.filter((m) => !(m.id?.startsWith('custom-local:') && m.id.endsWith(channelIdEnd)));
    for (const model of chosen) {
      kept.push({
        id: `custom-local:${model}-${suffix}`,
        name: `${customName ? `${customName}·${model}` : model}（${suffix}）`,
        vendor: 'Custom',
        url: `http://127.0.0.1:${cfg.proxyPort || DEFAULT_PORT}/v1`,
        apiKey: key,
        ...(wire === 'responses' ? { api: 'openai-responses' } : {}),
        supportsToolCall: toolAns.toLowerCase() !== 'n',
        supportsImages: imgAns.toLowerCase() === 'y',
        supportsReasoning: reasonAns.toLowerCase() === 'y',
        useCustomProtocol: false,
      });
    }
  } else {
    const addIds = new Set(chosen.map((m) => `custom-local:${m}`));
    kept = models.filter((m) => !addIds.has(m.id));
    const url = directBaseUrl(base);
    let label = '直连';
    try { label = new URL(base).hostname.replace(/^www\./, '').split('.')[0] || '直连'; } catch {}
    for (const model of chosen) {
      kept.push({
        id: `custom-local:${model}`,
        name: `${customName ? `${customName}·${model}` : model}（${label}直连）`,
        vendor: 'Custom',
        url,
        apiKey: key,
        ...(wire === 'responses' ? { api: 'openai-responses' } : {}),
        supportsToolCall: toolAns.toLowerCase() !== 'n',
        supportsImages: imgAns.toLowerCase() === 'y',
        supportsReasoning: reasonAns.toLowerCase() === 'y',
        useCustomProtocol: false,
      });
    }
  }
  return saveModels(kept);
}

function modelRoute(model, cfg) {
  const viaProxy = !!model.url && /^https?:\/\/127\.0\.0\.1(?::\d+)?\//.test(model.url);
  const channel = viaProxy
    ? Object.keys(cfg.providers).find((k) => model.id?.endsWith(cfg.providers[k].channelSuffix))
    : undefined;
  const wire = channel ? cfg.providers[channel].wire : (model.api === 'openai-responses' ? 'responses' : 'chat');
  return { viaProxy, channel, wire };
}

async function testModel(model, cfg) {
  const t0 = Date.now();
  const route = modelRoute(model, cfg);
  const name = String(model.id || '').replace(/^custom-local:/, '');
  const headers = { Authorization: `Bearer ${model.apiKey || ''}`, 'Content-Type': 'application/json' };
  const suffix = route.wire === 'responses' ? '/v1/responses' : '/v1/chat/completions';
  const target = endpointUrl(model.url, suffix);
  const body = route.wire === 'responses'
    ? { model: name, input: '只回复OK', max_output_tokens: 16, stream: true }
    : { model: name, messages: [{ role: 'user', content: '只回复OK' }], max_tokens: 16, stream: true };

  try {
    const rp = await httpSse(target, { headers, body: JSON.stringify(body), timeout: 75000 }, route.viaProxy ? '' : getProxyUrl(cfg));
    const text = route.wire === 'responses' ? responseText(rp.events) : chatText(rp.events);
    let errMsg = '';
    for (const e of rp.events) {
      const em = e.error || e.response?.error;
      if (em) errMsg = typeof em === 'string' ? em : (em.message || JSON.stringify(em));
    }
    const okFlag = rp.status === 200 && !errMsg && !!text.trim();
    return {
      ok: okFlag, status: rp.status, text, mode: route.viaProxy ? '代理' : '直连',
      wire: route.wire, channel: route.channel || '-', elapsed: Date.now() - t0,
      error: errMsg || (rp.status !== 200 ? `HTTP ${rp.status}` : '没有拿到回复文本'),
    };
  } catch (e) {
    return {
      ok: false, status: 0, text: '', mode: route.viaProxy ? '代理' : '直连',
      wire: route.wire, channel: route.channel || '-', elapsed: Date.now() - t0, error: e.message,
    };
  }
}

function selectModelIndexes(models, ans) {
  if (!ans) return [];
  if (ans.toLowerCase() === 'all') return models.map((_, i) => i + 1);
  return [...new Set(ans.split(/[,\s]+/).map(Number).filter((n) => n >= 1 && n <= models.length))];
}

function printModelTestRow(models, cfg, idx, r) {
  const m = models[idx - 1];
  const tag = r.ok ? `${C.g}可用${C.z}` : `${C.r}失败${C.z}`;
  out(`  ${String(idx).padStart(2)}. ${m.name}  ${tag}  ${dim(`${r.wire} / ${r.mode} / ${(r.elapsed / 1000).toFixed(1)}s`)}`);
  if (r.ok) out(`      ${dim('回复')} ${r.text.trim().slice(0, 80)}`);
  else out(`      ${C.r}${String(r.error).slice(0, 180)}${C.z}`);
}

async function runModelTests(sel) {
  const models = loadModels();
  const cfg = loadCfg();
  if (!models.length) { warn('  当前没有配置任何模型'); return; }
  const idxs = selectModelIndexes(models, sel);
  if (!idxs.length) { warn('  序号无效（可输入 1、1,3、all）'); return; }
  out('');
  let pass = 0;
  const failures = [];
  for (const n of idxs) {
    out(`  ${dim('测试')} ${models[n - 1].name} …`);
    const r = await testModel(models[n - 1], cfg);
    if (r.ok) pass++; else failures.push(r);
    printModelTestRow(models, cfg, n, r);
  }
  out(`  ${'─'.repeat(72)}`);
  out(`  结果：${pass}/${idxs.length} 可用`);
  if (failures.some((r) => /出站代理|ECONNREFUSED|连接超时|代理/.test(String(r.error)))) {
    warn('  有模型因出站代理不可用而失败：请启动 v2rayN/Clash，或在菜单 5 → 4 修改代理设置。');
  }
}

async function mTestConfigured(rl) {
  const models = loadModels();
  const cfg = loadCfg();
  if (!models.length) { warn('  当前没有配置任何模型'); return; }
  out('');
  out(`  ${C.B}已配置模型${C.z}  ${dim('（可输入 1、1,3,5 或 all）')}`);
  models.forEach((m, i) => {
    const route = modelRoute(m, cfg);
    out(`  ${String(i + 1).padStart(2)}. ${m.name}  ${dim(`[${route.wire} / ${route.viaProxy ? '代理' : '直连'}]`)}`);
  });
  const ans = await ask(rl, '  输入序号', 'all');
  await runModelTests(ans);
}

async function mAdd(rl) {
  out('');
  out(`  ${C.B}添加 API 向导${C.z}`);
  out(`  ${dim('代理模式可区分同名模型并清洗字段；直连模式不依赖后台进程。')}`);
  out('');

  const cfg = loadCfg();
  const base = await ask(rl, '  Base URL（如 https://ai.xxx.com/v1）');
  if (!base) { warn('已取消'); return; }
  const key = await ask(rl, '  API Key');
  if (!key) { warn('已取消'); return; }
  const proxy = await askProxy(rl, cfg);
  const forceWire = await askWire(rl);

  out(`  ${dim('说明：部分 API 不支持 /v1/models 拉列表，可直接手动指定模型 ID。')}`);
  const manualAns = await ask(rl, '  模型 ID（多个用逗号；留空则自动获取模型列表）', '');
  let manualModels = manualAns.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

  out(`  ${dim('正在探测端点…')}`);
  let r;
  try { r = await probeApi(base, key, proxy, forceWire, manualModels); } catch (e) { err(`  探测失败：${e.message}`); return; }

  // 拉不到列表 + 没手动指定 + 探测失败 → 给一次补救机会，让用户输入真实模型 ID 重试
  if (!r.wire && !manualModels.length && !r.models.length) {
    warn('  未获取到模型列表，且兜底模型测试失败。');
    const retry = await ask(rl, '  请输入该渠道的真实模型 ID 重试（留空则放弃）', '');
    if (retry.trim()) {
      manualModels = retry.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      out(`  ${dim('用手动模型 ID 重新探测…')}`);
      try { r = await probeApi(base, key, proxy, forceWire, manualModels); } catch (e) { err(`  探测失败：${e.message}`); return; }
    }
  }

  if (!r.wire) {
    err('  没有可用的对话协议，无法添加。常见原因：账号未开通对应模型 / 模型 ID 不对 / 平台服务暂时不可用 / Base URL 填成了网站首页地址。');
    printProbe(r);
    return;
  }
  out('');
  out(`  ${C.B}可用模型${C.z}`);
  const showModels = r.models.length ? r.models : manualModels;
  showModels.forEach((m, i) => out(`    ${i + 1}. ${m}`));
  if (!showModels.length) out(`    ${dim('未获取到模型列表，可手动输入模型名')}`);

  const pick = await ask(rl, '  选择模型序号（逗号分隔，如 1,3；或输入 all；也可直接输入模型名）', showModels.length ? 'all' : '');
  let chosen = [];
  if (pick.toLowerCase() === 'all') {
    chosen = showModels.length ? showModels : manualModels;
  } else if (/^[\d,\s]+$/.test(pick) && pick.trim()) {
    chosen = pick.split(/[,\s]+/).map((n) => showModels[Number(n) - 1]).filter(Boolean);
  } else {
    chosen = [pick];
  }
  if (!chosen.length) {
    const manual = await ask(rl, '  请输入模型名');
    if (manual) chosen = manual.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  }
  if (!chosen.length) { warn('  没有选中任何模型，已取消'); return; }

  // 接入模式
  out('');
  out(`  ${C.B}接入模式${C.z}`);
  out('    [1] 代理模式：同名模型可多渠道共存 + 字段清洗（需代理常驻）');
  out('    [2] 直连模式：写入上游地址，不依赖代理（同名模型会冲突）');
  const mode = await ask(rl, '  选择', '1');
  const direct = mode === '2';

  let suggested = '';
  try { suggested = new URL(base).hostname.replace(/^www\./, '').split('.')[0]; } catch {}
  let suffix = '';
  if (direct) {
    warn('  直连模式的 ID 必须是上游真实模型名，同名模型无法区分两个渠道。');
    if (r.needSanitize) warn('  上游 usage 含不兼容字段，直连可能被 WorkBuddy 拒绝；报错时请改用代理模式。');
    const dup = chosen.filter((m) => loadModels().some((x) => x.id === `custom-local:${m}`));
    if (dup.length) {
      warn(`  以下 ID 已存在：${dup.join(', ')}`);
      const go = await ask(rl, '  覆盖这些条目？(y/N)', 'N');
      if (go.toLowerCase() !== 'y') { warn('  已取消'); return; }
    }
  } else {
    const suffixRaw = await ask(rl, '  渠道标识（英文，用于区分供应商，如 chatflows / codego）', suggested);
    suffix = suffixRaw.toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!suffix) { warn('  渠道标识无效，已取消'); return; }
    if (cfg.providers[suffix]) {
      warn(`  渠道 "${suffix}" 已存在：${cfg.providers[suffix].baseUrl}`);
      const overwrite = await ask(rl, '  覆盖该渠道？(y/N)', 'N');
      if (overwrite.toLowerCase() !== 'y') { warn('  已取消'); return; }
    }
  }

  const customName = await ask(rl, '  显示名称前缀（如 GPT-6.1 Sol；留空则用模型名）', '');
  out('');
  out(`  ${dim('协议')} ${r.wire === 'responses' ? 'openai-responses' : 'Chat Completions'}；${dim('工具调用')} ${r.tools ? '检出支持' : '未检出'}；${dim('字段清洗')} ${r.needSanitize ? '需要' : '不需要'}`);
  const toolAns = await ask(rl, '  开启工具调用 supportsToolCall？(Y/n)', r.tools ? 'Y' : 'y');
  const imgAns = await ask(rl, '  开启图片输入 supportsImages？(y/N)', 'N');
  const reasonAns = await ask(rl, '  开启推理 supportsReasoning？(y/N)', 'N');

  const bak = commitAdd({
    cfg, direct, base, key, proxy, wire: r.wire, needSanitize: r.needSanitize,
    chosen, suffix, customName, toolAns, imgAns, reasonAns,
  });
  out('');
  ok(`  已添加 ${chosen.length} 个模型（${direct ? '直连' : `代理渠道 ${suffix}`}）`);
  out(`  ${dim('备份')} ${bak}`);
  out(`  ${dim('提示')} 在 WorkBuddy 模型选择器里手动切换到新名称；${direct ? '直连模式无需启动代理' : '使用前确保代理在运行'}。`);

  // 代理模式新增了渠道：代理进程只在启动时读配置，不重启就不认识新渠道（会报 400 未知渠道）
  if (!direct) {
    out('');
    warn('  代理只在启动时读取渠道配置，新渠道需要重启代理才能生效。');
    const doRestart = await ask(rl, '  是否立即重启代理？(Y/n)', 'Y');
    if (doRestart.toLowerCase() !== 'n') {
      out(`  ${dim('正在重启代理…')}`);
      const okRestart = await restartDaemon();
      if (okRestart) ok('  代理已重启，新渠道立即生效。');
      else err('  代理重启未确认成功，请到菜单 [4] 代理服务管理手动重启后重试。');
    } else {
      warn('  已跳过。记得稍后到菜单 [3] 关再开（或 [4] 重启）代理，否则新渠道会报 400。');
    }
  }
}

async function mDelete(rl) {
  const models = loadModels();
  if (!models.length) { warn('  当前没有配置任何模型'); return; }
  out('');
  models.forEach((m, i) => out(`  ${String(i + 1).padStart(2)}. ${m.name}  ${dim(m.id)}`));
  const ans = await ask(rl, '  输入要删除的序号（逗号分隔）或 q 取消', 'q');
  if (ans.toLowerCase() === 'q') { warn('  已取消'); return; }
  const idx = [...new Set(ans.split(/[,\s]+/).map(Number).filter((n) => n >= 1 && n <= models.length))];
  if (!idx.length) { warn('  序号无效'); return; }
  out('');
  idx.forEach((n) => out(`  ${n}. ${models[n - 1].name}`));
  const confirm = await ask(rl, '  确认删除以上模型？(y/N)', 'N');
  if (confirm.toLowerCase() !== 'y') { warn('  已取消'); return; }

  const cfg = loadCfg();
  const keep = models.filter((_, i) => !idx.includes(i + 1));
  const bak = saveModels(keep);
  // 清理不再使用的渠道
  const usedSuffixes = new Set(keep.filter((m) => m.url?.includes('127.0.0.1')).map((m) => Object.keys(cfg.providers).find((k) => m.id?.endsWith(cfg.providers[k].channelSuffix))).filter(Boolean));
  for (const k of Object.keys(cfg.providers)) if (!usedSuffixes.has(k)) delete cfg.providers[k];
  saveCfg(cfg);
  ok(`  已删除 ${idx.length} 条配置`);
  out(`  ${dim('备份')} ${bak}`);
}

// 只修改 models.json 里的 name 字段（备注名）。
// ID / URL / apiKey / api / supports* 一律不动 —— 路由和测试都依赖 ID，所以模型运行不受影响。
async function mRename(rl) {
  const models = loadModels();
  if (!models.length) { warn('  当前没有配置任何模型'); return; }
  const cfg = loadCfg();
  out('');
  out(`  ${C.B}修改显示名称${C.z}  ${dim('只改备注名，不改 ID / 地址 / Key，模型运行不受影响')}`);
  out('  ' + '─'.repeat(72));
  models.forEach((m, i) => {
    const route = modelRoute(m, cfg);
    out(`  ${String(i + 1).padStart(2)}. ${m.name}`);
    out(`      ${dim(`ID ${m.id}  |  ${route.wire} / ${route.viaProxy ? '代理' : '直连'} / 渠道 ${route.channel || '-'}`)}`);
  });
  out('  ' + '─'.repeat(72));
  const ans = await ask(rl, '  输入要改名的序号（单个）或 q 取消', 'q');
  if (ans.toLowerCase() === 'q') { warn('  已取消'); return; }
  const idx = Number(ans);
  if (!Number.isInteger(idx) || idx < 1 || idx > models.length) { warn('  序号无效'); return; }

  const old = models[idx - 1];
  out(`  ${dim('当前名称')} ${old.name}`);
  const newName = (await ask(rl, '  新显示名称', '')).trim();
  if (!newName) { warn('  名称不能为空，已取消'); return; }
  if (newName === old.name) { warn('  名称没有变化，已取消'); return; }

  const updated = models.map((m, i) => (i === idx - 1 ? { ...m, name: newName } : m));
  const bak = saveModels(updated);
  ok(`  已改名为：${newName}`);
  out(`  ${dim('备份')} ${bak}`);
  out(`  ${dim('说明')} 只改了显示名，模型 ID / 接口 / Key 均未动，调用不受影响。`);

  const testAns = await ask(rl, '  是否立即测试这个模型确认可用？(Y/n)', 'Y');
  if (testAns.toLowerCase() !== 'n') {
    out(`  ${dim('正在测试…')}`);
    const r = await testModel(updated[idx - 1], cfg);
    printModelTestRow(updated, cfg, idx, r);
  }
  warn('  若 WorkBuddy 模型选择器仍显示旧名称，重启 WorkBuddy 即可刷新。');
}

async function mProxyToggle() {
  const alive = await proxyAlive();
  out('');
  if (alive) {
    if (stopDaemon()) ok('  代理已关闭');
    else err('  关闭失败，请检查 PID 文件');
  } else {
    const pid = startDaemon();
    await sleep(900);
    ok(`  代理已启动（PID ${pid}）`);
  }
}

async function mProxy(rl) {
  const alive = await proxyAlive();
  out('');
  out(`  代理状态：${alive ? `${C.g}运行中${C.z}` : `${C.r}未运行${C.z}`}`);
  out('  [1] 启动代理');
  out('  [2] 停止代理');
  out('  [3] 重启代理');
  out('  [0] 返回');
  const a = await ask(rl, '  选择', '0');
  if (a === '1') {
    if (alive) { warn('  代理已在运行'); return; }
    const pid = startDaemon();
    await sleep(900);
    ok(`  已启动代理（PID ${pid}）`);
  } else if (a === '2') {
    if (!alive) { warn('  代理未运行'); return; }
    if (stopDaemon()) ok('  已停止代理'); else err('  停止失败，请检查 PID 文件');
  } else if (a === '3') {
    if (alive) stopDaemon();
    const pid = startDaemon();
    await sleep(900);
    ok(`  已重启代理（PID ${pid}）`);
  }
}

async function mAutostart(rl) {
  const cfg = loadCfg();
  const proxyOn = await proxyAlive();
  out('');
  out(`  代理状态：${proxyOn ? `${C.g}运行中${C.z}` : `${C.r}未运行${C.z}`}`);
  out(`  开机自启：${autostartEnabled() ? `${C.g}已开启${C.z}` : `${C.y}未开启${C.z}`}`);
  out(`  桌面入口：${fs.existsSync(DESKTOP_CMD) ? `${C.g}已安装${C.z}` : `${C.y}未安装${C.z}`}`);
  out('  [1] 开启开机自启（代理后台常驻）');
  out('  [2] 关闭开机自启');
  out('  [3] 安装桌面快捷入口（双击打开管理菜单）');
  out(`  [4] 设置出站代理（当前：${cfg.proxy || '直连'}）`);
  out('  [0] 返回');
  const a = await ask(rl, '  选择', '0');
  if (a === '1') {
    const r = installAutostart();
    if (r.ok) {
      ok(`  已开启开机自启：${r.path}`);
      if (!proxyOn) { startDaemon(); await sleep(900); ok('  代理已同时启动'); }
    } else err(`  ${r.msg}`);
  } else if (a === '2') {
    ok(uninstallAutostart() ? '  已关闭开机自启（当前代理仍在运行，重启后不再自动启动）' : '  本来就没有开启');
  } else if (a === '3') {
    const r = installDesktopShortcut();
    if (r.ok) ok(`  已安装桌面入口：${r.path}`); else err(`  ${r.msg}`);
  } else if (a === '4') {
    const v = await ask(rl, '  出站代理地址（留空直连）', cfg.proxy || '');
    cfg.proxy = v.trim();
    saveCfg(cfg);
    ok(`  出站代理已设为：${cfg.proxy || '直连'}`);
    warn('  如果代理正在运行，请重启代理以加载新设置（菜单 4 → 3）。');
  }
}

async function interactive() {
  banner();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      await menu();
      const a = (await rl.question('  请输入选项 [0-6]: ')).trim();
      try {
        if (a === '0') { out(''); out('  已退出。'); break; }
        if (a === '1') await mAdd(rl);
        else if (a === '2') await mManageModels(rl);
        else if (a === '3') await mProxyToggle();
        else if (a === '4') await mProxy(rl);
        else if (a === '5') await mAutostart(rl);
        else if (a === '6') await mPackage(rl);
        else warn('  无效选项');
      } catch (e) {
        err(`  操作出错：${e.message}`);
      }
      if (a !== '0') await rl.question(`  ${dim('按回车继续…')}`);
    }
  } finally {
    rl.close();
  }
}

// ───────────────────────── 命令行模式 ─────────────────────────
async function cliStatus() {
  const cfg = loadCfg();
  const models = loadModels();
  const alive = await proxyAlive();
  out(`代理：${alive ? `${C.g}运行中${C.z}` : `${C.r}未运行${C.z}`}  http://127.0.0.1:${cfg.proxyPort || DEFAULT_PORT}   出站：${cfg.proxy || '直连'}`);
  out(`自启：${autostartEnabled() ? '已开启' : '未开启'}   桌面入口：${fs.existsSync(DESKTOP_CMD) ? '已安装' : '未安装'}`);
  out(`模型：${models.length} 条，渠道 ${Object.keys(cfg.providers).length} 个`);
  models.forEach((m) => out(`  - ${m.name}  ${dim(m.id)}`));
}

// ───────────────────────── 迁移 / 打包 ─────────────────────────
// 目标机器一键初始化：用"当前正在运行的 node + 当前脚本路径"安装自启和桌面入口，
// 因此不依赖任何硬编码路径。出站代理可交互设置，默认直连。
async function cliInstall() {
  out('');
  out(`  ${C.B}WorkBuddy API 管理器 · 一键安装${C.z}`);
  out(`  ${dim('Node')} ${NODE}`);
  out(`  ${dim('脚本')} ${SELF}`);
  out(`  ${dim('配置目录')} ${WB}`);
  fs.mkdirSync(WB, { recursive: true });

  // 关键：把脚本复制到稳定位置 ~/.workbuddy/，让自启和桌面入口指向它。
  // 否则同事装完若删掉解压目录，入口会失效。
  const stableScript = path.join(WB, 'wb-api-manager.mjs');
  const needCopy = path.resolve(SELF) !== path.resolve(stableScript);
  if (needCopy) {
    try {
      fs.copyFileSync(SELF, stableScript);
      ok(`  主程序已安装到稳定位置：${stableScript}`);
    } catch (e) {
      err(`  复制主程序失败：${e.message}`);
      return;
    }
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let proxy = '';
  try {
    out('');
    out('  出站代理：如果这台机器访问国外 API 需要代理，填地址（如 http://127.0.0.1:7890）；否则直接回车走直连。');
    proxy = (await ask(rl, '  出站代理地址（留空=直连）', '')).trim();
  } finally {
    rl.close();
  }
  const cfg = loadCfg();
  cfg.proxy = proxy;
  saveCfg(cfg);
  out(`  ${dim('出站代理')} ${proxy || '直连'}`);

  const a = installAutostart(stableScript, NODE);
  if (a.ok) ok(`  开机自启已安装（无窗口后台）：${a.path}`); else err(`  开机自启失败：${a.msg}`);
  const s = installDesktopShortcut(stableScript, NODE);
  if (s.ok) ok(`  桌面入口已安装：${s.path}`); else err(`  桌面入口失败：${s.msg}`);
  if (!loadModels().length) warn(`  尚未添加任何 API。桌面双击「WB-API管理器.cmd」→ 选 [1] 添加 API。`);
  out('');
  ok('  安装完成。首次使用请在 WorkBuddy 模型选择器里切换到新添加的模型。');
}

// 交互菜单里的「打包迁移」：询问输出目录，生成给同事的安装包
async function mPackage(rl) {
  out('');
  out(`  ${C.B}打包迁移${C.z}`);
  out(`  ${dim('生成一个文件夹，含脚本、一键安装.cmd、使用说明；不含任何 API Key。')}`);
  const def = path.join(getDesktopDir(), 'WorkBuddy-API管理器-安装包');
  const dest = await ask(rl, '  输出目录', def);
  const result = buildPackage(dest.trim());
  if (!result.ok) { err(`  打包失败：${result.msg}`); return; }
  out('');
  ok(`  安装包已生成：${result.dir}`);
  result.files.forEach((f) => out(`    ${dim('·')} ${f}`));
  out(`  ${dim('提示')} 把整个文件夹压缩后发给同事；同事解压后双击「安装.cmd」即可。`);
}

// 生成安装包（纯文件操作，可被菜单和命令行共用）
function buildPackage(dest) {
  try {
    fs.mkdirSync(dest, { recursive: true });
    const files = [];

    // 1) 脚本本体（复制自身）
    const scriptDst = path.join(dest, 'wb-api-manager.mjs');
    fs.copyFileSync(SELF, scriptDst);
    files.push('wb-api-manager.mjs（主程序）');

    // 2) 一键安装.cmd —— 智能找 node：优先 WorkBuddy 自带，其次 PATH
    const nodeQuoted = `"${NODE}"`;
    const installCmd = [
      '@echo off',
      'chcp 65001 >nul',
      'title WorkBuddy API 管理器 - 安装',
      'set "NODE="',
      'rem 优先使用 WorkBuddy 自带 Node（取版本目录里最新的 node.exe）',
      'for /d %%D in ("%USERPROFILE%\\.workbuddy\\binaries\\node\\versions\\*") do (',
      '  if exist "%%D\\node.exe" set "NODE=%%D\\node.exe"',
      ')',
      'rem 没有 WorkBuddy Node 就用 PATH 里的 node',
      'if not defined NODE (',
      '  for /f "delims=" %%i in (\'where node 2^>nul\') do if not defined NODE set "NODE=%%i"',
      ')',
      'if not defined NODE (',
      '  echo 未找到 Node.js。请先安装 WorkBuddy，或安装 Node.js 后重试。',
      '  pause',
      '  exit /b 1',
      ')',
      `echo 使用 Node: %NODE%`,
      `if not exist "%~dp0wb-api-manager.mjs" (`,
      '  echo 找不到 wb-api-manager.mjs，请确认安装包文件完整。',
      '  pause',
      '  exit /b 1',
      ')',
      `"%NODE%" "%~dp0wb-api-manager.mjs" --install`,
      'echo.',
      'pause',
    ].join('\r\n') + '\r\n';
    const cmdDst = path.join(dest, '安装.cmd');
    fs.writeFileSync(cmdDst, installCmd, 'utf8');
    files.push('安装.cmd（双击一键安装）');

    // 3) 使用说明.md（静态，不含任何 Key / 配置）
    const readme = [
      '# WorkBuddy API 管理器 · 使用说明',
      '',
      '## 这是什么',
      '一个给 WorkBuddy 管理自定义 API 的小工具：测试接口、添加模型（可区分同名模型的供应商）、开关本地代理、设置开机自启。',
      '',
      '## 安装（一次性）',
      '1. 确保这台电脑已安装 WorkBuddy（脚本会把模型写进 `~/.workbuddy/models.json`）。',
      '2. 双击本文件夹里的 **安装.cmd**。',
      '3. 按提示填出站代理地址：需要代理才能访问国外 API 就填（如 `http://127.0.0.1:7890`），否则直接回车。',
      '4. 安装完成，桌面会出现 **WB-API管理器.cmd**。',
      '',
      '## 日常使用',
      '- 双击桌面 **WB-API管理器.cmd** 打开菜单。',
      '- 菜单 [1] 添加 API：填 Base URL 和 Key，自动探测协议和可用模型，可自定义渠道标识区分同名模型。若该 API 不支持拉模型列表，会让你直接手动填模型 ID。代理模式添加成功后会询问是否立即重启代理（新渠道必须重启才生效，否则报 400）。',
      '- 菜单 [2] 管理已配置 API：查看、测试、修改显示名称（备注名）、删除。只改显示名不影响模型运行；改完若 WorkBuddy 选择器还是旧名，重启 WorkBuddy 刷新。',
      '- 菜单 [3] 一键开关代理；[4] 代理服务管理；[5] 系统设置（自启 / 桌面 / 出站代理）；[6] 打包迁移。',
      '',
      '## 两种接入模式',
      '- **代理模式**：模型名带渠道后缀，多个供应商的同名模型可共存；会清洗上游不兼容字段；需要本地代理常驻（已设开机自启，无窗口）。',
      '- **直连模式**：直接写入上游地址，不依赖代理；同名模型会冲突，遇到 usage 字段报错时改用代理模式。',
      '',
      '## 命令行（可选）',
      '```bash',
      'wb-api-manager.mjs --status                 # 查看状态',
      'wb-api-manager.mjs --proxy                  # 代理一键开关',
      'wb-api-manager.mjs --test-models all        # 测试全部模型',
      'wb-api-manager.mjs --probe <url> <key> [proxy] [wire] [模型ID]  # 测试新端点（可指定模型）',
      '```',
      '',
      '## 安全提醒',
      '- 本安装包 **不含任何 API Key**，Key 由使用者自行添加。',
      '- 添加 Key 后，`~/.workbuddy/models.json` 和 `api-manager.json` 含明文 Key，请勿外传这两个文件。',
      '',
      '## 卸载',
      '菜单 [5] → [2] 关闭开机自启，再删除桌面的 WB-API管理器.cmd 和 `~/.workbuddy/wb-api-manager.mjs` 即可。',
      '',
    ].join('\n');
    const readmeDst = path.join(dest, '使用说明.md');
    fs.writeFileSync(readmeDst, readme, 'utf8');
    files.push('使用说明.md');

    return { ok: true, dir: dest, files };
  } catch (e) {
    return { ok: false, msg: e.message };
  }
}

async function cliPackage(destArg) {
  const dest = (destArg || path.join(getDesktopDir(), 'WorkBuddy-API管理器-安装包')).trim();
  const result = buildPackage(dest);
  if (!result.ok) { err(`打包失败：${result.msg}`); return; }
  ok(`安装包已生成：${result.dir}`);
  result.files.forEach((f) => out(`  · ${f}`));
}

async function cliSetup() {
  const a = installAutostart();
  if (a.ok) ok(`开机自启已安装：${a.path}`); else err(`开机自启失败：${a.msg}`);
  const s = installDesktopShortcut();
  if (s.ok) ok(`桌面入口已安装：${s.path}`); else err(`桌面入口失败：${s.msg}`);
  const alive = await proxyAlive();
  if (!alive) {
    const pid = startDaemon();
    await sleep(1000);
    ok(`代理已启动（PID ${pid}）`);
  } else {
    ok('代理已在运行');
  }
}

async function cliTest() {
  const cfg = loadCfg();
  const seen = new Set();
  for (const [id, p] of Object.entries(cfg.providers)) {
    const k = `${p.baseUrl}|${p.apiKey}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out('');
    out(`  ${C.B}渠道 ${id}${C.z}  ${p.baseUrl}`);
    try {
      const r = await probeApi(p.baseUrl, p.apiKey, getProxyUrl(cfg, p));
      printProbe(r);
    } catch (e) {
      err(`  测试失败：${e.message}`);
    }
  }
}

async function cliTestModels(sel = 'all') {
  await runModelTests(sel);
}

async function cliDelete(idsArg) {
  const models = loadModels();
  const targets = (idsArg || '').split(/[,\s]+/).filter(Boolean);
  if (!targets.length) { err('用法：--delete <模型ID或名称,ID或名称>'); return; }
  const keep = models.filter((m) => !targets.includes(m.id) && !targets.includes(m.name));
  if (keep.length === models.length) { err('没有匹配到任何模型'); return; }
  const cfg = loadCfg();
  const bak = saveModels(keep);
  const used = new Set(keep.filter((m) => m.url?.includes('127.0.0.1'))
    .map((m) => Object.keys(cfg.providers).find((k) => m.id?.endsWith(cfg.providers[k].channelSuffix))).filter(Boolean));
  for (const k of Object.keys(cfg.providers)) if (!used.has(k)) delete cfg.providers[k];
  saveCfg(cfg);
  ok(`已删除 ${models.length - keep.length} 条模型`);
  out(`  ${dim('备份')} ${bak}`);
}

async function cliRename(target, newName) {
  if (!target || !newName) { err('用法：--rename <模型ID或名称> <新名称>'); return; }
  const models = loadModels();
  const i = models.findIndex((m) => m.id === target || m.name === target);
  if (i < 0) { err(`没有匹配到模型：${target}`); return; }
  if (newName === models[i].name) { warn('名称没有变化，已跳过'); return; }
  const bak = saveModels(models.map((m, n) => (n === i ? { ...m, name: newName } : m)));
  ok(`已将「${models[i].name}」改名为「${newName}」`);
  out(`  ${dim('备份')} ${bak}`);
  out(`  ${dim('提示')} 只改显示名，不影响模型调用；若 WorkBuddy 未刷新，重启它即可。`);
}

async function cliAdd(direct) {
  const a = process.argv;
  const usage = direct
    ? '--add-direct <BaseURL> <APIKey> <模型名,模型名> [出站代理|-] [responses|chat] [显示名前缀]'
    : '--add <BaseURL> <APIKey> <渠道标识> <模型名,模型名> [出站代理|-] [responses|chat] [显示名前缀]';
  const base = a[3], key = a[4], third = a[5], fourth = a[6];
  const suffix = direct ? '' : (third || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  const modelsArg = direct ? third : fourth;
  const proxyArg = a[direct ? 6 : 7];
  const wireArg = a[direct ? 7 : 8];
  const customName = a[direct ? 8 : 9] || '';
  if (!base || !key || !modelsArg || (!direct && !suffix)) { err(`用法：${usage}`); return; }
  if (wireArg && !['responses', 'chat'].includes(wireArg)) { err('wire 只能是 responses 或 chat'); return; }

  const cfg = loadCfg();
  const proxy = proxyArg === '-' ? '' : (proxyArg || cfg.proxy || '');
  const chosen = modelsArg.split(/[,\s]+/).filter(Boolean);
  out(`  正在探测 ${base} …  ${dim(`出站：${proxy || '直连'}；模型：${chosen.join(', ')}`)}`);
  const r = await probeApi(base, key, proxy, wireArg || '', chosen);
  printProbe(r);
  if (!r.wire) { err('  没有可用的对话协议，未添加。请确认模型 ID 是否属于该渠道且账号已开通。'); return; }
  const bak = commitAdd({
    cfg, direct, base, key, proxy, wire: r.wire, needSanitize: r.needSanitize,
    chosen, suffix, customName, toolAns: 'Y', imgAns: 'N', reasonAns: 'N',
  });
  ok(`  已${direct ? '直连' : `代理渠道 ${suffix}`}添加 ${chosen.length} 个模型`);
  out(`  ${dim('备份')} ${bak}`);
  out(`  ${dim('提示')} 在 WorkBuddy 模型选择器里手动切换到新名称。`);
  if (!direct) {
    out(`  ${dim('正在重启代理以加载新渠道…')}`);
    const okRestart = await restartDaemon();
    if (okRestart) ok('  代理已重启，新渠道立即生效。');
    else warn('  代理重启未确认成功，请执行 --proxy 关再开后重试。');
  }
}

// ───────────────────────── 入口 ─────────────────────────
const arg = process.argv[2];
if (arg === '--launch') {
  // 由开机启动项调用：以完全脱离、隐藏窗口的方式拉起代理后立即退出
  startDaemon();
  process.exit(0);
} else if (arg === '--daemon') {
  startProxyServer();
  } else if (arg === '--probe') {
  const [, , , base, key, proxy = '', wire = '', models = ''] = process.argv;
  if (!base || !key) {
    err('用法：--probe <BaseURL> <APIKey> [出站代理] [responses|chat] [模型ID,模型ID]');
  } else {
    const manual = models ? models.split(/[,\s]+/).filter(Boolean) : [];
    probeApi(base, key, proxy, wire, manual).then(printProbe).catch((e) => err(e.message));
  }
} else if (arg === '--add-direct') {
  cliAdd(true).catch((e) => err(e.message));
} else if (arg === '--add') {
  cliAdd(false).catch((e) => err(e.message));
} else if (arg === '--delete') {
  cliDelete(process.argv[3]).catch((e) => err(e.message));
} else if (arg === '--rename') {
  cliRename(process.argv[3], process.argv[4]).catch((e) => err(e.message));
} else if (arg === '--status') {
  cliStatus().catch((e) => err(e.message));
} else if (arg === '--test') {
  cliTest().catch((e) => err(e.message));
} else if (arg === '--test-models') {
  cliTestModels(process.argv[3] || 'all').catch((e) => err(e.message));
} else if (arg === '--proxy') {
  mProxyToggle().catch((e) => err(e.message));
} else if (arg === '--install') {
  cliInstall().catch((e) => err(e.message));
} else if (arg === '--package') {
  cliPackage(process.argv[3]).catch((e) => err(e.message));
} else if (arg === '--setup') {
  cliSetup().catch((e) => err(e.message));
} else {
  interactive().catch((e) => { err(e.message); process.exit(1); });
}
