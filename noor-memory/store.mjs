// Noor memory store.
//
// Three tables:
//   memory_events  IMMUTABLE. Append-only log of every change. SQLite triggers refuse
//                  UPDATE and DELETE, so history can't be rewritten, even by mistake.
//   memories       MUTABLE. The current version of each memory, rebuilt from the events.
//   memory_reads   Every time a memory is sent to the agent ("pinged"), with why and when.
//
// A memory's versions form a chain: each event points at the event it replaced
// (prev_event_id), so for any memory you can walk back to what it was and why it changed.
//
// "Locked" memories (e.g. date of birth, allergies, staff-set facts) can be read by the
// agent but only changed by staff.

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

const KINDS = ['like', 'dislike', 'person', 'episode', 'life_story', 'health', 'routine', 'preference', 'other'];
const SOURCES = ['stated', 'observed', 'inferred', 'staff'];
const CHANNELS = ['voice', 'whatsapp', 'staff', 'dashboard', 'import'];

export class MemoryError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function openStore(path = 'noor-memory.db') {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS memory_events (
      event_id        INTEGER PRIMARY KEY AUTOINCREMENT,
      ts              TEXT NOT NULL,
      person_id       TEXT NOT NULL,
      memory_id       TEXT NOT NULL,
      version         INTEGER NOT NULL,
      op              TEXT NOT NULL CHECK (op IN ('create','revise','retract','restore','lock','unlock')),
      text            TEXT,
      kind            TEXT,
      source          TEXT,
      evidence        TEXT,
      reason          TEXT,
      channel         TEXT NOT NULL,
      actor           TEXT NOT NULL,
      conversation_id TEXT,
      prev_event_id   INTEGER REFERENCES memory_events(event_id)
    );
    CREATE TRIGGER IF NOT EXISTS memory_events_no_update BEFORE UPDATE ON memory_events
      BEGIN SELECT RAISE(ABORT, 'memory_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS memory_events_no_delete BEFORE DELETE ON memory_events
      BEGIN SELECT RAISE(ABORT, 'memory_events is append-only'); END;
    CREATE INDEX IF NOT EXISTS ev_memory ON memory_events(memory_id, version);
    CREATE INDEX IF NOT EXISTS ev_person_ts ON memory_events(person_id, ts);

    CREATE TABLE IF NOT EXISTS memories (
      memory_id      TEXT PRIMARY KEY,
      person_id      TEXT NOT NULL,
      kind           TEXT NOT NULL,
      text           TEXT NOT NULL,
      source         TEXT NOT NULL,
      status         TEXT NOT NULL CHECK (status IN ('active','retracted')),
      locked         INTEGER NOT NULL DEFAULT 0,
      version        INTEGER NOT NULL,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      created_via    TEXT NOT NULL,
      head_event_id  INTEGER NOT NULL REFERENCES memory_events(event_id)
    );
    CREATE INDEX IF NOT EXISTS mem_person ON memories(person_id, status);

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED, text);

