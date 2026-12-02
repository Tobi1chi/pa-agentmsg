import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent, PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { createUserMessage, type ImageBlock, type TextBlock } from "@deepseek-ai/dsh-llm";
import { AgentmsgError, createCore, messageFormat, type Core, type ExternalEvent, type UserMessage } from "@pa-agentmsg/core";
import { dreamOutcome, runDream } from "../bin/pa-agentmsg.ts";
import { contextSources } from "../src/compaction.ts";
import { createContextManager, decideSwap, excerpts, type SwapState } from "../src/context.ts";
import { answeredByImSend, delegatedTool, isOurs, isToken, ownerId, ownerMessage, preStep, steerOwner, steerWithAttachments, stripWakeTokens, textOf, turnSettlements, unansweredToolStep, wake, type PaImGateway } from "../src/host.ts";
import { apply, Config, imSender, promptFor } from "../src/plugin.ts";
import { watchSpool, writeSpool } from "../src/spool.ts";
import { registerInfoMessenger, registerTools } from "../src/tools.ts";

const local = (s: string) => Date.parse(s + "+08:00");
const at = local("2026-11-29T06:00:00");
const swap: SwapState = { now: at, startedAt: at - 86400_000, occurredAt: at - 60_000, receivedAt: at - 60_000,
  lastOwnerAt: at - 30 * 60_000, idle: true };
const event: ExternalEvent = {
  id: "e-1", source: "pa-mail", kind: "mail.new", occurredAt: new Date(at).toISOString(),
  asked: false, summary: "来信了", refs: [], trust: "system",
};

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pa-agentmsg-dsh-"));
  function clean(dir: string) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) clean(path);
      else unlinkSync(path);
    }
    rmdirSync(dir);
  }
  t.after(() => clean(dir));
  return dir;
}
async function until<T>(read: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const expire = Date.now() + timeoutMs;
  while (Date.now() < expire) {
    const result = read();
    if (result !== undefined) return result;
    await delay(10);
  }
  throw Error("等待测试文件超时");
}

test("swap waits for idleness and 30 minutes after the owner last spoke", () => {
  assert.equal(decideSwap(swap), "swap");
  assert.equal(decideSwap({ ...swap, idle: false }), "wait");
  assert.equal(decideSwap({ ...swap, lastOwnerAt: swap.lastOwnerAt! + 1 }), "wait");
  assert.equal(decideSwap({ ...swap, lastOwnerAt: null }), "swap");
  assert.equal(decideSwap({ ...swap, state: "done" }), "skip");
  assert.equal(decideSwap({ ...swap, state: "failed" }), "skip");
});

test("default timezone, window boundaries and catch-up after late boot", () => {
  assert.equal(decideSwap({ ...swap, now: local("2026-11-29T09:00:00") }), "skip");
  const late = local("2026-11-29T11:00:00");
  assert.equal(decideSwap({ ...swap, startedAt: late - 1000, receivedAt: late, now: late }), "swap");
  assert.equal(decideSwap({ ...swap, startedAt: late - 1000, receivedAt: late, now: late + 3_600_000 }), "skip");
  assert.equal(decideSwap({ ...swap, startedAt: late - 1000, receivedAt: late, now: late, lastOwnerAt: late - 120_000 }), "wait");
  assert.equal(decideSwap({ ...swap, timeZone: "UTC", now: local("2026-11-29T17:00:00") }), "skip");
});

test("a custom window spanning midnight stays on the same logical night", () => {
  const state = { ...swap, windowStart: "23:00", windowEnd: "02:00",
    occurredAt: local("2026-11-28T23:43:00"), now: local("2026-11-29T01:01:00"), lastOwnerAt: null };
  assert.equal(decideSwap(state), "swap");
  assert.equal(decideSwap({ ...state, now: local("2026-11-29T02:00:00") }), "skip");
});

test("pre-step keeps owner words in place, strips tokens and appends inbox context", async () => {
  const agent = { steer(message: ReturnType<typeof createUserMessage>) { queued.push(message); } } as unknown as Agent;
  const queued: ReturnType<typeof createUserMessage>[] = [];
  wake(agent, "steer");
  const u = ownerMessage("  别修改我的话  ", { id: "msg-1", channel: "chat", conversation: "owner" });
  const cancelled = ownerMessage("这句取消了", { id: "cancelled", channel: "chat", conversation: "owner" });
  assert.equal(isToken(queued[0]), true);
  assert.equal(isOurs(u), true);
  assert.equal(ownerId(u.source), "msg-1");
  assert.equal(u.source.kind, "user");
  const calls: unknown[] = [];
  const callback = preStep({
    identify: value => value === agent ? "a" : undefined,
    settled: () => Promise.resolve(),
    cancelled: (_agent, id) => id === "cancelled",
    core: {
      take(agent, payload) {
        calls.push(agent, payload);
        return { text: "补充信息", messageIds: ["m-4"], topics: [], hops: 0, redelivered: false };
      },
      userDiscarded() { assert.fail("owner wasn't discarded"); },
    },
    warn() { assert.fail("pre-step shouldn't warn"); },
    empty() { assert.fail("owner words remain"); },
  });
  const messages = [queued[0], cancelled, u];
  const payload = { agent, messages, turn: 4, step: 2, signal: new AbortController().signal };
  const decision = await callback(payload, async () => ({ kind: "enter", messages, startsRequestSeries: true }));
  assert.deepEqual(calls, ["a", { turn: 4, step: 2, token: true, userIds: ["cancelled", "msg-1"], hasUser: true }]);
  assert.equal(decision.kind, "enter");
  if (decision.kind === "enter") {
    assert.equal(decision.startsRequestSeries, true);
    assert.deepEqual(decision.messages.map(m => textOf(m.content)), ["  别修改我的话  ", "补充信息"]);
    assert.deepEqual(decision.messages[1].source, { kind: "pa-agentmsg", batch: true, messageIds: ["m-4"] });
  }
});

