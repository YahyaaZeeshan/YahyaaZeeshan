// Noor memory service: tools for the voice agent + the memory dashboard.
//
//   node server.mjs            -> http://localhost:4100  (dashboard at /)
//
// Env:
//   PORT              default 4100
//   HOST              default 127.0.0.1 (local only; the dashboard has no login)
//   MEMORY_DB         default ./noor-memory.db
//   MEMORY_TOOL_KEY   if set, /tools/* need header  X-Memory-Key: <key>
//   ALLOWED_ORIGIN    default http://localhost:5177 (your Noor app), for browser calls

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openStore, MemoryError } from './store.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4100);
const HOST = process.env.HOST || '127.0.0.1';
const TOOL_KEY = process.env.MEMORY_TOOL_KEY || '';
const ORIGIN = process.env.ALLOWED_ORIGIN || 'http://localhost:5177';

export function makeHandler(store) {
  const tools = {
    // Agent tools. The agent is always actor "agent" and must quote her words as evidence.
    'POST /tools/memory_search': b => ({ memories: store.search({ person_id: b.person_id, query: b.query, limit: b.limit, conversation_id: b.conversation_id }) }),
    'POST /tools/memory_save': b => ({ saved: store.create({ person_id: b.person_id, text: b.text, kind: b.kind, source: b.source || 'stated', evidence: b.evidence, channel: b.channel || 'voice', actor: 'agent', conversation_id: b.conversation_id }) }),
    'POST /tools/memory_update': b => ({ updated: store.revise({ memory_id: b.memory_id, text: b.text, kind: b.kind, evidence: b.evidence, reason: b.reason, channel: b.channel || 'voice', actor: 'agent', conversation_id: b.conversation_id }) }),
    'POST /tools/memory_forget': b => ({ forgotten: store.retract({ memory_id: b.memory_id, reason: b.reason, evidence: b.evidence, channel: b.channel || 'voice', actor: 'agent', conversation_id: b.conversation_id }) }),
    'POST /tools/context': b => {
      const memories = store.contextForConversation({ person_id: b.person_id, limit: b.limit, conversation_id: b.conversation_id });
      return { memories, as_text: memories.map(m => `- [${m.memory_id}] ${m.text}${m.locked ? ' (fixed fact)' : ''}`).join('\n') || '(nothing saved yet)' };
    },
  };

  const api = {
    'GET /api/people': () => store.people(),
    'GET /api/memories': (_, q) => store.list({ person_id: q.get('person_id') || undefined, status: q.get('status') || undefined }),
    'GET /api/stats': (_, q) => store.stats({ person_id: q.get('person_id') || undefined, days: Number(q.get('days')) || 14 }),
    'GET /api/events': (_, q) => store.events({ person_id: q.get('person_id') || undefined, limit: Math.min(Number(q.get('limit')) || 100, 500) }),
    // Staff actions from the dashboard. actor = "staff:<name>".
    'POST /api/memories': (b, _, staff) => store.create({ ...b, channel: 'dashboard', actor: staff }),
  };

  const memoryRoutes = {
    'GET': { '': id => store.get(id) ?? notFound(id), history: id => store.history(id), reads: id => store.reads(id) },
    'POST': {
      revise: (id, b, staff) => store.revise({ memory_id: id, text: b.text, kind: b.kind, reason: b.reason, evidence: b.evidence, channel: 'dashboard', actor: staff }),
      retract: (id, b, staff) => store.retract({ memory_id: id, reason: b.reason, channel: 'dashboard', actor: staff }),
      restore: (id, b, staff) => store.restore({ memory_id: id, reason: b.reason, actor: staff }),
      lock: (id, b, staff) => store.setLocked({ memory_id: id, locked: true, reason: b.reason, actor: staff }),
      unlock: (id, b, staff) => store.setLocked({ memory_id: id, locked: false, reason: b.reason, actor: staff }),
    },
  };

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const cors = { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Headers': 'content-type, x-memory-key, x-staff-name', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', Vary: 'Origin' };
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...cors });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      if (req.method === 'OPTIONS') return send(204, '', 'text/plain');
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        return send(200, await readFile(join(here, 'public', 'index.html'), 'utf8'), 'text/html; charset=utf-8');
      }
      const key = `${req.method} ${path}`;
      const body = req.method === 'POST' ? await readJson(req) : {};

      if (tools[key]) {
        if (TOOL_KEY && req.headers['x-memory-key'] !== TOOL_KEY) return send(401, { error: 'bad or missing X-Memory-Key' });
        return send(200, tools[key](body));
      }

      const staff = 'staff:' + (String(req.headers['x-staff-name'] || 'dashboard').replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 40) || 'dashboard');
      if (api[key]) return send(200, api[key](body, url.searchParams, staff));

      const m = path.match(/^\/api\/memories\/([\w-]+)(?:\/(\w+))?$/);
      const fn = m && memoryRoutes[req.method]?.[m[2] || ''];
      if (fn) return send(200, fn(m[1], body, staff));

      return send(404, { error: 'not found' });
    } catch (e) {
      if (e instanceof MemoryError) return send(e.status, { error: e.message });
      console.error(e);
      return send(500, { error: 'internal error' });
    }
  };
}

function notFound(id) { throw new MemoryError(404, `no memory ${id}`); }

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new MemoryError(413, 'body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    // ElevenLabs webhook tools can wrap parameters; accept either shape.
    return parsed && typeof parsed === 'object' ? (parsed.parameters ?? parsed) : {};
  } catch { throw new MemoryError(400, 'body must be JSON'); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const store = openStore(process.env.MEMORY_DB || join(here, 'noor-memory.db'));
  createServer(makeHandler(store)).listen(PORT, HOST, () => {
    console.log(`Noor memory on http://${HOST}:${PORT}  (dashboard: /, agent tools: /tools/*)`);
    if (!TOOL_KEY) console.log('MEMORY_TOOL_KEY not set: /tools/* accept any caller. Set it before exposing this beyond localhost.');
  });
}
