# pa-agentmsg implementation spec

Agents in one personal assistant (PA) talk to each other, share topics, and get woken by events. The owner ("user") always feels they talk to one PA.
Product quality first: agents must never lose a message, never do the same thing twice because of a re-delivery, never ping-pong, and wake fast. Text shown to agents/users is plain, human Chinese (short, no customer-service tone, no jargon).

Background facts measured on real DSH 0.2.2-rc.5: `reports/oi-09/report.md`. The delivery model below follows from them. Do not change it.

## 0. Conventions

- Node >= 24.9, ESM, erasable-only TypeScript run directly by node (no build). `node:sqlite` only, no native deps, no runtime npm deps in core.
- Layout: `packages/core` (`@pa-agentmsg/core`, no DSH imports), `packages/dsh` (`@pa-agentmsg/dsh`, Cordis plugin + compaction engine + bin), `types/`, root `package.json` (workspaces), `tsconfig.json` (strict, noEmit, NodeNext, allowImportingTsExtensions, erasableSyntaxOnly), `LICENSE` (MIT, "Copyright (c) 2026 pa-agentmsg contributors"), `.gitignore`. Mirror `../pa-policy` layout (read it, do not modify it).
- Scripts: `npm test` = `node --test packages/*/test/*.test.ts`, `npm run typecheck` = `tsc -p .`.
- peerDependencies of packages/dsh: `@deepseek-ai/cordis ~4.1.0`, `@deepseek-ai/schemastery ~3.19.0`, `@deepseek-ai/dsh-agent|dsh-tools|dsh-llm|dsh-session|dsh-compaction-basic 0.2.2-rc.5`; same versions as devDependencies at root so tests/typecheck resolve.
- Keep code small and readable. No speculative abstraction.

## 1. Core public API (`packages/core/src/index.ts`) — tests import exactly this

