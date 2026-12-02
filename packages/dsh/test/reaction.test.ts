import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { createCore, printWeeklyStats, type Surfacing } from "@pa-agentmsg/core";
import { main } from "../bin/pa-agentmsg.ts";
import { preStep, textOf } from "../src/host.ts";
import { installSurfacingCapture, mountDreamSurfacing, registerRecentSurfacings } from "../src/reaction.ts";

const at = Date.parse("2026-11-29T17:00:00+08:00");
const night = Date.parse("2026-11-30T01:00:00+08:00");
const surfacing: Surfacing = {
  id: "s-42", at, text: "确认工具箱清点", cause: "reminder", reason: "下午盘点", causeMessageId: "m-41",
  cardIds: [], refs: ["calendar:t7"], imKey: "m-42",
};

test("dream tools review and mark yesterday, while info can look up recent outcomes without write tools", async t => {
  const core = createCore({ agents: [{ id: "main", name: "主PA", main: true }], now: () => night, dbPath: ":memory:",
    transport: { status: () => "idle", wake() {}, sendUser() {} } });
  t.after(() => core.close());
  core.recordSurfacing(surfacing);
  core.recordSurfacingReply({ at: at + 1000, ref: "m-43", text: "工具箱清点过了。", replyTo: "m-42" });
  function tools() {
    const registrations = new Map<string, { tool: ToolDefinition & { readOnly?: true }; when?: (input: { agent: Agent }) => boolean }>();
    const ctx = { tools: { register(tool: ToolDefinition, options?: { when?: (input: { agent: Agent }) => boolean }) {
      registrations.set(tool.name, { tool, when: options?.when });
    } } } as unknown as Context;
    const execute = async (name: string, args = {}) => String(await registrations.get(name)!.tool.execute(args, {} as ToolRunContext));
    return { ctx, registrations, execute };
  }
  const dream = tools();
  mountDreamSurfacing(dream.ctx, core, "2026-11-30");
  assert.deepEqual([...dream.registrations.keys()], ["surfacing_yesterday", "surfacing_mark"]);
  assert.equal(dream.registrations.get("surfacing_yesterday")!.tool.readOnly, true);
  assert.match(await dream.execute("surfacing_yesterday"), /工具箱清点过了/);
  assert.match(await dream.execute("surfacing_mark", {
    id: surfacing.id, outcome: "useful", evidence: "用户已清点", ref: "m-43",
  }), /已记录/);

  const info = tools();
  const agent = (id: string) => ({ session: { id } } as unknown as Agent);
  registerRecentSurfacings(info.ctx, core, a => String(a.session.id));
  assert.deepEqual([...info.registrations.keys()], ["surfacing_recent"]);
  const recent = info.registrations.get("surfacing_recent")!;
  assert.equal(recent.tool.readOnly, true);
  assert.equal(recent.when!({ agent: agent("info") }), true);
  assert.equal(recent.when!({ agent: agent("main") }), false);
  const result = await info.execute("surfacing_recent", { query: "清点" });
  assert.match(result, /"outcome":"useful"/);
  assert.match(result, /"ref":"m-43"/);
  assert.doesNotMatch(result, /"replies":/);
  assert.equal(await info.execute("surfacing_recent", { query: "其他" }), "没有相关记录。");
});

test("the im_send middleware commits only successful tool calls from the main session", async () => {
  type Around = (exec: { name: string; agent: { session: { id: string } } }, next: () => Promise<{ isError: boolean }>) =>
    Promise<{ isError: boolean }>;
  let around: Around | undefined;
  const ctx = { on(event: string, handler: Around) {
    assert.equal(event, "tools/execute");
    around = handler;
  } } as unknown as Context;
  const records: string[] = [];
  const capture = installSurfacingCapture(ctx, { recordSurfacing: record => records.push(record.id) }, "pa-main");
  const run = (id: string, session: string, isError: boolean) => around!({ name: "im_send", agent: { session: { id: session } } }, async () => {
    await Promise.resolve();
    capture({ ...surfacing, id });
    return { isError };
  });
  await Promise.all([run("sent", "pa-main", false), run("refused", "pa-main", true), run("other", "pa-info", false)]);
  assert.deepEqual(records, ["sent"]);
});

test("pa-agentmsg stats reads the same locally bounded report as the main context", async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pa-stats-cli-"));
  t.mock.method(Date, "now", () => night);
  const messages: string[] = [];
  t.mock.method(console, "log", (value: string) => messages.push(value));
  const core = createCore({ agents: [{ id: "main", name: "主PA", main: true }], dbPath: join(dir.path, "agentmsg.db"),
    transport: { status: () => "idle", wake() {}, sendUser() {} } });
  try {
    core.recordSurfacing(surfacing);
    core.markSurfacing("2026-11-30", surfacing.id, "neutral", "没有回应", surfacing.id);
    core.publishWeeklyStats("2026-11-30");
    assert.equal(await main(["stats", "--data-dir", dir.path]), 0);
    const report = printWeeklyStats(core.weeklyStats());
    assert.deepEqual(messages, [report.replace("【上周】", "【最近 7 个完整本地日】")]);
    assert.ok(core.take("main", { turn: 1, step: 1, token: true })?.text.includes(report));
  } finally {
    await core.close();
  }
});

test("pa-agentmsg stats uses the configured database timezone for its rolling window", async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pa-stats-zone-"));
  const now = Date.parse("2026-11-30T02:00:00Z");
  t.mock.method(Date, "now", () => now);
  const messages: string[] = [];
  t.mock.method(console, "log", (value: string) => messages.push(value));
  const core = createCore({ agents: [{ id: "main", name: "主PA", main: true }], timeZone: "America/Los_Angeles",
    dbPath: join(dir.path, "agentmsg.db"), transport: { status: () => "idle", wake() {}, sendUser() {} } });
  t.after(() => core.close());
  assert.equal(await main(["stats", "--data-dir", dir.path]), 0);
  assert.match(messages[0], /【最近 7 个完整本地日】\n2026-11-22 至 2026-11-28/);
});

test("the DSH weekly context carries an acknowledgement id and is offered again if admission was lost", async t => {
  const core = createCore({ agents: [{ id: "main", name: "主PA", main: true }], now: () => night, dbPath: ":memory:",
    imGateway: () => true, transport: { status: () => "idle", wake() {}, sendUser() {} } });
  t.after(() => core.close());
  core.publishWeeklyStats("2026-11-30");
  const step = preStep({ core, identify: () => "main", acknowledgeWeekly: true, cancelled: () => false,
    settled: () => undefined, empty() {}, warn() { assert.fail("context should be available"); } });
  const comeBack = async (turn: number) => {
    const messages = [createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "回来看看" }] })];
    const result = await step({ agent: {} as Agent, turn, step: 1, messages, signal: new AbortController().signal },
      async () => ({ kind: "enter", messages }));
    assert.equal(result.kind, "enter");
    return result.messages[1];
  };
  const first = await comeBack(1);
  assert.match(textOf(first.content), /【上周】/);
  const admitted = await comeBack(2);
  assert.ok(admitted.source.kind === "pa-agentmsg" && admitted.source.weeklyReports);
  assert.deepEqual(admitted.source.weeklyReports, ["2026-11-29"]);
  core.acknowledgeWeeklyStats(admitted.source.weeklyReports);
  assert.equal(await comeBack(3), undefined);
});
