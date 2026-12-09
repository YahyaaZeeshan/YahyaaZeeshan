# Noor memory

Memory for the Noor voice agent (ElevenLabs) that can be **saved, changed and forgotten
during a conversation**, while **never losing what it used to be**. Includes a dashboard that
shows every memory, its chain of changes, where it came from, and how often it's used.

```
npm run demo     # fills noor-demo.db with two made-up weeks, serves http://localhost:4100
npm start        # empty database (noor-memory.db), same port
npm test         # 9 tests
```

Needs Node 22.5 or newer (it uses Node's built-in SQLite). It has no other dependencies.

## The idea: one immutable log, one mutable view

| Layer | Table | Can change? | What it's for |
|---|---|---|---|
| History | `memory_events` | **Never.** SQLite triggers refuse UPDATE and DELETE. | Every add, change, forget, restore, lock. Who did it, through which channel, in which chat, her exact words as evidence, and the reason. |
| Current memory | `memories` | Yes. It's rebuilt from the log. | What Noor knows *now*. Only this is searched and sent to the agent. |
| Usage | `memory_reads` | Append only | One row each time a memory is sent to Noor (a "ping"): at chat start or by search, with the query and rank. |

**Chained memory.** Each event stores `prev_event_id`, the event it replaced. So for
"Can't stand the news any more" the chain is:

```
v1 added    "Likes watching the evening news"   ← "I always have the news on at six"   (chat c01)
v2 changed  "Can't stand the news any more…"     ← "I can't stand the news any more"    (chat c04)  prev = v1
```

Noor answers from v2, and anyone can see that it used to be v1, when it changed and why.

**Locked memories** (date of birth, allergies, anything staff set) can be read by the agent but
only changed by staff (`actor = "staff:<name>"`). The agent gets HTTP 403 if it tries.

**Forget doesn't delete.** It marks the memory `retracted`, so Noor stops using it but
the history stays. Staff can restore it. If you need hard deletion for privacy law, add a
separate staff-only purge that removes the person's rows from all three tables. That's not
built here on purpose.

**Evidence rule.** When the agent saves or changes a memory it must pass her exact words
(`evidence`). The server refuses it otherwise. This is the main guard against the LLM inventing
"memories".

## How it works during a conversation

1. **Chat starts.** Your app calls `POST /tools/context {person_id}` and passes `as_text`
   into the agent as a dynamic variable. The locked facts, the most-used memories and the newest
   ones are logged as `chat_start` pings.
2. **She says something.** The agent calls `memory_search` with her words. The top 5
   matches come back and each one is logged as a `search` ping.
3. **She tells it something new** ("My grandson Ali is off to university"): the agent calls
   `memory_save` with `text`, `kind` and `evidence`.
4. **She corrects something** ("Sara comes Saturdays now"): the agent calls `memory_update`
   with the `memory_id` it got from search or context. That creates a new version and the old
   one stays in the chain.
5. **She asks it to forget** ("Stop asking about my knee"): the agent calls `memory_forget`.
6. **Staff** use the dashboard to edit, lock, forget or restore, and to add facts.

## Connecting it to ElevenLabs

### Local development (your app on localhost:5177)

Use **client tools**. They run in your browser app, so they can reach `localhost:4100`
without a tunnel. Your app keeps `personId` itself, so the agent can never read someone else's
memories. This sketch assumes `@elevenlabs/react`. **Check the option names against the SDK
version you have installed.**

```js
const MEM = 'http://localhost:4100';
const call = (tool, body) =>
  fetch(`${MEM}/tools/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ person_id: personId, conversation_id: convId, ...body }) })
    .then(r => r.json()).then(j => JSON.stringify(j));