test("pre-step handles stale tokens, rejected owner input and core failures", async () => {
  const agent = {} as Agent;
  const queued = createUserMessage({ source: { kind: "pa-agentmsg", token: true }, content: [{ type: "text", text: "(收件箱)" }] });
  let fail = false, stale = 0, warnings = 0;
  const discarded: unknown[] = [];
  const callback = preStep({
    identify: () => "a", settled: () => undefined, cancelled: () => false,
    core: {
      take() { if (fail) throw Error("暂时读不到"); return null; },
      userDiscarded(...args) { discarded.push(args); },
    },
    warn() { warnings++; }, empty() { stale++; },
  });
  const payload = { agent, messages: [queued], turn: 1, step: 1, signal: new AbortController().signal };
  const enter = async (): Promise<PreStepDecision> => ({ kind: "enter", messages: [queued] });
  assert.deepEqual(await callback(payload, enter), { kind: "enter", messages: [] });
  assert.equal(stale, 1);
  fail = true;
  assert.deepEqual(await callback(payload, enter), { kind: "enter", messages: [] });
  assert.equal(warnings, 1);
  const u = ownerMessage("原话", { id: "x", channel: "c", conversation: "d" });
  assert.deepEqual(await callback({ ...payload, messages: [u] }, async () => ({ kind: "reject" })), { kind: "reject" });
  assert.deepEqual(discarded, [["a", "x", "lost"]]);
});

test("spool scans on startup, handles new files, and quarantines bad JSON and rejected events", async t => {
  const root = scratch(t);
  const dir = join(root, "spool");
  mkdirSync(dir);
  writeSpool(root, event);
  writeFileSync(join(dir, "bad-json.json"), "{");
  writeFileSync(join(dir, "ignored.tmp"), JSON.stringify(event));
  writeFileSync(join(dir, "bad-event.json"), JSON.stringify({ ...event, id: "bad" }));
  const received: string[] = [];
  const stop = watchSpool(root, async e => {
    if (e.id === "bad") return { accepted: false, duplicate: false };
    received.push(e.id);
    return { accepted: e.id === "e-1", duplicate: e.id === "duplicate" };
  }, text => { if (text !== "待收目录监听中断，改为定期检查。") assert.fail(text); });
  try {
    await until(() => readdirSync(dir).length === 2 ? true : undefined);
    assert.deepEqual(received, ["e-1"]);
    assert.deepEqual(readdirSync(join(dir, "bad")).sort(), ["bad-event.json", "bad-json.json"]);
    writeSpool(root, { ...event, id: "duplicate" });
    await until(() => received.length === 2 && readdirSync(dir).length === 2 ? true : undefined, 6000);
    assert.deepEqual(received, ["e-1", "duplicate"]);
  } finally {
    stop();
  }
});

test("dream runner respects pa-mem's empty status, digest format and the child's exit code", async t => {
  assert.deepEqual(dreamOutcome("plain log", 0), { succeeded: true });
  assert.deepEqual(dreamOutcome('{"status":"failed"}', 0), { succeeded: false });
  assert.deepEqual(dreamOutcome('{"status":"empty"}', 0), { succeeded: true });
  assert.deepEqual(dreamOutcome('{"status":"done","digest":{"items":[{"text":"会议改到四点"}]}}', 0),
    { succeeded: true, digest: ["会议改到四点"] });
  const dir = scratch(t);
  const rc = await runDream(dir, process.execPath, ["-e", 'console.log(JSON.stringify({status:"done",digest:"早上看日程"})); process.exitCode = 7']);
  assert.equal(rc, 7);
  const spool = join(dir, "spool");
  const [file] = readdirSync(spool);
  const e = JSON.parse(readFileSync(join(spool, file), "utf8"));
  assert.equal(e.kind, "dream.done");
  assert.equal(e.source, "pa-mem");
  assert.deepEqual(e.data, { digest: "早上看日程" });
  assert.match(e.id, /^pa-agentmsg:dream:/);
});

test("dreams up to six hours early wait for the coming window, even during startup catch-up", () => {
  const early = local("2026-11-28T23:50:00");
  const s = { ...swap, now: early, startedAt: early - 100, receivedAt: early, occurredAt: early, lastOwnerAt: null };
  assert.equal(decideSwap(s), "wait");
  assert.equal(decideSwap({ ...s, now: local("2026-11-29T00:00:00") }), "swap");
  assert.equal(decideSwap({ ...s, now: local("2026-11-29T09:00:00") }), "skip");
  assert.equal(decideSwap({ ...s, now: local("2026-11-29T00:00:00"), occurredAt: local("2026-11-28T18:00:00") }), "swap");
  assert.equal(decideSwap({ ...s, now: local("2026-11-29T02:00:00"), occurredAt: local("2026-11-28T17:59:00") }), "skip");
});

test("a dream near a later window also waits when the window crosses midnight", () => {
  const early = local("2026-11-28T22:30:00");
  const s = { ...swap, windowStart: "23:00", windowEnd: "02:00", now: early, startedAt: early,
    receivedAt: early, occurredAt: early, lastOwnerAt: null };
  assert.equal(decideSwap(s), "wait");
  assert.equal(decideSwap({ ...s, now: local("2026-11-29T01:00:00") }), "swap");
});