    CREATE TABLE IF NOT EXISTS memory_reads (
      read_id         INTEGER PRIMARY KEY AUTOINCREMENT,
      ts              TEXT NOT NULL,
      person_id       TEXT NOT NULL,
      memory_id       TEXT NOT NULL,
      purpose         TEXT NOT NULL,
      query           TEXT,
      rank            INTEGER,
      conversation_id TEXT
    );
    CREATE INDEX IF NOT EXISTS reads_memory ON memory_reads(memory_id);
    CREATE INDEX IF NOT EXISTS reads_person_ts ON memory_reads(person_id, ts);
  `);
  return new MemoryStore(db);
}

const now = () => new Date().toISOString();
const clean = (s, max = 500) => (typeof s === 'string' ? s.trim().slice(0, max) : '');

export class MemoryStore {
  constructor(db) {
    this.db = db;
    this.clock = now;
  }

  // ---- writes -----------------------------------------------------------------------

  /** Save a new memory. evidence = her exact words, required for anything the agent saves. */
  create({ person_id, text, kind = 'other', source = 'stated', evidence, channel = 'voice', actor = 'agent', conversation_id, locked = false }) {
    person_id = clean(person_id, 100);
    text = clean(text);
    if (!person_id) throw new MemoryError(400, 'person_id is required');
    if (!text) throw new MemoryError(400, 'text is required');
    if (!KINDS.includes(kind)) kind = 'other';
    if (!SOURCES.includes(source)) throw new MemoryError(400, `source must be one of ${SOURCES.join(', ')}`);
    if (!CHANNELS.includes(channel)) throw new MemoryError(400, `channel must be one of ${CHANNELS.join(', ')}`);
    if (actor === 'agent' && !clean(evidence)) throw new MemoryError(400, 'evidence (her exact words) is required when the agent saves a memory');
    if (locked && !isStaff(actor)) throw new MemoryError(403, 'only staff can create a locked memory');

    // Don't store the same active fact twice: return the existing one instead.
    const dup = this.db.prepare(`SELECT memory_id FROM memories WHERE person_id = ? AND status = 'active' AND lower(text) = lower(?)`).get(person_id, text);
    if (dup) return { ...this.get(dup.memory_id), duplicate: true };

    const memory_id = 'm_' + randomUUID().slice(0, 8);
    const ts = this.clock();
    return this.#tx(() => {
      const ev = this.#append({ ts, person_id, memory_id, version: 1, op: 'create', text, kind, source, evidence, channel, actor, conversation_id, prev_event_id: null });
      this.db.prepare(`INSERT INTO memories (memory_id, person_id, kind, text, source, status, locked, version, created_at, updated_at, created_via, head_event_id)
                       VALUES (?, ?, ?, ?, ?, 'active', ?, 1, ?, ?, ?, ?)`)
        .run(memory_id, person_id, kind, text, source, locked ? 1 : 0, ts, ts, channel, ev);
      if (locked) {
        const lockEv = this.#append({ ts, person_id, memory_id, version: 1, op: 'lock', reason: 'created locked', channel, actor, conversation_id, prev_event_id: ev, text, kind, source });
        this.db.prepare('UPDATE memories SET head_event_id = ? WHERE memory_id = ?').run(lockEv, memory_id);
      }
      this.db.prepare('INSERT INTO memories_fts (memory_id, text) VALUES (?, ?)').run(memory_id, text);
      return this.get(memory_id);
    });
  }

  /** Change a memory. The old version stays in the chain; the new one points back to it. */
  revise({ memory_id, text, kind, source, evidence, reason, channel = 'voice', actor = 'agent', conversation_id }) {
    const cur = this.#mustGet(memory_id);
    text = clean(text);
    if (!text) throw new MemoryError(400, 'text is required');
    if (cur.status !== 'active') throw new MemoryError(409, 'memory is retracted; restore it first');
    if (cur.locked && !isStaff(actor)) throw new MemoryError(403, 'this memory is locked: only staff can change it');
    if (actor === 'agent' && !clean(evidence)) throw new MemoryError(400, 'evidence (her exact words) is required when the agent changes a memory');
    if (text === cur.text && (!kind || kind === cur.kind)) return { ...cur, unchanged: true };
    kind = KINDS.includes(kind) ? kind : cur.kind;
    source = SOURCES.includes(source) ? source : cur.source;
    const ts = this.clock();
    return this.#tx(() => {
      const ev = this.#append({ ts, person_id: cur.person_id, memory_id, version: cur.version + 1, op: 'revise', text, kind, source, evidence, reason, channel, actor, conversation_id, prev_event_id: cur.head_event_id });
      this.db.prepare(`UPDATE memories SET text = ?, kind = ?, source = ?, version = ?, updated_at = ?, head_event_id = ? WHERE memory_id = ?`)
        .run(text, kind, source, cur.version + 1, ts, ev, memory_id);
      this.db.prepare('UPDATE memories_fts SET text = ? WHERE memory_id = ?').run(text, memory_id);
      return this.get(memory_id);
    });
  }

  /** "Forget" = stop using it. It stays in history, marked retracted, with the reason. */
  retract({ memory_id, reason, evidence, channel = 'voice', actor = 'agent', conversation_id }) {
    const cur = this.#mustGet(memory_id);
    if (cur.status === 'retracted') return cur;
    if (cur.locked && !isStaff(actor)) throw new MemoryError(403, 'this memory is locked: only staff can retract it');
    return this.#statusChange(cur, 'retract', 'retracted', { reason, evidence, channel, actor, conversation_id });
  }

  restore({ memory_id, reason, channel = 'dashboard', actor }) {
    if (!isStaff(actor)) throw new MemoryError(403, 'only staff can restore a memory');
    const cur = this.#mustGet(memory_id);
    if (cur.status === 'active') return cur;
    return this.#statusChange(cur, 'restore', 'active', { reason, channel, actor });
  }

  setLocked({ memory_id, locked, reason, channel = 'dashboard', actor }) {
    if (!isStaff(actor)) throw new MemoryError(403, 'only staff can lock or unlock a memory');
    const cur = this.#mustGet(memory_id);
    if (!!cur.locked === !!locked) return cur;
    const ts = this.clock();
    return this.#tx(() => {
      const ev = this.#append({ ts, person_id: cur.person_id, memory_id, version: cur.version, op: locked ? 'lock' : 'unlock', text: cur.text, kind: cur.kind, source: cur.source, reason, channel, actor, prev_event_id: cur.head_event_id });
      this.db.prepare('UPDATE memories SET locked = ?, updated_at = ?, head_event_id = ? WHERE memory_id = ?').run(locked ? 1 : 0, ts, ev, memory_id);
      return this.get(memory_id);
    });
  }

  // ---- reads ------------------------------------------------------------------------

  /** Search active memories for what she just said. Every result returned is logged as a ping. */
  search({ person_id, query, limit = 5, conversation_id, purpose = 'search' }) {
    person_id = clean(person_id, 100);
    query = clean(query, 300);
    limit = Math.min(Math.max(Number(limit) || 5, 1), 20);
    if (!person_id) throw new MemoryError(400, 'person_id is required');
    let rows = [];
    const terms = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(t => t.length > 1);
    if (terms.length) {
      const match = terms.map(t => `"${t}"*`).join(' OR ');
      rows = this.db.prepare(`
        SELECT m.* FROM memories_fts f JOIN memories m ON m.memory_id = f.memory_id
        WHERE memories_fts MATCH ? AND m.person_id = ? AND m.status = 'active'
        ORDER BY bm25(memories_fts), m.locked DESC, m.updated_at DESC LIMIT ?`).all(match, person_id, limit);
    }
    this.#logReads(rows, { person_id, purpose, query, conversation_id });
    return rows.map(publicMemory);
  }

  /** What to give the agent when a conversation starts: locked facts first, then most used, then newest. */
  contextForConversation({ person_id, limit = 12, conversation_id }) {
    person_id = clean(person_id, 100);
    if (!person_id) throw new MemoryError(400, 'person_id is required');
    const rows = this.db.prepare(`
      SELECT m.*, (SELECT count(*) FROM memory_reads r WHERE r.memory_id = m.memory_id) AS pings
      FROM memories m WHERE m.person_id = ? AND m.status = 'active'
      ORDER BY m.locked DESC, pings DESC, m.updated_at DESC LIMIT ?`).all(person_id, Math.min(Number(limit) || 12, 50));
    this.#logReads(rows, { person_id, purpose: 'chat_start', conversation_id });
    return rows.map(publicMemory);
  }

  get(memory_id) {
    const row = this.db.prepare(`
      SELECT m.*,
        (SELECT count(*) FROM memory_reads r WHERE r.memory_id = m.memory_id) AS pings,
        (SELECT max(ts) FROM memory_reads r WHERE r.memory_id = m.memory_id) AS last_pinged_at
      FROM memories m WHERE m.memory_id = ?`).get(memory_id);
    return row ? { ...row, locked: !!row.locked } : null;
  }

  /** The chain: every version of one memory, oldest first, each linked to the one it replaced. */
  history(memory_id) {
    this.#mustGet(memory_id);
    return this.db.prepare('SELECT * FROM memory_events WHERE memory_id = ? ORDER BY event_id').all(memory_id);
  }

  reads(memory_id, limit = 50) {
    return this.db.prepare('SELECT * FROM memory_reads WHERE memory_id = ? ORDER BY read_id DESC LIMIT ?').all(memory_id, limit);
  }

  list({ person_id, status } = {}) {
    const where = [];
    const args = [];
    if (person_id) { where.push('m.person_id = ?'); args.push(person_id); }
    if (status) { where.push('m.status = ?'); args.push(status); }
    return this.db.prepare(`
      SELECT m.*,
        (SELECT count(*) FROM memory_reads r WHERE r.memory_id = m.memory_id) AS pings,
        (SELECT max(ts) FROM memory_reads r WHERE r.memory_id = m.memory_id) AS last_pinged_at
      FROM memories m ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY m.updated_at DESC`).all(...args).map(r => ({ ...r, locked: !!r.locked }));
  }

  events({ person_id, limit = 100 } = {}) {
    const sql = `SELECT * FROM memory_events ${person_id ? 'WHERE person_id = ?' : ''} ORDER BY event_id DESC LIMIT ?`;
    return person_id ? this.db.prepare(sql).all(person_id, limit) : this.db.prepare(sql).all(limit);
  }

  people() {
    return this.db.prepare('SELECT person_id, count(*) AS memories FROM memories GROUP BY person_id ORDER BY person_id').all();
  }

  stats({ person_id, days = 14 } = {}) {
    const p = person_id ? ' AND person_id = ?' : '';
    const a = person_id ? [person_id] : [];
    const since = new Date(Date.parse(this.clock()) - days * 86400000).toISOString();
    const one = (sql, ...x) => Object.values(this.db.prepare(sql).get(...x))[0];
    return {
      active: one(`SELECT count(*) FROM memories WHERE status = 'active'${p}`, ...a),
      retracted: one(`SELECT count(*) FROM memories WHERE status = 'retracted'${p}`, ...a),
      locked: one(`SELECT count(*) FROM memories WHERE locked = 1${p}`, ...a),
      revisions: one(`SELECT count(*) FROM memory_events WHERE op = 'revise'${p}`, ...a),
      pings_total: one(`SELECT count(*) FROM memory_reads WHERE 1=1${p}`, ...a),
      events_per_day: this.db.prepare(`SELECT substr(ts,1,10) AS day, op, channel, count(*) AS n FROM memory_events WHERE ts >= ?${p} GROUP BY day, op, channel ORDER BY day`).all(since, ...a),
      pings_per_day: this.db.prepare(`SELECT substr(ts,1,10) AS day, purpose, count(*) AS n FROM memory_reads WHERE ts >= ?${p} GROUP BY day, purpose ORDER BY day`).all(since, ...a),
      created_by_channel: this.db.prepare(`SELECT created_via AS channel, count(*) AS n FROM memories WHERE 1=1${p} GROUP BY created_via ORDER BY n DESC`).all(...a),
      by_kind: this.db.prepare(`SELECT kind, count(*) AS n FROM memories WHERE status = 'active'${p} GROUP BY kind ORDER BY n DESC`).all(...a),
      never_pinged: one(`SELECT count(*) FROM memories m WHERE status = 'active'${p.replace('person_id', 'm.person_id')} AND NOT EXISTS (SELECT 1 FROM memory_reads r WHERE r.memory_id = m.memory_id)`, ...a),
    };
  }

  // ---- internals --------------------------------------------------------------------

  #append(e) {
    const r = this.db.prepare(`INSERT INTO memory_events (ts, person_id, memory_id, version, op, text, kind, source, evidence, reason, channel, actor, conversation_id, prev_event_id)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(e.ts, e.person_id, e.memory_id, e.version, e.op, e.text ?? null, e.kind ?? null, e.source ?? null,
           clean(e.evidence) || null, clean(e.reason) || null, e.channel, clean(e.actor, 100) || 'unknown', clean(e.conversation_id, 100) || null, e.prev_event_id ?? null);
    return Number(r.lastInsertRowid);
  }

  #statusChange(cur, op, status, { reason, evidence, channel, actor, conversation_id }) {
    const ts = this.clock();
    return this.#tx(() => {
      const ev = this.#append({ ts, person_id: cur.person_id, memory_id: cur.memory_id, version: cur.version, op, text: cur.text, kind: cur.kind, source: cur.source, evidence, reason, channel, actor, conversation_id, prev_event_id: cur.head_event_id });
      this.db.prepare('UPDATE memories SET status = ?, updated_at = ?, head_event_id = ? WHERE memory_id = ?').run(status, ts, ev, cur.memory_id);
      return this.get(cur.memory_id);
    });
  }

  #logReads(rows, { person_id, purpose, query, conversation_id }) {
    if (!rows.length) return;
    const ts = this.clock();
    const ins = this.db.prepare('INSERT INTO memory_reads (ts, person_id, memory_id, purpose, query, rank, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
    this.#tx(() => rows.forEach((r, i) => ins.run(ts, person_id, r.memory_id, purpose, query || null, i + 1, clean(conversation_id, 100) || null)));
  }

  #mustGet(memory_id) {
    const m = this.get(clean(memory_id, 100));
    if (!m) throw new MemoryError(404, `no memory ${memory_id}`);
    return m;
  }

  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); this.db.exec('COMMIT'); return out; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
}

function isStaff(actor) {
  return typeof actor === 'string' && actor.startsWith('staff:');
}

// What the agent sees: short, no internal bookkeeping.
function publicMemory(r) {
  return { memory_id: r.memory_id, text: r.text, kind: r.kind, source: r.source, locked: !!r.locked, since: r.created_at.slice(0, 10), version: r.version };
}
