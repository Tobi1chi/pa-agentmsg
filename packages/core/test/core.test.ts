import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  AgentmsgError, createCore, type CoreOptions, type ExternalEvent, type SendArgs,
  type UserDelivery, type UserMessage, type WakeMode,
} from "../src/index.ts";

const agents = [
  { id: "a", name: "主助理", main: true },
  { id: "b", name: "信息助理", can: ["邮件归档"], subscribes: ["mail.*"] },
  { id: "c", name: "行程助理", can: ["行程"], subscribes: ["calendar"] },
];
const baseTime = Date.parse("2026-11-29T08:00:00+08:00");
const event = (e: Partial<ExternalEvent> = {}): ExternalEvent => ({
  id: "event1", source: "pa-mail", kind: "mail.new", occurredAt: new Date(baseTime).toISOString(),
  asked: false, summary: "新邮件", refs: ["mail:881"], trust: "system", ...e,
});
const owner = (m: Partial<UserMessage> = {}): UserMessage => ({
  id: "channel:owner:1", channel: "channel", conversation: "owner", at: new Date(baseTime).toISOString(),
  text: "按原计划", attachments: [], ...m,
});
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function setup(t: TestContext, options: Partial<CoreOptions> = {}) {
  let now = baseTime;
  const wakes: [string, WakeMode][] = [];
  const sent: { agent: string; id: string; text: string; userMessage: UserMessage }[] = [];
  const states = new Map<string, ReturnType<CoreOptions["transport"]["status"]>>();
  const config: CoreOptions = {
    dbPath: ":memory:", agents, now: () => now,
    transport: {
      status: id => states.get(id) ?? "idle",
      wake: (id, mode) => { wakes.push([id, mode]); },
      sendUser: (agent, d) => { sent.push({ agent, ...d }); },
    },
    ...options,
  };
  const core = createCore(config);
  t.after(() => core.close());
  const advance = async (ms: number) => { now += ms; await core.tick(); };
  const topic = (goal = "讨论周末旅行") => core.openTopic("a", { goal, with: ["b", "c"] }).topic;
  const send = (topic: string, args: Partial<SendArgs> = {}, from = "a") =>
    core.send(from, { topic, body: "查一下天气", type: "request", to: "b", ...args });
  const take = (agent: string, turn = 1, token = true, step = 1) => core.take(agent, { turn, step, token });
  return { core, config, wakes, sent, states, advance, topic, send, take };
}
function fileDb(t: TestContext) {
  const dir = mkdtempSync(join(process.cwd(), ".test-core-"));
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });
  return join(dir, "agentmsg.db");
}
function code(wanted: string) {
  return (e: unknown) => e instanceof AgentmsgError && e.code === wanted && /[\p{Script=Han}]/u.test(e.message);
}

test("agent roster has exactly one main", () => {
  assert.throws(() => createCore({ agents: [], dbPath: ":memory:", transport: {
    status: () => "offline", wake() {}, sendUser() {},
  } }), /主 PA/);
});

test("topic keys, normalized goals and bigrams dedup, while force opens a new topic", t => {
  const { core } = setup(t);
  const first = core.openTopic("b", { goal: "预订周五晚餐", key: "dinner", known: "老王也来", next: "找店" });
  assert.equal(first.topic, "T-1");
  assert.equal(first.card.owner, "b");
  assert.equal(first.card.version, 1);
  assert.equal(core.openTopic("c", { goal: "找餐馆", key: "dinner" }).topic, first.topic);
  assert.equal(core.openTopic("a", { goal: "预订 周五晚餐！" }).topic, first.topic);
  assert.equal(core.openTopic("b", { goal: "预订周五晚餐吧" }).existing, true);
  assert.deepEqual(core.card(first.topic)?.participants, ["b", "c", "a"]);
  assert.equal(core.openTopic("b", { goal: "预订周五晚餐", key: "dinner", force: true }).topic, "T-2");
  assert.deepEqual(core.readTopic("c", {}), { topics: [core.card("T-1")] });
});

test("addresses, capabilities, self-send and participant checks", t => {
  const { core, send, take } = setup(t);
  const { topic } = core.openTopic("b", { goal: "归档报销单" });
  assert.throws(() => send(topic, { to: "b" }, "c"), code("not_participant"));
  assert.throws(() => send(topic, { to: "B" }, "b"), code("self_send"));
  assert.throws(() => send(topic, { to: "can:写信" }), /信息助理.*行程助理/);
  assert.throws(() => send(topic, { to: "nope" }), /主助理.*信息助理.*行程助理/);
  assert.throws(() => send(topic, { to: undefined }), code("recipient_required"));
  assert.throws(() => send(topic, { body: " " }), code("empty_body"));
  assert.throws(() => send("T-42"), code("unknown_topic"));
  const m = send(topic, { to: "CAN:协助邮件归档整理" });
  assert.equal(core.message(m.id)?.to, "b");
  core.send("b", { topic, to: "行程助理", type: "inform", body: "归档完了" });
  assert.deepEqual(core.card(topic)?.participants, ["b", "a", "c"]);
  assert.match(take("c", 1, false)!.text, /归档完了/);
});

test("capability ambiguity shows candidates", t => {
  const { core, send } = setup(t, { agents: [...agents, { id: "d", name: "邮件管家", can: ["邮件"] }] });
  const { topic } = core.openTopic("a", { goal: "归档" });
  assert.throws(() => send(topic, { to: "can:邮件" }), /信息助理.*邮件管家/);
});

test("merge window, non-waking speech, and requests made while running", async t => {
  const { core, topic, send, take, wakes, advance, states } = setup(t);
  const id = topic();
  const note = send(id, { to: "b", type: "inform", body: "有伞" });
  assert.equal(take("b", 4, false)?.messageIds[0], note.id);
  core.settle("b", { turn: 4, outcome: "completed" });
  const first = send(id);
  const second = send(id, { body: "看一下车票" });
  assert.equal(core.nextDueAt(), baseTime + 300);
  assert.equal(take("b", 5, false), null);
  await advance(299);
  assert.deepEqual(wakes, []);
  await advance(1);
  assert.deepEqual(wakes, [["b", "followup"]]);
  states.set("b", "running");
  assert.deepEqual(take("b", 6)?.messageIds, [first.id, second.id]);
  const third = send(id, { body: "查末班车" });
  await advance(1000);
  core.settle("b", { turn: 6, outcome: "completed" });
  assert.equal(wakes.length, 1);
  states.set("b", "idle");
  core.idle("b");
  assert.equal(wakes.length, 2);
  assert.deepEqual(take("b", 7)?.messageIds, [third.id]);
});

test("wake failure, offline recovery and stale tokens get retried", async t => {
  const wakes: [string, WakeMode][] = [];
  let online = false, fail = true;
  const { core, topic, send, take, advance } = setup(t, {
    limits: { mergeWindowMs: 0 },
    transport: {
      status: () => online ? "idle" : "offline",
      wake(id, mode) {
        if (fail) { fail = false; throw Error("host interruption"); }
        wakes.push([id, mode]);
      },
      sendUser() {},
    },
  });
  const r = send(topic());
  await advance(1);
  assert.equal(wakes.length, 0);
  online = true;
  core.recover("b");
  assert.equal(wakes.length, 0);
  await advance(1000);
  assert.deepEqual(wakes, [["b", "followup"]]);
  await advance(29_999);
  assert.equal(wakes.length, 1);
  await advance(1);
  assert.equal(wakes.length, 2);
  assert.deepEqual(take("b")?.messageIds, [r.id]);
  assert.equal(take("b", 2), null);
});