const conversation = useConversation({
  clientTools: {
    memory_search: ({ query }) => call('memory_search', { query }),
    memory_save:   ({ text, kind, evidence }) => call('memory_save', { text, kind, evidence }),
    memory_update: ({ memory_id, text, evidence, reason }) => call('memory_update', { memory_id, text, evidence, reason }),
    memory_forget: ({ memory_id, reason, evidence }) => call('memory_forget', { memory_id, reason, evidence }),
  },
});

const ctx = await fetch(`${MEM}/tools/context`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ person_id: personId, conversation_id: convId }) }).then(r => r.json());
await conversation.startSession({ agentId: 'YOUR_AGENT_ID', dynamicVariables: { memory_context: ctx.as_text } });
```

In the ElevenLabs dashboard, add four **client tools** with the same names and parameters,
and turn on "wait for response" so the result goes back to the LLM:

| Tool | Parameters (all strings) |
|---|---|
| `memory_search` | `query`: her words, or the topic |
| `memory_save` | `text`: the fact in third person; `kind`: like / dislike / person / episode / life_story / health / routine / preference / other; `evidence`: her exact words |
| `memory_update` | `memory_id`, `text`: the new version, `evidence`, `reason` |
| `memory_forget` | `memory_id`, `reason`, `evidence` |

Add this to the agent's system prompt:

```
What you already know about her (ids in brackets):
{{memory_context}}

Memory rules:
- Before answering anything personal, call memory_search with her words.
- When she tells you a new lasting fact, call memory_save. Put her exact words in evidence.
- When she corrects or changes something you know, call memory_update with that memory's id.
  Never save a second, conflicting memory.
- When she asks you to forget something, call memory_forget.
- Items marked "(fixed fact)" can't be changed by you. If she disputes one, say you'll let the staff know.
- Don't save small talk, guesses about her mood, or anything said by someone else in the room.
- Don't tell her you're saving things unless she asks.
```

### Production (robot or phone, no browser)

Use **webhook tools** pointing at the same `/tools/*` URLs on a server ElevenLabs can reach.
Set `MEMORY_TOOL_KEY` and send it as the `X-Memory-Key` header from a `secret__` dynamic
variable, so the key never goes to the LLM. Pass `person_id` the same way, from your backend,
not from the LLM. The server accepts arguments either at the top level or wrapped in
`parameters`.

## API

Agent tools (`X-Memory-Key` required if `MEMORY_TOOL_KEY` is set):
`POST /tools/context`, `/tools/memory_search`, `/tools/memory_save`, `/tools/memory_update`, `/tools/memory_forget`

Dashboard (staff name goes in the `X-Staff-Name` header):
`GET /api/people`, `/api/memories?person_id=&status=`, `/api/memories/:id`, `/api/memories/:id/history`,
`/api/memories/:id/reads`, `/api/stats?person_id=&days=`, `/api/events?person_id=`.
`POST /api/memories`, and `/api/memories/:id/{revise|retract|restore|lock|unlock}`.

## What this doesn't do yet

- **No login on the dashboard.** It only listens on 127.0.0.1 by default. Add real staff
  auth before running it anywhere shared. The staff name is self-declared.
- **Keyword search, not meaning search.** It uses SQLite FTS5 (BM25), so "my girl" won't find
  "Sara is her daughter". The next step is embeddings: add an `embedding` column, or switch
  to Postgres + pgvector, and search on both. The tables and API stay the same.
- **No automatic end-of-chat extraction.** Memories are saved only through the agent's tool
  calls and staff edits. A post-call job could send the transcript to an LLM and apply its
  proposed changes through the same functions, which enforce the evidence rule.
- **Visitors and the TV.** The server trusts that `evidence` is *her* words. Whether a voice
  is hers is decided upstream (voice ID / speaker filtering), not here.

## Live demo page

`live-demo.html` is the same memory rules ported to run in the browser, published as a private
Claude artifact. Claude stands in for Noor's LLM (with the same four memory tools), the
viewer's browser does speech-to-text and text-to-speech, and data is kept in that browser only.
It is a demo of the memory logic, not the ElevenLabs pipeline.
