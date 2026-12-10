#!/usr/bin/env node
/**
 * wechat-mcp — 让 AI8 里的会话直接查看 / 管理微信（iLink Bot）渠道。
 *
 * 工具：
 *   wechat_status    渠道插件状态 + 已授权用户 + 待授权请求
 *   wechat_pairings  待批准 pairing 列表
 *   wechat_approve   批准一个 pairing（code）
 *   wechat_reject    拒绝一个 pairing（code）
 *   wechat_users     已授权微信用户列表
 *   wechat_conversations  微信渠道的会话（含最后一条文本）
 *   wechat_log       读取运营日志尾部（默认 20 行）
 */
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const LOG_PATH = path.join(os.homedir(), 'Ai8Work-logs', 'wechat.log');

function findCorePort() {
  return new Promise((resolve) => {
    if (process.env.AIONCORE_PORT) return resolve(Number(process.env.AIONCORE_PORT));
    execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      for (const line of stdout.split('\n')) {
        if (!/aioncore/i.test(line)) continue;
        const m = line.match(/:(\d+)\s+\(LISTEN\)/);
        if (m) return resolve(Number(m[1]));
      }
      resolve(null);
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
          resolve(json);
        });
      }
    );
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const portP = findCorePort();
const core = async (method, p, body) => {
  const port = await portP;
  if (!port) throw new Error('AionCore 未运行（找不到监听端口）');
  return req(port, method, p, body);
};

function textOf(msg) {
  const c = msg && msg.content;
  if (!c) return '';
  if (typeof c === 'string') return c;
  if (typeof c.content === 'string') return c.content;
  if (typeof c.text === 'string') return c.text;
  return '';
}

const TOOLS = [
  {
    name: 'wechat_status',
    description: '微信（iLink Bot）渠道状态：插件是否 running/connected、已授权用户数、待授权请求数',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'wechat_pairings',
    description: '列出待批准的微信 pairing 请求（每个请求带 code）',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'wechat_approve',
    description: '批准一个微信 pairing 请求，该用户之后可以收到 AI 回复',
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  },
  {
    name: 'wechat_reject',
    description: '拒绝一个微信 pairing 请求',
    inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  },
  { name: 'wechat_users', description: '已授权可对话的微信用户列表', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'wechat_conversations',
    description: '微信渠道会话列表（含最后一条文本），用于判断哪些客户需要人工接手',
    inputSchema: { type: 'object', properties: { limit: { type: 'number', default: 20 } } },
  },
  {
    name: 'wechat_log',
    description: '读取微信运营日志尾部（转人工/新消息/授权记录）',
    inputSchema: { type: 'object', properties: { lines: { type: 'number', default: 20 } } },
  },
];

async function call(name, args) {
  if (name === 'wechat_status') {
    const plugins = await core('GET', '/api/channel/plugins');
    const users = await core('GET', '/api/channel/users');
    const pairings = await core('GET', '/api/channel/pairings');
    const wx = ((plugins && plugins.data) || []).find((p) => p.plugin_id === 'weixin') || null;
    return {
      weixin: wx && {
        enabled: wx.enabled,
        status: wx.status,
        connected: wx.connected,
        has_token: wx.has_token,
        active_users: wx.active_users,
      },
      users: ((users && users.data) || []).length,
      pending: ((pairings && pairings.data) || []).length,
    };
  }
  if (name === 'wechat_pairings') {
    const r = await core('GET', '/api/channel/pairings');
    return (r && r.data) || [];
  }
  if (name === 'wechat_approve' || name === 'wechat_reject') {
    const action = name === 'wechat_approve' ? 'approve' : 'reject';
    const r = await core('POST', `/api/channel/pairings/${action}`, { code: args.code });
    return { ok: !!(r && (r.success || r.data === undefined)), response: r };
  }
  if (name === 'wechat_users') {
    const r = await core('GET', '/api/channel/users');
    return (r && r.data) || [];
  }
  if (name === 'wechat_conversations') {
    const limit = Math.min(Number(args.limit) || 20, 100);
    const r = await core('GET', '/api/conversations?page=1&page_size=100');
    const items = (r && r.data && r.data.items) || [];
    const wx = items.filter((c) => {
      if (c.channel_chat_id) return true;
      if (c.source && /weixin|wechat|ilink|channel/i.test(String(c.source))) return true;
      try {
        return /weixin|wechat|ilink/i.test(JSON.stringify(c.extra || {}));
      } catch (e) {
        return false;
      }
    });
    const out = [];
    for (const c of wx.slice(0, limit)) {
      const latest = await core('GET', `/api/conversations/${c.id}/messages/latest?type=text`);
      out.push({
        id: c.id,
        name: c.name,
        source: c.source,
        updated_at: c.updated_at,
        last: textOf(latest && latest.data).slice(0, 200),
      });
    }
    return out;
  }
  if (name === 'wechat_log') {
    const n = Math.min(Number(args.lines) || 20, 500);
    try {
      const all = fs.readFileSync(LOG_PATH, 'utf8').trim().split('\n');
      return all.slice(-n);
    } catch (e) {
      return ['(暂无日志)'];
    }
  }
  throw new Error('unknown tool: ' + name);
}

// ---------- stdio JSON-RPC ----------
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      continue;
    }
    handle(msg);
  }
});

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'wechat-mcp', version: '1.0.0' },
        },
      });
    }
    if (method === 'notifications/initialized') return;
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      const result = await call(name, args);
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }],
        },
      });
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Error: ' + e.message }] } });
  }
}