test("context schema has a 30s default, a 100ms minimum and fractional idle minutes", () => {
  assert.equal(Config({ context: {} }).context?.checkMs, 30_000);
  const parsed = Config({ context: { checkMs: 100, idleMinutes: 0.5 } });
  assert.equal(parsed.context?.checkMs, 100);
  assert.equal(parsed.context?.idleMinutes, 0.5);
  assert.throws(() => Config({ context: { checkMs: 99 } }));
  const s = { ...swap, idleMinutes: 0.5, lastOwnerAt: at - 30_000 };
  assert.equal(decideSwap(s), "swap");
  assert.equal(decideSwap({ ...s, lastOwnerAt: at - 29_999 }), "wait");
});

test("fresh context for main includes open and due goals only for its own topics", async t => {
  const path = join(scratch(t), "agentmsg.db");
  const roster = [
    { id: "a", name: "主PA", main: true }, { id: "b", name: "日程" }, { id: "c", name: "邮件" },
    { id: "info", name: "注意力中枢" },
  ];
  const core = createCore({ dbPath: path, agents: roster, transport: { status: () => "offline", wake() {}, sendUser() {} } });
  t.after(() => core.close());
  const agent = (id: string) => ({ status: "idle", session: { id, seq: 0 } }) as Agent;
  const fresh = new Map<string, string>();
  for (const id of ["a", "b"]) contextSources.set(id, { openCards: () => core.openCardsText(id) });
  t.after(() => { for (const id of ["a", "b"]) contextSources.delete(id); });
  const manager = createContextManager({
    path, agents: ["a", "b"], main: "a", core, config: { windowStart: "00:00", windowEnd: "00:00" },
    getAgent: agent,
    async compact(a) { fresh.set(a.session.id, contextSources.get(a.session.id)!.fresh!); },
    log(level, text) { if (level === "warn") assert.fail(text); },
  });
  t.after(() => manager.close());
  const soon = core.openTopic("c", { goal: "订周五的车", with: ["a"], deadline: "+1h" });
  core.openTopic("info", { goal: "用户答应核对箱单", commitment: true, with: ["a"], deadline: "+2h" });
  const later = core.openTopic("a", { goal: "更新年报", deadline: "+2d" });
  const hidden = core.openTopic("c", { goal: "整理旧凭据", deadline: "+20m" });
  await core.publish({ ...event, kind: "dream.done", trust: "system", occurredAt: new Date().toISOString(),
    data: { note: { date: "2026-12-02", added: [{ factId: "f123", text: "车钥匙在门口" }],
      changed: [{ factId: "f124", before: "旧地址", after: "新地址" }],
      invalidated: [{ factId: "f125", text: "旧电话", why: "已注销" }],
      questions: [{ text: "新钥匙放哪里？", about: ["f123"] }] }, digest: ["[f122] 周五领车"] } });
  manager.tick();
  await until(() => fresh.size === 2 ? true : undefined);
  const [open, due] = fresh.get("a")!.split(/【今天要注意】|【最近几轮】/);
  assert.ok(open.includes(soon.topic) && open.includes(later.topic));
  assert.doesNotMatch(fresh.get("a")!, new RegExp(`${hidden.topic} |整理旧凭据`));
  assert.match(due, /订周五的车/);
  assert.match(open, /【用户的承诺】用户答应核对箱单/);
  assert.match(due, /【用户的承诺】用户答应核对箱单/);
  assert.doesNotMatch(due, /更新年报/);
  assert.doesNotMatch(fresh.get("b")!, /订周五的车/);
  const remembered = manager.lastRemembered("a");
  assert.match(remembered, /【昨晚记住的】\n这是你自己记住的，不用主动告诉用户/);
  assert.match(remembered, /2026-12-02 \[f123\] 车钥匙在门口/);
  assert.match(remembered, /2026-12-02 \[f124\] 旧地址 → 新地址/);
  assert.match(remembered, /2026-12-02 \[f125\] 已作废：旧电话/);
  assert.match(remembered, /待确认：新钥匙放哪里？（\[f123\]）/);
  assert.match(remembered, /2026-12-02 \[f122\] 周五领车/);
  assert.ok(fresh.get("a")!.includes(remembered));
  assert.doesNotMatch(fresh.get("b")!, /昨晚记住的/);
});

test("recent exchanges include only successful im_send text in turn order", () => {
  const content = (text: string) => [{ type: "text", text }];
  const call = (callId: string, text: string, name = "im_send") =>
    ({ type: "tool/call", data: { callId, name, arguments: JSON.stringify({ text }) } });
  const result = (toolCallId: string, isError = false) =>
    ({ type: "tool/result", data: { message: { toolCallId, isError } } });
  const events = [
    { type: "turn/start" },
    { type: "user/message", data: { source: { kind: "user" }, content: content("进展如何？") } },
    { type: "assistant/message", data: { message: { content: content("我看看。") } } },
    call("shared", "尚无结果"),
    call("failed", "发送失败"), result("failed", true),
    call("sent", "  <pa-memory-recall>内部检索</pa-memory-recall>" + "好".repeat(401)), result("sent"),
    call("internal", "助理间的消息", "send"), result("internal"),
    { type: "assistant/message", data: { message: { content: content("还有一条。") } } },
    { type: "turn/start" },
    call("shared", "后来有进展。"), result("shared"),
  ];
  const nextTurn = events.findLastIndex(e => e.type === "turn/start");
  const session = { seq: events.length, eventAt: (seq: number) => ({
    ...events[seq], time: local(seq < nextTurn ? "2026-11-28T23:59:00" : "2026-11-29T00:00:00"),
  }) } as unknown as Session;
  assert.deepEqual(excerpts(session), ["2026-11-28 用户：进展如何？", "2026-11-28 PA：我看看。", `2026-11-28 PA：${"好".repeat(400)}`,
    "2026-11-28 PA：还有一条。", "2026-11-29 PA：后来有进展。"]);
});

