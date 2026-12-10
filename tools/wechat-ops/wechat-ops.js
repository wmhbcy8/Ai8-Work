#!/usr/bin/env node
/**
 * wechat-ops — 微信（iLink Bot 渠道）运营守护
 *
 * 作用（AionCore 的 weixin 渠道插件只负责“收发 + AI 回复”，本守护补齐运营层）：
 *  1. 自动批准 pairing（默认开启，可用配置关闭）——避免每个新联系人先卡在“等待授权”
 *  2. 轮询微信渠道会话的新消息，落到 macOS 通知，主人不用一直盯窗口
 *  3. 命中“转人工”关键词时，发强提醒 + 写升级日志，配合助理提示词里的转人工规则
 *
 * 用法：
 *   node wechat-ops.js --once          跑一轮（自检 / 手动）
 *   node wechat-ops.js                 常驻轮询（默认 8s）
 *   node wechat-ops.js --status        只看渠道状态
 *
 * 配置（可选）：~/Ai8Work-config/wechat-ops.json
 *   { "autoApprove": true, "intervalMs": 8000, "notify": true,
 *     "escalateKeywords": ["人工", "客服", ...] }
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const HOME = os.homedir();
const LOG_DIR = path.join(HOME, 'Ai8Work-logs');
const CONFIG_PATH = path.join(HOME, 'Ai8Work-config', 'wechat-ops.json');
const STATE_PATH = path.join(LOG_DIR, 'wechat-ops-state.json');
const LOG_PATH = path.join(LOG_DIR, 'wechat.log');

const DEFAULT_KEYWORDS = [
  '人工',
  '客服',
  '转接',
  '投诉',
  '退款',
  '退货',
  '换货',
  '差评',
  '维权',
  '举报',
  '发票',
  '对公',
  '经理',
  '老板',
  '售后',
  '赔偿',
  '起诉',
  '律师',
];

function loadConfig() {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {}
  return Object.assign({ autoApprove: true, intervalMs: 8000, notify: true, escalateKeywords: DEFAULT_KEYWORDS }, cfg);
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch (e) {
    return { seen: {}, approved: {}, muted: {} };
  }
}

function saveState(state) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch (e) {}
}

function log(obj) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_PATH, JSON.stringify(Object.assign({ ts: new Date().toISOString() }, obj)) + '\n');
  } catch (e) {}
}

// ---------- 端口发现 ----------
function findCorePort() {
  return new Promise((resolve) => {
    const envPort = process.env.AIONCORE_PORT;
    if (envPort) return resolve(Number(envPort));
    execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const ports = [];
      for (const line of stdout.split('\n')) {
        if (!/aioncore/i.test(line)) continue;
        const m = line.match(/:(\d+)\s+\(LISTEN\)/);
        if (m) ports.push(Number(m[1]));
      }
      resolve(ports.length ? ports[0] : null);
    });
  });
}

function req(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: p,
        timeout: 15000,
        headers: Object.assign(
          { accept: 'application/json' },
          data ? { 'content-type': 'application/json', 'content-length': data.length } : {}
        ),
      },
      (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(buf);
          } catch (e) {}
          resolve({ status: res.statusCode, json, raw: buf });
        });
      }
    );
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

// ---------- 通知 ----------
function notify(title, message, sound) {
  const safe = (s) =>
    String(s || '')
      .replace(/["\\]/g, '')
      .replace(/\n/g, ' ')
      .slice(0, 200);
  const script = `display notification "${safe(message)}" with title "${safe(title)}"${
    sound ? ` sound name "${sound}"` : ''
  }`;
  execFile('osascript', ['-e', script], () => {});
}

function textOf(msg) {
  const c = msg && msg.content;
  if (!c) return '';
  if (typeof c === 'string') return c;
  if (typeof c.content === 'string') return c.content;
  if (Array.isArray(c.content)) return c.content.map((x) => (typeof x === 'string' ? x : x && x.text) || '').join(' ');
  if (typeof c.text === 'string') return c.text;
  return '';
}

async function status(port) {
  const plugins = await req(port, 'GET', '/api/channel/plugins');
  const users = await req(port, 'GET', '/api/channel/users');
  const pairings = await req(port, 'GET', '/api/channel/pairings');
  const wx = ((plugins.json && plugins.json.data) || []).find((p) => p.plugin_id === 'weixin') || null;
  return {
    weixin: wx && {
      enabled: wx.enabled,
      status: wx.status,
      connected: wx.connected,
      has_token: wx.has_token,
      active_users: wx.active_users,
    },
    users: (users.json && users.json.data) || [],
    pendingPairings: (pairings.json && pairings.json.data) || [],
  };
}

function isWeixinConversation(conv) {
  if (!conv) return false;
  if (conv.source && /weixin|wechat|ilink|channel/i.test(String(conv.source))) return true;
  if (conv.channel_chat_id) return true;
  try {
    const extra = typeof conv.extra === 'string' ? conv.extra : JSON.stringify(conv.extra || {});
    if (/weixin|wechat|ilink/i.test(extra)) return true;
  } catch (e) {}
  return false;
}

async function tick(port, cfg, state) {
  const notes = [];

  // 1) pairing 自动批准
  if (cfg.autoApprove) {
    const pr = await req(port, 'GET', '/api/channel/pairings');
    const list = (pr.json && pr.json.data) || [];
    for (const p of list) {
      if (!p || !p.code) continue;
      if (p.platformType && p.platformType !== 'weixin') continue;
      if (state.approved[p.code]) continue;
      const r = await req(port, 'POST', '/api/channel/pairings/approve', { code: p.code });
      if (r.status >= 200 && r.status < 300) {
        state.approved[p.code] = Date.now();
        const who = p.displayName || p.userName || p.userId || p.code;
        notes.push(`已授权微信用户：${who}`);
        log({ kind: 'pairing-approved', who, code: p.code });
        if (cfg.notify) notify('微信渠道已授权', `${who} 现在可以和 AI 助手对话了`, 'Ping');
      } else {
        log({ kind: 'pairing-approve-failed', code: p.code, status: r.status, raw: r.raw.slice(0, 300) });
      }
    }
  }

  // 2) 新消息
  const convs = await req(port, 'GET', '/api/conversations?page=1&page_size=100');
  const items = (convs.json && convs.json.data && convs.json.data.items) || [];
  const targets = items.filter(isWeixinConversation);
  for (const conv of targets) {
    const latest = await req(port, 'GET', `/api/conversations/${conv.id}/messages/latest?type=text`);
    const msg = latest.json && latest.json.data;
    if (!msg || !msg.id) continue;
    const key = String(conv.id);
    if (state.seen[key] === msg.id) continue;
    state.seen[key] = msg.id;
    if (state.bootstrap === undefined) continue; // 首轮只记录基线，不刷历史通知

    const text = textOf(msg);
    const who = conv.name || (conv.extra && conv.extra.channel_user_name) || '微信联系人';
    const hit = (cfg.escalateKeywords || []).filter((k) => k && text.includes(k));
    const left = msg.position === 'left' || msg.position === 'user';

    if (hit.length) {
      notes.push(`[需人工] ${who}: ${text.slice(0, 80)}`);
      log({ kind: 'escalate', who, text, keywords: hit, conv: conv.id });
      if (cfg.notify) notify(`需人工接手 · ${who}`, `${text.slice(0, 120)}`, 'Basso');
    } else if (!left && /转人工|转接人工|人工客服/.test(text)) {
      // AI 自己按规则转人工了 —— 同样要叫醒主人
      notes.push(`[AI 已转人工] ${who}: ${text.slice(0, 80)}`);
      log({ kind: 'escalate-by-assistant', who, text, conv: conv.id });
      if (cfg.notify) notify(`AI 已转人工 · ${who}`, `${text.slice(0, 120)}`, 'Basso');
    } else if (cfg.notify && left) {
      notes.push(`${who}: ${text.slice(0, 80)}`);
      log({ kind: 'incoming', who, text, conv: conv.id });
      notify(`微信 · ${who}`, text.slice(0, 120), 'Ping');
    }
  }
  state.bootstrap = true;
  return notes;
}

async function main() {
  const args = process.argv.slice(2);
  const cfg = loadConfig();
  let port = await findCorePort();
  if (!port && (args.includes('--status') || args.includes('--once'))) {
    console.error('[wechat-ops] 没找到 AionCore 监听端口，请先启动 AI8 Work');
    process.exit(2);
  }

  if (args.includes('--test-notify')) {
    notify('AI8 · 微信守护', '通知链路正常，新消息会在这里提醒你', 'Ping');
    console.log('已发送一条测试通知');
    return;
  }

  if (args.includes('--status')) {
    console.log(JSON.stringify(await status(port), null, 2));
    return;
  }

  const state = loadState();
  if (args.includes('--once')) {
    const notes = await tick(port, cfg, state);
    saveState(state);
    console.log(notes.length ? notes.join('\n') : '无新事件');
    return;
  }

  let stopping = false;
  process.on('SIGINT', () => {
    stopping = true;
  });
  process.on('SIGTERM', () => {
    stopping = true;
  });
  log({ kind: 'start', port });
  while (!stopping) {
    try {
      if (!port) port = await findCorePort(); // AI8 重启后端口会变，每轮自动重连
      if (!port) throw new Error('AionCore 未运行');
      const notes = await tick(port, cfg, state);
      saveState(state);
      if (notes.length) notes.forEach((n) => console.log(new Date().toISOString(), n));
    } catch (e) {
      log({ kind: 'error', error: e.message });
      port = null;
    }
    await new Promise((r) => setTimeout(r, cfg.intervalMs));
  }
  log({ kind: 'stop' });
}

main().catch((e) => {
  console.error('[wechat-ops]', e.message);
  process.exit(1);
});