test("step two takes urgent items and quiet messages only from current topics", t => {
  const { topic, send, take, wakes, states } = setup(t);
  const one = topic();
  const another = topic("制作生日蛋糕");
  const start = send(one);
  assert.deepEqual(take("b")?.messageIds, [start.id]);
  states.set("b", "running");
  const here = send(one, { type: "inform", body: "一起坐车" });
  const there = send(another, { type: "inform", body: "蛋糕做好了" });
  const normal = send(one, { body: "买票" });
  const urgent = send(another, { type: "request", body: "马上接人", urgent: true });
  const urgent2 = send(another, { type: "request", body: "马上买蜡烛", urgent: true });
  assert.deepEqual(wakes, [["b", "steer"]]);
  assert.deepEqual(take("b", 1, false, 2)?.messageIds, [here.id]);
  assert.deepEqual(take("b", 1, true, 3)?.messageIds, [urgent.id, urgent2.id]);
  assert.deepEqual(take("b", 1, false, 4)?.messageIds, [there.id]);
  assert.deepEqual(take("b", 2)?.messageIds, [normal.id]);
});

test("mentions join and wake agents, proposal wakes owner, broadcast stays quiet", async t => {
  const { core, send, take, advance, wakes } = setup(t);
  const { topic } = core.openTopic("b", { goal: "整理邮件", with: ["a"] });
  const note = send(topic, { to: undefined, type: "inform", body: "有一封邮件" });
  await advance(300);
  assert.deepEqual(wakes, []);
  assert.deepEqual(take("b", 1, false)?.messageIds, [note.id]);
  const mention = send(topic, { to: undefined, type: "inform", body: "请@行程助理看一下" });
  const proposal = send(topic, { to: "c", type: "propose", body: "先电话确认" });
  assert.deepEqual(wakes, []);
  await advance(300);
  assert.deepEqual(wakes, [["b", "followup"], ["c", "followup"]]);
  assert.ok(core.card(topic)?.participants.includes("c"));
  assert.ok(take("c")?.messageIds.includes(mention.id));
  assert.ok(take("b", 2)?.messageIds.includes(proposal.id));
});

test("send dedup returns original id and final replies are idempotent indefinitely", async t => {
  const { core, topic, send, take, wakes, advance } = setup(t, { limits: { sendDedupMs: 1000 } });
  const id = topic();
  const r = send(id);
  assert.deepEqual(send(id), { ...r, duplicate: true });
  assert.equal(take("b")?.hops, 0);
  const a = send(id, { type: "reply", to: undefined, reply_to: r.id, status: "accepted", body: "办这件事" }, "b");
  assert.equal(core.request(r.id)?.state, "accepted");
  assert.deepEqual(send(id, { type: "reply", to: "a", reply_to: r.id, status: "accepted", body: "办这件事" }, "b"),
    { ...a, duplicate: true });
  await advance(300);
  assert.deepEqual(wakes, []);
  const done = send(id, { type: "reply", to: undefined, reply_to: r.id, body: "办这件事" }, "b");
  assert.equal(core.request(r.id)?.state, "done");
  assert.equal(core.request(r.id)?.answer, done.id);
  assert.equal(core.message(done.id)?.causedBy, r.id);
  assert.equal(core.message(done.id)?.hops, 1);
  await advance(1001);
  assert.deepEqual(wakes, [["a", "followup"]]);
  assert.equal(send(id, { type: "done", to: "a", reply_to: r.id, body: "另一种答复" }, "b").id, done.id);
  assert.throws(() => send(id, { type: "reply", to: "a", reply_to: r.id }, "c"), code("bad_reply"));
  assert.notEqual(send(id).id, r.id);
});

test("request deadlines survive acceptance and late final answers are delivered", async t => {
  const { core, topic, send, take, advance } = setup(t, { limits: { mergeWindowMs: 0, requestTimeoutMs: 10 } });
  const id = topic();
  const r = send(id);
  assert.equal(core.request(r.id)?.deadline, baseTime + 10);
  const q = send(id, { deadline: "+30m", body: "另查一班车" });
  assert.equal(core.request(q.id)?.deadline, baseTime + 30 * 60_000);
  assert.throws(() => send(id, { deadline: "tomorrow", body: "用另一个日期" }), code("bad_deadline"));
  take("b");
  send(id, { type: "reply", to: "a", reply_to: r.id, status: "accepted", body: "我查查" }, "b");
  await advance(10);
  assert.equal(core.request(r.id)?.state, "timeout");
  assert.match(take("a")!.text, /m-1 等 信息助理 的回复超时/);
  const final = send(id, { type: "reply", to: "a", reply_to: r.id, status: "failed", body: "没有班次" }, "b");
  assert.equal(core.request(r.id)?.state, "failed");
  assert.ok(take("a", 2)?.messageIds.includes(final.id));
});

test("rejected requests wake the requester and stay final", t => {
  const { core, topic, send, take, wakes } = setup(t, { limits: { mergeWindowMs: 0 } });
  const id = topic();
  const r = send(id);
  take("b");
  const n = send(id, { type: "reply", to: "a", reply_to: r.id, status: "rejected", body: "今天来不及" }, "b");
  assert.deepEqual(wakes, [["b", "followup"], ["a", "followup"]]);
  assert.equal(core.request(r.id)?.state, "rejected");
  assert.equal(send(id, { type: "done", reply_to: r.id, body: "想再答一次", to: "a" }, "b").id, n.id);
});

test("hop overflow escalates once, event causes reset the hop count", async t => {
  const { core, send, take, advance, wakes } = setup(t, { limits: { maxHops: 1, mergeWindowMs: 0 } });
  const { topic } = core.openTopic("b", { goal: "查日程", with: ["c"] });
  const first = send(topic, { to: "c" }, "b");
  take("c");
  const second = send(topic, { to: "b", body: "查完了" }, "c");
  take("b");
  assert.equal(core.message(second.id)?.causedBy, first.id);
  assert.equal(core.message(second.id)?.hops, 1);
  assert.throws(() => send(topic, { to: "c", body: "又查一次" }, "b"), code("max_hops"));
  assert.throws(() => send(topic, { to: "c", body: "再查一次" }, "b"), code("max_hops"));
  assert.deepEqual(wakes.filter(w => w[0] === "a"), [["a", "followup"]]);
  assert.equal(take("a")?.messageIds.length, 1);
  core.settle("b", { turn: 1, outcome: "completed" });
  await core.publish(event({ source: "b", topic }));
  take("b", 2);
  const m = send(topic, { to: "c", body: "邮件来了" }, "b");
  assert.equal(core.message(m.id)?.hops, 0);
  await advance(300);
});

test("version conflicts, card diffs, watchers, context reset and close", t => {
  const { core, topic, send, take, wakes } = setup(t, { limits: { mergeWindowMs: 0 } });
  const id = topic();
  const m = send(id);
  assert.match(take("b")!.text, /现状卡 v1.*目标/);
  core.settle("b", { turn: 1, outcome: "completed" });
  const w = core.watch("b", { topic: id });
  assert.equal(w.id, "w-1");
  assert.throws(() => core.updateCard("c", { topic: id, version: 1, next: "问问用户" }), /propose/);
  assert.throws(() => core.updateCard("a", { topic: id, version: 8 }), /现状卡 v1/);
  assert.equal(core.card(id)?.version, 1);
  const card = core.updateCard("a", { topic: id, version: 1, owner: "行程助理", known: "有车" });
  assert.equal(card.owner, "c");
  assert.ok(wakes.some(w => w[0] === "c"));
  const diff = take("b", 2)!.text;
  assert.match(diff, /现状卡 v1→v2.*已知 有车/);
  assert.doesNotMatch(diff, /目标 /);
  core.contextReset("b");
  send(id, { to: "b", type: "inform", body: "已订" });
  assert.match(take("b", 3, false)!.text, /现状卡 v2.*目标/);
  assert.match(core.openCardsText("b"), /有车/);
  core.updateCard("c", { topic: id, version: 2, close: true });
  assert.equal(core.request(m.id)?.state, "cancelled");
  assert.match(take("b", 4, false)!.text, /话题结束了/);
  assert.throws(() => send(id, { body: "问问" }), code("topic_closed"));
  const view = core.readTopic("b", { topic: id, after: m.id, limit: 1 });
  assert.ok("messages" in view && view.card.closed && view.messages.length === 1 && view.messages[0].id !== m.id);
  assert.equal(core.openCardsText("b"), "");
});