test("the user's tone prompt comes last and keeps its line breaks", () => {
  const main = { id: "a", name: "主PA", main: true, persona: "先说结论。", tone: "说话带点猫味。\n* 技术内容照常用 Markdown。" };
  const text = promptFor(main, [main]);
  assert.match(text, /先说结论。\n【口吻】[^\n]*不改上面的做事规则。\n说话带点猫味。\n\* 技术内容照常用 Markdown。$/);
  assert.doesNotMatch(promptFor({ ...main, tone: "  " }, [main]), /【口吻】/);
});

test("system prompts give the two roles distinct owner-facing directions", () => {
  const main = { id: "a", name: "主PA", main: true };
  const worker = { id: "b", name: "日程", can: ["排期"], persona: "短一点。\n先报结果。" };
  const roster = [main, worker];
  const a = promptFor(main, roster), b = promptFor(worker, roster);
  assert.match(a, /「已经用你的口吻告诉用户」.*自己说过/);
  assert.match(a, /日程.*擅长排期/);
  assert.match(a, /正文会发给用户.*要带按钮才用 send.*其他轮次正文用户看不到/);
  assert.match(a, /accepted 只表示在办，failed 是正常的办事结果/);
  assert.match(a, /收到 raise 要处理或继续 raise，正文写「无」不算处理/);
  assert.match(b, /其他时候正文没人看得到，答复用 send 发出去/);
  assert.match(b, /发给 user 的话直接用 PA 的口吻写.*别自称别的助理/);
  assert.match(b, /短一点。 先报结果。/);
  assert.ok(a.split("\n").length <= 12 && b.split("\n").length <= 12);
});

function registeredTools(core: Core, format?: ReturnType<typeof messageFormat>) {
  const tools = new Map<string, ToolDefinition>();
  const ctx = { tools: { register(tool: ToolDefinition) { tools.set(tool.name, tool); return () => {}; } } } as unknown as Context;
  registerTools(ctx, core, agent => agent.id, "Asia/Shanghai", format);
  return Object.assign((name: string, args: object, agent = "a") =>
    tools.get(name)!.execute(args, { agent: { id: agent } } as ToolRunContext), { tools });
}

test("daily notify cap config accepts raw environment values and keeps zero unlimited", () => {
  for (const [value, expected] of [["", 5], [" \t", 5], ["invalid", 5], [undefined, 5], ["0", 0], ["7", 7]]) {
    assert.equal(Config({ limits: { dailyNotifyCap: value } } as never).limits?.dailyNotifyCap.get(), expected);
  }
});

test("send_message preserves the delegated result and its renderer", async () => {
  const exec = { signal: AbortSignal.abort() } as ToolRunContext;
  const args = { agent: "other", message: "跟进包裹" };
  const reply = { messageId: "delegate-1" };
  let value: object | string = reply;
  const original = { async execute(a: unknown, execution: ToolRunContext) {
    assert.deepEqual(a, args);
    assert.equal(execution, exec);
    return value;
  }, output: { render: () => [{ type: "text", text: "原工具显示的答复" }] } };
  let wrapper!: ToolDefinition;
  const ctx = { tools: { get: () => original } } as unknown as Context;
  const agent = { ctx: { tools: { register(t: ToolDefinition) { wrapper = t; return () => {}; } } } } as Agent;
  registerInfoMessenger(ctx, agent, {} as Core, "a", "Asia/Shanghai");
  assert.deepEqual(await wrapper.execute(args, exec), reply);
  assert.deepEqual(wrapper.output.render(args, reply), original.output.render());
  value = "原工具的错误提示";
  assert.equal(await wrapper.execute(args, exec), value);
});

