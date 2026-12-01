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
  /** "offline": after offlineMs, escalate pending waking requests and raises. Other items wait for recover(). */
  status(agent: string): "idle" | "running" | "offline";
  /** Ask the host to start/step the agent. Carries NO content. May throw; core retries on next tick. */
  wake(agent: string, mode: WakeMode): void;
  /** Deliver the owner's own words verbatim to the agent's session as a steer. `id` is the message id. May throw. */
  sendUser(agent: string, d: { id: string; text: string; userMessage: UserMessage }): void;
}
export interface Limits {
  mergeWindowMs: number;        // 300   non-urgent wake waits this long so a burst becomes one wake
  maxHops: number;              // 0 disables refusal
  offlineMs: number;            // 120_000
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
export interface MessageFormat {
  kinds?: Record<string, { wake?: boolean; wakeOwner?: boolean; expectReply?: boolean; hint?: string } | null>;
  statuses?: Record<string, { wake?: boolean; ends?: boolean; hint?: string } | null>;
  fields?: Record<string, string>;
  prompt?: string | null;       // used by the DSH prompt adapter
}
export interface CoreOptions extends MessageFormat {
  dbPath: string;               // ":memory:" allowed
  agents: AgentCard[];          // exactly one main
  transport: Transport;
  limits?: Partial<Limits>;
  now?: () => number;
  timeZone?: string;            // display timezone, default Asia/Shanghai
  imGateway?: () => boolean;    // true while paImGateway is present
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
  openCards(): OpenCard[];
  reminders(): Reminder[];
  onChange(cb: () => void): () => void;

  // ---- agent operations (tools call these). Throw AgentmsgError{code,message} on refusal ----
  send(from: string, a: SendArgs): SendResult;
  imSend(agent: string, a: ImSendArgs): ImSendResult;
  raise(from: string, a: RaiseArgs): { id: string; note?: string };
  delegated(agent: string, turn: number): void;
  openTopic(from: string, a: OpenTopicArgs): OpenTopicResult;
  readTopic(from: string, a: ReadTopicArgs): TopicView | TopicList;
  updateCard(from: string, a: UpdateCardArgs): Card;
  watch(from: string, a: WatchArgs): WatchResult;