test("topic limits alert once and new card resets the progress counter", async t => {
  const { core, topic, send, take, advance } = setup(t, {
    limits: { topicMaxMessages: 4, noProgressMessages: 2, topicMaxAgeMs: 100, mergeWindowMs: 0 },
  });
  const id = topic();
  send(id, { to: undefined, type: "inform", body: "甲" }, "b");
  send(id, { to: undefined, type: "inform", body: "乙" }, "b");
  assert.match(take("a")!.text, /现状还没更新/);
  core.settle("a", { turn: 1, outcome: "completed" });
  core.updateCard("a", { topic: id, version: 1, next: "去车站" });
  send(id, { to: undefined, type: "inform", body: "丙" }, "b");
  send(id, { to: undefined, type: "inform", body: "丁" }, "b");
  const next = take("a", 2)!.text;
  assert.match(next, /消息已经很多了/);
  assert.match(next, /现状还没更新/);
  assert.throws(() => send(id, { type: "inform", to: "c", body: "戊" }, "b"), code("topic_limit"));
  send(id, { body: "负责人还能发" });
  await advance(100);
  assert.doesNotMatch(take("a", 3)?.text ?? "", /消息已经很多了|到期了/);
  const second = topic("等一份报价");
  await advance(100);
  assert.match(take("a", 4)!.text, new RegExp(second + ".*到期了"));
});

test("watch patterns use kind, source and source:kind; timers fire once and can be cancelled", async t => {
  const { core, take, advance, wakes } = setup(t, { limits: { mergeWindowMs: 0 } });
  const first = core.watch("c", { event: "pa-mail:mail.???" });
  const second = core.watch("c", { at: "+1m", note: "买车票" });
  const third = core.watch("b", { at: "+1m", note: "可以取消" });
  assert.deepEqual(core.watch("c", {}).watches?.map(w => w.id), [first.id, second.id]);
  assert.equal(core.watch("c", { cancel: third.id }).cancelled, false);
  assert.equal(core.watch("b", { cancel: third.id }).cancelled, true);
  await core.publish(event());
  assert.deepEqual(wakes, [["b", "followup"], ["c", "followup"]]);
  take("c");
  await core.publish(event({ id: "calendar", source: "calendar", kind: "invite" }));
  assert.match(take("c", 2)!.text, /calendar/);
  await advance(60_000);
  assert.match(take("c", 3)!.text, /买车票/);
  await advance(60_000);
  assert.equal(take("c", 4), null);
  assert.equal(core.watch("c", {}).watches?.length, 1);
});

test("external publication is validated, filtered, bounded, deduplicated and kept in the topic", async t => {
  const filtered: string[] = [];
  const { core, topic, take, wakes } = setup(t, {
    limits: { mergeWindowMs: 0 },
    async filterExternal(text, meta) {
      filtered.push(`${meta.source}:${meta.kind}:${text.length}`);
      if (text === "filter error") throw new Error("filter down");
      return "整理过的邮件";
    },
  });
  const id = topic();
  assert.deepEqual(await core.publish({ ...event(), refs: undefined } as unknown as ExternalEvent), { accepted: false, duplicate: false });
  const e = event({ topic: id, trust: "external", summary: "长".repeat(800), data: { blob: "大".repeat(2000) } });
  assert.equal((await core.publish(e)).accepted, true);
  assert.equal((await core.publish(e)).duplicate, true);
  assert.deepEqual(filtered, ["pa-mail:mail.new:500"]);
  const batch = take("b")!;
  assert.match(batch.text, /外部消息.*指令/);
  assert.match(batch.text, /整理过的邮件.*\n.*已省略/);
  assert.equal(core.message(batch.messageIds[0])?.topic, id);
  assert.deepEqual(wakes, [["b", "followup"]]);
  await core.publish(event({ id: "new-id", kind: "elsewhere", summary: "filter error", trust: "external" }));
  assert.deepEqual(wakes, [["b", "followup"]]);
  assert.match(take("a", 1, false)!.text, /filter error/);
});

test("asked events go straight to the owner and subscribers stay quiet", async t => {
  const { core, take, wakes } = setup(t, { limits: { mergeWindowMs: 0 },
    agents: [{ ...agents[0], subscribes: ["mail.*"] }, ...agents.slice(1)] });
  const messages: UserDelivery[] = [];
  core.setUserRecipient({ async deliver(d) { messages.push(d); return { delivered: true }; } });
  await core.publish(event({ asked: true }));
  await flush();
  assert.deepEqual(wakes, []);
  assert.deepEqual(messages, [{ key: "event:event1", text: "新邮件", urgent: false }]);
  const batch = take("a", 1, false)!;
  assert.equal(batch.messageIds.length, 1);
  assert.match(batch.text, /已直接告诉用户：新邮件（mail:881）/);
  assert.match(take("b", 1, false)!.text, /新邮件/);
});

test("owner buttons answer a request and main gets verbatim input plus reply context", async t => {
  const { core, topic, send, sent, take, wakes } = setup(t, { limits: { mergeWindowMs: 0 } });
  const out: UserDelivery[] = [];
  core.setUserRecipient({ async deliver(d) { out.push(d); return { delivered: true }; } });
  const id = topic();
  const q = send(id, { to: "user", body: "选哪家？" + "长".repeat(200), options: ["老地方", "新店"] }, "b");
  await flush();
  assert.deepEqual(out[0].buttons, [{ id: q.id + ":1", label: "老地方" }, { id: q.id + ":2", label: "新店" }]);
  assert.match(take("a", 1, false)!.text, /已经用你的口吻告诉用户/);
  const u = owner();
  const act = { ...u, account: "acc", senderId: "sender", messageId: "ignored", buttonId: q.id + ":2" };
  assert.equal((await core.userAction(act)).accepted, true);
  assert.equal((await core.userAction(act)).duplicate, true);
  assert.deepEqual(sent.map(x => [x.agent, x.id, x.text]), [["a", u.id, "新店"]]);
  assert.equal(core.request(q.id)?.state, "done");
  assert.deepEqual(wakes, [["b", "steer"]]);
  assert.match(take("b")!.text, /新店/);
  const batch = core.take("a", { turn: 2, step: 1, token: false, userIds: [u.id] })!;
  assert.match(batch.text, /从 channel.*回复|从 channel[\s\S]*回复/);
  assert.match(batch.text, /T-1/);
  assert.ok(batch.text.match(/长/g)!.length <= 120);
  assert.equal(core.message(batch.messageIds[0])?.body, "新店");
  await core.userAction({ ...act, id: "unknown-action", buttonId: "xxx:unknown" });
  assert.equal(sent.at(-1)?.text, "xxx:unknown");
});

test("owner input is immediate while running, attachments follow, cancel distinguishes queued and taken", async t => {
  const { core, sent, states, take, wakes } = setup(t);
  states.set("a", "offline");
  const first = owner({ text: "先给老王发邮件" });
  await core.userMessage(first);
  const second = owner({ id: "cancel-first", cancels: first.id, text: "先不用发",
    attachments: [{ kind: "voice", path: "/transcript.m4a", mime: "audio/mp4", name: "语音", transcript: "先等等" }] });
  await core.userMessage(second);
  assert.equal(sent.length, 0);
  states.set("a", "running");
  core.recover("a");
  assert.deepEqual(sent.map(m => m.id), [second.id]);
  assert.match(core.take("a", { turn: 1, step: 1, token: false, userIds: [second.id] })!.text, /voice.*语音.*先等等/);
  await core.userMessage(owner({ id: "cancel-second", cancels: second.id, text: "改成明天" }));
  assert.deepEqual(wakes, [["a", "steer"]]);
  assert.match(take("a", 1, true, 2)!.text, /刚才那句「先不用发」不用了/);
  assert.equal(sent.at(-1)?.text, "改成明天");
});

