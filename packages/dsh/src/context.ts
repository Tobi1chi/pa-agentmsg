import { DatabaseSync } from "node:sqlite";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { SessionSeq, type Session, type SessionEvent } from "@deepseek-ai/dsh-session";
import { cardHeading, localTimeFormatter, type Core, type ExternalEvent } from "@pa-agentmsg/core";
import { contextSources } from "./compaction.ts";
import { textOf } from "./host.ts";

export interface ContextOptions {
  idleMinutes?: number;
  windowStart?: string;
  windowEnd?: string;
  timeZone?: string;
  catchUpMinutes?: number;
  checkMs?: number;
}
type Schedule = Required<Omit<ContextOptions, "checkMs">>;
const defaults: Schedule = {
  idleMinutes: 30, windowStart: "00:00", windowEnd: "09:00", timeZone: "Asia/Shanghai", catchUpMinutes: 60,
};
const dayMs = 86_400_000;
const minuteMs = 60_000;

export interface SwapState extends ContextOptions {
  now: number;
  startedAt: number;
  occurredAt: number;
  receivedAt: number;
  lastOwnerAt: number | null;
  idle: boolean;
  state?: "pending" | "done" | "failed" | "expired";
}

function localTime(at: number, zone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { day: Date.parse(`${p.year}-${p.month}-${p.day}T00:00:00Z`), minute: +p.hour * 60 + +p.minute };
}
const minutes = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
function windowAt(at: number, options: Schedule) {
  const local = localTime(at, options.timeZone);
  const { day, minute } = local;
  const start = minutes(options.windowStart), end = minutes(options.windowEnd);
  const elapsed = minute + (end <= start && minute < end ? 1440 : 0);
  return { day: day - (elapsed >= 1440 ? dayMs : 0), local, elapsed, start, end: end + (end <= start ? 1440 : 0) };
}

function dreamNight(at: number, options: Schedule) {
  const w = windowAt(at, options);
  const untilStart = (w.start - w.local.minute + 1440) % 1440;
  const upcoming = (w.elapsed < w.start || w.elapsed >= w.end) && untilStart > 0 && untilStart <= 360;
  return {
    upcoming,
    day: upcoming ? w.local.day + (w.local.minute > w.start ? dayMs : 0) : w.day,
  };
}

export function decideSwap(s: SwapState): "swap" | "wait" | "skip" {
  if (s.state && s.state !== "pending") return "skip";
  const options = { ...defaults, ...s };
  const event = dreamNight(s.occurredAt, options);
  const current = windowAt(s.now, options);
  const catchUpEnd = s.startedAt + options.catchUpMinutes * minuteMs;
  const catchUp = s.receivedAt >= s.startedAt && s.receivedAt <= catchUpEnd && s.now <= catchUpEnd;
  const inside = current.day === event.day && current.elapsed >= current.start && current.elapsed < current.end;
  if (s.now < s.occurredAt || current.day < event.day
    || (current.day === event.day && current.elapsed < current.start && (event.upcoming || !catchUp))) return "wait";
  if (!inside && !catchUp) return "skip";
  if (!s.idle || (s.lastOwnerAt !== null && s.now - s.lastOwnerAt < options.idleMinutes * minuteMs)) return "wait";
  return "swap";
}

export function* history(session: Session): Generator<SessionEvent> {
  for (let i = Number(session.seq) - 1; i >= 0; i--) {
    const event = session.eventAt(SessionSeq(i));
    if (event) yield event;
  }
}

function lastOwnerAt(session: Session): number | null {
  for (const e of history(session)) if (e.type === "user/message" && e.data.source.kind === "user") return e.time;
  return null;
}

export function excerpts(session: Session, timeZone = defaults.timeZone): string[] {
  const result: string[][] = [];
  const successful = new Set<string>();
  let group: string[] = [];
  let exchange = false;
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" });
  const clean = (text: string) => text.replace(/<pa-memory-recall>[\s\S]*?<\/pa-memory-recall>/g, "").trim().slice(0, 400);
  for (const e of history(session)) {
    if (e.type === "user/message" && e.data.source.kind === "user") {
      const text = clean(textOf(e.data.content));
      if (text) { group.unshift(`${date.format(e.time)} 用户：${text}`); exchange = true; }
    } else if (e.type === "tool/result" && !e.data.message.isError) {
      successful.add(e.data.message.toolCallId);
    } else if (e.type === "assistant/message" || (e.type === "tool/call" && e.data.name === "im_send" && successful.has(e.data.callId))) {
      const text = clean(e.type === "assistant/message" ? textOf(e.data.message.content) : JSON.parse(e.data.arguments).text);
      if (text) { group.unshift(`${date.format(e.time)} PA：${text}`); exchange ||= e.type === "tool/call"; }
    } else if (e.type === "turn/start") {
      if (exchange) result.unshift(group);
      if (result.length >= 6) break;
      successful.clear();
      group = [];
      exchange = false;
    }
  }
  return result.flat();
}

