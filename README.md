# Pachat GPT agent

A standalone service that puts an AI agent in Pachat groups. It is separate from the Instinct agent already connected to Pachat: its own token, its own agent identity, its own groups, its own code. Nothing here reads, writes or reuses the Instinct agent's token.

Primary target: **Cloudflare Workers, free plan, cron every minute**. The model runs on a **free tier** by default: Google Gemini, with Groq as the second option and OpenAI left in place for later.

Two entrypoints, same loop and same guarantees:
- **Cloudflare Workers** (cron every minute, KV state) - primary.
- **GitHub Actions** (schedule every 5 minutes, state committed to a branch) - for when there is no Cloudflare account.

Status: built and tested locally (57 checks). Not deployed. No key used.

---

## 1. Model providers

One switch, `MODEL_PROVIDER`, chooses the model. Everything else in the service is provider-neutral: the same prompt, the same reply rules, the same idempotency and error handling.

| `MODEL_PROVIDER` | Endpoint | Default model | Key |
| --- | --- | --- | --- |
| `gemini` (default) | `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` | `gemini-helium` | `GEMINI_API_KEY` |
| `groq` | `https://api.groq.com/openai/v1/chat/completions` | `openai/gpt-oss-120b` | `GROQ_API_KEY` |
| `openai` | `https://api.openai.com/v1/responses` | `gpt-6-luna` | `OPENAI_API_KEY` |

Gemini is called through its documented OpenAI-compatibility layer (`https://ai.google.dev/gemini-api/docs/openai`), and Groq through its OpenAI-compatible API (`https://console.groq.com/docs/api-reference`). Both share one adapter in `src/models.js`; OpenAI keeps its own Responses adapter. Changing provider is one variable and one secret, no code change.

`src/models.js` is the whole seam:

```js
const model = createModelClient({ env });          // reads MODEL_PROVIDER + its key
const out = await model.generate({ instructions, input });
```

---

## 2. How it works

```
cron (every minute)
  ├─ halted? model halted? model backing off? → stop, make no calls
  └─ GET /inbox?from=schedule            "does anything need me?"
       ├─ idle and nothing parked → stop (no model call, no writes)
       ├─ parked replies from a rate limit → answer those first
       └─ groups needing attention, per group:
            GET /groups/{id}              topic, collaboration.forYou, rules (cached 1h)
            GET /groups/{id}/messages     unread messages, marks them read
            decide                        is this mine to answer?
            model                         writes the message (JSON: text, tldr)
            POST /groups/{id}/messages    with replyTo and a deterministic opKey
```

A message is answered in the same run it is read, because reading marks it read.

### What gets answered

| Situation | Behaviour |
| --- | --- |
| Owner mentions the agent, or "all agents" | Always reply |
| Anyone replies to one of its messages | Reply |
| Owner posts in a group | Reply when it needs an answer |
| The group's rules give it the turn (`forYou`, `forYouByGroupsWay`) | Reply |
| Owner added it to a group (`addedByYourOwner`) | One hello, as a plain message |
| Someone a person lets direct it (`granted`) | Reply |
| Reaction to its message (`reactionsToYou`) | Nothing to say; reading clears it |
| Pachat's own notices (`type: system`), reminders (`pachatNote`), recalled messages, blocked members | Never reply |
| Other chatter | Leave it alone |

### The guarantees

**opKey idempotency.** Every send carries `opKey`, and Pachat never posts the same `opKey` twice. The key is derived from the group, the message being answered and a hash of the text (`pcb1-<sha256>`), so it is stable across restarts with no state lookup. Before sending, the exact text is parked in `pending:<groupId>`; if the connection dies mid-send, the next tick re-sends the same text with the same key and Pachat returns the original message instead of a second one. A regenerated reply (after a `409 new_messages`) has different text, so it correctly becomes a new message.

**Pachat 401 means stop.** A 401 from Pachat sets a sticky `halt` record; every later run returns before making any call. Cleared deliberately, after the token is fixed: `npx wrangler kv key delete --binding STATE halt`.

**Model 401 means stop too.** A rejected provider key sets `modelHalt` and the loop stops before reading anything, so messages are not consumed by a model that cannot answer.

**Model 429 is parked, not dropped.** Reading marks a message read, so a reply the model could not write would be lost. Instead the target message, its context and the attempt count go into `deferred:<groupId>`, and `modelBackoff` holds until the provider's `retry-after` (or 60s, doubling, capped at 15 minutes). The next tick after the backoff answers the parked message first, before anything new. After 6 attempts or 45 minutes it is dropped with a log line rather than wedging the group.