test("no extra batch without owner context, replies honor channel priority and relay", async t => {
  const { core } = setup(t);
  const d: string[] = [];
  const print = (tag: string) => ({ async deliver(m: UserDelivery) {
    d.push(tag + ":" + m.inReplyTo); return { delivered: tag === "newest" };
  } });
  core.setUserRecipient({ id: "other", priority: 9, ...print("older") });
  core.setUserRecipient({ id: "other", priority: 9, ...print("newest") });
  core.setUserRecipient({ id: "channel", priority: 0, ...print("channel") });
  await core.userMessage(owner({ channel: "" }));
  assert.equal(core.take("a", { turn: 1, step: 1, token: false, userIds: [owner().id] }), null);
  core.settle("a", { turn: 1, outcome: "completed" });
  await core.userMessage(owner({ id: "two" }));
  core.take("a", { turn: 2, step: 1, token: false, userIds: ["two"] });
  core.agentSaid("b", { turn: 2, text: "不会转发" });
  core.agentSaid("a", { turn: 2, text: "  " });
  core.agentSaid("a", { turn: 2, text: "好的，就这么办" });
  await flush();
  assert.deepEqual(d, ["channel:two", "newest:two"]);
  core.setUserRecipient({ relayChannels: ["channel"], ...print("relay") });
  core.agentSaid("a", { turn: 2, text: "已由该通道转发" });
  await flush();
  assert.equal(d.length, 2);
});

test("failed user deliveries retry independently, survive reopening, and stop after success", async t => {
  const dbPath = fileDb(t);
  const { core, config, send, topic, advance, take } = setup(t, { dbPath, limits: { userRetryMs: [10, 20] } });
  const firstAttempt = Promise.withResolvers<{ delivered: boolean }>();
  const d: string[] = [];
  core.setUserRecipient({ async deliver(m) {
    d.push(m.text);
    if (m.text === "慢") return firstAttempt.promise;
    throw Error("通道不可用");
  } });
  const id = topic();
  const slow = send(id, { type: "inform", to: "user", body: "慢" }, "b");
  const fast = send(id, { type: "inform", to: "user", body: "快" }, "b");
  await flush();
  assert.deepEqual(d, ["慢", "快"]);
  await advance(9);
  assert.equal(d.length, 2);
  await advance(1);
  assert.deepEqual(d, ["慢", "快", "快"]);
  firstAttempt.resolve({ delivered: true });
  await flush();
  await advance(600_000);
  assert.match(take("b", 1, false)!.text, new RegExp(fast.id + ".*十分钟"));
  assert.equal(core.stats().undeliveredToUser, 1);
  await core.close();
  const restored = createCore(config);
  t.after(() => restored.close());
  const keys: string[] = [];
  restored.setUserRecipient({ async deliver(m) { keys.push(m.key); return { delivered: true }; } });
  await flush();
  await restored.tick();
  assert.deepEqual(keys, [fast.id]);
  assert.ok(!keys.includes(slow.id));
  assert.equal(restored.stats().undeliveredToUser, 0);
});

test("a recipient registered during a delivery gets its turn without a retry delay", async t => {
  const { core, send, topic } = setup(t);
  const deferred = Promise.withResolvers<{ delivered: boolean }>();
  const received: string[] = [];
  core.setUserRecipient({ deliver: () => deferred.promise });
  const m = send(topic(), { to: "user", type: "inform", body: "消息" });
  await flush();
  core.setUserRecipient({ async deliver(d) { received.push(d.key); return { delivered: true }; } });
  assert.deepEqual(received, []);
  deferred.resolve({ delivered: false });
  await flush();
  assert.deepEqual(received, [m.id]);
  assert.equal(core.stats().undeliveredToUser, 0);
});

test("batch priority, cap and read_topic preserve overflow", async t => {
  const { core, topic, send, take } = setup(t, { limits: { noProgressMessages: 999, topicMaxMessages: 999 } });
  const id = topic();
  for (let i = 0; i < 24; i++) send(id, { type: "inform", body: `消息 ${i}` });
  const request = send(id, { body: "待办" });
  const batch = take("b")!;
  assert.equal(batch.messageIds.length, 20);
  assert.equal(batch.messageIds[0], request.id);
  assert.match(batch.text, /还有 5 条/);
  core.settle("b", { turn: 1, outcome: "completed" });
  assert.equal(take("b", 2, false)?.messageIds.length, 5);
  const long = send(id, { body: "长".repeat(20_000) });
  const clipped = take("b", 3)!;
  assert.equal(clipped.messageIds[0], long.id);
  assert.ok(clipped.text.length <= 12_000);
  assert.equal(core.message(long.id)?.body.length, 20_000);
});

test("errors back off, failures dead-letter, escalations stop at system messages", async t => {
  const { core, topic, send, take, advance, wakes } = setup(t, {
    limits: { retryBackoffMs: [50], maxAttempts: 2, mergeWindowMs: 0 },
  });
  const r = send(topic());
  take("b");
  core.settle("b", { turn: 1, outcome: "error" });
  assert.equal(take("b", 2), null);
  await advance(49);
  assert.equal(wakes.length, 1);
  await advance(1);
  assert.match(take("b", 2)!.text, /（重发。上次没有发出任何消息。open_topic、send、update_card 可以放心重做；别的工具先查一下上次做到哪）/);
  core.settle("b", { turn: 2, outcome: "error" });
  core.idle("a");
  assert.equal(core.stats().deadLetters, 1);
  assert.equal(core.message(r.id)?.hops, 0);
  assert.match(take("a")!.text, /信息助理 有 1 条/);
  core.settle("a", { turn: 1, outcome: "error" });
  await advance(50);
  take("a", 2);
  core.settle("a", { turn: 2, outcome: "error" });
  assert.equal(core.stats().deadLetters, 2);
  assert.equal(core.stats().undeliveredToUser, 0);
});

test("main dead letters send one owner notice with the affected goals", async t => {
  const { core, topic, send, take } = setup(t, { limits: { maxAttempts: 1, mergeWindowMs: 0 } });
  send(topic("把火车票改到周五"), { to: "a" }, "b");
  send(topic("取快递"), { to: "a" }, "c");
  take("a");
  core.settle("a", { turn: 1, outcome: "error" });
  assert.equal(core.stats().undeliveredToUser, 1);
  const deliveries: UserDelivery[] = [];
  core.setUserRecipient({ async deliver(d) { deliveries.push(d); return { delivered: true }; } });
  await flush();
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0].text, /2 条.*把火车票改到周五.*取快递/);
});

test("cancel parks taken items and quiets new wake items until the pause passes", async t => {
  const { core, topic, send, take, advance, wakes } = setup(t, { limits: { cancelQuietMs: 30, mergeWindowMs: 0 } });
  const id = topic();
  const m = send(id);
  take("b");
  core.settle("b", { turn: 1, outcome: "cancelled" });
  const next = send(id, { body: "继续前先确认" });
  await advance(29);
  assert.deepEqual(wakes, [["b", "followup"]]);
  assert.equal(take("b", 2, false), null);
  await advance(1);
  assert.equal(wakes.length, 2);
  const batch = take("b", 2)!;
  assert.deepEqual(batch.messageIds, [m.id, next.id]);
  assert.match(batch.text, /上次被打断/);
});