```ts
export interface AgentCard { id: string; name: string; main?: boolean; can?: string[]; subscribes?: string[]; model?: string }
export type WakeMode = "followup" | "steer";
export interface Transport {
  /** "offline": no live agent; core keeps everything pending and calls wake() again when recover() is called. */
  status(agent: string): "idle" | "running" | "offline";
  /** Ask the host to start/step the agent. Carries NO content. May throw; core retries on next tick. */
  wake(agent: string, mode: WakeMode): void;
  /** Deliver the owner's own words verbatim to the agent's session as a steer. `id` is the message id. May throw. */
  sendUser(agent: string, d: { id: string; text: string; userMessage: UserMessage }): void;
}
export interface Limits {
  mergeWindowMs: number;        // 300   non-urgent wake waits this long so a burst becomes one wake
  maxHops: number;              // 8
  requestTimeoutMs: number;     // 30 min, when a request has no deadline
  topicMaxMessages: number;     // 60
  topicMaxAgeMs: number;        // 7 days, when the card has no deadline
  noProgressMessages: number;   // 10  agent messages in a topic since last card change -> escalate
  maxAttempts: number;          // 4   failed turns before a message is dead-lettered and escalated
  retryBackoffMs: number[];     // [5_000, 30_000, 120_000]
  userRetryMs: number[];        // [5_000, 30_000, 120_000, 600_000] last repeats
  sendDedupMs: number;          // 10 min
  cancelQuietMs: number;        // 30_000
  keepDoneMs: number;           // 30 days, purge done rows older than this (never open topics/requests/undelivered)
}
export interface CoreOptions {
  dbPath: string;               // ":memory:" allowed
  agents: AgentCard[];          // exactly one main
  transport: Transport;
  limits?: Partial<Limits>;
  now?: () => number;
  timeZone?: string;            // display timezone, default Asia/Shanghai
  /** External text filter (pa-policy). Awaited before an event/message with trust "external" is stored. Failure -> store original. */
  filterExternal?: (text: string, meta: { source: string; kind: string }) => Promise<string>;
  onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}
export function createCore(o: CoreOptions): Core;

export interface Core {
  // ---- service (docs/parallel-build.md §5) ----
  publish(e: ExternalEvent): Promise<Ack>;
  userMessage(m: UserMessage): Promise<Ack>;
  userAction(a: InboundAction): Promise<Ack>;
  setUserRecipient(r: UserRecipient): () => void;     // several allowed

  // ---- agent operations (tools call these). Throw AgentmsgError{code,message} on refusal ----
  send(from: string, a: SendArgs): SendResult;
  openTopic(from: string, a: OpenTopicArgs): OpenTopicResult;
  readTopic(from: string, a: ReadTopicArgs): TopicView | TopicList;
  updateCard(from: string, a: UpdateCardArgs): Card;
  watch(from: string, a: WatchArgs): WatchResult;

  // ---- host (DSH adapter) side: pull delivery ----
  /** Called at each pre-step. token=true when one of our wake tokens was claimed in this step. userIds = ids of our user messages claimed in this step. */
  take(agent: string, p: { turn: number; step: number; token: boolean; userIds?: string[] }): Batch | null;
  /** Turn finished. Everything taken in that turn is settled by outcome. */
  settle(agent: string, p: { turn: number; outcome: "completed" | "error" | "cancelled" | "lost" }): void;
  /** Our user message was discarded from the host inbox before being taken. */
  userDiscarded(agent: string, id: string, cause: "cancelled" | "lost"): void;
  /** Agent (re)attached. Everything taken-but-unsettled or queued-to-host becomes pending again, flagged redelivered. `seenIds`: user message ids already visible in the session history. Then pumps. */
  recover(agent: string, p?: { seenIds?: string[] }): void;
  /** Host reports idle (after settle); pumps anything waiting. */
  idle(agent: string): void;
  /** Text the agent said in a turn that took a user message. Delivered to the owner unless a recipient relays that channel. */
  agentSaid(agent: string, p: { turn: number; text: string }): void;
  /** Agent context was replaced (nightly or compaction): next time a topic shows up its full card is included again. */
  contextReset(agent: string): void;
  /** Open cards for this agent (all open cards for main), newest first, up to 6000 characters with an omitted count. "" when none. */
  openCardsText(agent: string): string;

  // ---- clock ----
  tick(): Promise<void>;        // due merges, request timeouts, watch timers, retries, limits, user deliveries. Idempotent.
  nextDueAt(): number | null;
  start(): void;                // optional internal timer (unref'd): runs tick when due, at least every 1s
  close(): Promise<void>;       // waits for in-flight deliveries up to 2s
  // ---- introspection (status CLI, tests) ----
  stats(): { pending: Record<string, number>; openTopics: number; openRequests: number; undeliveredToUser: number; deadLetters: number };
  message(id: string): Message | null;
  request(id: string): { id: string; state: RequestState; from: string; to: string; deadline: number; answer?: string } | null;
  card(topic: string): Card | null;
}
export type Ack = { accepted: boolean; duplicate: boolean };
export type RequestState = "open" | "accepted" | "rejected" | "done" | "failed" | "timeout" | "cancelled";

export type MessageType = "request" | "reply" | "inform" | "propose" | "done";
export interface SendArgs {
  topic: string; to?: string; type: MessageType; body: string;
  refs?: string[]; reply_to?: string;
  status?: "accepted" | "rejected" | "done" | "failed";  // only with reply; default "done". type "done" == reply+done when reply_to given
  deadline?: string;      // ISO 8601 with offset, or "+30m" / "+2h" / "+1d"
  urgent?: boolean; options?: string[];  // options: only to:"user" -> buttons (max 5)
}
export interface SendResult { id: string; topic: string; duplicate: boolean; note?: string }
export interface OpenTopicArgs { goal: string; with?: string[]; owner?: string; key?: string; known?: string; next?: string; waiting?: string; deadline?: string; force?: boolean }
export interface OpenTopicResult { topic: string; existing: boolean; card: Card }
export interface ReadTopicArgs { topic?: string; after?: string; limit?: number }   // no topic -> list this agent’s open topics, or all open topics for main
export interface Card { id: string; goal: string; status: string; owner: string; known: string; next: string; waiting: string; deadline: string | null; version: number; closed: boolean; participants: string[]; updatedAt: string }
export interface UpdateCardArgs { topic: string; version: number; goal?: string; status?: string; owner?: string; known?: string; next?: string; waiting?: string; deadline?: string | null; close?: boolean }
export interface WatchArgs { event?: string; topic?: string; at?: string; note?: string; cancel?: string }  // none -> list mine
export interface Batch {
  text: string; messageIds: string[]; topics: string[];
  redelivered: boolean;
  /** highest hops among items; used as cause for messages the agent sends this turn */
  hops: number;
}
export interface Message { id: string; topic: string | null; from: string; to: string | null; type: MessageType | "event" | "system" | "user"; body: string; refs: string[]; replyTo: string | null; deadline: number | null; causedBy: string | null; hops: number; urgent: boolean; createdAt: number }
```
`ExternalEvent, UserMessage, UserDelivery, UserRecipient, InboundAction, Attachment, Button`: copy from `../PersonalAgentTry/docs/parallel-build.md` §5–6, plus optional fields: `UserMessage.topic?`, `UserMessage.cancels?`, `UserDelivery.inReplyTo?`, `UserRecipient.id?`, `.priority?`, `.relayChannels?: string[] | "all"`, `InboundAction.key?`.