test("registered tools omit auto-filled blanks and keep explicit values", async t => {
  const core = createCore({
    dbPath: ":memory:", now: () => at, agents: [{ id: "a", name: "主PA", main: true }, { id: "browser", name: "浏览器" }],
    transport: { status: () => "idle", wake() {}, sendUser() {} },
  });
  t.after(() => core.close());
  const run = registeredTools(core);

  const opened = t.mock.method(core, "openTopic");
  assert.match(String(await run("open_topic", {
    goal: "查行程", with: [], owner: "", key: "", known: "  ", next: "", waiting: "", deadline: "", force: false,
  })), /^已开 T-1/);
  assert.deepEqual(opened.mock.calls[0].arguments[1], { goal: "查行程", force: false });
  const topic = "T-1";
  assert.equal(core.card(topic)?.owner, "a");
  assert.equal(core.card(topic)?.deadline, null);

  const body = "查一下车次";
  const sent = t.mock.method(core, "send");
  assert.equal(await run("send", { topic, to: "browser", type: "request", body, refs: [], reply_to: "",
    status: "accepted", deadline: "", urgent: true, options: [] }), "已发 m-1（T-1）。");
  assert.deepEqual(sent.mock.calls[0].arguments[1], { topic, to: "browser", type: "request", body, status: "accepted", urgent: true });
  assert.equal(core.request("m-1")?.state, "open");
  assert.equal(core.request("m-1")?.deadline, at + 30 * 60_000);
  assert.equal(core.request("m-1")?.answer, undefined);
  assert.equal(core.message("m-1")?.replyTo, null);
  assert.equal(core.stats().undeliveredToUser, 0);
  assert.deepEqual(core.take("browser", { turn: 1, step: 1, token: true })?.messageIds, ["m-1"]);

  assert.match(String(await run("read_topic", { topic: "", after: "" })), /^T-1 查行程/);
  const cardOnly = String(await run("read_topic", { topic, after: "", limit: 0 }));
  assert.match(cardOnly, /^T-1 查行程/);
  assert.doesNotMatch(cardOnly, /查一下车次/);

  const original = core.updateCard("a", { topic, version: 1, known: "周五出发", next: "查车次", waiting: "等确认", deadline: "+1d" });
  const updated = t.mock.method(core, "updateCard");
  assert.match(String(await run("update_card", {
    topic, version: 2, goal: " ", status: "", owner: "", known: "", next: "", waiting: " ", deadline: "", close: false,
  })), /已更新/);
  assert.equal(updated.mock.calls[0].arguments[1].close, false);
  assert.deepEqual(core.card(topic), { ...original, version: 3 });
  assert.match(String(await run("update_card", {
    topic, version: 3, known: " 无 ", next: "无", waiting: "无 ", deadline: " 无",
  })), /已更新/);
  assert.deepEqual(core.card(topic), { ...original, version: 4, known: "", next: "", waiting: "", deadline: null });
  assert.match(String(await run("update_card", { topic, version: 0 })), /现状已更新/);
  assert.equal(updated.mock.calls[2].arguments[1].version, 0);

  const blanks = { event: "", topic: "", at: "", note: "  ", cancel: "" };
  assert.equal(await run("watch", blanks), "没有订阅或提醒。");
  assert.equal(await run("watch", { ...blanks, event: "mail.*" }), "已记下 w-1。");
  assert.equal(await run("watch", blanks), "w-1 mail.*");
  assert.deepEqual(core.watch("a", {}).watches, [{ id: "w-1", event: "mail.*" }]);
});

test("registered tools explain who still needs a message", async t => {
  const core = createCore({
    dbPath: ":memory:", now: () => at,
    agents: [{ id: "a", name: "主PA", main: true }, { id: "browser", name: "浏览器" }, { id: "calendar", name: "日程" }],
    transport: { status: () => "idle", wake() {}, sendUser() {} },
  });
  t.after(() => core.close());
  const run = registeredTools(core);
  const goal = "查车次";
  const openArgs = { goal, with: ["browser", "calendar"] };
  const hint = "还没通知任何人；要对方动手就用 send 发 request。";
  assert.equal(await run("open_topic", openArgs), `已开 T-1（现状卡 v1）。${hint}`);
  assert.equal(await run("open_topic", { goal }), "已加入 T-1（现状卡 v1）。");
  assert.equal(await run("open_topic", { goal, with: [" lead ", "user"] }), "已加入 T-1（现状卡 v1）。");
  const topic = "T-1";
  await run("send", { topic, type: "inform", body: "话题公告" });
  await run("send", { topic, type: "inform", body: "我可以查", to: "a" }, "browser");
  assert.equal(await run("open_topic", openArgs), `已加入 T-1（现状卡 v1）。${hint}`);
  const request = core.send("a", { topic, to: "browser", type: "request", body: "请查车次" });
  assert.equal(await run("open_topic", openArgs), "已加入 T-1（现状卡 v1）。");
  assert.equal(await run("open_topic", { goal, with: ["calendar"] }), `已加入 T-1（现状卡 v1）。${hint}`);

  const reply = { topic, type: "reply", reply_to: request.id, body: "查到了" };
  assert.equal(await run("send", { ...reply, to: "user" }, "browser"), "已发给用户。给 主PA 的答复仍要另发。");
  core.updateCard("a", { topic, version: 1, close: true });
  assert.match(String(await run("send", reply, "browser")), /^已发 m-\d+（T-1）。$/);
  assert.match(String(await run("send", reply, "browser")), /已经回过了/);
});

test("owner steering ignores empty text and keeps nonempty text verbatim", () => {
  const sent: ReturnType<typeof ownerMessage>[] = [];
  const agent = { steer(m: ReturnType<typeof ownerMessage>) { sent.push(m); } } as unknown as Agent;
  const source = { id: "d", channel: "chat", conversation: "owner" };
  steerOwner(agent, " ", source);
  steerOwner(agent, " 你好 ", source);
  steerOwner(agent, "（发来了 1 个附件）", source);
  assert.deepEqual(sent.map(m => textOf(m.content)), [" 你好 ", "（发来了 1 个附件）"]);
});

test("outer pre-step guard drops tokens reintroduced by another listener", async () => {
  const agent = {} as Agent;
  const token = createUserMessage({ source: { kind: "pa-agentmsg", token: true }, content: [{ type: "text", text: "(收件箱)" }] });
  const user = ownerMessage("Hi", { id: "owner", channel: "chat", conversation: "c" });
  const payload = { agent, messages: [token, user], turn: 1, step: 1, signal: new AbortController().signal };
  let empty = 0;
  const outer = stripWakeTokens(() => { empty++; });
  // An earlier plugin ignores the downstream decision and rebuilds it from the claimed messages.
  const rebuild = async () => ({ kind: "enter" as const, messages: [...payload.messages], startsRequestSeries: true as const });
  assert.deepEqual(await outer(payload, rebuild), { kind: "enter", messages: [user], startsRequestSeries: true });
  assert.deepEqual(payload.messages, [user]);
  payload.messages = [token];
  assert.deepEqual(await outer(payload, rebuild), { kind: "enter", messages: [], startsRequestSeries: true });
  assert.equal(empty, 1);
  payload.messages = [token, user];
  assert.deepEqual(await outer(payload, async () => ({ kind: "reject" })), { kind: "reject" });
  assert.deepEqual(payload.messages, [user]);
});