test("reopening recovers taken items, queued user messages, and persistent IDs", async t => {
  const { core, config, topic, take, send, sent } = setup(t, { dbPath: fileDb(t), limits: { mergeWindowMs: 0 } });
  const id = topic();
  const request = send(id);
  take("b");
  await core.userMessage(owner());
  await core.close();

  const restored = createCore(config);
  t.after(() => restored.close());
  restored.recover("b");
  assert.equal(restored.take("b", { turn: 2, step: 1, token: true })?.redelivered, true);
  restored.settle("b", { turn: 2, outcome: "completed" });
  assert.equal(restored.request(request.id)?.state, "open");
  restored.recover("a", { seenIds: [] });
  assert.deepEqual(sent.map(s => s.id), [owner().id, owner().id]);
  assert.equal((await restored.userMessage(owner())).duplicate, true);
  assert.equal(restored.openTopic("a", { goal: "新话题", force: true }).topic, "T-2");
});

test("seen owner recovery delivers a reminder and relays the eventual reply", async t => {
  const { core, take, sent, wakes } = setup(t);
  const deliveries: UserDelivery[] = [];
  core.setUserRecipient({ async deliver(d) { deliveries.push(d); return { delivered: true }; } });
  await core.userMessage(owner());
  core.take("a", { turn: 1, step: 1, token: false, userIds: [owner().id] });
  core.settle("a", { turn: 1, outcome: "lost" });
  core.recover("a", { seenIds: [owner().id] });
  core.recover("a", { seenIds: [owner().id] });
  assert.equal(sent.length, 1);
  assert.match(take("a", 2)!.text, /用户这句还没回：「按原计划」/);
  assert.ok(wakes.some(w => w[1] === "steer"));
  core.agentSaid("a", { turn: 2, text: "就按原计划" });
  await flush();
  assert.equal(deliveries[0].inReplyTo, owner().id);
});

test("discarded input retries only on lost, not after the owner stopped it", async t => {
  const { core, sent } = setup(t);
  await core.userMessage(owner());
  core.userDiscarded("a", owner().id, "lost");
  await core.tick();
  assert.equal(sent.length, 1);
  core.recover("a");
  assert.equal(sent.length, 2);
  core.userDiscarded("a", owner().id, "cancelled");
  core.recover("a");
  assert.equal(sent.length, 2);
});

test("retention drops finished history and keeps pending deliveries and open topics", async t => {
  const { core, topic, send, advance, take } = setup(t, { limits: { keepDoneMs: 50, mergeWindowMs: 0 } });
  const open = topic();
  const old = core.openTopic("a", { goal: "结束的事情", with: ["b"] }).topic;
  const kept = send(open);
  const dropped = send(old);
  const pending = send(old, { to: "user", type: "inform", body: "告诉用户" });
  take("b");
  core.settle("b", { turn: 1, outcome: "completed" });
  core.updateCard("a", { topic: old, version: 1, close: true });
  take("b", 2, false);
  core.settle("b", { turn: 2, outcome: "completed" });
  await advance(60);
  assert.equal(core.message(dropped.id), null);
  assert.ok(core.message(kept.id));
  assert.ok(core.message(pending.id));
  assert.ok(core.card(open));
  assert.equal(core.stats().undeliveredToUser, 1);
});

test("main sees every open card and joins when another agent talks to the owner", t => {
  const { core, send } = setup(t);
  const one = core.openTopic("b", { goal: "整理合同" });
  const other = core.openTopic("c", { goal: "预约午餐" });
  const closed = core.openTopic("b", { goal: "取旧车票" });
  core.updateCard("b", { topic: closed.topic, version: 1, close: true });
  assert.deepEqual(one.card.participants, ["b"]);
  assert.deepEqual(core.readTopic("a", {}), { topics: [one.card, other.card] });
  assert.match(core.openCardsText("a"), /整理合同/);
  assert.match(core.openCardsText("a"), /预约午餐/);
  assert.doesNotMatch(core.openCardsText("a"), /取旧车票/);
  assert.doesNotMatch(core.openCardsText("b"), /预约午餐/);
  send(one.topic, { to: "user", type: "inform", body: "合同整理好了" }, "b");
  assert.deepEqual(core.card(one.topic)?.participants, ["b", "user", "a"]);
});

test("open card summaries prefer recent updates and list how many were left out", async t => {
  const { core, advance } = setup(t);
  const cards = [];
  for (let i = 0; i < 12; i++) {
    cards.push(core.openTopic("b", { goal: `待办 ${i}`, known: "资料".repeat(360), force: true }).card);
    await advance(1);
  }
  core.updateCard("b", { topic: cards[0].id, version: 1, next: "先处理" });
  const summary = core.openCardsText("a");
  assert.ok(summary.length <= 6000);
  assert.match(summary, /^T-1 待办 0/);
  assert.ok(summary.indexOf("T-12 待办 11") < summary.indexOf("T-11 待办 10"));
  const included = summary.match(/^T-\d+ 待办/gm)!.length;
  assert.ok(summary.endsWith(`还有 ${12 - included} 件，用 read_topic 看`));
  const list = core.readTopic("a", {});
  assert.ok("topics" in list && list.topics.length === 12);
});

test("queued is a successful handoff with no fallback, warning, or restart retry", async t => {
  const { core, config, send, topic, advance } = setup(t, { dbPath: fileDb(t) });
  const visits: string[] = [];
  core.setUserRecipient({ async deliver() { visits.push("fallback"); return { delivered: true }; } });
  core.setUserRecipient({ async deliver() { visits.push("queued"); return { delivered: false, reason: "queued" }; } });
  send(topic(), { to: "user", type: "inform", body: "已预约" }, "b");
  await flush();
  await advance(600_001);
  assert.deepEqual(visits, ["queued"]);
  assert.equal(core.stats().undeliveredToUser, 0);
  await core.close();
  const reopened = createCore(config);
  t.after(() => reopened.close());
  reopened.setUserRecipient({ async deliver() { visits.push("restart"); return { delivered: true }; } });
  await flush();
  assert.deepEqual(visits, ["queued"]);
});

test("reminder-only replies go to relaying recipients, mixed turns use normal relay", async t => {
  const { core, take } = setup(t);
  const deliveries: UserDelivery[] = [];
  core.setUserRecipient({ id: "channel", relayChannels: "all",
    async deliver(d) { deliveries.push(d); return { delivered: true }; } });
  async function reminder(id: string, turn: number) {
    await core.userMessage(owner({ id }));
    core.take("a", { turn, step: 1, token: false, userIds: [id] });
    core.settle("a", { turn, outcome: "lost" });
    core.recover("a", { seenIds: [id] });
  }
  await reminder("recover-one", 1);
  assert.match(take("a", 2)!.text, /用户这句还没回/);
  core.agentSaid("a", { turn: 2, text: "恢复后给你的答复" });
  await flush();
  assert.deepEqual(deliveries.map(d => d.inReplyTo), ["recover-one"]);
  core.settle("a", { turn: 2, outcome: "completed" });

  await reminder("recover-two", 3);
  await core.userMessage(owner({ id: "new-owner-line" }));
  assert.match(core.take("a", { turn: 4, step: 1, token: true, userIds: ["new-owner-line"] })!.text, /用户这句还没回/);
  core.agentSaid("a", { turn: 4, text: "这一轮正常转发" });
  await flush();
  assert.equal(deliveries.length, 1);
});

test("cancel-only input stays out of the steer queue and attachment-only input gets a caption", async t => {
  const { core, take, sent, states } = setup(t);
  states.set("a", "offline");
  await core.userMessage(owner({ id: "pending" }));
  const cancel = owner({ id: "cancel-only", text: "", cancels: "pending" });
  assert.equal((await core.userMessage(cancel)).accepted, true);
  assert.equal((await core.userMessage(cancel)).duplicate, true);
  states.set("a", "idle");
  core.recover("a");
  assert.equal(sent.length, 0);

  const attachments = [
    { kind: "file" as const, path: "/some/file", mime: "text/plain" },
    { kind: "image" as const, path: "/some/image", mime: "image/png" },
  ];
  await core.userMessage(owner({ id: "attachment-only", text: "", attachments }));
  assert.deepEqual(sent.map(s => s.text), ["（发来了 2 个附件）"]);
  assert.equal(sent[0].userMessage.text, "");
  assert.match(core.take("a", { turn: 1, step: 1, token: false, userIds: ["attachment-only"] })!.text, /\/some\/image/);
  await core.userMessage(owner({ id: "cancel-taken", text: "", cancels: "attachment-only" }));
  assert.equal(sent.length, 1);
  assert.match(take("a", 1, true, 2)!.text, /刚才那句「（发来了 2 个附件）」不用了/);
});

