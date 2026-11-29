import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { Agent, PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import { createUserMessage, type ImageBlock, type TextBlock } from "@deepseek-ai/dsh-llm";
import { createCore, type ExternalEvent, type UserMessage } from "@pa-agentmsg/core";
import { dreamOutcome, runDream } from "../bin/pa-agentmsg.ts";
import { contextSources } from "../src/compaction.ts";
import { createContextManager, decideSwap, type SwapState } from "../src/context.ts";
import { isOurs, isToken, ownerId, ownerMessage, preStep, steerOwner, steerWithAttachments, stripWakeTokens, textOf, turnSettlements, unansweredToolStep, wake, type PaImGateway } from "../src/host.ts";
import { Config, promptFor } from "../src/plugin.ts";
import { watchSpool, writeSpool } from "../src/spool.ts";

const local = (s: string) => Date.parse(s + "+08:00");
const at = local("2026-11-29T06:00:00");
const swap: SwapState = { now: at, startedAt: at - 86400_000, occurredAt: at - 60_000, receivedAt: at - 60_000,
  lastOwnerAt: at - 30 * 60_000, idle: true };
const event: ExternalEvent = {
  id: "e-1", source: "pa-mail", kind: "mail.new", occurredAt: new Date(at).toISOString(),
  asked: false, summary: "来信了", refs: [], trust: "system",
};

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(process.cwd(), ".test-dsh-"));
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
async function until<T>(read: () => T | undefined): Promise<T> {
  const expire = Date.now() + 2000;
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
  assert.deepEqual(calls, ["a", { turn: 4, step: 2, token: true, userIds: ["cancelled", "msg-1"] }]);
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
  }, text => assert.fail(text));
  try {
    await until(() => readdirSync(dir).length === 2 ? true : undefined);
    assert.deepEqual(received, ["e-1"]);
    assert.deepEqual(readdirSync(join(dir, "bad")).sort(), ["bad-event.json", "bad-json.json"]);
    writeSpool(root, { ...event, id: "duplicate" });
    await until(() => received.length === 2 && readdirSync(dir).length === 2 ? true : undefined);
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

test("fresh context for main includes the due goals of topics it never joined", async t => {
  const path = join(scratch(t), "agentmsg.db");
  const roster = [
    { id: "a", name: "主PA", main: true }, { id: "b", name: "日程" }, { id: "c", name: "邮件" },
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
  const soon = core.openTopic("c", { goal: "订周五的车", deadline: "+1h" });
  const later = core.openTopic("c", { goal: "更新年报", deadline: "+2d" });
  await core.publish({ ...event, kind: "dream.done", occurredAt: new Date().toISOString() });
  manager.tick();
  await until(() => fresh.size === 2 ? true : undefined);
  const [open, due] = fresh.get("a")!.split(/【今天要注意】|【最近几轮】/);
  assert.ok(open.includes(soon.topic) && open.includes(later.topic));
  assert.match(due, /订周五的车/);
  assert.doesNotMatch(due, /更新年报/);
  assert.doesNotMatch(fresh.get("b")!, /订周五的车/);
});

test("system prompts give the two roles distinct owner-facing directions", () => {
  const main = { id: "a", name: "主PA", main: true };
  const worker = { id: "b", name: "日程", can: ["排期"], persona: "短一点。\n先报结果。" };
  const roster = [main, worker];
  const a = promptFor(main, roster), b = promptFor(worker, roster);
  assert.match(a, /「已经用你的口吻告诉用户」.*自己说过/);
  assert.match(a, /日程.*擅长排期/);
  assert.match(b, /发给 user 的话直接用 PA 的口吻写.*别自称别的助理/);
  assert.match(b, /短一点。 先报结果。/);
  assert.ok(a.split("\n").length <= 12 && b.split("\n").length <= 12);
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
  assert.deepEqual(calls, [{ turn: 1, step: 1, token: false, userIds: [ownerSource.id], attachmentPartIds: [ownerSource.id] }]);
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