test("unload drains pending flush and settle in order, and stops late settlements after the deadline", async () => {
  const work = turnSettlements();
  const gate = Promise.withResolvers<void>();
  const order: string[] = [];
  const warn = (error: unknown) => assert.fail(String(error));
  const first = work.enqueue(undefined, async () => { await gate.promise; order.push("flush-1"); }, () => order.push("settle-1"), warn);
  work.enqueue(first, async () => { order.push("flush-2"); }, () => order.push("settle-2"), warn);
  const draining = work.drain();
  assert.deepEqual(order, []);
  gate.resolve();
  await draining;
  assert.deepEqual(order, ["flush-1", "settle-1", "flush-2", "settle-2"]);

  const slow = turnSettlements();
  const late = Promise.withResolvers<void>();
  const timed = slow.enqueue(undefined, () => late.promise, () => assert.fail("committed after close"), warn);
  await slow.drain(5);
  late.resolve();
  await timed;
});

const photo = { kind: "image" as const, path: "/photo.png", mime: "image/png" };
const ownerInput = (id: string, fields: Partial<UserMessage> = {}): UserMessage => ({
  id, channel: "test", conversation: "test", at: new Date(at).toISOString(), text: id, attachments: [], ...fields,
});
const ownerSource = { id: "owner-photo", channel: "test", conversation: "test" };
const fakeAgent = (deliver: (m: ReturnType<typeof createUserMessage>) => void) =>
  ({ steer: deliver }) as unknown as Agent;

test("fake paImGateway image and text parts are appended and recognized by pre-step", async () => {
  const image = { type: "image", attachment: { attachmentId: "mock" } } as ImageBlock;
  const received: ReturnType<typeof createUserMessage>[] = [];
  const agent = fakeAgent(m => received.push(m));
  const service: PaImGateway = {
    async toContentParts(files) {
      assert.deepEqual(files, [photo]);
      return [image, { type: "text", text: "文件 /notes.txt" }];
    },
  };
  await steerWithAttachments(agent, "看下这张图", ownerSource, [photo], service.toContentParts!.bind(service),
    new AbortController().signal, () => true);
  assert.deepEqual(received[0].content, [{ type: "text", text: "看下这张图" }, image, { type: "text", text: "文件 /notes.txt" }]);
  const calls: unknown[] = [];
  const step = preStep({
    core: { take(_, p) { calls.push(p); return null; }, userDiscarded() {} },
    identify: () => "a", cancelled: () => false, settled: () => undefined, empty() {}, warn() {},
  });
  await step({ agent, messages: received, turn: 1, step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages: received }));
  assert.deepEqual(calls, [{ turn: 1, step: 1, token: false, userIds: [ownerSource.id], hasUser: true, attachmentPartIds: [ownerSource.id] }]);
});

test("throwing or timed-out conversion steers one text message with fallback metadata", async () => {
  const received: ReturnType<typeof createUserMessage>[] = [];
  const agent = fakeAgent(m => received.push(m));
  const source = new AbortController();
  const late = Promise.withResolvers<TextBlock[]>();
  await steerWithAttachments(agent, "图一", ownerSource, [photo], () => { throw new Error("converter unavailable"); },
    source.signal, () => true);
  await steerWithAttachments(agent, "图二", ownerSource, [photo], () => late.promise, source.signal, () => true, 5);
  late.resolve([{ type: "text", text: "过晚的转换结果" }]);
  await delay(0);
  assert.deepEqual(received.map(m => m.content), [[{ type: "text", text: "图一" }], [{ type: "text", text: "图二" }]]);
  assert.ok(received.every(m => !("attachmentParts" in (m.source as unknown as { paMessage: object }).paMessage)));
});

test("cancellation and detach drop in-flight conversions without reordering the owner queue", async t => {
  const path = join(scratch(t), "agentmsg.db");
  const received: [number, string | undefined][] = [];
  let session = { generation: 1, controller: new AbortController() };
  const cancelledConversion = Promise.withResolvers<TextBlock[]>();
  const staleConversion = Promise.withResolvers<TextBlock[]>();
  const newConversion = Promise.withResolvers<TextBlock[]>();
  const gateway: PaImGateway = {
    toContentParts(files) {
      return files[0].name === "cancel-me" ? cancelledConversion.promise
        : session.generation === 1 ? staleConversion.promise : newConversion.promise;
    },
  };
  const core = createCore({ dbPath: path, agents: [{ id: "a", name: "PA", main: true }], transport: {
    status: () => "idle", wake() {},
    sendUser(_, d) {
      const current = session;
      const agent = fakeAgent(m => received.push([current.generation, ownerId(m.source)]));
      const source = { ...ownerSource, id: d.id };
      if (!d.userMessage.attachments.length) return steerOwner(agent, d.text, source);
      return steerWithAttachments(agent, d.text, source, d.userMessage.attachments, gateway.toContentParts!, current.controller.signal,
        () => session === current && read.prepare("SELECT state FROM owner_inbox WHERE id=?").get(d.id)?.state === "queued");
    },
  } });
  t.after(() => core.close());
  using read = new DatabaseSync(path, { readOnly: true });
  await core.userMessage(ownerInput("cancel-me", { attachments: [{ ...photo, name: "cancel-me" }] }));
  await core.userMessage(ownerInput("cancel", { text: "", cancels: "cancel-me" }));
  await core.userMessage(ownerInput("text-after-cancel"));
  assert.equal(received.length, 0);
  cancelledConversion.resolve([{ type: "text", text: "已撤回" }]);
  await until(() => received.length === 1 ? true : undefined);
  assert.deepEqual(received[0], [1, "text-after-cancel"]);
  core.take("a", { turn: 1, step: 1, token: false, userIds: ["text-after-cancel"] });
  core.settle("a", { turn: 1, outcome: "completed" });

  await core.userMessage(ownerInput("photo-after-detach", { attachments: [photo] }));
  await core.userMessage(ownerInput("text-after-photo"));
  assert.equal(received.length, 1);
  session.controller.abort();
  session = { generation: 2, controller: new AbortController() };
  core.recover("a");
  staleConversion.resolve([{ type: "text", text: "旧会话结果" }]);
  await delay(0);
  assert.equal(received.length, 1);
  newConversion.resolve([{ type: "text", text: "新会话结果" }]);
  await until(() => received.length === 3 ? true : undefined);
  assert.deepEqual(received.slice(1), [[2, "photo-after-detach"], [2, "text-after-photo"]]);
});