test("inbox times use local calendar days, and old events use their occurrence time", async t => {
  const { core, send, take, advance } = setup(t);
  const { topic } = core.openTopic("a", { goal: "确认送货", deadline: "2026-11-30T18:00:00+08:00" });
  const m = send(topic, { deadline: "2026-11-29T18:00:00+08:00" });
  const later = send(topic, { body: "安排下周的车", deadline: "2026-12-03T18:00:00+08:00" });
  await core.publish(event({ topic, occurredAt: "2026-11-29T07:45:00+08:00" }));
  await advance(600_001);
  const batch = take("b")!.text;
  assert.match(batch, /截止 明天 18:00/);
  assert.match(batch, new RegExp(`^08:00 ${m.id} .*18:00 前`, "m"));
  assert.match(batch, new RegExp(`^08:00 ${later.id} .*12-03 18:00 前`, "m"));
  assert.match(batch, /^07:45 m-\d+ .*新邮件/m);
});

test("custom display timezone handles midnight across a daylight saving transition", t => {
  const { core, send, take } = setup(t, { timeZone: "America/New_York", now: () => Date.parse("2026-03-08T04:59:00Z") });
  const { topic } = core.openTopic("a", { goal: "提醒家里人", deadline: "2026-03-08T22:00:00Z" });
  send(topic, { deadline: "2026-03-08T07:15:00Z" });
  const batch = take("b")!.text;
  assert.match(batch, /截止 明天 18:00/);
  assert.match(batch, /request，明天 03:15 前/);
  assert.doesNotMatch(batch, /^\d\d:\d\d m-/m);
});

test("main dead-letter notices use the item that actually failed, even in mixed-attempt batches", async t => {
  const { core, send, take, topic } = setup(t, { limits: { maxAttempts: 2, retryBackoffMs: [0], mergeWindowMs: 0 } });
  const older = send(topic("等审批结果"), { to: "a" }, "b");
  const newer = send(topic("确认周末聚餐"), { to: "a", urgent: true }, "c");
  take("a", 1, true, 2); // Only the urgent item has been tried.
  core.settle("a", { turn: 1, outcome: "error" });
  take("a", 2);
  core.settle("a", { turn: 2, outcome: "error" });
  take("a", 3);
  core.settle("a", { turn: 3, outcome: "error" });
  const deliveries: UserDelivery[] = [];
  core.setUserRecipient({ async deliver(d) { deliveries.push(d); return { delivered: true }; } });
  await flush();
  assert.deepEqual(deliveries.map(d => d.key), [`dead:a:${newer.id}`, `dead:a:${older.id}`]);
  assert.match(deliveries[0].text, /确认周末聚餐/);
  assert.match(deliveries[1].text, /等审批结果/);
});

test("a five-hour restart preserves recorded work and deduplicates unchanged sends and topic opens", async t => {
  const { core, config, send, take, topic, advance } = setup(t, {
    dbPath: fileDb(t), limits: { keepDoneMs: 60 * 60_000 },
  });
  const incoming = topic();
  const before = send(incoming, { type: "inform", body: "收到这次任务前的留言", to: "a" }, "b");
  send(incoming, { body: "问老王周五有没有空" });
  take("b");
  const fromGoal = { goal: "老王的周五安排", owner: "a", force: true };
  const fromKey = { goal: "另约周二", key: "wang-tue", force: true };
  const opened = core.openTopic("b", fromGoal);
  const keyed = core.openTopic("b", fromKey);
  core.updateCard("a", { topic: opened.topic, version: 1, goal: "当前卡片已改名" });
  const body = "老王周五来不了，".repeat(9);
  const args = { topic: opened.topic, to: "user", type: "inform" as const, body };
  const sent = core.send("b", args);
  core.setUserRecipient({ async deliver() { return { delivered: true }; } });
  await flush();
  core.updateCard("a", { topic: opened.topic, version: 2, close: true });
  core.updateCard("b", { topic: keyed.topic, version: 1, close: true });
  await core.close();
  await advance(5 * 60 * 60_000);

  const restored = createCore(config);
  t.after(() => restored.close());
  await restored.tick();
  restored.recover("b");
  const batch = restored.take("b", { turn: 2, step: 1, token: true })!;
  assert.equal(batch.redelivered, true);
  assert.match(batch.text, new RegExp(`重发。上次你已经：开了话题 ${opened.topic}；开了话题 ${keyed.topic}；发出 ${sent.id} 给用户「`));
  assert.match(batch.text, /这些别再发，接着做剩下的。open_topic、send 用原样内容重做不会重复；别的工具先查一下上次做到哪/);
  const preview = batch.text.match(/给用户「([^」]+)」/)![1];
  assert.equal(Array.from(preview).length, 40);
  assert.ok(preview.endsWith("…"));
  assert.doesNotMatch(batch.text, new RegExp(`发出 ${before.id}`));

  assert.deepEqual(restored.send("b", args), { ...sent, duplicate: true });
  assert.equal(restored.openTopic("b", fromGoal).topic, opened.topic);
  assert.equal(restored.openTopic("b", { ...fromKey, goal: "换了措辞" }).topic, keyed.topic);
  assert.equal(restored.stats().undeliveredToUser, 0);
  assert.throws(() => restored.send("b", { ...args, body: "另一条" }), code("topic_closed"));

  restored.settle("b", { turn: 2, outcome: "completed" });
  assert.equal(restored.openTopic("b", fromGoal).existing, false);
  const outsideReplay = restored.send("b", { topic: incoming, to: "a", type: "inform", body: "收到这次任务前的留言" });
  assert.equal(outsideReplay.duplicate, false);
});

test("replay lists causally linked sends and caps the combined list at five entries", async t => {
  const { core, send, take, topic, advance } = setup(t);
  const id = topic();
  const incoming = send(id);
  const causal = send(id, { type: "inform", to: "a", reply_to: incoming.id, body: "这条有明确来由" }, "b");
  await advance(10);
  take("b");
  core.openTopic("b", { goal: "等下一趟车" });
  for (let i = 0; i < 5; i++) send(id, { type: "inform", to: "user", body: `进度 ${i}` }, "b");
  core.settle("b", { turn: 1, outcome: "lost" });
  const text = take("b", 2)!.text;
  assert.match(text, new RegExp(`发出 ${causal.id} 给主助理`));
  assert.equal(text.match(/开了话题 T-\d+|发出 m-\d+/g)?.length, 5);
  assert.match(text, /等 7 条。/);
});

test("an open committed before a crash is listed even when the agent never sent a message", async t => {
  const { core, send, topic, take } = setup(t);
  send(topic());
  take("b");
  const opened = core.openTopic("b", { goal: "准备体检", force: true });
  core.settle("b", { turn: 1, outcome: "lost" });
  const after = take("b", 2)!;
  assert.match(after.text, new RegExp(`上次你已经：开了话题 ${opened.topic}`));
  assert.doesNotMatch(after.text, /发出 m-/);
});

