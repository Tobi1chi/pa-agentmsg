import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EMPTY_RESPONSE_CODE } from "@deepseek-ai/dsh-llm";
import type { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { installModelSelection, type Agent, type AgentHandle, type AgentSetup } from "@deepseek-ai/dsh-agent";
import { SessionId } from "@deepseek-ai/dsh-session";
import { AgentmsgError, createCore, messageFormat, normalizeDailyNotifyCap, type AgentCard, type Core, type ImSendArgs, type ImSendResult, type Limits, type MessageFormat, type QuietHours } from "@pa-agentmsg/core";
import { createContextManager, history, type ContextOptions } from "./context.ts";
import { contextSources, type ContextSource } from "./compaction.ts";
import { answeredByImSend, delegatedTool, isOurs, ownerId, preStep, steerOwner, steerWithAttachments, stripWakeTokens, textOf, turnSettlements, unansweredToolStep, wake, type PaImGateway } from "./host.ts";
import { defaultDataDir, watchSpool } from "./spool.ts";
import { registerInfoMessenger, registerTools } from "./tools.ts";
import { installSurfacingCapture, mountDreamSurfacing, registerRecentSurfacings } from "./reaction.ts";
import { mountDreamCards } from "./review.ts";

export const name = "pa-agentmsg";
export const inject = ["tools", "agents", "systemPrompt", "agentDefaultModel", "sessions"];

interface AgentConfig extends AgentCard { session?: string; persona?: string; tone?: string; provider?: string; tools?: string[] | null }
export interface Config extends MessageFormat {
  dataDir?: string;
  agents?: AgentConfig[];
  cwd?: string;
  timeZone?: string;
  quietKinds?: string[];
  delegateTools?: string[];
  limits?: Partial<Limits>;
  quietHours?: QuietHours;
  roleModels?: Record<string, string>;
  context?: ContextOptions;
}
type LiveValue<T> = T | { get(): T | undefined };
const value = <T>(field: LiveValue<T> | undefined): T | undefined =>
  typeof field === "object" && field !== null && "get" in field && typeof field.get === "function" ? field.get() : field as T | undefined;
const time = () => Schema.string().pattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const defaultAgents: AgentConfig[] = [{ id: "main", name: "主PA", session: "pa-main", main: true }];
const defaultDelegateTools = ["subagent", "subagent_fork", "send_message"];
const nonnegative = () => Schema.number().min(0);
const positive = () => Schema.natural().min(1);
export const Config = Schema.object({
  dataDir: Schema.string(),
  cwd: Schema.string(),
  timeZone: Schema.string(),
  roleModels: Schema.dict(Schema.string()).default({}).volatile(),
  quietHours: Schema.object({
    enabled: Schema.boolean().default(false), start: time().default("23:30"), end: time().default("07:30"),
  }).default({ enabled: false, start: "23:30", end: "07:30" }).volatile(),
  quietKinds: Schema.array(Schema.string()).default(["voice.ended"]),
  kinds: Schema.dict(Schema.union([Schema.object({
    wake: Schema.boolean(), wakeOwner: Schema.boolean(), expectReply: Schema.boolean(), hint: Schema.string(),
  }), Schema.const(null)])),
  statuses: Schema.dict(Schema.union([Schema.object({
    wake: Schema.boolean(), ends: Schema.boolean(), hint: Schema.string(),
  }), Schema.const(null)])),
  fields: Schema.dict(Schema.string()),
  prompt: Schema.union([Schema.string(), Schema.const(null)]),
  delegateTools: Schema.array(Schema.string()).default(defaultDelegateTools),
  agents: Schema.array(Schema.object({
    id: Schema.string().required(), name: Schema.string().required(), main: Schema.boolean(), session: Schema.string(),
    can: Schema.array(Schema.string()), subscribes: Schema.array(Schema.string()), persona: Schema.string(), tone: Schema.string(),
    provider: Schema.string(), model: Schema.string(),
    tools: Schema.union([Schema.array(Schema.string()), Schema.const(null)]).default(null),
  })).default(defaultAgents),
  limits: Schema.object({
    mergeWindowMs: nonnegative(), maxHops: nonnegative(), requestTimeoutMs: nonnegative(), offlineMs: nonnegative(),
    topicMaxMessages: positive(), topicMaxAgeMs: nonnegative(), noProgressMessages: positive(),
    maxAttempts: positive(), retryBackoffMs: Schema.array(nonnegative()).default([5000, 30_000, 120_000]),
    userRetryMs: Schema.array(nonnegative()).default([5000, 30_000, 120_000, 600_000]),
    sendDedupMs: nonnegative(), dailyNotifyCap: Schema.transform(Schema.any(), normalizeDailyNotifyCap).default(5).volatile(),
    cancelQuietMs: nonnegative(), keepDoneMs: nonnegative(),
  }),
  context: Schema.object({
    idleMinutes: nonnegative().default(30), windowStart: Schema.string().default("00:00"), windowEnd: Schema.string().default("09:00"),
    timeZone: Schema.string(), catchUpMinutes: nonnegative().default(60),
    checkMs: Schema.natural().min(100).default(30_000),
  }),
});

export type PaAgentmsg = Pick<Core, "publish" | "userMessage" | "userAction" | "setUserRecipient" | "openCards" | "closedCards" | "cardDetail" | "activityCounts" | "recentActivity" | "pendingDigest" | "surfacingForCall" | "reminders" | "attentionRules" | "publishWeeklyStats" | "onChange"> & {
  imSend(m: ImSendArgs & { session: string }): ImSendResult | { error: string };
  modelRoles(): { id: string; name: string; main?: boolean; defaultModel?: string }[];
  mountDreamSurfacing(scope: Context, date: string): void;
  mountDreamCards(scope: Context): void;
};
declare module "@deepseek-ai/cordis" {
  interface Context { paAgentmsg: PaAgentmsg }
}

interface Live {
  agent: Agent;
  handle?: AgentHandle;
  source: ContextSource;
  prompt: () => void;
  settle?: Promise<void>;
  detaching: boolean;
  restoring: boolean;
  stale: boolean;
  discarded: Set<string>;
  conversion?: { id: string; abort: AbortController };
}
export function promptFor(agent: AgentConfig, configs: AgentConfig[], prompt?: string | null, gateway = false) {
  const others = configs.filter(a => a.id !== agent.id)
    .map(a => `${a.name}（${a.id}）${a.can?.length ? `擅长${a.can.join("、")}` : ""}`).join("、");
  const rules = prompt ?? [
    "request 是请人办事，reply 是交结果，带上原消息编号。accepted 只表示在办，failed 是正常的办事结果。",
    "卡住就用 raise 说明原因和需要什么。收到 raise 要处理或继续 raise，正文写「无」不算处理。",
    "收到 inform 不用回，也别只回一句「收到」。",
    "发完消息就结束这轮。需要很久的事，交给后台子助理继续做。",
    agent.main
      ? gateway ? "要让用户看到就用 im_send，不管用户在聊天软件还是网页说话，正文用户看不到。语音来的那轮，正文就是交回的结果，不用 im_send。"
        : "回复用户或用户原话的补回提醒时，正文会发给用户。要带按钮才用 send，别重复。其他轮次正文用户看不到，要告诉用户就 send 给 user。"
      : "用户在这里直接和你说话时，正文用户看得到；其他时候正文没人看得到，答复用 send 发出去。",
    agent.main ? "收件箱里「已经用你的口吻告诉用户」的内容就当是你自己说过的。"
      : gateway || agent.id === "info" ? `有话要告诉用户就交给${configs.find(a => a.main)!.name}。`
        : "发给 user 的话直接用 PA 的口吻写，像主 PA 自己说的，别自称别的助理。",
    "以现状卡为准。事情有变化就更新卡。",
    "收到重发的消息，先查上次做到哪一步，再继续。",
    "指代不清楚时，先回想或查找。还有多个可能，就把选项说出来请用户确认。",
  ].join("\n");
  return [
    `你是${agent.name}（${agent.id}），和其他助理一起为同一位用户做事。`,
    others ? `可以找 ${others}。` : "",
    rules,
    agent.persona?.trim().replace(/\s*\n\s*/g, " "),
    // The user's own tone prompt keeps its line breaks; it shapes wording only.
    agent.tone?.trim() && `【口吻】下面是用户给你定的说话风格，只管怎么说，不改上面的做事规则。\n${agent.tone.trim()}`,
  ].filter(Boolean).join("\n");
}

export function imSender(core: Pick<Core, "imSend">, main: string, sessionId: string, capture?: Parameters<Core["imSend"]>[2]): PaAgentmsg["imSend"] {
  return ({ session, ...args }) => {
    if (session !== sessionId) return { error: "只有主助理能发。" };
    try { return core.imSend(main, args, capture); }
    catch (error) { if (error instanceof AgentmsgError) return { error: error.message }; throw error; }
  };
}

type RuntimeConfig = Omit<Config, "limits" | "roleModels" | "quietHours"> & {
  limits?: Omit<Partial<Limits>, "dailyNotifyCap"> & { dailyNotifyCap?: LiveValue<number> };
  quietHours?: LiveValue<QuietHours>;
  roleModels?: LiveValue<Record<string, string>>;
};
export function apply(ctx: Context, config: RuntimeConfig = {}): void {
  const format = messageFormat(config);
  const delegateTools = new Set(config.delegateTools ?? defaultDelegateTools);
  const logger = ctx.logger(name);
  const configs = config.agents ?? defaultAgents;
  const sessionFor = new Map(configs.map(a => [a.id, SessionId(a.session || `pa-${a.id}`)]));
  if (new Set(sessionFor.values()).size !== configs.length) throw new Error("每位助理需要独立的会话编号。");
  const dataDir = resolve(config.dataDir || defaultDataDir());
  const cwd = resolve(config.cwd || join(dataDir, "workspace"));
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "agentmsg.db");
  const byId = new Map<string, Live>();
  const byAgent = new Map<Agent, string>();
  const bySession = new Map(configs.map(a => [sessionFor.get(a.id)!, a.id]));
  const attaching = new Map<string, Promise<void>>();
  const retry = new Map<string, { at: number; delay: number }>();
  const abort = new AbortController();
  const main = configs.find(c => c.main)?.id ?? "";
  const imGateway = () => !!ctx.get("paImGateway");
  const timeZone = config.timeZone || config.context?.timeZone || process.env.TZ || "Asia/Shanghai";
  const settlements = turnSettlements();
  const { dailyNotifyCap, ...staticLimits } = config.limits ?? {};
  const levels = Object.fromEntries(Object.entries(staticLimits).filter(([, v]) => v != null));
  const selected = (c: AgentConfig) => {
    const key = value(config.roleModels)?.[c.id];
    const separator = key?.indexOf("/") ?? -1;
    if (key && separator > 0) return { provider: key.slice(0, separator), model: key.slice(separator + 1) };
    const fallback = ctx.agentDefaultModel.currentSelection();
    return c.provider || c.model ? { provider: c.provider || fallback.provider, model: c.model || fallback.model } : fallback;
  };
  ctx.inject(["settings"], child => {
    const settings = Reflect.get(child, "settings") as { configure(options: { auto: boolean }, owner: Context["fiber"]): () => void };
    child.effect(() => settings.configure({ auto: false }, ctx.fiber));
  });
  const identify = (agent: Agent) => byAgent.get(agent);
  const live = (id: string) => {
    const state = byId.get(id);
    return state && !abort.signal.aborted && !state.detaching && !state.restoring ? state : undefined;
  };
  const core = createCore({
    dbPath, agents: configs, limits: levels, timeZone, quietKinds: config.quietKinds, imGateway,
    notificationSettings: () => ({ dailyNotifyCap: value(dailyNotifyCap), quietHours: value(config.quietHours) }),
    kinds: config.kinds, statuses: config.statuses, fields: config.fields, prompt: config.prompt,
    transport: {
      status(id) {
        const state = live(id);
        return state ? state.settle ? "running" : state.agent.status : "offline";
      },
      wake(id, mode) {
        const state = live(id);
        if (!state) throw new Error("助理还没连上。");
        wake(state.agent, mode);
      },
      sendUser(id, d) {
        const state = live(id);
        if (!state) throw new Error("主 PA 还没连上。");
        const { attachments, channel, conversation } = d.userMessage;
        const source = { id: d.id, channel: channel ?? "", conversation: conversation ?? "" };
        const gateway: PaImGateway | undefined = attachments.length ? ctx.get("paImGateway") : undefined;
        if (!gateway?.toContentParts) return steerOwner(state.agent, d.text, source);
        const conversion = state.conversion = { id: d.id, abort: new AbortController() };
        const signal = AbortSignal.any([abort.signal, conversion.abort.signal]);
        return steerWithAttachments(state.agent, d.text, source, attachments, gateway.toContentParts.bind(gateway), signal,
          () => live(id) === state && ownerState.get(d.id)?.state === "queued").finally(() => {
          if (state.conversion === conversion) delete state.conversion;
        });
      },
    },
    async filterExternal(text) {
      const policy: { inspect(text: string, meta: { source: string; contentType: string }): Promise<{ content: string }> } | undefined = ctx.get("paPolicy");
      return policy ? (await policy.inspect(text, { source: "im-inbound", contentType: "text/plain" })).content : text;
    },
    onLog: (level, text) => logger[level](text),
  });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000");
  const ownerState = db.prepare("SELECT state FROM owner_inbox WHERE id=?");
  const ownerRecovery = db.prepare("SELECT 1 FROM owner_inbox WHERE state='recover' LIMIT 1");
  const contexts = createContextManager({
    path: dbPath, agents: configs.map(a => a.id), main, core, timeZone,
    config: { ...config.context, timeZone: config.context?.timeZone || "Asia/Shanghai" },
    getAgent: id => live(id)?.settle ? undefined : live(id)?.agent,
    compact: (agent, signal) => {
      const engine = ctx.get("compaction");
      if (!engine) throw new Error("压缩服务还没就绪。");
      return engine.compactNow(agent, signal);
    },
    log: (level, text) => logger[level](text),
  });

  function removeOurs(agent: Agent) {
    for (const m of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) if (isOurs(m)) agent.inbox.remove(m.id);
  }
  function recover(id: string, state: Live) {
    const { agent } = state;
    state.restoring = true;
    state.conversion?.abort.abort();
    try {
      removeOurs(agent);
      const seenIds: string[] = [];
      const seenReports: string[] = [];
      for (const event of history(agent.session)) {
        if (event.type !== "user/message") continue;
        const source = event.data.source;
        const owner = ownerId(source);
        if (owner !== undefined) seenIds.push(owner);
        if (id === main && source.kind === "pa-agentmsg" && source.weeklyReports) seenReports.push(...source.weeklyReports);
      }
      if (seenReports.length) core.acknowledgeWeeklyStats(seenReports);
      state.restoring = false;
      core.recover(id, { seenIds });
    } finally {
      state.restoring = false;
    }
  }

  function release(id: string, state: Live) {
    state.conversion?.abort.abort();
    byId.delete(id);
    byAgent.delete(state.agent);
    if (contextSources.get(String(state.agent.id)) === state.source) contextSources.delete(String(state.agent.id));
    state.prompt();
  }
  async function attach(c: AgentConfig) {
    const session = sessionFor.get(c.id)!;
    let agent = ctx.agents.get(session);
    let handle: AgentHandle | undefined;
    if (!agent) {
      const agentOptions = selected(c);
      const setup: AgentSetup = (scope, a) => {
        if (value(config.roleModels)?.[c.id] || c.model || c.provider || !a.session.requestHeader()) a.model.select(agentOptions);
        installModelSelection(scope);
        if (Array.isArray(c.tools)) scope.tools.restrict({ allow: c.tools });
      };
      try {
        handle = await ctx.agents.resume({ resumeSessionId: session, agentOptions, setup, signal: abort.signal });
      } catch (error) {
        if (!(error instanceof Error && error.name === "SessionPersistenceNotFoundError")) throw error;
        handle = await ctx.agents.create({ sessionId: session, meta: { cwd }, agentOptions, setup, signal: abort.signal });
      }
      agent = handle.agent;
    }
    if (abort.signal.aborted) { await handle?.dispose(); return; }
    if (value(config.roleModels)?.[c.id]) agent.model.select(selected(c));
    const source: ContextSource = { openCards: () => core.openCardsText(c.id) };
    const persona = agent.ctx.systemPrompt.section({ name, order: 25, interpolate: false, text: () => promptFor(c, configs, config.prompt, imGateway()) });
    const remember = c.id === main ? agent.ctx.systemPrompt.section({
      name: "pa-agentmsg:remembered", order: 26, interpolate: false,
      text: () => {
        const remembered = contexts.lastRemembered(c.id);
        if (!remembered) return "";
        for (const event of history(agent.session)) {
          if (event.type !== "compaction/summary") continue;
          return textOf(event.data.summary).includes(remembered) ? "" : remembered;
        }
        return remembered;
      },
    }) : undefined;
    const messenger = c.id === main && configs.some(a => a.id === "info")
      && (c.tools?.includes("send_message") ?? true) ? registerInfoMessenger(ctx, agent, core, main, timeZone) : undefined;
    const prompt = () => { messenger?.(); remember?.(); persona(); };
    const state: Live = { agent, handle, source, prompt, detaching: false, restoring: false, stale: false, discarded: new Set() };
    byId.set(c.id, state);
    byAgent.set(agent, c.id);
    contextSources.set(String(session), source);
    try {
      recover(c.id, state);
    } catch (error) {
      release(c.id, state);
      await handle?.dispose();
      throw error;
    }
  }
  function ensure(c: AgentConfig) {
    if (abort.signal.aborted || byId.has(c.id) || attaching.has(c.id) || (retry.get(c.id)?.at ?? 0) > Date.now()) return;
    const job = attach(c).then(() => { retry.delete(c.id); }).catch(error => {
      if (abort.signal.aborted) return;
      const delay = Math.min(60_000, (retry.get(c.id)?.delay ?? 500) * 2);
      retry.set(c.id, { delay, at: Date.now() + delay });
      logger.warn(`${c.name} 暂时连不上，稍后再试。`, error);
    }).finally(() => attaching.delete(c.id));
    attaching.set(c.id, job);
  }

  function discard(id: string, state: Live, cause: "lost" | "cancelled") {
    for (const userId of state.discarded) core.userDiscarded(id, userId, cause);
    state.discarded.clear();
  }
  async function onIdle(id: string, state: Live) {
    await state.settle;
    if (abort.signal.aborted || live(id) !== state || state.agent.status !== "idle") return;
    if (state.discarded.size) discard(id, state, "lost");
    if (id === main && ownerRecovery.get()) recover(id, state);
    core.idle(id);
    if (state.stale) {
      state.stale = false;
      if (state.agent.status === "idle" && (state.agent.inbox.nextTurn.length || state.agent.inbox.nextStep.length)) wake(state.agent, "steer");
    }
  }
  const idle = (id: string, state: Live) => {
    void onIdle(id, state).catch(error => logger.warn("助理空闲后没能清理收件箱。", error));
  };

  const publish: Core["publish"] = async event => {
    const ack = await core.publish(event);
    if (ack.accepted && !ack.duplicate && (event.kind === "dream.done" || event.kind === "dream.failed")) contexts.tick();
    return ack;
  };
  ctx.provide("paAgentmsg", {
    publish,
    async userMessage(m) {
      const ack = await core.userMessage(m);
      const conversion = live(main)?.conversion;
      if (conversion && conversion.id === m?.cancels && ownerState.get(conversion.id)?.state === "cancelled") {
        conversion.abort.abort();
      }
      return ack;
    },
    userAction: core.userAction,
    setUserRecipient: core.setUserRecipient,
    imSend: imSender(core, main, sessionFor.get(main)!, installSurfacingCapture(ctx, core, sessionFor.get(main)!)),
    modelRoles: () => configs.map(({ id, name, main, provider, model }) => ({
      id, name, main, defaultModel: provider && model ? provider + "/" + model : undefined,
    })),
    openCards: core.openCards,
    closedCards: core.closedCards,
    cardDetail: core.cardDetail,
    activityCounts: core.activityCounts,
    recentActivity: core.recentActivity,
    pendingDigest: core.pendingDigest,
    surfacingForCall: core.surfacingForCall,
    reminders: core.reminders,
    attentionRules: core.attentionRules,
    publishWeeklyStats: core.publishWeeklyStats,
    mountDreamSurfacing: (scope, date) => mountDreamSurfacing(scope, core, date),
    mountDreamCards: scope => mountDreamCards(scope, core),
    onChange: core.onChange,
  } satisfies PaAgentmsg);
  let roleModels = { ...value(config.roleModels) };
  ctx.on("loader/volatile-update" as never, () => {
    const next = value(config.roleModels) ?? {};
    for (const c of configs) if (next[c.id] !== roleModels[c.id]) live(c.id)?.agent.model.select(selected(c));
    roleModels = { ...next };
  });
  registerTools(ctx, core, identify, timeZone, format);
  registerRecentSurfacings(ctx, core, identify);
  const markEmpty = (agent: Agent) => {
    const state = byId.get(identify(agent) ?? "");
    if (state) state.stale = true;
  };
  // Cordis returns the outermost listener's decision. Keep batch injection in
  // its existing position and filter again after earlier wrappers unwind.
  ctx.on("agent/pre-step", stripWakeTokens(markEmpty), { prepend: true });
  ctx.on("agent/pre-step", preStep({
    core, identify, acknowledgeWeekly: true,
    settled: agent => byId.get(identify(agent) ?? "")?.settle,
    cancelled: (_agent, id) => ownerState.get(id)?.state === "cancelled",
    empty: markEmpty,
    warn: () => logger.warn("这一步没能带上收件箱。"),
  }));
  ctx.on("agent/inbox/discarded", ({ agent, message }) => {
    const id = identify(agent);
    const state = id && byId.get(id);
    const userId = ownerId(message.source);
    if (!state || !userId || abort.signal.aborted || state.restoring) return;
    // DSH discards the queue before publishing the cancel/dispose reason.
    state.discarded.add(userId);
    if (agent.status === "idle") idle(id, state);
  });
  ctx.on("agent/status", ({ agent, status }) => {
    const id = identify(agent);
    const state = id && byId.get(id);
    if (state && status === "idle") idle(id, state);
  });
  ctx.on("agent/disposed", ({ agent }) => {
    const id = identify(agent);
    const state = id && byId.get(id);
    if (!state) return;
    state.detaching = true;
    if (!abort.signal.aborted) discard(id, state, "lost");
    release(id, state);
  });
  ctx.on("session/event", (session, event) => {
    if (abort.signal.aborted) return;
    const id = bySession.get(session.id);
    const state = id && byId.get(id);
    if (!state || state.agent.session !== session) return;
    if (event.type === "compaction/end" && !event.data.error) core.contextReset(id);
    if (id === main && event.type === "user/message") {
      const { source, content } = event.data;
      if (source.kind === "user" && !ownerId(source)) {
        core.recordSurfacingReply({ ref: `session:${session.id}:${event.data.id}`, at: event.time, text: textOf(content) });
      }
      if (source.kind === "pa-agentmsg" && source.weeklyReports) core.acknowledgeWeeklyStats(source.weeklyReports);
    }
    if (event.type === "assistant/message" && id === main) {
      core.agentSaid(id, { turn: event.data.turn, text: textOf(event.data.message.content) });
    }
    if (delegateTools.size && event.type === "tool/result"
      && delegatedTool(history(session), event, delegateTools)) core.delegated(id, event.data.turn);
    if (event.type !== "turn/end") return;
    const { turn, reason } = event.data;
    const outcome = reason.kind === "completed" || reason.kind === "max-tokens" ? "completed"
      : reason.kind === "aborted" ? reason.reason.kind === "disposed" ? "lost" : "cancelled" : "error";
    const empty = reason.kind === "error" && reason.error.code === EMPTY_RESPONSE_CODE;
    const lastSuccessfulToolStep = empty ? unansweredToolStep(history(session), turn, id === main) : undefined;
    const imSendStep = empty && id === main && imGateway() ? answeredByImSend(history(session), turn) : undefined;
    if (outcome === "lost") state.detaching = true;
    if (state.discarded.size) discard(id, state, outcome === "cancelled" ? "cancelled" : "lost");
    const settling = settlements.enqueue(state.settle, async () => {
      if (outcome === "completed" || lastSuccessfulToolStep !== undefined || imSendStep !== undefined) {
        try {
          if (!await ctx.sessions.flush(session)) logger.warn("会话没有可用的落盘服务。");
        } catch (error) { logger.warn("会话没能及时落盘。", error); }
      }
    }, () => core.settle(id, { turn, outcome, lastSuccessfulToolStep, imSendStep }),
    error => logger.warn("这轮的收件状态没能保存。", error)).finally(() => {
      if (state.settle === settling) state.settle = undefined;
    });
    state.settle = settling;
  });

  ctx.effect(() => {
    const unwatch = watchSpool(dataDir, publish, text => logger.warn(text));
    let ready = false;
    void (async () => {
      await ctx.get("loader")?.await();
      if (abort.signal.aborted) return;
      for (const c of configs) ensure(c);
      ready = true;
      core.start();
      contexts.tick();
    })().catch(error => logger.warn("助理收件箱暂时没能启动。", error));
    const attachTimer = setInterval(() => {
      if (!ready) return;
      const pending = core.stats().pending;
      for (const c of configs) if (pending[c.id] || retry.has(c.id)) ensure(c);
    }, 1000).unref();
    const contextTimer = setInterval(() => contexts.tick(), Math.max(100, config.context?.checkMs ?? 30_000)).unref();
    return async () => {
      abort.abort();
      clearInterval(attachTimer);
      clearInterval(contextTimer);
      unwatch();
      const closeContext = contexts.close();
      await settlements.drain();
      const closeCore = core.close();
      await Promise.allSettled(attaching.values());
      for (const [id, state] of byId) {
        if (!state.handle) {
          try { removeOurs(state.agent); }
          catch (error) { logger.warn("卸载时没能移走收件箱标记。", error); }
        }
        release(id, state);
        await state.handle?.dispose();
      }
      await Promise.all([closeContext, closeCore]);
      db.close();
    };
  }, name);
}