test("EMPTY_RESPONSE cutoff uses only successful results of this turn and ignores text before tools", () => {
  const result = (turn: number, step: number, isError = false) =>
    ({ type: "tool/result", data: { turn, step, message: { isError } } }) as SessionEvent;
  const assistant = (step: number, text: string) =>
    ({ type: "assistant/message", data: { turn: 2, step, message: { content: [{ type: "text", text }] } } }) as unknown as SessionEvent;
  const start = { type: "turn/start", data: { turn: 2 } } as SessionEvent;
  assert.equal(unansweredToolStep([result(2, 4, true), assistant(3, "  "), result(2, 2), assistant(2, "我去看看"), start], 2, true), 2);
  assert.equal(unansweredToolStep([assistant(3, "查好了"), result(2, 2), start], 2, true), undefined);
  assert.equal(unansweredToolStep([assistant(3, "查好了"), result(2, 2), start], 2, false), 2);
  assert.equal(unansweredToolStep([result(2, 2, true), start, result(1, 2)], 2, true), undefined);
});

test("format config validates reserved names and custom prompt keeps only identity, roster and persona", () => {
  const parsed = Config({
    kinds: { " Request ": { hint: "派活" }, inform: null },
    statuses: { " Ready ": { ends: true, hint: "已交付" } },
    fields: { " Proof ": "证据" }, delegateTools: [], limits: { offlineMs: 80 }, prompt: "按自定义规则办。",
  });
  assert.deepEqual(parsed.delegateTools, []);
  assert.equal(parsed.limits?.offlineMs, 80);
  assert.equal(messageFormat(parsed).kinds.get("request")?.wake, true);
  assert.equal(messageFormat(parsed).kinds.has("inform"), false);
  const main = { id: "a", name: "主PA", persona: "给出要点。", main: true };
  const roster = [main, { id: "b", name: "日程" }];
  assert.equal(promptFor(main, roster, parsed.prompt),
    "你是主PA（a），和其他助理一起为同一位用户做事。\n可以找 日程（b）。\n按自定义规则办。\n给出要点。");
  assert.equal(promptFor(main, roster, "").split("\n").length, 3);
  assert.match(promptFor(main, roster, null), /accepted/);
  assert.throws(() => apply({} as Context, Config({ kinds: { " Raise ": {} } })), /系统保留/);
  assert.throws(() => apply({} as Context, Config({ fields: { " BODY ": "重复" } })), /冲突/);
});

test("send and raise expose optional free text kinds and statuses and dynamic fields", async t => {
  const config = Config({ kinds: { " hand-off ": { hint: "交给同伴", expectReply: true, wake: true } },
    statuses: { ready: { hint: "已就绪" } }, fields: { note_to_self: "补充证据" } });
  const core = createCore({ ...config, dbPath: ":memory:", agents: [{ id: "a", name: "主PA", main: true }, { id: "b", name: "日程" }],
    transport: { status: () => "idle", wake() {}, sendUser() {} } });
  t.after(() => core.close());
  const run = registeredTools(core, messageFormat(config));
  const schema = run.tools.get("send")!.parameters as {
    properties: Record<string, { enum?: string[]; description: string }>; required: string[];
  };
  assert.deepEqual(schema.required, ["topic", "body"]);
  assert.equal(schema.properties.type.enum, undefined);
  assert.doesNotMatch(schema.properties.to.description, /user/);
  assert.equal(schema.properties.status.enum, undefined);
  assert.match(schema.properties.type.description, /hand-off（交给同伴）/);
  assert.match(schema.properties.status.description, /ready（已就绪）/);
  assert.equal(schema.properties.note_to_self.description, "补充证据");
  await run("open_topic", { goal: "去机场" });
  assert.match(String(await run("send", { topic: "T-1", to: "b", type: " Hand-off ", body: "查车次", note_to_self: "改签记录" })), /已发 m-1/);
  assert.match(String(await run("read_topic", { topic: "T-1" }, "b")), /note_to_self：改签记录/);
  assert.equal((run.tools.get("raise")!.parameters as { properties: { request: { type: string } } }).properties.request.type, "string");
  assert.match(String(await run("raise", { reason: "", request: "m-1" }, "b")), /卡在哪里/);
  assert.match(String(await run("raise", { reason: "车次找不到", request: "m-1" }, "b")), /已 raise m-2/);
  assert.equal(core.request("m-1")?.state, "raised");
});

