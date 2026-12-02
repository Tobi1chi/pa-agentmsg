import type { Card, Message } from "./types.ts";

export class AgentmsgError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AgentmsgError";
    this.code = code;
  }
}

export function refuse(code: string, text: string): never {
  throw new AgentmsgError(code, text);
}

export function parseDeadline(text: string, now: number): number | null {
  const relative = /^\+(\d+)([mhd])$/.exec(text);
  const at = relative
    ? now + Number(relative[1]) * ({ m: 60_000, h: 3_600_000, d: 86_400_000 }[relative[2]]!)
    : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/i.test(text) ? Date.parse(text.replace(" ", "T")) : NaN; // 没写时区按本机时区
  return Number.isFinite(at) && Math.abs(at) <= 8.64e15 ? at : null;
}

export const deadline = (text: string, now: number) => parseDeadline(text, now)
  ?? refuse("bad_deadline", "时间请写成 +30m、+2h、+1d，或 2026-01-31T20:00。");

export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function glob(pattern: string, fields: string[]): boolean {
  const re = new RegExp("^" + escapeRegex(pattern).replace(/\\\*/g, ".*").replace(/\\\?/g, ".") + "$", "su");
  return fields.some(field => re.test(field));
}

const normalized = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, "");
function bigrams(text: string) {
  const chars = Array.from(text);
  return new Set(chars.slice(1).map((c, i) => chars[i] + c));
}
export function similarGoals(a: string, b: string): boolean {
  const x = normalized(a), y = normalized(b);
  if (x === y) return true;
  const left = bigrams(x), right = bigrams(y);
  const common = [...left].filter(v => right.has(v)).length;
  return common / (left.size + right.size - common) >= 0.6;
}

export function localTimeFormatter(timeZone = "Asia/Shanghai") {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  function parts(at: number) {
    const p = Object.fromEntries(formatter.formatToParts(at).map(({ type, value }) => [type, value]));
    return { day: Date.parse(`${p.year}-${p.month}-${p.day}T00:00:00Z`),
      date: `${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  }
  return (at: number, now: number) => {
    const when = parts(at);
    const days = (when.day - parts(now).day) / 86_400_000;
    return days === 0 ? when.time : days === 1 ? `明天 ${when.time}` : `${when.date} ${when.time}`;
  };
}

const fields = [
  ["goal", "目标"], ["status", "状态"], ["owner", "负责人"], ["known", "已知"],
  ["next", "下一步"], ["waiting", "在等"], ["deadline", "截止"], ["closed", "结束"],
] as const;
export const cardHeading = (card: Pick<Card, "id" | "commitment" | "goal">) =>
  `${card.id} ${card.commitment ? "【用户的承诺】" : ""}${card.goal}`;

export function cardText(card: Card, previous: Card | undefined, name: (id: string) => string, clock: (at: number) => string): string {
  const values = fields.filter(([k]) => !previous || previous[k] !== card[k]).map(([k, label]) => {
    const value = k === "owner" ? name(card.owner) : k === "closed" ? (card.closed ? "是" : "否")
      : k === "deadline" && card.deadline ? clock(Date.parse(card.deadline)) : card[k];
    return `${label} ${value || "—"}`;
  });
  return `现状卡 v${previous ? `${previous.version}→v` : ""}${card.version}：${values.join("；") || "内容未变"}`;
}

export function messageText(m: Message, agent: string, name: (id: string) => string,
  clock: (at: number) => string, now: number): string {
  const due = m.deadline === null ? "" : `，${clock(m.deadline)} 前`;
  const stamp = now - m.createdAt > 600_000 ? `${clock(m.createdAt)} ` : "";
  const status = m.status && m.status !== "done" ? ` ${m.status}` : "";
  const extra = Object.entries(m.fields ?? {}).map(([key, value]) => `（${key}：${value}）`).join("");
  return `${stamp}${m.id} ${name(m.from)}→${m.to === agent ? "你" : m.to ? name(m.to) : "大家"} [${m.eventKind ?? m.type.replace(/^custom:/, "")}${status}${due}] ${m.body}${extra}${m.type !== "raise" && m.refs.length ? ` (refs: ${m.refs.join(", ")})` : ""}`;
}
