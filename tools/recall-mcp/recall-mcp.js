#!/usr/bin/env node
'use strict';
/**
 * AI8 Work「记忆检索」MCP server（stdio，零依赖）
 *
 * 解决一个真实缺口：单个会话里的 Agent 看不到你其它会话的内容，
 * 也搜不到知识库。这里把「全库消息搜索 / 会话历史 / 知识库检索」变成工具。
 *
 * 数据来源：
 *   - 会话与消息：AionCore 本地 API（local 模式无需鉴权，端口动态发现）
 *   - 知识库：~/Library/Application Support/AionUi/knowledge-base.json 指向的 Markdown 仓库
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const CFG = path.join(os.homedir(), 'Library', 'Application Support', 'AionUi', 'knowledge-base.json');
const DEFAULT_VAULT = path.join(os.homedir(), 'Documents', 'ai8-note');

let cached = { port: 0, at: 0 };

function discoverPort() {
  const now = Date.now();
  if (cached.port && now - cached.at < 30000) return cached.port;
  let out = '';
  try {
    out = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  } catch (e) {
    out = String((e && e.stdout) || '');
  }
  for (const line of out.split('\n')) {
    if (!/aioncore/i.test(line)) continue;
    const m = line.match(/127\.0\.0\.1:(\d+) \(LISTEN\)/);
    if (m) {
      cached = { port: Number(m[1]), at: now };
      return cached.port;
    }
  }
  throw new Error('找不到 AionCore 端口（AI8 Work 是否在运行？）');
}

async function api(getPath) {
  const port = discoverPort();
  const res = await fetch(`http://127.0.0.1:${port}${getPath}`);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { ok: false, raw: text.slice(0, 500) };
  }
  return json;
}

function money(ts) {
  if (!ts) return '';
  return new Date(Number(ts)).toISOString().replace('T', ' ').slice(0, 16);
}

function vaultRoot() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
    if (cfg && typeof cfg.root === 'string' && fs.existsSync(cfg.root)) return cfg.root;
  } catch (e) {}
  return DEFAULT_VAULT;
}

function walk(dir, acc, depth) {
  if (depth > 6 || acc.length > 5000) return acc;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return acc;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc, depth + 1);
    else if (/\.(md|markdown|txt)$/i.test(e.name)) acc.push(p);
  }
  return acc;
}

const TOOLS = [
  {
    name: 'recall_search',
    description: '在你所有会话的历史消息里做全文搜索（跨会话）。返回会话名、会话 id、消息片段与时间。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词' },
        limit: { type: 'number', description: '返回条数，默认 10' },
      },
      required: ['query'],
    },
  },
  {
    name: 'recall_conversations',
    description: '列出你的会话（可按名称过滤），用于找到要回溯的那个话题。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '按会话名过滤（可选）' },
        limit: { type: 'number', description: '默认 30' },
      },
    },
  },
  {
    name: 'recall_conversation',
    description: '读取指定会话的最近消息（真正的对话内容），用于接着旧话题继续工作。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        limit: { type: 'number', description: '默认 30 条' },
      },
      required: ['conversationId'],
    },
  },
  {
    name: 'recall_notes',
    description: '在你的本地知识库（Markdown 仓库）里检索内容。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number', description: '默认 10' },
      },
      required: ['query'],
    },
  },
  {
    name: 'recall_read_note',
    description: '读取知识库中的某个 Markdown 文件（相对路径或绝对路径，必须在知识库根目录内）。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'recall_health',
    description: '检查记忆检索是否可用：AionCore 端口、知识库路径、会话数。',
    inputSchema: { type: 'object', properties: {} },
  },
];

async function runTool(name, args) {
  if (name === 'recall_health') {
    const list = await api('/api/conversations?limit=1');
    return {
      ok: true,
      port: discoverPort(),
      vault: vaultRoot(),
      conversations_reachable: !!(list && list.success !== false),
    };
  }

  if (name === 'recall_search') {
    const q = String(args.query || '').trim();
    const limit = Math.min(Number(args.limit || 10), 50);
    if (!q) throw new Error('query required');
    const r = await api(`/api/messages/search?keyword=${encodeURIComponent(q)}&page_size=${limit}`);
    const items = (r && r.data && r.data.items) || [];
    return {
      ok: true,
      total: items.length,
      hits: items.map((i) => ({
        conversation: i.conversation && i.conversation.name,
        conversationId: i.conversation && i.conversation.id,
        type: i.message_type,
        time: money(i.message_created_at),
        snippet: String(i.preview_text || '').slice(0, 400),
      })),
    };
  }

  if (name === 'recall_conversations') {
    const limit = Math.min(Number(args.limit || 30), 200);
    const r = await api(`/api/conversations?limit=${limit}`);
    let items = (r && r.data && r.data.items) || [];
    if (args.query) {
      const q = String(args.query).toLowerCase();
      items = items.filter((c) =>
        String(c.name || '')
          .toLowerCase()
          .includes(q)
      );
    }
    return {
      ok: true,
      count: items.length,
      conversations: items.map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type,
        modified: money(c.modified_at),
        pinned: !!c.pinned,
      })),
    };
  }

  if (name === 'recall_conversation') {
    const id = String(args.conversationId || '');
    const limit = Math.min(Number(args.limit || 30), 200);
    if (!id) throw new Error('conversationId required');
    const r = await api(`/api/conversations/${encodeURIComponent(id)}/messages?limit=${limit}`);
    const items = (r && r.data && (r.data.items || r.data.messages)) || [];
    return {
      ok: true,
      conversationId: id,
      count: Array.isArray(items) ? items.length : 0,
      messages: (Array.isArray(items) ? items : []).map((m) => ({
        role: m.type || m.role,
        time: money(m.created_at || m.message_created_at),
        text: String(m.content || m.text || m.preview_text || '').slice(0, 2000),
      })),
    };
  }

  if (name === 'recall_notes') {
    const q = String(args.query || '').trim();
    const limit = Math.min(Number(args.limit || 10), 50);
    if (!q) throw new Error('query required');
    const root = vaultRoot();
    const files = walk(root, [], 0);
    const hits = [];
    const needle = q.toLowerCase();
    for (const f of files) {
      let text = '';
      try {
        text = fs.readFileSync(f, 'utf8');
      } catch (e) {
        continue;
      }
      const idx = text.toLowerCase().indexOf(needle);
      if (idx < 0) continue;
      hits.push({
        file: path.relative(root, f),
        line: text.slice(0, idx).split('\n').length,
        context: text.slice(Math.max(0, idx - 160), idx + 240).replace(/\s+/g, ' '),
      });
      if (hits.length >= limit) break;
    }
    return { ok: true, vault: root, scanned: files.length, hits };
  }

  if (name === 'recall_read_note') {
    const root = vaultRoot();
    const p = path.resolve(root, String(args.path || ''));
    if (!p.startsWith(root)) throw new Error('path outside vault');
    const text = fs.readFileSync(p, 'utf8');
    return { ok: true, file: path.relative(root, p), text: text.slice(0, 20000) };
  }

  throw new Error('unknown tool: ' + name);
}

// ---------- 最小 MCP / JSON-RPC over stdio ----------
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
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
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'ai8-recall', version: '1.0.0' },
        },
      });
    }
    if (method === 'notifications/initialized') return;
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      const out = await runTool(params.name, params.arguments || {});
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] } });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: String((e && e.message) || e) } });
  }
}