test("successful delegation pairs call ID and turn with a configured tool", () => {
  const call = (turn: number, callId: string, name: string) =>
    ({ type: "tool/call", data: { turn, callId, name } }) as SessionEvent;
  const result = (isError = false) =>
    ({ type: "tool/result", data: { turn: 7, message: { toolCallId: "x", isError } } }) as SessionEvent<"tool/result">;
  const names = new Set(["delegate"]);
  assert.equal(delegatedTool([result(), call(7, "x", "delegate")], result(), names), true);
  assert.equal(delegatedTool([call(7, "y", "delegate"), call(7, "x", "read_topic")], result(), names), false);
  assert.equal(delegatedTool([call(6, "x", "delegate")], result(), names), false);
  assert.equal(delegatedTool([call(7, "x", "delegate")], result(true), names), false);
});

test("main's background first step receives a delivery hint even with an empty PA inbox", async t => {
  const core = createCore({
    dbPath: ":memory:", agents: [{ id: "a", name: "主PA", main: true }],
    transport: { status: () => "idle", wake() {}, sendUser() {} },
  });
  t.after(() => core.close());
  const step = preStep({ core, identify: () => "a", cancelled: () => false, settled: () => undefined,
    empty() { assert.fail("a claimed message remains"); }, warn() { assert.fail("pre-step should succeed"); } });
  for (const kind of ["pa-agentmsg", "user"] as const) {
    const messages = [createUserMessage({ source: { kind }, content: [{ type: "text", text: "一条输入" }] })];
    const decision = await step({ agent: {} as Agent, turn: 1, step: 1, messages, signal: new AbortController().signal },
      async () => ({ kind: "enter", messages }));
    assert.equal(decision.kind, "enter");
    if (decision.kind === "enter") {
      assert.equal(decision.messages.length, kind === "user" ? 1 : 2);
      if (kind !== "user") assert.match(textOf(decision.messages[1].content), /正文用户看不到/);
    }
  }
});

test("the gateway send service validates the main session and only translates agent errors", () => {
  const calls: unknown[] = [];
  const send = imSender({ imSend(agent, args) {
    calls.push([agent, args]);
    if (!args.text.trim()) throw new AgentmsgError("empty_body", "请写一句要发的话。");
    if (args.text === "故障") throw new Error("database closed");
    return { key: "m-9", duplicate: false };
  } }, "a", "pa-a");
  assert.deepEqual(send({ session: "pa-b", text: "你好" }), { error: "只有主助理能发。" });
  assert.deepEqual(calls, []);
  assert.deepEqual(send({ session: "pa-a", text: " " }), { error: "请写一句要发的话。" });
  assert.deepEqual(send({ session: "pa-a", text: "选一个", topic: "T-1", options: ["好"] }), { key: "m-9", duplicate: false });
  assert.deepEqual(calls.at(-1), ["a", { text: "选一个", topic: "T-1", options: ["好"] }]);
  assert.throws(() => send({ session: "pa-a", text: "故障" }), /database closed/);
});

test("gateway prompts point main to im_send and workers to main by name", () => {
  const main = { id: "a", name: "阿主", main: true };
  const worker = { id: "b", name: "信息聚合" };
  const roster = [main, worker];
  assert.match(promptFor(main, roster, null, true),
    /要让用户看到就用 im_send，不管用户在聊天软件还是网页说话，正文用户看不到。语音来的那轮，正文就是交回的结果，不用 im_send。/);
  assert.doesNotMatch(promptFor(main, roster, null, true), /send 给 user/);
  assert.match(promptFor(worker, roster, null, true), /有话要告诉用户就交给阿主。/);
  assert.doesNotMatch(promptFor(worker, roster, null, true), /发给 user/);
  assert.doesNotMatch(promptFor(main, roster, "自己的规则", true), /im_send/);
});

test("pre-step puts the reminded owner ID on the injected batch source", async () => {
  const messages: ReturnType<typeof createUserMessage>[] = [];
  const step = preStep({
    core: { take: () => ({ replyTo: "owner-2", text: "补回上一句", topics: [], messageIds: ["m-4"], hops: 0, redelivered: true }),
      userDiscarded() {} },
    identify: () => "a", settled: () => undefined, cancelled: () => false, empty() {}, warn() { assert.fail(); },
  });
  const result = await step({ agent: {} as Agent, turn: 2, step: 1, messages, signal: new AbortController().signal },
    async () => ({ kind: "enter", messages }));
  assert.equal(result.kind, "enter");
  if (result.kind === "enter") assert.deepEqual(result.messages[0].source,
    { kind: "pa-agentmsg", batch: true, messageIds: ["m-4"], replyTo: "owner-2" });
});

test("the last successful im_send counts only if no later owner input entered the session", () => {
  const result = (id: string, step: number, isError = false) =>
    ({ type: "tool/result", data: { turn: 1, step, message: { toolCallId: id, isError } } }) as SessionEvent;
  const call = (id: string, name: string) => ({ type: "tool/call", data: { turn: 1, callId: id, name } }) as SessionEvent;
  const user = (kind: string) => ({ type: "user/message", data: { source: { kind } } }) as SessionEvent;
  const im = [result("im", 2), call("im", "im_send")];
  assert.equal(answeredByImSend(im.values(), 1), 2);
  assert.equal(answeredByImSend([user("pa-agentmsg"), result("read", 3, true), ...im].values(), 1), 2);
  assert.equal(answeredByImSend([user("user"), ...im].values(), 1), undefined);
  assert.equal(answeredByImSend([result("read", 3), call("read", "read_topic"), ...im].values(), 1), undefined);
  assert.equal(answeredByImSend(im, 2), undefined);
});