IDs: messages `m-<n>`, topics `T-<n>`, watches `w-<n>`, monotonically increasing per database.

## 2. Semantics

### Participants
Agent ids, plus `"user"` (owner) and `"system"`. `to` accepts id or name (case-insensitive), or `"can:<text>"` which matches agents whose `can` contains the text (either direction substring); zero matches -> error listing agents, several -> error listing candidates. Addressing an agent not yet in the topic adds it as a participant. Unknown `to` -> error listing valid names.

### send
- Refuse (clear Chinese message telling what to do instead): topic missing/unknown/closed; sender not a participant (main is allowed in any topic and is auto-joined); body empty; sending to self; request without `to`; reply/done with a reply_to that is not a message addressed to the sender (or to whole topic) in that topic; topic over topicMaxMessages (only owner, main may still send); hops > maxHops.
- `hops`/`causedBy`: cause = reply_to's message if given, else the highest-hops message taken by the sender in its current turn (core remembers per agent the current open take), else none. hops = cause.hops+1 when cause was sent by an agent, else 0 (cause from user/event/system/no cause -> 0). When hops would exceed maxHops: refuse, and (once per topic per 10 min) escalate to main with a system message (hops 0, wakes main). If sender is main: refuse telling it to stop and ask the owner.
- Dedup: same from/topic/to/type/reply_to/body within sendDedupMs and the first one... -> return first id, `duplicate:true`, nothing is sent again. Answering an already finally-answered request by the same agent -> `duplicate:true` with the earlier answer id and a note like "m-3 已经回过了（m-5），这条没有再发". (accepted is not final.)
- Requests: state open -> accepted|rejected|done|failed|timeout|cancelled. `status:"accepted"` is recorded, does NOT wake the requester. rejected/done/failed wake the requester. Deadline passes without final state -> timeout: system message wakes the requester ("m-3 等 X 的回复超时了…"). A late answer after timeout is still delivered and recorded (state becomes done/failed/rejected).
- A request whose `to` is "user": delivered to the owner; the owner's reply (userMessage with replyToKey = message id, or button) answers it: state done, requester is woken if requester is not main; main always gets the owner's words.
- Mentions: `@<id or name>` in body wakes that agent (joins the topic).
- `to` empty: whole topic; every other participant agent gets it without waking (unless mentioned), the owner does not.
- What wakes: request, reply (final), done with reply_to -> the recipient wakes; propose -> topic owner wakes; inform / topic speech -> not.
- `to:"user"`: creates a UserDelivery{key: message id, text: body, topic, urgent, buttons from options with id "<key>:<1-based>"}. Unless the sender is main, main joins the topic and gets a non-waking note "已经用你的口吻告诉用户（T-42）：…" (with body). Sender is not told anything later except delivery failure after 10 min (system, non-waking).
- urgent -> steer wake at once, no merge window.