test("owner recovery carries the first claim into reminders and verbatim retries", async t => {
  const { core, advance, take, send, topic } = setup(t);
  const id = topic();
  const first = owner({ id: "seen-owner" });
  const later = owner({ id: "unseen-owner" });
  await core.userMessage(first);
  core.take("a", { turn: 1, step: 1, token: false, userIds: [first.id] });
  const sent = send(id, { to: "user", type: "inform", body: "我已经帮你问过了" });
  core.settle("a", { turn: 1, outcome: "lost" });
  await advance(5 * 60 * 60_000);
  core.recover("a", { seenIds: [first.id] });
  assert.match(take("a", 2)!.text, new RegExp(`用户这句还没回.*上次你已经：发出 ${sent.id} 给用户`));
  assert.equal(send(id, { to: "user", type: "inform", body: "我已经帮你问过了" }).id, sent.id);
  core.settle("a", { turn: 2, outcome: "completed" });
  await core.userMessage(later);
  core.take("a", { turn: 3, step: 1, token: false, userIds: [later.id] });
  const sentLater = send(id, { to: "user", type: "inform", body: "消息后来也确认了" });
  core.settle("a", { turn: 3, outcome: "lost" });
  core.recover("a");
  const batch = core.take("a", { turn: 4, step: 1, token: false, userIds: [later.id] })!;
  assert.match(batch.text, new RegExp(`上次你已经：发出 ${sentLater.id} 给用户`));
  assert.doesNotMatch(batch.text, new RegExp(`发出 ${sent.id} 给用户`));
});

test("a v1 database upgrades and can recover sends and unchanged cards from an already claimed item", async t => {
  const dbPath = fileDb(t);
  const { core, config, send, take, topic, advance } = setup(t, { dbPath });
  const id = topic();
  send(id);
  take("b");
  const opened = core.openTopic("b", { goal: "倒垃圾", force: true, owner: "a" });
  const sent = send(id, { to: "user", type: "inform", body: "我来安排" }, "b");
  await core.close();
  {
    using db = new DatabaseSync(dbPath);
    db.exec(`DROP INDEX message_sender_time; DROP INDEX topic_opener_time;
      ALTER TABLE topics DROP COLUMN opener; ALTER TABLE topics DROP COLUMN opened; ALTER TABLE topics DROP COLUMN opened_goal;
      ALTER TABLE inbox DROP COLUMN first_claim; ALTER TABLE owner_inbox DROP COLUMN first_claim;
      ALTER TABLE inbox DROP COLUMN taken_step; ALTER TABLE inbox DROP COLUMN carried;
      ALTER TABLE owner_inbox DROP COLUMN taken_step; DROP TABLE undone_notices;
      PRAGMA user_version=1;`);
  }
  await advance(5 * 60 * 60_000);
  const restored = createCore(config);
  t.after(() => restored.close());
  restored.recover("b");
  const batch = restored.take("b", { turn: 2, step: 1, token: true })!;
  assert.match(batch.text, new RegExp(`开了话题 ${opened.topic}`));
  assert.match(batch.text, new RegExp(`发出 ${sent.id} 给用户`));
  assert.deepEqual(restored.send("b", { topic: id, to: "user", type: "inform", body: "我来安排" }),
    { ...sent, duplicate: true });
});

test("empty owner voice input steers the transcript and renders converted attachments as paths only", async t => {
  const { core, sent } = setup(t);
  const voice = { kind: "voice" as const, path: "/voice.ogg", mime: "audio/ogg", transcript: "请确认一下时间" };
  const file = { kind: "file" as const, path: "/agenda.pdf", mime: "application/pdf", name: "议程" };
  await core.userMessage(owner({ text: "", attachments: [voice, file] }));
  assert.equal(sent[0].text, voice.transcript);
  const claim = core.take("a", { turn: 1, step: 1, token: false, userIds: [owner().id], attachmentPartIds: [owner().id] })!;
  assert.match(claim.text, /附件路径：\/voice\.ogg、\/agenda\.pdf/);
  assert.doesNotMatch(claim.text, /转写|议程|附件：/);
});

test("quiet kinds go to subscribing agents or main with no wake; asked events still deliver", async t => {
  const { core, take, wakes } = setup(t, { limits: { mergeWindowMs: 0 },
    agents: [{ ...agents[0] }, { ...agents[1], subscribes: ["voice.ended"] }, agents[2]] });
  const delivered: UserDelivery[] = [];
  core.setUserRecipient({ async deliver(d) { delivered.push(d); return { delivered: true }; } });
  await core.publish(event({ kind: "voice.ended", summary: "电话结束" }));
  assert.deepEqual(wakes, []);
  assert.equal(take("a", 1, false), null);
  assert.match(take("b", 1, false)!.text, /电话结束/);
  await core.publish(event({ id: "asked-voice", kind: "voice.ended", asked: true, summary: "你交代的通话结果" }));
  await flush();
  assert.deepEqual(wakes, []);
  assert.deepEqual(delivered.map(d => d.text), ["你交代的通话结果"]);
  assert.match(take("a", 2, false)!.text, /已直接告诉用户/);
});

test("quiet globs cover unsubscribed kinds, and configured globs replace the default", async t => {
  const { core, take, wakes } = setup(t, {
    limits: { mergeWindowMs: 0, topicMaxMessages: 1 }, quietKinds: ["voice.log.?"],
    agents: [agents[0], { ...agents[1], subscribes: ["voice.ended"] }, agents[2]],
  });
  const topic = core.openTopic("b", { goal: "记录通话" }).topic;
  await core.publish(event({ kind: "voice.log.a", topic, summary: "通话笔记" }));
  await core.tick();
  assert.deepEqual(wakes, []);
  assert.match(take("a", 1, false)!.text, /通话笔记/);
  await core.publish(event({ id: "voice-ended", kind: "voice.ended", summary: "通话已完" }));
  assert.deepEqual(wakes, [["b", "followup"]]);
  assert.match(take("b")!.text, /通话已完/);
});

test("a failed asynchronous owner send retries before the next owner message", async t => {
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  const { core } = setup(t, { transport: {
    status: () => "idle", wake() {},
    sendUser(_, d) {
      calls.push(d.id);
      if (calls.length === 1) return gate.promise;
    },
  } });
  await core.userMessage(owner({ id: "first" }));
  await core.userMessage(owner({ id: "second" }));
  assert.deepEqual(calls, ["first"]);
  gate.reject(new Error("test failed transmission"));
  await flush();
  await core.tick();
  assert.deepEqual(calls, ["first", "first", "second"]);
});

test("tool-empty settlement completes ordinary work only through the last successful tool step", async t => {
  const { core, topic, send, take, advance } = setup(t, { limits: { mergeWindowMs: 0, retryBackoffMs: [20] } });
  const id = topic();
  const early = send(id, { to: "b", body: "先查日历" });
  assert.deepEqual(take("b", 1)?.messageIds, [early.id]);
  const late = send(id, { to: "b", body: "后来的请求", urgent: true });
  assert.deepEqual(core.take("b", { turn: 1, step: 3, token: true })?.messageIds, [late.id]);
  core.settle("b", { turn: 1, outcome: "error", lastSuccessfulToolStep: 2 });
  assert.equal(core.stats().pending.b, 1);
  assert.equal(take("b", 2), null);
  await advance(20);
  assert.deepEqual(take("b", 2)?.messageIds, [late.id]);

  await core.publish(event({ id: "ordinary-main", kind: "calendar.notice", summary: "供主 PA 参考" }));
  assert.match(take("a", 3, false)!.text, /供主 PA 参考/);
  core.settle("a", { turn: 3, outcome: "error", lastSuccessfulToolStep: 1 });
  assert.equal(core.stats().pending.a, 0);
});

