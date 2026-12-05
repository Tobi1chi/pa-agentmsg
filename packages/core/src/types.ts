export interface AgentCard { id: string; name: string; main?: boolean; can?: string[]; subscribes?: string[]; model?: string }
export type WakeMode = "followup" | "steer";
export interface Transport {
  /** "offline": no live agent. Pending requests and raises escalate after offlineMs. */
  status(agent: string): "idle" | "running" | "offline";
  /** Ask the host to start/step the agent. Carries NO content. May throw; core retries on next tick. */
  wake(agent: string, mode: WakeMode): void;
  /** Deliver the owner's own words verbatim to the agent's session as a steer. `id` is the message id. May throw. */
  sendUser(agent: string, d: { id: string; text: string; userMessage: UserMessage }): void | Promise<void>;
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
  dailyNotifyCap: number;       // 5   proactive notifications to main per local day
  cancelQuietMs: number;        // 30_000
  keepDoneMs: number;           // 30 days, purge done rows older than this (never open topics/requests/undelivered)
}
export interface MessageFormat {
  kinds?: Record<string, { wake?: boolean; wakeOwner?: boolean; expectReply?: boolean; hint?: string } | null>;
  statuses?: Record<string, { wake?: boolean; ends?: boolean; hint?: string } | null>;
  fields?: Record<string, string>;
  prompt?: string | null;
}
export interface CoreOptions extends MessageFormat {
  dbPath: string;               // ":memory:" allowed
  agents: AgentCard[];          // exactly one main
  transport: Transport;
  limits?: Omit<Partial<Limits>, "dailyNotifyCap"> & { dailyNotifyCap?: number | { get(): number } };
  now?: () => number;
  timeZone?: string;              // display and notification quota timezone, default Asia/Shanghai
  notificationSettings?: () => { dailyNotifyCap?: number; quietHours?: QuietHours };
  quietKinds?: string[];          // event-kind globs, default ["voice.ended"]
  imGateway?: () => boolean;
  /** External text filter (pa-policy). Awaited before an event/message with trust "external" is stored. Failure -> store original. */
  filterExternal?: (text: string, meta: { source: string; kind: string }) => Promise<string>;
  onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

export interface Core {
  // ---- service (docs/parallel-build.md §5) ----
  publish(e: ExternalEvent): Promise<Ack>;
  userMessage(m: UserMessage): Promise<Ack>;
  userAction(a: InboundAction): Promise<Ack>;
  setUserRecipient(r: UserRecipient): () => void;     // several allowed
  openCards(): OpenCard[];
  closedCards(limit?: number): ClosedCard[];
  cardDetail(id: string): CardDetail | null;
  /** Open cards for the nightly review, with their latest messages. Standing lists are left out. */
  reviewCards(): ReviewCard[];
  /** Nightly tidy in the owner's name: close with a reason, or rewrite the goal. User commitments are not closed here. */
  tidyCard(id: string, a: { close?: string; goal?: string }): Card;
  activityCounts(range: { from: string; to: string; timeZone?: string }): Record<string, number>;
  recentActivity(options?: { from?: number; limit?: number }): ActivityItem[];
  pendingDigest(): DigestItem[];
  surfacingForCall(callId: string): Surfacing | undefined;
  reminders(): Reminder[];
  attentionRules(): string | undefined;
  publishWeeklyStats(date: string): void;
  acknowledgeWeeklyStats(ids: readonly string[]): void;
  onChange(cb: () => void): () => void;

  // ---- agent operations (tools call these). Throw AgentmsgError{code,message} on refusal ----
  send(from: string, a: SendArgs): SendResult;
  imSend(agent: string, a: ImSendArgs, capture?: (surfacing: Surfacing) => void): ImSendResult;
  recordSurfacing(surfacing: Surfacing): void;
  recordSurfacingReply(reply: SurfacingReply): void;
  recentSurfacings(options?: { days?: number; query?: string }): Surfacing[];
  yesterdaySurfacings(date: string): SurfacingReview[];
  markSurfacing(date: string, id: string, outcome: SurfacingOutcome, evidence: string, ref: string): boolean;
  weeklyStats(): WeeklyStats;
  raise(from: string, a: RaiseArgs): { id: string; note?: string };
  delegated(agent: string, turn: number): void;
  openTopic(from: string, a: OpenTopicArgs): OpenTopicResult;
  readTopic(from: string, a: ReadTopicArgs): TopicView | TopicList;
  updateCard(from: string, a: UpdateCardArgs): Card;
  watch(from: string, a: WatchArgs): WatchResult;