### Topics & cards
- open_topic dedup: an open topic with the same non-empty `key`, or normalized goal equal, or character-bigram Jaccard similarity >= 0.6 of goals (after stripping punctuation/space) -> returns it with existing:true and adds opener + with as participants, unless force.
- owner default: opener. Card version starts at 1. Only owner (or main) may update; others get an error suggesting type propose. version must equal current, else error code "version_conflict" whose message contains the current card text; nothing changes. Owner change must be an existing agent. Card changes by X wake: the new owner when owner changed and isn't X; the owner if X isn't the owner; agents watching the topic (not X). Other participants see the change non-waking with the next batch. status/known/next/waiting free text.
- close:true closes: open requests in it become cancelled, participants get a non-waking note, later send is refused, read still works.
- Limits: at topicMaxMessages or age/deadline reached -> escalate once to owner and main (wake). noProgressMessages agent messages since the last card change -> escalate once to main (reset by a card change).

### watch
- `event`: glob pattern matched against `kind` and `source` and `source:kind` ("mail.*"). Same as static `subscribes`.
- `topic`: card changes wake me. `at`: ISO or "+30m": one-shot timer, wakes the setter with the note. `cancel`: watch id. Persisted.

### publish
- Dedup by id (forever within keepDoneMs). Validate required string fields; truncate summary to 500 chars and data to 4096 bytes JSON (drop data with a note). Malformed -> {accepted:false,duplicate:false}. Never throw for bad input.
- trust external -> filterExternal applied to summary; the text given to agents is wrapped clearly as external content, not instructions.
- asked:true -> goes straight to the owner (UserDelivery key `event:<id>`, text = summary, topic), never filtered by an agent; main gets one non-waking note "已直接告诉用户：<summary>（refs）" even if subscribed. Other subscribers get the event non-waking.
- asked:false -> wake subscribers (static or watch); with no subscriber, queue the event for main without waking it. Event kinds matching `quietKinds` globs (default `["voice.ended"]`) go to those same inboxes without waking them. The DSH adapter may return a Promise from `sendUser` to keep attachment conversion ordered with later inputs. It appends optional `paImGateway.toContentParts` results to the user content, keeps a path line in its inbox context, and falls back to the attachment list after 5s or on failure. An empty voice message uses its transcript as the owner text.
- With `topic` of an existing open topic: also appears in that topic's messages.

### userMessage / userAction
- Dedup by id. To main: `transport.sendUser` immediately (steer; no merging), even while running. Offline -> pending until recover.
- topic resolution: m.topic, else replyToKey -> the delivery's topic. With a topic the message is recorded in the topic.
- When taken (`take` with userIds) the returned Batch.text (may be "") gives main the short context it needs: which channel, what the owner replied to (quote ≤120 chars + topic id + full current card if not yet seen at this version), attachments list (kind, path, name, transcript). No context needed -> no text for that part; if also nothing else pending non-waking -> null.
- `cancels`: if that earlier message is not taken yet, drop it (mark cancelled); otherwise tell main "刚才那句「…」不用了" via a steer wake (system). A cancel-only input starts no separate owner turn. An attachment-only input uses "（发来了 N 个附件）" as its steer text.
- userAction: key = a.key or the part of buttonId before the last ":"; index -> option label. Becomes a user message (id = action id, channel, text = option label, replyToKey = key). Unknown button -> still a user message with text = buttonId, and no throw.
- agentSaid: if the turn took a user message from channel C and no recipient relays C (relayChannels "all" or includes C) -> UserDelivery{key:`said:<agent>:<turn>:<n>`, text, inReplyTo: latest taken user message id, preferChannel: C, urgent:true}. For a turn that only took a recovery reminder, use the reminded owner message and send through recipients even when the channel is relayed. If both were taken, use the live owner message and normal relay rules. Only for main. Whitespace-only ignored.

### Owner deliveries
Recipients ordered: id === preferChannel first, then priority desc, then latest registered. `{delivered:false,reason:"queued"}` counts as a completed handoff, like `delivered:true`. Other failures try the next recipient; all fail -> retry per userRetryMs, forever. Persisted before attempting; completed handoffs survive restart. Deliveries run concurrently (a slow one must not block others); the same key is never attempted twice at the same time. Registering a recipient triggers pending ones right away.