export function rememberedSection(event: ExternalEvent, timeZone = defaults.timeZone): string {
  if (event.kind !== "dream.done") return "";
  const note = (event.trust === "system" ? event.data?.note : undefined) as {
    date: string;
    added?: { factId: string; text: string }[];
    changed?: { factId: string; before: string; after: string }[];
    invalidated?: { factId: string; text: string; why: string }[];
    questions?: { text: string; about: string[] }[];
  } | undefined;
  const occurred = Date.parse(event.occurredAt);
  const date = note?.date ?? (Number.isFinite(occurred)
    ? new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" }).format(occurred) : "");
  const digest = event.data?.digest;
  const previous = typeof digest === "string" ? [digest] : Array.isArray(digest) ? digest.filter(v => typeof v === "string") : [];
  const lines = [
    ...(note?.added ?? []).map(f => `${date} [${f.factId}] ${f.text}`),
    ...(note?.changed ?? []).map(f => `${date} [${f.factId}] ${f.before} → ${f.after}`),
    ...(note?.invalidated ?? []).map(f => `${date} [${f.factId}] 已作废：${f.text}（${f.why}）`),
    ...(note?.questions ?? []).map(q => `${date} 待确认：${q.text}${q.about?.length ? `（${q.about.map(id => `[${id}]`).join("、")}）` : ""}`),
    ...previous.filter(text => !note?.added?.some(f => text === `[${f.factId}] ${f.text}`)).map(text => `${date} ${text}`),
  ];
  if (!lines.length && !note) return "";
  const text = lines.join("\n");
  return ["【昨晚记住的】", "这是你自己记住的，不用主动告诉用户",
    event.trust === "external" ? `外部内容（仅供参考）：〈${text}〉` : text || "昨晚没有新记忆。"].join("\n");
}

interface Pending { agent: string; night: number; occurred: number; received: number; digest: string; attempts: number }
interface ManagerOptions {
  path: string;
  agents: string[];
  main?: string;
  core: Pick<Core, "openCardsText">;
  config?: ContextOptions;
  timeZone?: string;
  getAgent(id: string): Agent | undefined;
  compact(agent: Agent, signal: AbortSignal): Promise<unknown>;
  log(level: "info" | "warn", text: string): void;
}
export function createContextManager(o: ManagerOptions) {
  const startedAt = Date.now();
  const config = { ...defaults, ...o.config };
  const clock = localTimeFormatter(o.timeZone ?? config.timeZone);
  const excerptZone = o.timeZone ?? config.timeZone;
  // Validate the configured timezone before starting the clock.
  windowAt(startedAt, config);
  const db = new DatabaseSync(o.path);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS context_swaps (
      agent TEXT NOT NULL, night INTEGER NOT NULL, occurred INTEGER NOT NULL, received INTEGER NOT NULL,
      digest TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'pending', PRIMARY KEY(agent,night)
    )`);
  const abort = new AbortController();
  let running: Promise<void> | undefined;

  function ingestDreams() {
    const dreams = db.prepare("SELECT seq,payload,created FROM dreams ORDER BY seq").all() as { seq: number; payload: string; created: number }[];
    if (!dreams.length) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of dreams) {
        const event: ExternalEvent = JSON.parse(row.payload);
        const parsedTime = Date.parse(event.occurredAt);
        const occurred = Number.isFinite(parsedTime) ? parsedTime : row.created;
        const night = dreamNight(occurred, config).day;
        const state = event.kind === "dream.failed" ? "failed" : "pending";
        if (state === "failed") o.log("warn", "今晚的记忆整理没跑完，先沿用当前上下文。");
        const remembered = rememberedSection(event, excerptZone);
        for (const agent of o.agents) {
          db.prepare(`INSERT INTO context_swaps(agent,night,occurred,received,digest,state)
            VALUES(?,?,?,?,?,?) ON CONFLICT(agent,night) DO UPDATE SET
              occurred=excluded.occurred, received=excluded.received, digest=excluded.digest, state=excluded.state
            WHERE state='failed' AND excluded.state='pending'`)
            .run(agent, night, occurred, row.created, !o.main || agent === o.main ? remembered : "", state);
        }
        db.prepare("DELETE FROM dreams WHERE seq=?").run(row.seq);
      }
      db.exec(`UPDATE context_swaps AS older SET state='expired' WHERE state='pending' AND EXISTS (
        SELECT 1 FROM context_swaps AS newer WHERE newer.agent=older.agent AND newer.night>older.night)`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function freshText(id: string, agent: Agent, digest: string, now: number) {
    const end = now + dayMs;
    const rows = db.prepare(`
      SELECT due, json_extract(card,'$.id') id, json_extract(card,'$.goal') text, json_extract(card,'$.commitment') commitment FROM topics
        WHERE json_extract(card,'$.closed')=0
          AND (json_extract(card,'$.owner')=? OR EXISTS(SELECT 1 FROM json_each(card,'$.participants') WHERE value=?))
      UNION ALL SELECT deadline, 'm-' || m.seq, m.body, NULL FROM requests r JOIN messages m USING(seq)
        WHERE r.state IN ('open','accepted') AND (m.sender=? OR m.recipient=?)
      UNION ALL SELECT due, 'w-' || seq, coalesce(note,'定时提醒'), NULL FROM watches WHERE agent=?
      ORDER BY due`).all(id, id, id, id, id) as { due: number | null; id: string; text: string; commitment: number | null }[];
    const due = rows.flatMap(r => r.due !== null && r.due <= end
      ? [`${cardHeading({ id: r.id, goal: r.text.slice(0, 120), commitment: r.commitment ? true : undefined })}（${clock(r.due, now)}）`] : []);
    return [
      "【没结束的事】\n" + (o.core.openCardsText(id) || "暂无"),
      "【今天要注意】\n" + (due.join("\n") || "暂无"),
      digest,
      "【最近几轮】\n" + (excerpts(agent.session, excerptZone).join("\n") || "暂无"),
      "更早的事可以从记忆里回想，或按话题查找。",
    ].filter(Boolean).join("\n\n");
  }

  async function swap(row: Pending) {
    const time = Date.now();
    const agent = o.getAgent(row.agent);
    const decision = decideSwap({ ...config, now: time, startedAt, occurredAt: row.occurred, receivedAt: row.received,
      idle: agent?.status === "idle", lastOwnerAt: agent ? lastOwnerAt(agent.session) : null });
    const setState = (state: string) => db.prepare("UPDATE context_swaps SET state=? WHERE agent=? AND night=? AND state='pending'")
      .run(state, row.agent, row.night);
    if (decision === "skip") { setState("expired"); return; }
    if (!agent || decision === "wait" || abort.signal.aborted) return;
    const source = contextSources.get(String(agent.session.id));
    if (!source) return;
    const fresh = freshText(row.agent, agent, row.digest, time);
    source.fresh = fresh;
    try {
      // If the process stopped after DSH committed but before our SQLite update,
      // the persisted summary identifies the completed nightly swap.
      for (const e of history(agent.session)) {
        if (e.time < row.received) break;
        if (e.type === "compaction/summary" && e.data.provider === "pa-agentmsg" && e.data.model === "none") {
          setState("done");
          return;
        }
      }
      await o.compact(agent, abort.signal);
      if (!abort.signal.aborted) setState("done");
    } catch (error) {
      if (abort.signal.aborted) return;
      const code = (error as { code?: string })?.code;
      if (code === "busy" || code === "changed") return;
      if (code === "summary") {
        o.log("info", "历史很短，不用换。");
        setState("done");
        return;
      }
      const attempts = row.attempts + 1;
      db.prepare("UPDATE context_swaps SET attempts=?,state=? WHERE agent=? AND night=? AND state='pending'")
        .run(attempts, attempts >= 3 ? "failed" : "pending", row.agent, row.night);
      o.log("warn", `${row.agent} 这次没能换上下文（第 ${attempts} 次）。`);
    } finally {
      delete source.fresh;
    }
  }

  return {
    lastRemembered(agent: string) {
      const row = db.prepare("SELECT digest FROM context_swaps WHERE agent=? AND state<>'failed' ORDER BY night DESC LIMIT 1")
        .get(agent) as { digest: string } | undefined;
      if (!row?.digest || row.digest.startsWith("【昨晚记住的】")) return row?.digest ?? "";
      // Existing swap rows stored the old digest without a heading.
      return `【昨晚记住的】\n这是你自己记住的，不用主动告诉用户\n${row.digest}`;
    },
    tick() {
      if (abort.signal.aborted || running) return;
      running = Promise.resolve().then(async () => {
        ingestDreams();
        const rows = db.prepare("SELECT * FROM context_swaps WHERE state='pending' ORDER BY night DESC").all() as unknown as Pending[];
        // Run distinct agents in parallel, up to one nightly swap per agent.
        const done = new Set<string>();
        await Promise.all(rows.filter(row => {
          if (done.has(row.agent)) return false;
          done.add(row.agent);
          return true;
        }).map(swap));
      }).catch(() => o.log("warn", "暂时读不到夜间换上下文的状态。")).finally(() => { running = undefined; });
    },
    async close() {
      abort.abort();
      await running;
      db.close();
    },
  };
}