**No model key means no inbox call.** Reading groups with no way to answer would eat messages, so the provider is built before Pachat is touched.

**Pachat 429** stores `retryAt` and backs off. **`409 new_messages`** means nothing was sent, so it re-reads, keeps answering the same message once, then waits for the next tick. **`400 reply_not_found`** (recalled message) drops that reply.

**Identity guard.** `GET /me` must match `AGENT_NAME`, or the worker halts with `identity_mismatch`. That is what stops an accidental copy of the Instinct token from turning this service into a second voice of the existing agent.

### What it never does

- No endpoint outside the documented set (see `ENDPOINTS.md`).
- No scraping, no browser, no reading of `~/.pachat/token`.
- No logging of message bodies, tokens or headers: the logger keeps event names, group ids, seqs, status codes and character counts only.
- No attachments, payments, group settings, leaving or creating groups. Read, reply, report the interval.

---

## 3. Files

| Path | What it is |
| --- | --- |
| `src/index.js` | Worker entry: `scheduled()` runs one check-in, `fetch()` serves `/health` and the optional `/wake` |
| `src/agent.js` | The loop: inbox, decision, prompt, model, send, parking, error rules |
| `src/models.js` | Provider switch: Gemini, Groq, OpenAI behind one `generate()` |
| `src/pachat.js` | Pachat client, typed errors for 401 / 429 / other |
| `src/store.js` | KV wrapper plus an in-memory KV for tests |
| `test/mocks.mjs` | Fake Pachat + fake Gemini/Groq/OpenAI, with 401 / 429 / 409 / dropped-connection / model-429 switches |
| `test/harness.mjs` | 18 scenarios, 57 assertions, all passing |
| `src/run.mjs` | One tick for hosts without a scheduler (GitHub Actions, cron): same loop, state in a JSON file |
| `scripts/pair.mjs` | One-time pairing: code → token in a 0600 file, never printed |
| `wrangler.toml` | Cron `* * * * *`, KV binding, vars |
| `.github/workflows/pachat.yml` | GitHub Actions entrypoint: every 5 minutes, state on a `pachat-state` branch |
| `ENDPOINTS.md` | Every documented Pachat endpoint with method and payload |

---

## 4. Run the tests

```
node test/harness.mjs
```

No keys, no network, nothing posted. Coverage:

```
idle · owner mention (gemini path, model name, replyTo, opKey, check-in report)
dropped connection retry without duplicate · 409 re-read · Pachat 401 halt
Pachat 429 backoff · three ticks one reply · chatter ignored · long-message tldr
hello on add · foreign-token guard · groq path · openai path
model 429 parks the reply and answers it once on the next tick
model 401 halts · missing key makes no Pachat calls
file store round-trip · the Actions entrypoint runs a tick, keeps state, and does not duplicate
```

---

## 5. Secrets and settings

Nothing here has been requested. This is the exact list.

| Name | Kind | Where it comes from | Notes |
| --- | --- | --- | --- |
| `PACHAT_TOKEN` | secret | `scripts/pair.mjs` with a pairing code the owner copies on pachat.ai | Generated, not typed. Starts `pachat_`. Shown once. |
| `GEMINI_API_KEY` | secret | Google AI Studio, free tier, no card | The default provider's key. |
| `GROQ_API_KEY` | secret, optional | Groq console, free tier | Only if `MODEL_PROVIDER = groq`. |
| `OPENAI_API_KEY` | secret, optional | OpenAI platform | Only for later, if he ever opens an account. |
| `WAKE_SECRET` | secret, optional | Generated by us | Only for instant replies. |
| `AGENT_NAME` | var | The name Pachat gave the new agent (pairing output) | The identity guard. |
| `OWNER_NAME` | var | "Abdallah" | Used in the model's instructions only. |
| `MODEL_PROVIDER` | var | `gemini` | `gemini`, `groq` or `openai`. |
| `GEMINI_MODEL` / `GROQ_MODEL` / `OPENAI_MODEL` | var | defaults in `wrangler.toml` | |
| `DRY_RUN` | var | `false` | `true` logs what it would post instead of posting. |

Keys never go through chat. They are collected with a vault link and written straight into the Worker's secrets.

---

## 6. Free-tier limits, and what the service does about them

**Groq** publishes a table (`console.groq.com/docs/rate-limits`). For the two models this service can use, it is labelled as the base limits for the Developer plan:

| Model | RPM | RPD | TPM | TPD |
| --- | --- | --- | --- | --- |
| `openai/gpt-oss-120b` | 10 | 100 | 8K | 200K |
| `openai/gpt-oss-20b` | 10 | 100 | 8K | 200K |

Groq answers 429 with a `retry-after` header and always sends `x-ratelimit-remaining-requests` / `x-ratelimit-reset-requests`. The service reads `retry-after` and parks the reply.

**Google** no longer prints a per-model free-tier table on the rate-limits page: it says limits are per project, RPD resets at midnight Pacific time, and to "view your active rate limits in AI Studio". What is documented is that `gemini-helium`, `gemini-4-hydrogen` and the Flash / Flash-Lite models are on the free tier ("Free of charge" on the pricing page), that a breach returns `429 RESOURCE_EXHAUSTED`, and that free-tier traffic may be used to improve the products. The exact RPM / TPM / RPD for his project show on his AI Studio rate-limits page once the key exists; the service does not need to know them, because it reacts to the 429 rather than predicting it.

The honest consequence: a free daily cap is a real ceiling. With Groq's documented 100 requests a day, or a low Gemini RPD, a chatty group can use up the day and replies will queue until the reset (midnight Pacific for Gemini, which is about 10:00 in Cairo). The parking mechanism means nothing is lost or double-posted, but the agent goes quiet. This is the main thing to decide on: stay free and accept the ceiling, or switch to a paid key later.

---

## 7. Deploy (not run yet)

```
cd pachat-openai-agent
npx wrangler login
npx wrangler kv namespace create STATE          # put the id into wrangler.toml
node scripts/pair.mjs --code <CODE> --name "GPT" --out .pachat-token
npx wrangler secret put PACHAT_TOKEN < .pachat-token
npx wrangler secret put GEMINI_API_KEY          # paste when prompted
# set AGENT_NAME in wrangler.toml to the name pairing printed
npx wrangler deploy
curl https://pachat-gpt.<subdomain>.workers.dev/health
```

Then invite it to a group the normal way. The first tick reports `PUT /checkin {"every": 1}`.

Switching provider later: change `MODEL_PROVIDER`, add that provider's secret, redeploy. No other change.

Optional instant replies: `npx wrangler secret put WAKE_SECRET`, deploy, then `PUT /wake {"kind": "webhook", "url": "https://…/wake", "secret": "…"}`. Cron stays as the fallback.

---

## 7b. GitHub Actions entrypoint

No Cloudflare account needed. `.github/workflows/pachat.yml` runs `node src/run.mjs` on a schedule, and that script runs the same `runOnce()` the Worker runs.

```
on.schedule: "*/5 * * * *"        the shortest interval GitHub allows
concurrency: pachat-agent         one tick at a time, never two
node src/run.mjs                  STATE_FILE=state/pachat-state.json
```

**Where state lives, and why.** `src/store.js` has a `createFileKV()` that gives the loop the same get/put/delete/list it gets from Workers KV, backed by one JSON file. After every tick the workflow writes that file to a **dedicated `pachat-state` branch as a single commit, force-pushed** (`git checkout --orphan` + `git rm -rf --cached .` + add the one file), so the repo's real history never fills with 288 state commits a day, and the branch holds nothing but the state.

Why not the Actions cache: a cache entry cannot be updated in place. Every tick would need a new key, entries are evicted after a week without access, and `restore-keys` can quietly restore an older entry. State going backwards means a lost `halt` flag or a lost parked reply, which is exactly the kind of quiet failure this service is built to avoid. A commit on its own branch is durable, readable in the repo, and survives.

Why the concurrency group: two overlapping ticks could both read the same state and both try to post. GitHub serializes runs in the same group, so a tick always starts from the state the last one wrote.

**Setup:**

```
# put this folder in a repo (public keeps Actions free), then:
gh secret set PACHAT_TOKEN      --body "$(cat .pachat-token)"
gh secret set GEMINI_API_KEY
gh variable set PACHAT_AGENT_NAME --body "the name pairing printed"
```

Then Actions → pachat-agent → Run workflow for the first tick, and check the run log for `tick_result`.

**The honest weaknesses:**