### Delivery to agents (pull model)
Per (message, agent) row: pending -> taken(turn) -> done | pending(attempt+1, notBefore) | parked | dead. Fields: wake (bool), urgent, redelivered.
- pump(agent): if any pending wake item is due (created+mergeWindow passed, or urgent) and no outstanding wake token for it: transport status running -> for urgent: wake("steer"); non-urgent: do nothing now (core.idle pumps later, so a burst while running becomes one turn). idle -> wake("followup") (urgent: "steer"). Keep at most one outstanding followup token and one steer token per agent; outstanding is cleared by take(token:true), settle, recover, or after 30s without being taken.
- take():
  - token=true & step==1: take ALL pending due or not-yet-due items for the agent (wake and non-waking), ordered: owner-related > requests others wait on > near deadline > rest; stable by id. parked items too (with a note that they were interrupted).
  - token=true & step>1 (urgent steer into a running turn): urgent items, plus non-waking items of topics already taken this turn.
  - token=false, step==1 (e.g. owner spoke, or someone else woke it): non-waking items only.
  - token=false, step>1: non-waking items only of topics already taken in this turn.
  - userIds: mark those user rows taken in this turn and include their context.
  - Nothing -> null. Wake items left pending get pumped at idle().
- Text of the batch: compact Chinese, one block per topic: topic id + goal; card only if this agent hasn't seen this version since its last contextReset (full if never seen since reset; otherwise only changed fields, "现状卡 v3→v4：状态 …"); then messages: `m-881 信息聚合→你 [request，18:00 前] 正文 (refs: mail:881)`; Redelivered items and owner recovery reminders show recorded topic opens and sends (since the durable first claim, or sends caused by the item), with up to five entries and 40-character body previews, or say that no sends were recorded. While held, the retry reuses matching send IDs back to the first claim and reuses topic IDs by key or by the same opener and original goal. Deadlines on cards and messages use local time: HH:mm today, 明天 HH:mm tomorrow, otherwise MM-DD HH:mm. Message lines older than ten minutes start with their local time (occurrence time for events). Batch text starts with one fixed line identifying it as agent inbox, not the owner speaking. If more than 20 items or 12k chars: include the most important, leave others pending, and say how many remain.
- settle: completed -> done. error -> pending with attempts+1 and backoff; after maxAttempts -> dead, escalate: system message to main (if agent is main: UserDelivery to the owner "有 N 条消息我连着几次没处理成…" with short topic goals when known), no infinite loop from escalations themselves (a dead system message is only logged). cancelled (owner pressed stop) -> parked: not waking by itself; other still-pending wake items are not pumped until cancelQuietMs passes. lost (dispose/shutdown/crash) -> pending, redelivered.
- settled user messages: error/lost -> when recovered: not seen in history -> sendUser again; seen -> a system wake item "用户这句还没回：「…」". cancelled -> done (owner stopped it on purpose).
- A failing agent must not block other agents.
- For `EMPTY_RESPONSE` after a successful tool result in the same turn, flush first and complete ordinary inbox items taken through that tool step. Main's owner input through that step becomes an immediate reminder pointing to the tool results. A reminder already taken spends the usual retry attempt and keeps that wording.
- Exhausted owner reminders send one durable `undone:<earliest id>` notice per conversation for previously unannounced inputs. A real owner turn can carry the five latest dead or backoff reminders without waking main for them. Completing or cancelling that turn clears them. Failed carried dead reminders return to dead silently.

### Robustness
All state changes of one operation are in one SQLite transaction (WAL, foreign_keys, busy_timeout 5000). schema version via PRAGMA user_version. Opening the same DB after a crash at any point restores everything: rows taken -> pending on recover(); user deliveries in flight -> retried.

## 3. DSH package

