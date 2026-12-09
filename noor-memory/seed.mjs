// Fills a database with two weeks of made-up conversations so the dashboard has something
// to show.  node seed.mjs [path]   (default ./noor-demo.db, replaced each run)
// "Maggie" is fictional, as in the Navi Mini design notes.

import { rmSync } from 'node:fs';
import { openStore } from './store.mjs';

const path = process.argv[2] || new URL('./noor-demo.db', import.meta.url).pathname;
for (const f of [path, path + '-wal', path + '-shm']) rmSync(f, { force: true });
const s = openStore(path);

const P = 'maggie';
const start = Date.parse('2026-11-25T08:00:00Z');
let t = start;
s.clock = () => new Date(t).toISOString();
const at = (day, hh, mm = 0) => { t = start + day * 86400000 + ((hh - 8) * 60 + mm) * 60000; };
const chat = (day, hh, id, queries) => {
  at(day, hh);
  s.contextForConversation({ person_id: P, conversation_id: id });
  queries.forEach((q, i) => { at(day, hh, i + 1); s.search({ person_id: P, query: q, conversation_id: id }); });
};

// Staff onboarding: locked facts the agent can read but never change.
at(0, 9);
const dob = s.create({ person_id: P, text: 'Born 10 December 1944', kind: 'life_story', source: 'staff', channel: 'staff', actor: 'staff:Nurse Kim', locked: true });
const allergy = s.create({ person_id: P, text: 'Allergic to penicillin', kind: 'health', source: 'staff', channel: 'staff', actor: 'staff:Nurse Kim', locked: true });
s.create({ person_id: P, text: 'Prefers to be called Maggie', kind: 'preference', source: 'staff', channel: 'staff', actor: 'staff:Nurse Kim', locked: true });

// Day 0, first chat.
at(0, 10, 5);
const sara = s.create({ person_id: P, text: 'Sara is her daughter and visits on Sundays', kind: 'person', evidence: 'My Sara comes every Sunday, never misses', conversation_id: 'c01' });
const news = s.create({ person_id: P, text: 'Likes watching the evening news', kind: 'like', evidence: 'I always have the news on at six', conversation_id: 'c01' });
const tea = s.create({ person_id: P, text: 'Takes her tea with two sugars', kind: 'preference', evidence: 'Two sugars, love, always two', conversation_id: 'c01' });
chat(0, 10, 'c01', ['sara visit', 'news tonight']);

// Day 1.
at(1, 11);
const songs = s.create({ person_id: P, text: 'Loves old film songs, especially Lata Mangeshkar', kind: 'like', evidence: 'Put on Lata for me, nothing beats Lata', conversation_id: 'c02' });
const knee = s.create({ person_id: P, text: 'Her left knee hurts in the mornings', kind: 'health', evidence: 'This left knee is murder in the morning', conversation_id: 'c02' });
chat(1, 11, 'c02', ['songs music', 'knee pain morning']);

// Day 3: WhatsApp from Sara (channel whatsapp).
at(3, 10, 30);
s.create({ person_id: P, text: 'Physio sessions are on Tuesdays at 3pm', kind: 'routine', source: 'stated', channel: 'whatsapp', actor: 'agent', evidence: 'Sara on WhatsApp: Mum has physio every Tuesday at 3', conversation_id: 'wa-07' });
chat(3, 14, 'c03', ['tea', 'sara', 'physio tuesday']);

// Day 5: she changes her mind about the news -> revision (the chain keeps v1).
chat(5, 18, 'c04', ['news', 'evening']);
at(5, 18, 6);
s.revise({ memory_id: news.memory_id, text: "Can't stand the news any more; prefers music in the evening", kind: 'dislike', evidence: "I can't stand the news any more, it's all doom", reason: 'She changed her mind', conversation_id: 'c04' });

// Day 6: Sara's visiting day changes -> revision.
chat(6, 10, 'c05', ['sara sunday', 'songs']);
at(6, 10, 4);
s.revise({ memory_id: sara.memory_id, text: 'Sara is her daughter; now visits on Saturdays after her new job', evidence: 'Sara has to come Saturdays now, with the new job', reason: 'Visiting day changed', conversation_id: 'c05' });

// Day 8: knee better -> she asks to forget it (retraction, still in history).
chat(8, 9, 'c06', ['knee', 'morning walk']);
at(8, 9, 5);
s.retract({ memory_id: knee.memory_id, evidence: "The knee's fine now, don't keep asking me about it", reason: 'She asked not to be asked any more', conversation_id: 'c06' });

// Day 9: staff try to fix a wrong sugar count; she later corrects it again by voice.
at(9, 12);
s.revise({ memory_id: tea.memory_id, text: 'Takes her tea with one sugar (diet advice)', reason: 'Dietitian note', channel: 'dashboard', actor: 'staff:Nurse Kim' });
chat(9, 15, 'c07', ['tea sugar', 'lata songs']);
at(9, 15, 4);
s.revise({ memory_id: tea.memory_id, text: 'Takes her tea with one sugar, but asks for two at weekends', evidence: 'One sugar in the week, two on Saturday, that is my treat', reason: 'She clarified', conversation_id: 'c07' });

// Days 10-13: everyday chats with lots of retrieval.
for (const [d, id, qs] of [[10, 'c08', ['songs', 'sara saturday']], [11, 'c09', ['physio', 'tea']], [12, 'c10', ['songs lata', 'sara']], [13, 'c11', ['evening music', 'saturday visit', 'tea']]]) chat(d, 11, id, qs);
at(12, 16);
s.create({ person_id: P, text: 'Grandson Ali is starting university in Lahore', kind: 'person', evidence: 'Ali is off to university in Lahore, can you believe it', conversation_id: 'c10' });

console.log(`Seeded ${path}:`, s.stats({ person_id: P }));
void dob; void allergy; void songs;
