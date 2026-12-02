import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { openStore } from "./store.ts";
import type { Card, Surfacing, SurfacingOutcome, SurfacingReply, WeeklyStats } from "./types.ts";

type Store = Pick<ReturnType<typeof openStore>, "all" | "get" | "run">;
type ResultRow = {
  payload: string; outcome: SurfacingOutcome | null; evidence: string | null; evidence_ref: string | null;
};

const dayMs = 86_400_000;
const dateOf = (at: number) => new Date(at).toISOString().slice(0, 10);
const dateValue = (day: string) => Date.parse(`${day}T00:00:00Z`);
function validDay(day: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(dateValue(day)) && dateOf(dateValue(day)) === day;
}
const shift = (day: string, count: number) => dateOf(dateValue(day) + count * dayMs);
const localDay = (timeZone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short" });
const outcomes = ["useful", "neutral", "annoyed", "redundant", "pending"] as const;

function computeWeek(sql: Pick<Store, "all"> | undefined, now: number, timeZone: string, before: string): WeeklyStats {
  const days = Array.from({ length: 7 }, (_, i) => shift(before, i - 7));
  const from = days[0], through = days[6];
  const counts = Object.fromEntries(outcomes.map(outcome => [outcome, 0])) as WeeklyStats["outcomes"];
  const byDay = Object.fromEntries(days.map(day => [day, 0]));
  for (const row of sql?.all<{ day: string; outcome: keyof typeof counts; n: number }>(
    `SELECT day,coalesce(outcome,'pending') AS outcome,count(*) AS n FROM surfacings
      WHERE day BETWEEN ? AND ? GROUP BY day,outcome`, from, through) ?? []) {
    counts[row.outcome] += row.n;
    byDay[row.day] += row.n;
  }
  const commitment = sql?.all<{ missed: number; completed: number }>(
    `SELECT count(CASE WHEN missed_day BETWEEN ? AND ? THEN 1 END) AS missed,
      count(CASE WHEN completed_day BETWEEN ? AND ? THEN 1 END) AS completed FROM commitment_reactions`,
    from, through, from, through)[0];
  const day = localDay(timeZone);
  // The snapshot can run before the deadline timer, including in an offline CLI.
  const overdue = sql?.all<{ deadline: string }>(`SELECT json_extract(card,'$.deadline') AS deadline FROM topics t
    LEFT JOIN commitment_reactions c ON c.topic='T-'||t.seq
    WHERE c.missed_day IS NULL AND json_extract(card,'$.commitment')=1 AND json_extract(card,'$.closed')=0
      AND json_extract(card,'$.deadline')<=?`, new Date(now).toISOString()) ?? [];
  const stillOpen = overdue.filter(({ deadline }) => {
    const date = day.format(Date.parse(deadline));
    return date >= from && date <= through;
  }).length;
  const interruptions = days.map(date => byDay[date]);
  return { from, through, outcomes: counts, interruptions: {
    days: interruptions, max: Math.max(...interruptions), average: interruptions.reduce((a, b) => a + b, 0) / days.length,
  }, missed: (commitment?.missed ?? 0) + stillOpen, completed: commitment?.completed ?? 0 };
}

export function printWeeklyStats(stats: WeeklyStats, heading = "【上周】"): string {
  const { from, through, outcomes: o, interruptions: i, missed, completed } = stats;
  return [
    heading,
    `${from} 至 ${through}：有用 ${o.useful}，中性 ${o.neutral}，嫌烦 ${o.annoyed}，已知 ${o.redundant}，待复查 ${o.pending}。`,
    `每日主动出现 ${i.days.join("、")} 次，最多 ${i.max} 次，平均 ${i.average.toFixed(1)} 次。承诺逾期 ${missed} 件，完成 ${completed} 件。`,
  ].join("\n");
}

export function readWeeklyStats(path: string, timeZone?: string, now = Date.now()): WeeklyStats {
  using db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000");
  const hasTable = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const stored = hasTable("reaction_settings")
    ? db.prepare("SELECT value FROM reaction_settings WHERE name='timezone'").get()?.value as string | undefined : undefined;
  const zone = timeZone ?? stored ?? process.env.TZ ?? "Asia/Shanghai";
  const sql = hasTable("surfacings") && hasTable("commitment_reactions")
    ? { all: <T>(text: string, ...args: SQLInputValue[]) => db.prepare(text).all(...args) as T[] } : undefined;
  return computeWeek(sql, now, zone, localDay(zone).format(now));
}

function decode(row: ResultRow): Surfacing {
  const surfacing: Surfacing = JSON.parse(row.payload);
  if (row.outcome) surfacing.outcome = row.outcome;
  if (row.evidence !== null && row.evidence_ref !== null) surfacing.evidence = { note: row.evidence, ref: row.evidence_ref };
  return surfacing;
}

export function createReactionStore(sql: Store, timeZone: string, now: () => number) {
  const day = localDay(timeZone);
  sql.run(`INSERT INTO reaction_settings(name,value) VALUES('timezone',?)
    ON CONFLICT(name) DO UPDATE SET value=excluded.value WHERE value<>excluded.value`, timeZone);
  const week = (before: string) => computeWeek(sql, now(), timeZone, before);
  const byKey = (key: string) => sql.get<{ id: string }>(`SELECT surfacing AS id FROM surfacing_keys WHERE im_key=?
    UNION ALL SELECT id FROM surfacings WHERE im_key=? LIMIT 1`, key, key);
  return {
    record(s: Surfacing) {
      const existing = s.imKey ? byKey(s.imKey) : undefined;
      if (existing) {
        if (s.callId) sql.run("INSERT OR IGNORE INTO surfacing_calls VALUES(?,?)", s.callId, existing.id);
        return;
      }
      const previous = sql.get<{ payload: string }>("SELECT payload FROM surfacings WHERE id=?", s.id);
      if (previous) {
        if (!s.imKey) return;
        const stored = JSON.parse(previous.payload) as Surfacing;
        stored.text += "\n" + s.text;
        stored.cardIds = [...new Set([...stored.cardIds, ...s.cardIds])];
        stored.refs = [...new Set([...stored.refs, ...s.refs])];
        sql.run("UPDATE surfacings SET payload=? WHERE id=?", JSON.stringify(stored), s.id);
      } else {
        sql.run("INSERT INTO surfacings(id,at,day,im_key,payload) VALUES(?,?,?,?,?)",
          s.id, s.at, day.format(s.at), s.imKey ?? null, JSON.stringify(s));
      }
      if (s.callId) sql.run("INSERT OR IGNORE INTO surfacing_calls VALUES(?,?)", s.callId, s.id);
      if (s.imKey) sql.run("INSERT INTO surfacing_keys(im_key,surfacing) VALUES(?,?)", s.imKey, s.id);
    },
    recordReply(reply: SurfacingReply) {
      if (!reply.text.trim()) return;
      const focus = reply.replyTo !== undefined ? byKey(reply.replyTo)
        : sql.get<{ id: string }>("SELECT id FROM surfacings WHERE at BETWEEN ? AND ? ORDER BY at DESC,rowid DESC LIMIT 1",
          reply.at - 2 * dayMs, reply.at);
      if (focus) sql.run("INSERT OR IGNORE INTO surfacing_replies(ref,surfacing,at,text,reply_to) VALUES(?,?,?,?,?)",
        reply.ref, focus.id, reply.at, reply.text, reply.replyTo ?? null);
    },
    recent({ days = 14, query = "" } = {}) {
      const today = day.format(now());
      const from = shift(today, 1 - Math.max(1, Math.min(90, Math.trunc(days) || 14)));
      return sql.all<ResultRow>(`SELECT payload,outcome,evidence,evidence_ref FROM surfacings
        WHERE day BETWEEN ? AND ? AND instr(lower(payload),lower(?))>0 ORDER BY at DESC,rowid DESC`,
      from, today, query.trim()).map(decode);
    },
    yesterday(date: string) {
      if (!validDay(date)) return [];
      return sql.all<ResultRow>(`SELECT payload,outcome,evidence,evidence_ref FROM surfacings
        WHERE day=? ORDER BY at,rowid`, shift(date, -1)).map(row => {
        const surfacing = decode(row);
        const replies = sql.all<{ at: number; text: string; ref: string; reply_to: string | null }>(
          `SELECT at,text,ref,reply_to FROM surfacing_replies WHERE surfacing=?
            ORDER BY (reply_to IS NOT NULL) DESC,at DESC,rowid DESC LIMIT 12`, surfacing.id)
          .reverse().sort((a, b) => a.at - b.at).map(({ at, text, ref, reply_to }) => ({
          at, text: [...text].slice(0, 300).join(""), ref, ...(reply_to ? { replyTo: reply_to } : {}),
        }));
        return { ...surfacing, replies };
      });
    },
    mark(date: string, id: string, outcome: SurfacingOutcome, evidence: string, ref: string) {
      if (!validDay(date) || !outcomes.slice(0, -1).includes(outcome) || !evidence.trim() || !ref.trim()) return false;
      return !!sql.run(`UPDATE surfacings SET outcome=?,evidence=?,evidence_ref=? WHERE id=? AND day=?`,
        outcome, [...evidence.trim()].slice(0, 300).join(""), ref.trim(), id, shift(date, -1)).changes;
    },
    deadline(card: Card) {
      if (!card.commitment || card.closed || !card.deadline) return;
      const due = Date.parse(card.deadline);
      if (due > now()) return;
      sql.run(`INSERT INTO commitment_reactions(topic,missed_day) VALUES(?,?)
        ON CONFLICT(topic) DO UPDATE SET missed_day=excluded.missed_day WHERE missed_day IS NULL`, card.id, day.format(due));
    },
    close(card: Card) {
      if (!card.commitment || !["已完成", "done"].includes(card.status.trim())) return;
      sql.run(`INSERT INTO commitment_reactions(topic,completed_day) VALUES(?,?)
        ON CONFLICT(topic) DO UPDATE SET completed_day=excluded.completed_day WHERE completed_day IS NULL`, card.id, day.format(now()));
    },
    pruneReplies(before: number) {
      sql.run("DELETE FROM surfacing_replies WHERE at<?", before);
    },
    weeklyStats: () => week(day.format(now())),
    publishWeekly(date: string) {
      if (!validDay(date)) return;
      const monday = shift(date, -((new Date(dateValue(date)).getUTCDay() + 6) % 7));
      if (sql.get("SELECT 1 FROM weekly_reaction_reports WHERE through=?", shift(monday, -1))) return;
      const stats = week(monday);
      sql.run("INSERT OR IGNORE INTO weekly_reaction_reports(through,body) VALUES(?,?)", stats.through, printWeeklyStats(stats));
    },
    takeWeekly(acknowledge: boolean) {
      return sql.all<{ through: string; body: string }>(acknowledge
        ? "SELECT through,body FROM weekly_reaction_reports WHERE presented=0"
        : "UPDATE weekly_reaction_reports SET presented=1 WHERE presented=0 RETURNING through,body")
        .sort((a, b) => a.through.localeCompare(b.through));
    },
    acknowledgeWeekly(ids: readonly string[]) {
      for (const day of new Set(ids)) sql.run("UPDATE weekly_reaction_reports SET presented=1 WHERE through=?", day);
    },
  };
}