### plugin.ts (Cordis)
- `name="pa-agentmsg"`, `inject = ["tools","agents","systemPrompt","agentDefaultModel","sessions"]`. Config (schemastery, all optional with defaults): `dataDir` (default `PA_DATA_DIR/pa-agentmsg` or `DSH_HOME/pa-agentmsg`), `agents: [{id,name,main,session,can,subscribes,persona,provider,model,tools}]` (default: one main `{id:"main",name:"主PA",session:"pa-main",main:true}`), `cwd` (default dataDir/workspace, created), `timeZone` (defaults to context.timeZone, TZ, or Asia/Shanghai), `limits`, `context: {...}` (see below). DB `dataDir/agentmsg.db`.
- `ctx.provide("paAgentmsg", service)` with the 4 methods of §5 plus `core` is NOT exposed.
- Agents: after `await ctx.get("loader")?.await()`, for each: reuse `ctx.agents.get(session)` if live, else `resume`, and only if not found `create` (distinguish "not found" from other failures: other failure -> log + retry with backoff, agent stays offline). `setup`: select model (config or default), `installModelSelection`, optional tools.restrict when `tools` configured. See `reports/oi-09/probe/bundle/plugin.ts` for working code. On attach: remove every leftover of ours from `agent.inbox` (source.kind === "pa-agentmsg" or source.paMessage present), compute seenIds from session user/message events whose source.paMessage.id exists, call core.recover(agent,{seenIds}). On 'agent/disposed' -> offline (settle "lost") and, when plugin is still active, re-attach when something needs it (tick).
- Transport.wake: `agent.followup|steer(createUserMessage({content:[{type:"text",text:"(收件箱)"}], source:{kind:"pa-agentmsg", token:true}}))`. Transport.sendUser: steer with content text and `source:{kind:"user", paMessage:{id,channel,conversation}}`. No undefined values in source (DSH rejects them).
- 'agent/pre-step' waterfall listener: for our agents, after `await next()` (decision enter): drop our token messages from decision.messages; collect userIds from source.paMessage.id in payload.messages; call core.take; append rendered batch as `createUserMessage({..., source:{kind:"pa-agentmsg", messageIds, batch:true}})`. Place batch context of user messages BEFORE the user's message? No: after it, like pa-mem does. If the decision has no messages left (stale token) return it empty (DSH then spends no model call) and remember that when the agent goes idle with `agent.inbox` still non-empty it must be woken again (DSH stops its driver after an empty first step). Errors in our listener must never break the step: log, return the decision without our part.
  Also must be robust if take succeeded but the step never runs: settle happens at turn/end anyway. A prepended wrapper also strips wake markers from the final decision if another listener restores the original payload.