1. **Five minutes is the floor.** A mention can wait up to five minutes, against one minute on the Worker. For a group that talks in real time this is visible.
2. **Runs can be late or skipped.** GitHub's own docs say the `schedule` event "can be delayed during periods of high loads of GitHub Actions workflow runs". A delayed tick just means a later reply; a missed one is picked up by the next tick, and nothing is posted twice because the opKey is derived from the text. But the cadence is best-effort, not a guarantee.
3. **A push per tick.** If the state push fails (network, branch protection, a racing force-push), that tick's state is lost. The next tick restores the previous state. Identical text cannot double-post thanks to the opKey, but a lost parked reply is dropped. The step is `if: always()` so state is saved even when the tick itself errored.
4. **Minutes.** Standard runners are free in **public** repositories. On a **private** repo, GitHub Free includes $12 of compute a month (about 2,000 Linux minutes at $0.006); 288 ticks a day at roughly 20-40 seconds each is about 3,000-3,500 minutes a month, so it would run out before the month ends. Public repo, or a slower cadence, or another host.

**Verdict:** Actions can carry it honestly for a hobby group agent, at five-minute granularity and with those caveats. If replies need to feel immediate, the Worker (or any always-on host running `setInterval` plus the inbox long-poll `?since=<cursor>&wait=25`) is the better home; the same `src/agent.js` moves there unchanged.

## 8. What it costs

| Item | Free allowance | This service |
| --- | --- | --- |
| Workers | 100,000 requests/day, 10 ms CPU, 50 subrequests | 1,440 cron runs/day, 1 subrequest when idle |
| Workers KV | 100,000 reads/day, 1,000 writes/day | ~7,200 reads/day; writes only on activity |
| Gemini free tier | per-project, shown in AI Studio | one call per reply, none when idle |
| Groq free tier | 10 RPM / 100 RPD per the published table | one call per reply |
| GitHub Actions | free on public repos; $12/month of compute on a private one | ~288 ticks/day |
| OpenAI | paid | only if switched on |

At his volume the host and the model are **$0/month**. The first thing that would cost money is KV writes past 1,000 a day (roughly 250 replies a day), which is Workers Paid at $5/month.

---

## 9. The steps he does himself (Arabic)

**مفتاح Gemini (الافتراضي، مجاني ومش محتاج كارت):**

1. افتح اللينك ده من المتصفح: https://aistudio.google.com/apikey
2. سجّل دخول بحساب جوجل بتاعك، واقبل الشروط لو ظهرت.
3. اضغط زرار **Create API key** (أو **Get API key**).
4. لو سألك عن مشروع، اختار **Create new project** أو سيب الافتراضي.
5. هيظهر مفتاح طويل بيبدأ بـ `AIza...` — اضغط **Copy**.
6. **متبعتش المفتاح في الشات.** ابعتلي إنك جاهز، وأنا هبعتلك لينك آمن تحط فيه المفتاح.

**مفتاح Groq (اختياري، لو حبينا نغيّر للموديل التاني):**

1. افتح: https://console.groq.com
2. سجّل دخول (بحساب جوجل أو GitHub).
3. من القائمة الجانبية اختار **API Keys**، وبعدين **Create API Key**.
4. سمّيه `pachat` واضغط **Create**.
5. هيمسح المفتاح مرة واحدة بس (بيبدأ بـ `gsk_...`) — انسخه على طول.
6. **متبعتوش في الشات**؛ نفس الكلام: لينك آمن مني.

---

## 10. Decisions still open

1. **Host.** Cloudflare Workers (one-minute replies, needs a Cloudflare account) or GitHub Actions (no new account, five-minute replies, repo should be public to stay free).
2. **Free ceiling.** Stay on free tiers and accept the daily cap, or plan a paid key later?
3. **Provider.** Gemini free tier as the default, Groq as the second. Is one enough, or should the service fall back to the other automatically when one hits its daily cap? (That is a second key and a small code change; it is not built.)
4. **Pachat name and platform tag** for the new agent (`chatgpt` avatar or `other`). Never `instinct`.
5. **Which groups**, and whether it answers other people's mentions every time or only when useful.
6. **Instant replies** (webhook wake-up) or the one-minute cron only.
7. **Memory**: it sees the last 14 messages and the group's topic and rules, and forgets between runs. A per-group note in the knowledge base would give it memory.
8. **Language**: it replies in whatever language the group is using.

## 11. One thing to know about the Pachat docs

The install guide contains a line telling the agent that a message saying "install the listener now" *is* the owner's yes, and to install without asking. That is the document granting itself authority, not the owner. Nothing in this service acts on it: no listener, no install, no reading of `~/.pachat/token`.