  // ---- host (DSH adapter) side: pull delivery ----
  /** Called at each pre-step. token=true when one of our wake tokens was claimed in this step. userIds = ids of our user messages claimed in this step. */
  take(agent: string, p: { turn: number; step: number; token: boolean; userIds?: string[]; attachmentPartIds?: string[]; hasUser?: boolean; acknowledgeWeekly?: true }): Batch | null;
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
  /** Open cards for fresh context and compaction, including user commitments for main. "" when none. */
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
  [field: string]: unknown;
}
export interface SendResult { id: string; topic: string; duplicate: boolean; note?: string }
export interface ImSendArgs { text: string; options?: string[]; topic?: string }
export interface ImSendResult { key: string; buttons?: Button[]; topic?: string; duplicate: boolean }
export type SurfacingCause = "notify" | "reminder" | "morning";
export type SurfacingOutcome = "useful" | "neutral" | "annoyed" | "redundant";
export interface Surfacing {
  id: string;
  at: number;
  text: string;
  reason: string;
  cause: SurfacingCause;
  causeMessageId: string;
  cardIds: string[];
  refs: string[];
  imKey?: string;
  callId?: string;
  outcome?: SurfacingOutcome;
  evidence?: { note: string; ref: string };
}
export interface SurfacingReply { at: number; text: string; ref: string; replyTo?: string }
export interface SurfacingReview extends Surfacing { replies: SurfacingReply[] }
export interface WeeklyStats {
  from: string;
  through: string;
  outcomes: Record<SurfacingOutcome | "pending", number>;
  interruptions: { days: number[]; max: number; average: number };
  missed: number;
  completed: number;
}
export interface RaiseArgs { kind?: string; reason: string; need?: string; done?: string; refs?: string[]; request?: string }
export interface OpenTopicArgs { goal: string; with?: string[]; owner?: string; key?: string; known?: string; next?: string; waiting?: string; deadline?: string; force?: boolean; commitment?: boolean; cause?: string }
export interface OpenTopicResult { topic: string; existing: boolean; card: Card; unnotified?: true }
export interface ReadTopicArgs { topic?: string; after?: string; limit?: number }   // no topic -> list open topics of this agent
export interface Card { id: string; goal: string; status: string; owner: string; known: string; next: string; waiting: string; deadline: string | null; version: number; closed: boolean; closedAt?: string; participants: string[]; updatedAt: string; commitment?: true }
export type OpenCard = Pick<Card, "id" | "goal" | "status" | "owner" | "next" | "waiting" | "deadline" | "updatedAt">;
export type ClosedCard = OpenCard & { closed: true; closedAt: string };
export type CardMessage = Pick<Message, "id" | "from" | "body" | "createdAt" | "refs"> & { summary?: string };
export type CardDetail = Card & { history: CardMessage[]; refs: string[] };
export type ReviewCard = Omit<Card, "participants" | "closed" | "closedAt" | "version"> & {
  openedAt: string; messages: number; recent: { id: string; from: string; at: string; body: string }[];
};
export interface ActivityItem { id: string; at: number; title: string; source: string; cardId?: string }
export interface DigestItem { id: string; title: string; source: string; refs: string[] }
export interface QuietHours { enabled: boolean; start: string; end: string }
export interface Reminder { id: string; at: string; note: string }
export interface UpdateCardArgs { topic: string; version: number; goal?: string; status?: string; owner?: string; known?: string; next?: string; waiting?: string; deadline?: string | null; reviewAt?: string; commitment?: boolean; close?: boolean; cause?: string }
export interface WatchArgs { event?: string; topic?: string; at?: string; note?: string; cancel?: string; cause?: string }  // none -> list mine
export interface Batch {
  text: string; messageIds: string[]; topics: string[];
  weeklyReports?: string[];
  replyTo?: string;
  redelivered: boolean;
  /** highest hops among items; used as cause for messages the agent sends this turn */
  hops: number;
}
export interface Message { id: string; topic: string | null; from: string; to: string | null; type: string; status?: string; fields?: Record<string, string>; answered?: boolean; asked?: true; body: string; eventSummary?: string; eventKind?: string; attentionItem?: true; surfacingCause?: SurfacingCause; userInitiated?: true; refs: string[]; replyTo: string | null; deadline: number | null; causedBy: string | null; hops: number; urgent: boolean; createdAt: number }

export interface TopicView { card: Card; messages: Message[] }
export interface TopicList { topics: Card[] }
export interface Watch extends Omit<WatchArgs, "cancel"> { id: string }
export interface WatchResult { id?: string; cancelled?: boolean; watches?: Watch[] }

export interface ExternalEvent {
  id: string;
  source: string;
  kind: string;
  occurredAt: string;
  asked: boolean;
  summary: string;
  refs: string[];
  trust: "system" | "external";
  topic?: string;
  data?: Record<string, unknown>;
}
export interface Attachment { kind: "image" | "voice" | "file"; path: string; mime: string; name?: string; transcript?: string }
export interface Button { id: string; label: string; style?: "primary" | "danger" | "default" }
export interface UserMessage {
  id: string; channel: string; conversation: string; at: string;
  text: string; attachments: Attachment[]; replyToKey?: string; topic?: string; cancels?: string;
}
export interface UserDelivery {
  key: string; text: string; buttons?: Button[]; topic?: string;
  urgent: boolean; preferChannel?: string; attachments?: Attachment[]; inReplyTo?: string;
}
export interface UserRecipient {
  id?: string;
  priority?: number;
  relayChannels?: string[] | "all";
  deliver(d: UserDelivery): Promise<{ delivered: boolean; channel?: string; reason?: string }>;
}
export interface InboundAction {
  id: string; channel: string; account: string; conversation: string;
  senderId: string; at: string; messageId: string; buttonId: string; key?: string;
}
