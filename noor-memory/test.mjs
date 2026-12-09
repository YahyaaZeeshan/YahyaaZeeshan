// node --test test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openStore } from './store.mjs';
import { makeHandler } from './server.mjs';

const fresh = () => openStore(':memory:');

test('revising keeps the old version in a linked chain', () => {
  const s = fresh();
  const m = s.create({ person_id: 'p', text: 'Likes the news', kind: 'like', evidence: 'I love the news' });
  const v2 = s.revise({ memory_id: m.memory_id, text: "Can't stand the news", kind: 'dislike', evidence: "I can't stand the news", reason: 'changed mind' });
  assert.equal(v2.version, 2);
  assert.equal(v2.text, "Can't stand the news");
  const h = s.history(m.memory_id);
  assert.deepEqual(h.map(e => [e.op, e.version, e.text]), [['create', 1, 'Likes the news'], ['revise', 2, "Can't stand the news"]]);
  assert.equal(h[1].prev_event_id, h[0].event_id, 'v2 points back to v1');
  assert.equal(h[1].evidence, "I can't stand the news");
});

test('the event log cannot be edited or deleted', () => {
  const s = fresh();
  s.create({ person_id: 'p', text: 'x', evidence: 'x' });
  assert.throws(() => s.db.exec("UPDATE memory_events SET text = 'tampered'"), /append-only/);
  assert.throws(() => s.db.exec('DELETE FROM memory_events'), /append-only/);
});

test('locked memories: agent can read but not change; staff can', () => {
  const s = fresh();
  assert.throws(() => s.create({ person_id: 'p', text: 'Allergic to penicillin', evidence: 'x', locked: true }), /only staff/);
  const m = s.create({ person_id: 'p', text: 'Allergic to penicillin', kind: 'health', source: 'staff', channel: 'staff', actor: 'staff:Kim', locked: true });
  assert.equal(m.locked, true);
  assert.throws(() => s.revise({ memory_id: m.memory_id, text: 'Not allergic', evidence: 'I am not allergic' }), /locked/);
  assert.throws(() => s.retract({ memory_id: m.memory_id, evidence: 'forget it' }), /locked/);
  assert.equal(s.search({ person_id: 'p', query: 'penicillin' }).length, 1);
  const v2 = s.revise({ memory_id: m.memory_id, text: 'Allergic to penicillin and amoxicillin', actor: 'staff:Kim', channel: 'dashboard' });
  assert.equal(v2.version, 2);
});

test('the agent must quote her words to save or change a memory', () => {
  const s = fresh();
  assert.throws(() => s.create({ person_id: 'p', text: 'Likes tea' }), /evidence/);
  const m = s.create({ person_id: 'p', text: 'Likes tea', evidence: 'I love tea' });
  assert.throws(() => s.revise({ memory_id: m.memory_id, text: 'Likes coffee' }), /evidence/);
});

test('forgetting hides a memory from search but keeps it in history; staff can restore', () => {
  const s = fresh();
  const m = s.create({ person_id: 'p', text: 'Knee hurts in the morning', evidence: 'my knee' });
  s.retract({ memory_id: m.memory_id, evidence: "knee's fine now", reason: 'better' });
  assert.equal(s.search({ person_id: 'p', query: 'knee' }).length, 0);
  assert.deepEqual(s.history(m.memory_id).map(e => e.op), ['create', 'retract']);
  assert.throws(() => s.restore({ memory_id: m.memory_id, actor: 'agent' }), /only staff/);
  s.restore({ memory_id: m.memory_id, actor: 'staff:Kim' });
  assert.equal(s.search({ person_id: 'p', query: 'knee' }).length, 1);
});

test('every memory returned to the agent is counted as a ping', () => {
  const s = fresh();
  const a = s.create({ person_id: 'p', text: 'Sara visits on Sundays', evidence: 'Sara comes Sundays' });
  s.create({ person_id: 'p', text: 'Likes old film songs', evidence: 'put on the songs' });
  s.search({ person_id: 'p', query: 'when does sara visit', conversation_id: 'c1' });
  s.search({ person_id: 'p', query: 'sara', conversation_id: 'c1' });
  s.contextForConversation({ person_id: 'p', conversation_id: 'c2' });
  const got = s.get(a.memory_id);
  assert.equal(got.pings, 3);
  assert.deepEqual(s.reads(a.memory_id).map(r => r.purpose).sort(), ['chat_start', 'search', 'search']);
  assert.equal(s.stats({ person_id: 'p' }).never_pinged, 0);
});

test('memories are kept per person', () => {
  const s = fresh();
  s.create({ person_id: 'p1', text: 'Likes tea', evidence: 'tea' });
  assert.equal(s.search({ person_id: 'p2', query: 'tea' }).length, 0);
});

test('saving the same fact twice returns the existing memory', () => {
  const s = fresh();
  const a = s.create({ person_id: 'p', text: 'Likes tea', evidence: 'tea' });
  const b = s.create({ person_id: 'p', text: 'likes tea', evidence: 'tea again' });
  assert.equal(b.memory_id, a.memory_id);
  assert.equal(b.duplicate, true);
});

test('HTTP: agent tools, key check, and staff routes', async () => {
  process.env.MEMORY_TOOL_KEY = '';
  const s = fresh();
  const srv = createServer(makeHandler(s)).listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, b, h = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(b) });
  try {
    let r = await post('/tools/memory_save', { person_id: 'p', text: 'Likes tea', evidence: 'I like tea', conversation_id: 'c1' });
    assert.equal(r.status, 200);
    const { saved } = await r.json();
    r = await post('/tools/memory_update', { memory_id: saved.memory_id, text: 'Likes green tea', evidence: 'green tea now' });
    assert.equal((await r.json()).updated.version, 2);
    // ElevenLabs may wrap arguments in "parameters".
    r = await post('/tools/memory_search', { parameters: { person_id: 'p', query: 'tea' } });
    assert.equal((await r.json()).memories[0].text, 'Likes green tea');
    r = await post('/tools/context', { person_id: 'p' });
    assert.match((await r.json()).as_text, /green tea/);
    r = await post(`/api/memories/${saved.memory_id}/lock`, { reason: 'fixed' }, { 'x-staff-name': 'Kim' });
    assert.equal((await r.json()).locked, true);
    r = await post('/tools/memory_update', { memory_id: saved.memory_id, text: 'Hates tea', evidence: 'no tea' });
    assert.equal(r.status, 403);
    r = await fetch(`${base}/api/memories/${saved.memory_id}/history`);
    assert.deepEqual((await r.json()).map(e => e.actor), ['agent', 'agent', 'staff:Kim']);
    r = await fetch(base + '/');
    assert.match(await r.text(), /<title>Noor Memory<\/title>/);
  } finally { srv.close(); }
});