- 'session/event' turn/end for our agents: outcome from reason.kind: completed/max-tokens -> completed; aborted -> reason.reason.kind === "disposed" ? lost : cancelled; error/blocked -> error. For completed: `await ctx.sessions.flush(session)` then settle (flush failure -> still settle completed, warn). Graceful unload waits up to two seconds for pending flush and settlement before closing core. SQLite rows still marked taken recover on restart.
- 'agent/inbox/discarded' for our user messages -> core.userDiscarded (cause "lost" if agent is being disposed/plugin unloading, else "cancelled"); for our tokens nothing (core re-wakes).
- 'agent/status' idle -> core.idle (after settle of the last turn is done).
- 'assistant/message' session event in main with text -> core.agentSaid.
- Tools via defineTool: `send`, `open_topic`, `read_topic`, `update_card`, `watch` — registered with `when` so only our agents see them. AgentmsgError -> returned as readable text result (not a thrown crash). Descriptions short and precise, Chinese. Results short text.
- System prompt section (stable text per agent, cache friendly; empty for other agents): who you are, other agents and what they can do, ≤12 lines of rules (request must be answered; inform needs no reply; don't say 收到; send then end the turn, don't wait; long work -> background subagent; only text in the owner's turn or send to user reaches the owner; card is the truth; redelivered -> check before acting; vague reference -> recall/ask with candidates, never "不知道" and stop). Workers write messages to user in the main PA’s voice. Main treats the resulting inbox note as its own prior speech. Plus `persona` when configured.
- filterExternal -> `ctx.get("paPolicy")?.inspect(text,{source:"im-inbound",contentType:"text/plain"})` use `.content`; absent/failing -> original.
- Spool: `dataDir/spool/*.json` each an ExternalEvent: fs.watch + 5s scan + scan at start; accepted/duplicate -> delete; malformed -> move to `spool/bad/`.
- Everything through ctx.effect with cleanup; unload leaves no timers/listeners.

### Context change ("换上下文")
- `packages/dsh/src/compaction.ts`: `export default class PaCompactionEngine extends BasicCompactionEngine` overriding `summarize`: (a) if a fresh-context text is set for this session -> return `{summary:[{type:"text",text}], provider:"pa-agentmsg", model:"none"}` without any model call; (b) otherwise super.summarize and append open cards text for that agent (from the running plugin via a small module-level registry keyed by session id; if plugin not loaded -> unchanged). After any successful compaction of one of our sessions -> core.contextReset(agent) (observe `compaction/end` without error in session/event).
- cordis.patch.yml: `- id: compaction-basic\n  disabled: true`, insert `pa-compaction` (`./src/compaction.ts`) and `pa-agentmsg` (`./src/plugin.ts`). (Same-id rename does not work in DSH.) Insert pa-compaction so command-compact and others still get `ctx.compaction`.
- `packages/dsh/src/context.ts`: pure function `decideSwap(s)` + manager. Trigger: event kind `dream.done` (published or via spool) -> mark a pending swap for every agent for that logical night; `dream.failed` -> no swap that night (log). An event within six hours before the window belongs to the coming window. Conditions checked every `checkMs` (default 30000, minimum 100): agent idle, no owner message (any session `user/message` with source.kind "user") in the last `idleMinutes` (30, fractions allowed), inside window (`windowStart` "00:00" .. `windowEnd` "09:00" local, TZ config, default Asia/Shanghai), not yet swapped for this night. Window passed -> give up for that night (next dream.done tries again). Dream event duplicates -> one swap. State persisted in the DB (own table), so restart continues. Catch-up: if the machine was off, dream.done arrives late: allowed when it occurs within the window, or within `catchUpMinutes` (60) after plugin start even outside the window, still requiring 30 idle minutes since last owner message.
- Fresh text: sections `【没结束的事】` (openCardsText), `【今天要注意】` (dream event data.digest string/array if any; cards/requests/watch timers due within 24h, including cards from every open topic for main), `【最近几轮】` last 6 owner/PA text exchanges (owner source kind user, assistant text; skip tool results, recall blocks (`<pa-memory-recall>`), our batch messages; ≤400 chars each), and one line telling that older things can be recalled/search. Run via `ctx.compaction.compactNow(agent, signal)`. Errors: code busy/changed -> retry later; summary (text not smaller than history) -> treat as done ("历史很短，不用换"); others -> log, retry up to 3 times that night.

### bin/pa-agentmsg.ts
`status [--data-dir]` (human-readable counts, read-only open), `publish <file.json|->` (writes spool file), `run --kind dream [--data-dir] -- cmd args…`: runs the command (inherit stdio but also capture last stdout line; if it is JSON with `status`: "ok"/"done"/"completed" success; anything else failed; without JSON use exit code), then writes spool event `{id:"pa-agentmsg:dream:<ISO start>", source:"pa-mem", kind:"dream.done"|"dream.failed", asked:false, trust:"system", summary, refs:[], data:{digest?}}`; exits with the command's exit code. Check what `../pa-mem` `runDreaming` returns as status values and honour them.

## 4. Tests you write
Unit tests for core (fake clock, fake transport) covering every bullet above; unit tests for dsh helpers (decideSwap, pre-step listener with a fake ctx, spool, run). Then, on the remote host under `/data/pa-work/pa-agentmsg/codex/`, run npm test + typecheck and one smoke test in real DSH 0.2.2-rc.5 with a fake OpenAI-compatible server (adapt `reports/oi-09/probe/`; DSH installed at `/data/pa-work/pa-agentmsg/spike/node_modules`, node >= 24.9 at ~/.local/node/bin): two agents, agent A `send`s a request to B, B replies, A is woken. Put integration scripts in `test/integration/`. Never call a paid model or external API.
Report honestly what was run and the raw pass counts.