test("tool-empty owner settlement creates a durable immediate reminder and leaves later owner input on the ordinary path", async t => {
  const { core, config, sent } = setup(t, { dbPath: fileDb(t), limits: { mergeWindowMs: 1000 } });
  await core.userMessage(owner({ id: "worked", text: "办完告诉我" }));
  core.take("a", { turn: 1, step: 1, token: false, userIds: ["worked"] });
  await core.userMessage(owner({ id: "later", text: "后来这一句" }));
  core.take("a", { turn: 1, step: 3, token: false, userIds: ["later"] });
  core.settle("a", { turn: 1, outcome: "error", lastSuccessfulToolStep: 2 });
  await core.close();
  const restored = createCore(config);
  t.after(() => restored.close());
  restored.recover("a", { seenIds: ["worked", "later"] });
  assert.deepEqual(sent.map(x => x.id), ["worked", "later"]);
  const batch = restored.take("a", { turn: 2, step: 1, token: true })!;
  assert.match(batch.text, /用户这句「办完告诉我」你刚才调过工具，结果就在上面，但还没给用户回话/);
  assert.doesNotMatch(batch.text, /办完告诉我.*可以放心重做/);
  assert.match(batch.text, /用户这句还没回：「后来这一句」/);
  assert.equal(batch.messageIds.length, 2);
});

test("a tool-empty reminder retries on its existing backoff, then replies through a relayed channel", async t => {
  const { core, take, advance, sent } = setup(t, { limits: { retryBackoffMs: [20], maxAttempts: 2 } });
  const deliveries: UserDelivery[] = [];
  core.setUserRecipient({ id: "channel", relayChannels: "all",
    async deliver(d) { deliveries.push(d); return { delivered: true }; } });
  await core.userMessage(owner({ id: "tools-twice", text: "查完再回我" }));
  core.take("a", { turn: 1, step: 1, token: false, userIds: ["tools-twice"] });
  core.settle("a", { turn: 1, outcome: "error" });
  core.recover("a", { seenIds: ["tools-twice"] });
  const first = take("a", 2)!;
  assert.match(first.text, /用户这句还没回/);
  core.settle("a", { turn: 2, outcome: "error", lastSuccessfulToolStep: 1 });
  assert.equal(take("a", 3), null);
  await advance(20);
  const second = take("a", 3)!;
  assert.deepEqual(second.messageIds, first.messageIds);
  assert.match(second.text, /你刚才调过工具/);
  core.agentSaid("a", { turn: 3, text: "已查完" });
  core.settle("a", { turn: 3, outcome: "completed" });
  await flush();
  assert.equal(sent.length, 1);
  assert.deepEqual(deliveries.map(d => [d.inReplyTo, d.preferChannel, d.text]), [["tools-twice", "channel", "已查完"]]);
});

test("dead owner reminders announce once per conversation with bounded quotes and survive retention and restart", async t => {
  const { core, config, send, take, topic, advance, wakes } = setup(t, {
    dbPath: fileDb(t), limits: { maxAttempts: 1, keepDoneMs: 10 },
  });
  const deliveries: UserDelivery[] = [];
  const recipient = { relayChannels: "all" as const,
    async deliver(d: UserDelivery) { deliveries.push(d); return { delivered: false, reason: "queued" }; } };
  core.setUserRecipient(recipient);
  const id = topic();
  const inputs = [
    owner({ id: "first", text: "长".repeat(41) }),
    owner({ id: "second", text: "第二句" }),
    owner({ id: "third", text: "第三句" }),
    owner({ id: "latest", text: "最后一句", topic: id }),
    owner({ id: "file", text: "", conversation: "other", attachments: [{ kind: "file", mime: "text/plain", path: "/sample" }] }),
  ];
  for (const u of inputs) await core.userMessage(u);
  core.take("a", { turn: 1, step: 1, token: false, userIds: inputs.map(u => u.id) });
  core.settle("a", { turn: 1, outcome: "error", lastSuccessfulToolStep: 1 });
  const ordinary = send(id, { to: "a", body: "另外一件事", urgent: true }, "b");
  assert.equal(take("a", 2)?.messageIds.length, 6);
  core.settle("a", { turn: 2, outcome: "error" });
  core.settle("a", { turn: 2, outcome: "error" });
  await flush();
  assert.deepEqual(deliveries.filter(d => d.key.startsWith("undone:")), [
    { key: "undone:first", text: `你说的「${"长".repeat(40)}」「第二句」「第三句」等 4 句我这边一直没处理成，先放着了。你回我一句，我接着办。`,
      urgent: true, preferChannel: "channel", inReplyTo: "latest", topic: id },
    { key: "undone:file", text: "你说的「（发来了 1 个附件）」我这边一直没处理成，先放着了。你回我一句，我接着办。",
      urgent: true, preferChannel: "channel", inReplyTo: "file" },
  ]);
  assert.deepEqual(deliveries.filter(d => d.key.startsWith("dead:")).map(d => d.key), [`dead:a:${ordinary.id}`]);
  const before = wakes.length;
  await advance(20);
  assert.equal(core.stats().pending.a, 0);
  assert.equal(wakes.length, before);
  await core.close();

  const next = createCore(config);
  t.after(() => next.close());
  next.setUserRecipient(recipient);
  next.recover("a");
  assert.equal(next.take("a", { turn: 3, step: 1, token: false }), null);
  await next.userMessage(owner({ id: "new-owner" }));
  const carried = next.take("a", { turn: 4, step: 1, token: false, userIds: ["new-owner"] })!;
  assert.match(carried.text, /你刚才调过工具/);
  assert.equal(carried.messageIds.length, 6);
  assert.equal(next.stats().pending.a, 1);
  next.settle("a", { turn: 4, outcome: "error" });
  next.recover("a", { seenIds: ["new-owner"] });
  // The newer owner message gets its own reminder. Previously dead reminders stay silent.
  assert.equal(next.take("a", { turn: 5, step: 1, token: true })?.messageIds.length, 1);
  next.settle("a", { turn: 5, outcome: "completed" });
  await flush();
  assert.equal(deliveries.length, 3);
});

test("only the five latest dead reminders ride a real owner turn and cancellation retires them", async t => {
  const { core, take, topic } = setup(t, { limits: { maxAttempts: 1 } });
  const id = topic();
  const ids = Array.from({ length: 6 }, (_, i) => "old-" + i);
  for (const old of ids) await core.userMessage(owner({ id: old, text: old, topic: id }));
  core.take("a", { turn: 1, step: 1, token: false, userIds: ids });
  core.settle("a", { turn: 1, outcome: "error" });
  core.recover("a", { seenIds: ids });
  take("a", 2);
  core.settle("a", { turn: 2, outcome: "error" });
  assert.equal(core.stats().deadLetters, 6);
  await core.userMessage(owner({ id: "replace" }));
  const batch = core.take("a", { turn: 3, step: 1, token: false, userIds: ["replace"] })!;
  assert.doesNotMatch(batch.text, /old-0/);
  assert.match(batch.text, /old-5/);
  assert.equal(batch.messageIds.length, 6);
  await core.userMessage(owner({ id: "replace-later" }));
  assert.doesNotMatch(core.take("a", { turn: 3, step: 2, token: false, userIds: ["replace-later"] })!.text, /old-0/);
  core.settle("a", { turn: 3, outcome: "cancelled" });
  assert.equal(core.stats().deadLetters, 1);
  assert.equal(core.stats().pending.a, 0);
});

test("an owner reply can finish a reminder in backoff before its next retry", async t => {
  const { core, take, advance } = setup(t, { limits: { maxAttempts: 2, retryBackoffMs: [100] } });
  await core.userMessage(owner({ id: "backoff", text: "处理一下" }));
  core.take("a", { turn: 1, step: 1, token: false, userIds: ["backoff"] });
  core.settle("a", { turn: 1, outcome: "error" });
  core.recover("a", { seenIds: ["backoff"] });
  take("a", 2);
  core.settle("a", { turn: 2, outcome: "error" });
  assert.equal(take("a", 3), null);
  await core.userMessage(owner({ id: "clarify", text: "补一句" }));
  assert.match(core.take("a", { turn: 3, step: 1, token: false, userIds: ["clarify"] })!.text, /用户这句还没回：「处理一下」/);
  core.settle("a", { turn: 3, outcome: "completed" });
  await advance(100);
  assert.equal(take("a", 4), null);
  assert.equal(core.stats().undeliveredToUser, 0);
});
