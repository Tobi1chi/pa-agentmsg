#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { printWeeklyStats, readWeeklyStats, type ExternalEvent } from "@pa-agentmsg/core";
import { defaultDataDir, writeSpool } from "../src/spool.ts";

export function dreamOutcome(line: string, code: number): { succeeded: boolean; digest?: string | string[] } {
  let json: unknown;
  try { json = JSON.parse(line); } catch { return { succeeded: code === 0 }; }
  const result = json as { status?: string; digest?: unknown } | null;
  const raw = result?.digest;
  const digest = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.filter(v => typeof v === "string")
    : raw && typeof raw === "object" && "items" in raw && Array.isArray(raw.items)
      ? raw.items.flatMap(item => typeof item?.text === "string" ? [item.text] : []) : undefined;
  return { succeeded: ["ok", "done", "completed", "empty"].includes(result?.status ?? ""), ...(digest ? { digest } : {}) };
}

export async function runDream(dataDir: string, command: string, args: string[]): Promise<number> {
  const started = new Date().toISOString();
  const child = spawn(command, args, { stdio: ["inherit", "pipe", "inherit"] });
  const exit = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)));
  });
  child.stdout.pipe(process.stdout, { end: false });
  const lines = createInterface({ input: child.stdout });
  let last = "";
  lines.on("line", line => { if (line.trim()) last = line; });
  let code = 1;
  let outcome: ReturnType<typeof dreamOutcome>;
  try {
    code = await exit;
    outcome = dreamOutcome(last, code);
  } catch {
    outcome = { succeeded: false };
  } finally {
    lines.close();
  }
  writeSpool(dataDir, {
    id: `pa-agentmsg:dream:${started}`, occurredAt: started, source: "pa-mem", asked: false, trust: "system",
    kind: outcome.succeeded ? "dream.done" : "dream.failed",
    summary: outcome.succeeded ? "夜里的记忆整理好了。" : "夜里的记忆整理没跑完。",
    refs: [], data: outcome.digest ? { digest: outcome.digest } : {},
  });
  return code;
}

function status(dataDir: string) {
  const path = join(dataDir, "agentmsg.db");
  if (!existsSync(path)) { console.log("收件箱还没创建。"); return; }
  using db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000");
  const count = (sql: string) => db.prepare(sql).get()?.n;
  console.log(`未结束话题 ${count("SELECT count(*) n FROM topics WHERE json_extract(card,'$.closed')=0")}`);
  console.log(`等答复的请求 ${count("SELECT count(*) n FROM requests WHERE state IN ('open','accepted')")}`);
  console.log(`给用户的待发消息 ${count("SELECT count(*) n FROM deliveries WHERE delivered IS NULL")}`);
  console.log(`主 PA 待处理的用户消息 ${count("SELECT count(*) n FROM owner_inbox WHERE state NOT IN ('done','cancelled')")}`);
  console.log(`多次处理失败 ${count("SELECT count(*) n FROM inbox WHERE state='dead'")}`);
  for (const row of db.prepare("SELECT agent,count(*) n FROM inbox WHERE state IN ('pending','taken','parked') GROUP BY agent").all()) {
    console.log(`${row.agent} 待处理 ${row.n}`);
  }
}

export async function main(argv: string[]): Promise<number> {
  const [op, ...rest] = argv;
  let dataDir = defaultDataDir();
  let kind = "";
  let input = "";
  let i = 0;
  for (; i < rest.length && rest[i] !== "--"; i++) {
    const arg = rest[i];
    if (arg === "--data-dir" && rest[i + 1]) dataDir = rest[++i];
    else if (arg === "--kind" && rest[i + 1]) kind = rest[++i];
    else if (op === "publish" && !input) input = arg;
    else throw new Error(`不认识参数 ${arg}。`);
  }
  if (op === "status" && i === rest.length) { status(dataDir); return 0; }
  if (op === "stats" && i === rest.length) {
    const path = join(dataDir, "agentmsg.db");
    console.log(existsSync(path) ? printWeeklyStats(readWeeklyStats(path), "【最近 7 个完整本地日】") : "收件箱还没创建。");
    return 0;
  }
  if (op === "publish" && input && i === rest.length) {
    writeSpool(dataDir, JSON.parse(readFileSync(input === "-" ? 0 : input, "utf8")) as ExternalEvent);
    return 0;
  }
  if (op === "run" && kind === "dream" && rest[i + 1]) return runDream(dataDir, rest[i + 1], rest.slice(i + 2));
  throw new Error("用法：pa-agentmsg status 或 stats [--data-dir DIR] | publish FILE | run --kind dream [--data-dir DIR] -- CMD [ARGS...]");
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; }
}