  // ---- host (DSH adapter) side: pull delivery ----
  /** Called at each pre-step. token=true when one of our wake tokens was claimed in this step. userIds = ids of our user messages claimed in this step. */
  take(agent: string, p: { turn: number; step: number; token: boolean; userIds?: string[]; attachmentPartIds?: string[]; hasUser?: boolean }): Batch | null;
  /** Turn finished. Everything taken in that turn is settled by outcome. */
  settle(agent: string, p: { turn: number; outcome: "completed" | "error" | "cancelled" | "lost"; lastSuccessfulToolStep?: number; imSendStep?: number }): void;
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
  /** Open cards the agent owns or participates in, newest first, up to 6000 characters with an omitted count. "" when none. */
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
export type RequestState = "open" | "accepted" | "rejected" | "done" | "failed" | "timeout" | "cancelled" | "raised";

export type MessageType = string;
export interface SendArgs {
  topic: string; to?: string; type?: MessageType; body: string;
  refs?: string[]; reply_to?: string;
  status?: string;
  deadline?: string;      // ISO 8601 with offset, or "+30m" / "+2h" / "+1d"
  urgent?: boolean; options?: string[];
  [field: string]: unknown;    // optional text fields declared in config
}
export interface RaiseArgs { kind?: string; reason: string; need?: string; done?: string; refs?: string[]; request?: string }
export interface SendResult { id: string; topic: string; duplicate: boolean; note?: string }
export interface OpenTopicArgs { goal: string; with?: string[]; owner?: string; key?: string; known?: string; next?: string; waiting?: string; deadline?: string; force?: boolean }
export interface OpenTopicResult { topic: string; existing: boolean; card: Card; unnotified?: true }
export interface ImSendArgs { text: string; options?: string[]; topic?: string }
export interface ImSendResult { key: string; buttons?: Button[]; topic?: string; duplicate: boolean }
export interface ReadTopicArgs { topic?: string; after?: string; limit?: number }   // no topic -> list open topics owned or joined by this agent
export interface Card { id: string; goal: string; status: string; owner: string; known: string; next: string; waiting: string; deadline: string | null; version: number; closed: boolean; participants: string[]; updatedAt: string }
export type OpenCard = Pick<Card, "id" | "goal" | "status" | "owner" | "next" | "waiting" | "deadline" | "updatedAt">;
export interface Reminder { id: string; at: string; note: string }
export interface UpdateCardArgs { topic: string; version: number; goal?: string; status?: string; owner?: string; known?: string; next?: string; waiting?: string; deadline?: string | null; close?: boolean }
export interface WatchArgs { event?: string; topic?: string; at?: string; note?: string; cancel?: string }  // none -> list mine
export interface Batch {
  text: string; messageIds: string[]; topics: string[];
  replyTo?: string;            // owner message ID for a reminder-only batch
  redelivered: boolean;
  /** highest hops among items; used as cause for messages the agent sends this turn */
  hops: number;
}
export interface Message { id: string; topic: string | null; from: string; to: string | null; type: MessageType; status?: string; fields?: Record<string, string>; answered?: boolean; body: string; refs: string[]; replyTo: string | null; deadline: number | null; causedBy: string | null; hops: number; urgent: boolean; createdAt: number }
```
`ExternalEvent, UserMessage, UserDelivery, UserRecipient, InboundAction, Attachment, Button`: copy from `../PersonalAgentTry/docs/parallel-build.md` §5–6, plus optional fields: `UserMessage.topic?`, `UserMessage.cancels?`, `UserDelivery.inReplyTo?`, `UserRecipient.id?`, `.priority?`, `.relayChannels?: string[] | "all"`, `InboundAction.key?`.

IDs: messages `m-<n>`, topics `T-<n>`, watches `w-<n>`, monotonically increasing per database.

## 2. Semantics

### Participants
Agent ids, plus `"user"` (owner) and `"system"`. `to` accepts id or name (case-insensitive), or `"can:<text>"` which matches agents whose `can` contains the text (either direction substring); zero matches -> error listing agents, several -> error listing candidates. In tool addresses, `lead` refers to the caller unless it matches a configured id or name. Addressing an agent not yet in an open topic adds it as a participant. Unknown `to` -> error listing valid names.

### Format and send

- Default kinds: `request` wakes and expects a reply (请对方办事), `reply` wakes (答复), `inform` stays quiet (说一声，不用回), and `propose` wakes the topic owner (给负责人提建议). Default statuses: `accepted` stays quiet, and `done`, `failed`, `rejected` end the request. Status wake defaults to true.
- `kinds` and `statuses` merge by normalized name and then by property. `null` removes a name. Names are trimmed and case-insensitive. `fields` maps names to descriptions of optional text arguments to `send`. Messages keep these fields for inbox rendering and `read_topic`. Field names must differ from built-in arguments. `user`, `system`, `event`, and `raise` are reserved in kind config. A model can send these words as ordinary custom kinds.
- `type` defaults to `inform`, or `reply` when `reply_to` is supplied. Unregistered kinds wake a direct recipient. Unregistered statuses wake and leave the request unfinished. A status other than `done` appears next to the kind in the inbox.
- An `expectReply` kind with a recipient creates a request and starts its deadline. This also works for `user`. A message answers when its `reply_to` is a request in the topic addressed to the sender and the recipient is the requester. It must use `reply`, `done`, or a status on a kind without `wake:false`, `expectReply`, or `wakeOwner`. The answer status defaults to `done`. Ending custom statuses set the state to `done`. Other statuses set it to `accepted` (在办). Late replies after timeout still work. An acknowledgement after cancellation keeps the state cancelled and wakes the requester.
- Other references are delivered normally. Without `to`, the referred message's author is the implicit recipient if addressable and different from the sender. Otherwise the message goes to the topic. A mistaken reference, an unmatched reply, or a non-answer that references an unanswered incoming request includes 「m-5 还在等你答复」 when there is unanswered work in the topic, preferring the referenced request. An update sent to the user about a worker's request becomes an `inform` and can remind the sender to answer the requester separately.
- A direct message adds the sender, recipient, and mentioned agents as participants of an open topic. A broadcast reaches the other participants quietly. Mentions wake agents. A `request` without `to` goes quietly to the topic with a note and creates no request.
- A closed topic still accepts messages and keeps its card, participants, and activity counters. A new recorded request with a recipient reopens the topic and returns a note. `topicMaxMessages` triggers the one-time reminder. An unreadable send deadline uses the default and returns a note.
- `hops` and `causedBy` use the referred message, otherwise the highest-hop message in the sender's turn. An agent-authored cause or a raise increments hops. Other causes reset it to zero. Hops above eight remind main at most once per topic per ten minutes. A positive `maxHops` keeps the previous overflow refusal.
- Dedup uses from, topic, to, type, reply_to and body within `sendDedupMs`. A recognised replay during redelivery also reuses the stored ID. A second final answer returns the first answer and 「已经回过了…没有再发」. A reply to a raised request is stored as an `inform` with 「已经 raise 了」 and leaves the request raised.
- `to: "user"` creates a `UserDelivery` keyed by the message ID with any number of buttons. Main gets a non-waking record when a worker sent it. Options sent to an agent or topic are appended to the text. Urgent wakes steer without a merge window.
- Refusals include unknown or ambiguous addresses, unknown topics, empty bodies, self-sends, and positive hop limits. A malformed card version or deadline still fails where those fields are required.

### Gateway mode

- The DSH adapter checks for `paImGateway` when needed and passes the check to `CoreOptions.imGateway`. With it present, `send` refuses a direct or inferred user address. Main uses the gateway-provided `im_send` for chat and web replies. Other agents hand messages for the user to main. The send schema and address lists in gateway mode advertise agent destinations.
- `paAgentmsg.imSend({session, text, options?, topic?})` accepts only the main session and returns `{key, buttons?, topic?, duplicate}` or `{error}`. It records an ordinary main-to-user inform, with activity and participation for an open topic. A closed topic stays closed. The given topic must exist and text must be nonblank. Button labels and reply context are stored in a delivery row marked delivered. The gateway handles sending and retries. Only replay of a redelivered turn deduplicates equal text and topic, using the stored key and buttons.
- `imSend` catches raises in an explicit topic as `send` does. With no topic it catches all taken raises when there is no owner input or reminder in this turn. A direct web message (source kind `user`, without `paMessage`) at any step counts as owner input. With owner context it catches only the known topics of that input.
- No delivery hint is added to main's batch. Main's text is delivered only when a recipient ID matches the owner's channel. Voice deliveries keep that exclusive routing on retries and after restart. Only text eligible for this delivery can catch a raise.
- An asked event wakes main with the event. Other subscribers receive it quietly. The bus still delivers exceptions and undone notices to the user.
- Without `paImGateway`, send-to-user, text relay, main's delivery hints and asked-event delivery retain their original behavior.

### Today page

- `openCards()` lists every agent's open topics, newest update first. It returns the `OpenCard` fields with the owner's display name. Timestamps use ISO format. Cards without a deadline return null.
- `reminders()` lists pending timed watches across agents, earliest first. It returns `w-N` IDs, absolute ISO times later than now, and an empty note when omitted.
- `onChange(cb)` subscribes to topic creation, edits, closure and reopening, plus timer creation, cancellation and firing. It combines successive changes into one batch with a 100 ms unref'd timer. Each subscriber runs independently after commit. Ordinary messages and untimed subscriptions are silent. The returned function unsubscribes, and closing core stops notifications.

### raise

- `request` calls for work, `reply` returns its result, and `raise` reports an obstacle. `failed` can be a final result. `raise` requires a reason and takes optional kind, need, done, refs and message number. It has no destination argument.
- An agent's work for an inbox item is a request addressed to it, the parent of its outgoing request being answered, the user's original message for main (including its recovery reminder), or the external event itself. Each new request stores its parent at send time. Prefer the work of the referenced message, then taken work in the same topic, the current owner input, the latest taken work, and finally the latest unfinished incoming request in the topic.
- A raise can select work by a message number, including an incoming raise or the agent's own outgoing request. Missing or unreadable numbers fail. With the number omitted, use the sole taken request work. If several are taken, use the sole unfinished one or ask for a number when several remain unfinished. Fall back to unfinished incoming requests when the turn supplies no choice.
- An open, accepted, or timed-out request becomes terminal `raised` and its requester gets a non-urgent waking `raise`. A raise names the request number and quotes its text briefly. Raising it again returns the recorded raise for the same exception. A later child exception with a new root still goes to the requester and keeps the original answer and state. Manually raising a cancelled or finally answered request sends a waking `inform` with the reason and keeps its state. Open or accepted child requests stay active and appear in the raise. Agent-facing raises include related event bodies and refs, up to five events and 300 characters per body. Without request work, a worker raises to main and main raises to the user. The topic comes from the request or the sole topic of the taken items. First-claim replay prevents repeating a committed raise, including one without a request.
- A taken raise is caught by a successful send (including a duplicate) or card change in its topic, setting a watch, delegating the turn, raising the same work, or main replying to the user's words in that topic. A topicless raise can be caught by send or card update in any topic. Text 「无」 and read-only tools do not catch it.
- At completed settlement or after retry exhaustion, an uncaught raise moves up one level and adds 「没处理」 for that agent to its trail. Cancelled parent work stops the chain. Errors, cancellation, and lost turns preserve normal retry and parking. The caught flag survives redelivery. On an empty response after a successful tool call, caught raises through that step complete. Uncaught raises follow normal error settlement.
- A raise adds one hop to the request's hops. An automatic bubble adds one to the incoming raise's hops. Deadline expiry sets the request to `timeout` and raises from system to the requester. Dead items raise once per distinct request work, with other items grouped by settlement and topic goals named when available. Dead raises use normal bubbling. Dead system reminders stay in logs, and owner recovery reminders keep the existing undone notice.
- After `offlineMs` of continuous offline status observed by ticks, pending waking requests and raises that have never been taken leave the inbox and follow the exhausted-item rules. Started items stay eligible for redelivery. The timer starts over on process restart. Other messages keep waiting. Cancelled requests cause no automatic raise.
- Each exception chain has structured details and a trail in `raises`. User delivery uses one durable key `raise:<root>` per chain. Delivered rows expire under `keepDoneMs` like other deliveries. The delivered text gives the topic or a short quote, the reason, and any ask in main's voice. Quotes from external events use the summary. Bus identifiers and kind are omitted. An owner origin supplies `inReplyTo` and `preferChannel`. Main gets a non-waking copy of what was told to the user.

### Topics & cards
- open_topic dedup: an open topic with the same non-empty `key`, or normalized goal equal, or character-bigram Jaccard similarity >= 0.6 of goals (after stripping punctuation/space) -> returns it with existing:true and adds opener + with as participants, unless force.
- `open_topic` flags `unnotified:true` when the caller named other assistants in `with` and has sent none of them a direct message in the topic; the tool suggests sending a request.
- owner default: opener. Card version starts at 1. Any agent may update. The version must equal the current version. A conflict returns `version_conflict` with the current card. The owner must be an existing agent. Card updates wake other owners and watchers while open. When a different agent edits, the prior owner gets a wake and the editor's name, including on a closed card. Other participants see the change in their next batch. Closed cards stay closed when edited. Status, known, next, and waiting are free text.
- `close: true` closes the topic and cancels open and accepted requests. The closure note stays quiet when main or the topic owner closes it. A close by another agent wakes only the previous owner. The topic remains readable. The addressed assistant can still answer after closure. A late acknowledgement for cancelled work leaves it cancelled. Late answers wake the requester and are deduplicated as usual.
- Limits: at topicMaxMessages or age/deadline reached -> wake the owner once, plus main when main participates. After noProgressMessages agent messages without a card change, the progress reminder uses the same audience and resets on a card change.

### watch
- `event`: glob pattern matched against `kind` and `source` and `source:kind` ("mail.*"). Same as static `subscribes`.
- `topic`: card changes wake me. `at`: ISO or "+30m": one-shot timer, wakes the setter with the note. `cancel`: watch id. Persisted.

### publish
- Dedup by id (forever within keepDoneMs). Validate required string fields; truncate summary to 500 chars and data to 4096 bytes JSON (drop data with a note). Malformed -> {accepted:false,duplicate:false}. Never throw for bad input.
- trust external -> filterExternal applied to summary; the text given to agents is wrapped clearly as external content, not instructions.
- Without a gateway, asked:true goes straight to the owner (UserDelivery key `event:<id>`, text = summary, topic), never filtered by an agent; main gets one non-waking note "已直接告诉用户：<summary>（refs）" even if subscribed. Other subscribers get the event non-waking.
- asked:false -> wake subscribers (static or watch); with no subscriber, queue the event for main without waking it. Event kinds matching `quietKinds` globs (default `["voice.ended"]`) go to those same inboxes without waking them. The DSH adapter may return a Promise from `sendUser` to keep attachment conversion ordered with later inputs. It appends optional `paImGateway.toContentParts` results to the user content, keeps a path line in its inbox context, and falls back to the attachment list after 5s or on failure. An empty voice message uses its transcript as the owner text.
- With `topic` of an existing open topic: also appears in that topic's messages.

### userMessage / userAction
- Dedup by id. To main: `transport.sendUser` immediately (steer; no merging), even while running. Offline -> pending until recover.
- topic resolution: m.topic, else replyToKey -> the delivery's topic. With a topic the message is recorded in the topic.
- When taken (`take` with userIds) the returned Batch.text (may be "") gives main the short context it needs: which channel, what the owner replied to (quote ≤120 chars + topic id + full current card if not yet seen at this version), attachments list (kind, path, name, transcript). When the owner actually answered a worker's request, main sees 「这句是在回 信息聚合 的 m-9，它已收到」 in the context. The worker is woken and the owner's words stay verbatim.
- `cancels`: if that earlier message is not taken yet, drop it (mark cancelled); otherwise tell main "刚才那句「…」不用了" via a steer wake (system). A cancel-only input starts no separate owner turn. An attachment-only input uses "（发来了 N 个附件）" as its steer text.
- userAction: key = a.key or the part of buttonId before the last ":"; index -> option label. Becomes a user message (id = action id, channel, text = option label, replyToKey = key). Unknown button -> still a user message with text = buttonId, and no throw.
- Without a gateway, agentSaid: if the turn took a user message from channel C and no recipient relays C (relayChannels "all" or includes C) -> UserDelivery{key:`said:<agent>:<turn>:<n>`, text, inReplyTo: latest taken user message id, preferChannel: C, urgent:true}. For a turn that only took a recovery reminder, use the reminded owner message and send through recipients even when the channel is relayed. If both were taken, use the live owner message and normal relay rules. Only for main. Whitespace-only ignored.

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
- Without a gateway, a nonempty main batch ends with a plain-text delivery hint when this call takes owner input or an owner recovery reminder. A step-one inbox or background turn tells main to use `send` for an owner update or write 「无」 to end quietly. A background turn with no claimed owner input gets the hint even with an empty inbox. The hint follows the overflow notice and fits inside the 12k budget.
- Text of the batch: compact Chinese, one block per topic: topic id + goal; card only if this agent hasn't seen this version since its last contextReset (full if never seen since reset; otherwise only changed fields, "现状卡 v3→v4：状态 …"); then messages: `m-881 信息聚合→你 [request，18:00 前] 正文 (refs: mail:881)`; Redelivered items and owner recovery reminders show recorded topic opens and sends (since the durable first claim, or sends caused by the item), with up to five entries and 40-character body previews, or say that no sends were recorded. While held, the retry reuses matching send IDs back to the first claim and reuses topic IDs by key or by the same opener and original goal. Deadlines on cards and messages use local time: HH:mm today, 明天 HH:mm tomorrow, otherwise MM-DD HH:mm. Message lines older than ten minutes start with their local time (occurrence time for events). Batch text starts with one fixed line identifying it as agent inbox, not the owner speaking. If more than 20 items or 12k chars: include the most important, leave others pending, and say how many remain.
- settle: completed -> done. error -> pending with attempts+1 and backoff; after maxAttempts -> dead and escalate according to the raise rules. cancelled (owner pressed stop) -> parked: not waking by itself; other still-pending wake items are not pumped until cancelQuietMs passes. lost (dispose/shutdown/crash) -> pending, redelivered.
- settled user messages: error/lost -> when recovered: not seen in history -> sendUser again; seen -> a system wake item "用户这句还没回：「…」". cancelled -> done (owner stopped it on purpose).
- A failing agent must not block other agents.
- For `EMPTY_RESPONSE` after a successful tool result in the same turn, flush first and complete ordinary inbox items taken through that tool step. Uncaught raises keep their normal error settlement. Main's owner input through that step becomes an immediate reminder pointing to the tool results. A reminder already taken spends the usual retry attempt and keeps that wording. In gateway mode, when the last successful tool is im_send, that step registered or reused a send record, and no later owner input entered the session, settle all earlier items as completed. Uncaught raises bubble and completed owner input needs no reminder. Later items follow normal error settlement.
- Exhausted owner reminders send one durable `undone:<earliest id>` notice per conversation for previously unannounced inputs. A real owner turn can carry the five latest dead or backoff reminders without waking main for them. Completing or cancelling that turn clears them. Failed carried dead reminders return to dead silently.

### Robustness
All state changes of one operation are in one SQLite transaction (WAL, foreign_keys, busy_timeout 5000). Schema version uses `PRAGMA user_version`. Version 4 adds request parents, caught flags, and the raises table. Migration preserves older messages and request states and starts their parents at null. Opening the same DB after a crash at any point restores everything: rows taken -> pending on recover(); user deliveries in flight -> retried.

## 3. DSH package

### plugin.ts (Cordis)
- `name="pa-agentmsg"`, `inject = ["tools","agents","systemPrompt","agentDefaultModel","sessions"]`. Config (schemastery, all optional with defaults): `dataDir` (default `PA_DATA_DIR/pa-agentmsg` or `DSH_HOME/pa-agentmsg`), `agents: [{id,name,main,session,can,subscribes,persona,provider,model,tools}]` (default: one main `{id:"main",name:"主PA",session:"pa-main",main:true}`), `cwd` (default dataDir/workspace, created), `timeZone` (defaults to context.timeZone, TZ, or Asia/Shanghai), `limits`, `kinds`, `statuses`, `fields`, `prompt`, `delegateTools` and `context: {...}` (see below). DB `dataDir/agentmsg.db`.
- `ctx.provide("paAgentmsg", service)` exposes publish, userMessage, userAction, setUserRecipient, imSend, openCards, reminders and onChange.
- Agents: after `await ctx.get("loader")?.await()`, for each: reuse `ctx.agents.get(session)` if live, else `resume`, and only if not found `create` (distinguish "not found" from other failures: other failure -> log + retry with backoff, agent stays offline). `setup`: select model (config or default), `installModelSelection`, optional tools.restrict when `tools` configured. See `reports/oi-09/probe/bundle/plugin.ts` for working code. On attach: remove every leftover of ours from `agent.inbox` (source.kind === "pa-agentmsg" or source.paMessage present), compute seenIds from session user/message events whose source.paMessage.id exists, call core.recover(agent,{seenIds}). On 'agent/disposed' -> offline (settle "lost") and, when plugin is still active, re-attach when something needs it (tick).
- Transport.wake: `agent.followup|steer(createUserMessage({content:[{type:"text",text:"(收件箱)"}], source:{kind:"pa-agentmsg", token:true}}))`. Transport.sendUser: steer with content text and `source:{kind:"user", paMessage:{id,channel,conversation}}`. No undefined values in source (DSH rejects them).
- 'agent/pre-step' waterfall listener: for our agents, after `await next()` (decision enter): drop our token messages from decision.messages; collect userIds from source.paMessage.id in payload.messages; call core.take; append rendered batch as `createUserMessage({..., source:{kind:"pa-agentmsg", messageIds, batch:true}})`. A batch that includes an owner reminder and no live owner input also sets source.replyTo to the newest reminded owner message ID. Place batch context of user messages BEFORE the user's message? No: after it, like pa-mem does. If the decision has no messages left (stale token) return it empty (DSH then spends no model call) and remember that when the agent goes idle with `agent.inbox` still non-empty it must be woken again (DSH stops its driver after an empty first step). Errors in our listener must never break the step: log, return the decision without our part.
  Also must be robust if take succeeded but the step never runs: settle happens at turn/end anyway. A prepended wrapper also strips wake markers from the final decision if another listener restores the original payload.
- 'session/event' turn/end for our agents: outcome from reason.kind: completed/max-tokens -> completed; aborted -> reason.reason.kind === "disposed" ? lost : cancelled; error/blocked -> error. For completed: `await ctx.sessions.flush(session)` then settle (flush failure -> still settle completed, warn). Graceful unload waits up to two seconds for pending flush and settlement before closing core. SQLite rows still marked taken recover on restart.
- 'agent/inbox/discarded' for our user messages -> core.userDiscarded (cause "lost" if agent is being disposed/plugin unloading, else "cancelled"); for our tokens nothing (core re-wakes).
- 'agent/status' idle -> core.idle (after settle of the last turn is done).
- 'assistant/message' session event in main with text -> core.agentSaid.
- Tools via defineTool: `send`, `raise`, `open_topic`, `read_topic`, `update_card`, `watch` — registered with `when` so only our agents see them. The wrapper drops whitespace-only strings and empty arrays from optional arguments. In `update_card`, 「无」 explicitly clears `known`, `next`, `waiting`, or `deadline`. AgentmsgError -> returned as readable text result (not a thrown crash). Descriptions short and precise, Chinese. Results short text.
- The system prompt keeps identity, the roster, and any persona. Default rules describe requests, replies, raises, cards, redelivery, and when main's text reaches the user. The prompt is evaluated dynamically. Gateway mode directs main to im_send and other agents to main by name. `prompt` replaces all default rules when set to a string. Omit it or set it to null for the defaults.
- A successful `tool/result` paired with its `tool/call` by turn and call ID catches raises in that turn if the name is in `delegateTools`. The default names are `subagent`, `subagent_fork` and `send_message`.
- filterExternal -> `ctx.get("paPolicy")?.inspect(text,{source:"im-inbound",contentType:"text/plain"})` use `.content`; absent/failing -> original.
- Spool: `dataDir/spool/*.json` each an ExternalEvent: fs.watch + 5s scan + scan at start; accepted/duplicate -> delete; malformed -> move to `spool/bad/`.
- Everything through ctx.effect with cleanup; unload leaves no timers/listeners.

### Context change ("换上下文")
- `packages/dsh/src/compaction.ts`: `export default class PaCompactionEngine extends BasicCompactionEngine` overriding `summarize`: (a) if a fresh-context text is set for this session -> return `{summary:[{type:"text",text}], provider:"pa-agentmsg", model:"none"}` without any model call; (b) otherwise super.summarize and append open cards text for that agent (from the running plugin via a small module-level registry keyed by session id; if plugin not loaded -> unchanged). After any successful compaction of one of our sessions -> core.contextReset(agent) (observe `compaction/end` without error in session/event).
- cordis.patch.yml: `- id: compaction-basic\n  disabled: true`, insert `pa-compaction` (`./src/compaction.ts`) and `pa-agentmsg` (`./src/plugin.ts`). (Same-id rename does not work in DSH.) Insert pa-compaction so command-compact and others still get `ctx.compaction`.
- `packages/dsh/src/context.ts`: pure function `decideSwap(s)` + manager. Trigger: event kind `dream.done` (published or via spool) -> mark a pending swap for every agent for that logical night; `dream.failed` -> no swap that night (log). An event within six hours before the window belongs to the coming window. Conditions checked every `checkMs` (default 30000, minimum 100): agent idle, no owner message (any session `user/message` with source.kind "user") in the last `idleMinutes` (30, fractions allowed), inside window (`windowStart` "00:00" .. `windowEnd` "09:00" local, TZ config, default Asia/Shanghai), not yet swapped for this night. Window passed -> give up for that night (next dream.done tries again). Dream event duplicates -> one swap. State persisted in the DB (own table), so restart continues. Catch-up: if the machine was off, dream.done arrives late: allowed when it occurs within the window, or within `catchUpMinutes` (60) after plugin start even outside the window, still requiring 30 idle minutes since last owner message.
- Fresh text: sections `【没结束的事】` (openCardsText), `【今天要注意】` (dream event data.digest string/array if any; cards/requests/watch timers due within 24h, with cards restricted to topics the agent owns or has joined), `【最近几轮】` last 6 owner/PA text exchanges (owner source kind user, assistant text, and the text of successful `im_send` calls in their original turn order; skip tool results, recall blocks (`<pa-memory-recall>`), our batch messages; ≤400 chars each), and one line telling that older things can be recalled/search. Run via `ctx.compaction.compactNow(agent, signal)`. Errors: code busy/changed -> retry later; summary (text not smaller than history) -> treat as done ("历史很短，不用换"); others -> log, retry up to 3 times that night.

### bin/pa-agentmsg.ts
`status [--data-dir]` (human-readable counts, read-only open), `publish <file.json|->` (writes spool file), `run --kind dream [--data-dir] -- cmd args…`: runs the command (inherit stdio but also capture last stdout line; if it is JSON with `status`: "ok"/"done"/"completed" success; anything else failed; without JSON use exit code), then writes spool event `{id:"pa-agentmsg:dream:<ISO start>", source:"pa-mem", kind:"dream.done"|"dream.failed", asked:false, trust:"system", summary, refs:[], data:{digest?}}`; exits with the command's exit code. Check what `../pa-mem` `runDreaming` returns as status values and honour them.

## 4. Tests you write
Unit tests for core (fake clock, fake transport) covering every bullet above; unit tests for dsh helpers (decideSwap, pre-step listener with a fake ctx, spool, run). Then, on the remote host under `/data/pa-work/pa-agentmsg/codex/`, run npm test + typecheck and one smoke test in real DSH 0.2.2-rc.5 with a fake OpenAI-compatible server (adapt `reports/oi-09/probe/`; DSH installed at `/data/pa-work/pa-agentmsg/spike/node_modules`, node >= 24.9 at ~/.local/node/bin): two agents exchange a request and reply. Also exercise a configured request kind and its field, an exception delivery, delegation, and the background turn hint. Put integration scripts in `test/integration/`. Never call a paid model or external API.
Report honestly what was run and the raw pass counts.
