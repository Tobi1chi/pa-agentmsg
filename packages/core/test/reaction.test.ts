import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createCore, morningTopicPrefix, printWeeklyStats, readWeeklyStats, type ExternalEvent } from "../src/index.ts";

const timestamp = (wall: string) => Date.parse(`${wall}+08:00`);
const iso = (wall: string) => new Date(timestamp(wall)).toISOString();
function setup(t: TestContext, dbPath = ":memory:") {
  let now = timestamp("2026-11-29T15:00:00");
  const wakes: string[] = [];
  const core = createCore({
    dbPath, now: () => now, timeZone: "Asia/Shanghai", imGateway: () => true,
    agents: [{ id: "main", name: "主 PA", main: true, subscribes: ["digest.morning"] },
      { id: "info", name: "注意力中枢", subscribes: ["sense.*"] }],
    kinds: { notify: { wake: true, wakeOwner: true } }, limits: { mergeWindowMs: 0 },
    transport: { status: () => "idle", wake(agent) { wakes.push(agent); }, sendUser() {} },
  });
  t.after(() => core.close());
  return {
    core, wakes, move: (wall: string) => { now = timestamp(wall); },
    take: (agent: string, turn: number, extra: { token?: boolean; hasUser?: boolean; userIds?: string[] } = {}) =>
      core.take(agent, { turn, step: 1, token: true, ...extra }),
    sendEvent: (event: Partial<ExternalEvent> = {}) => core.publish({ id: "weekly-test-event", occurredAt: new Date(now).toISOString(),
      source: "pa-shell", kind: "digest.morning", trust: "system", asked: false, refs: [], summary: "准备晨报", ...event }),
    done: (agent: string, turn: number) => core.settle(agent, { turn, outcome: "completed" }),
  };
}

test("only im_send with proactive ancestry records a cause, even when the digest reply arrives in a second turn", async t => {
  const { core, take, done, sendEvent } = setup(t);
  take("main", 1, { token: false });
  core.imSend("main", { text: "自发但不来自这三种原因" });
  done("main", 1);

  await sendEvent({ id: "first-mail", kind: "sense.mail.new", source: "pa-sense:mail", trust: "external", refs: ["mail:45"] });
  take("info", 1);
  const { topic } = core.openTopic("info", { goal: "催补测量图", commitment: true });
  const notice = core.send("info", { topic, to: "main", type: "notify", body: "快到期", reason: "今天要补测量图", refs: ["mail:45"] });
  done("info", 1);
  take("main", 2);
  const { key } = core.imSend("main", { topic, text: "今天别忘了补测量图。" });
  done("main", 2);
  assert.deepEqual(core.recentSurfacings(), [{
    id: key.replace("m-", "s-"), at: timestamp("2026-11-29T15:00:00"), text: "今天别忘了补测量图。",
    cause: "notify", causeMessageId: notice.id, reason: "今天要补测量图", cardIds: [topic], refs: ["mail:45"], imKey: key,
  }]);

  core.watch("main", { at: "+0m", note: "该浇水了" });
  await core.tick();
  take("main", 3, { hasUser: true });
  core.imSend("main", { text: "回复用户自己发来的话" });
  done("main", 3);
  assert.equal(core.recentSurfacings().length, 1);

  core.watch("main", { at: "+0m", note: "该浇水了" });
  await core.tick();
  const reminder = take("main", 4)?.messageIds[0];
  core.imSend("main", { text: "给花浇水。" });
  done("main", 4);

  await sendEvent();
  const digest = take("main", 5)?.messageIds[0];
  const morning = core.openTopic("main", { goal: "周日晨报", key: morningTopicPrefix + "2026-11-29", with: ["info"] });
  const request = core.send("main", { topic: morning.topic, to: "info", type: "request", body: "取晨报待看" });
  done("main", 5);
  take("info", 2);
  core.send("info", { topic: morning.topic, type: "reply", reply_to: request.id, body: "待看事项如下" });
  done("info", 2);
  take("main", 6);
  core.imSend("main", { text: "这是今日晨报" });
  done("main", 6);
  assert.deepEqual(core.recentSurfacings().map(x => [x.cause, x.causeMessageId, x.reason]),
    [["morning", digest, "定时晨报"], ["reminder", reminder, "该浇水了"], ["notify", notice.id, "今天要补测量图"]]);
});

test("a morning report still counts when a card-change notice shares the turn", async t => {
  const { core, take, done, sendEvent } = setup(t);
  const card = core.openTopic("info", { goal: "跟进报价", commitment: true, with: ["main"] });
  core.updateCard("info", { topic: card.topic, version: 1, next: "明早核对" });
  await sendEvent();
  const held = take("main", 1)?.messageIds ?? [];
  const digest = held.at(-1); // the event was published after the card notice
  const morning = core.openTopic("main", { goal: "晨报", key: morningTopicPrefix + "2026-11-29", with: ["info"] });
  const request = core.send("main", { topic: morning.topic, to: "info", type: "request", body: "取晨报待看" });
  done("main", 1);
  take("info", 1);
  core.send("info", { topic: morning.topic, type: "reply", reply_to: request.id, body: "待看：暂无" });
  done("info", 1);
  take("main", 2);
  core.imSend("main", { text: "早上好，今天没什么事。" });
  done("main", 2);
  assert.ok(held.length >= 2, "the card notice and the digest arrive in one turn");
  assert.deepEqual(core.recentSurfacings().map(x => [x.cause, x.causeMessageId]), [["morning", digest]]);
});

test("info can turn a commitment main handed over by message into its commitment card", t => {
  const { core } = setup(t);
  const handed = core.openTopic("main", { goal: "请跟进：用户答应老王周五前发报价", with: ["info"] });
  assert.throws(() => core.updateCard("main", { topic: handed.topic, version: 1, commitment: true }), /info 负责/);
  const card = core.updateCard("info", { topic: handed.topic, version: 1, owner: "info", commitment: true, reviewAt: "+1d" });
  assert.equal(card.commitment, true);
  assert.equal(card.owner, "info");
});

test("an accepted reply that rides along with a notify does not hide the surfacing", async t => {
  const { core, take, done, sendEvent } = setup(t);
  take("main", 1, { hasUser: true });
  const handed = core.openTopic("main", { goal: "跟进：用户答应老王周五前发报价", with: ["info"] });
  const request = core.send("main", { topic: handed.topic, to: "info", type: "request", body: "请跟进这项承诺" });
  done("main", 1);
  take("info", 1);
  core.send("info", { topic: handed.topic, type: "reply", status: "accepted", reply_to: request.id, body: "已接手" });
  done("info", 1);
  await sendEvent({ id: "quote-mail", kind: "sense.testmail.new", source: "pa-sense:testmail", trust: "external", refs: ["testmail:quote"] });
  take("info", 2);
  const notice = core.send("info", { topic: handed.topic, to: "main", type: "notify", body: "老王来信催报价",
    reason: "对方在等回话", refs: ["testmail:quote"] });
  done("info", 2);
  const held = take("main", 2)?.messageIds ?? [];
  core.imSend("main", { topic: handed.topic, text: "老王来信催报价了。" });
  done("main", 2);
  assert.ok(held.length >= 2, "the accepted reply and the notify arrive in one turn");
  assert.deepEqual(core.recentSurfacings().map(x => [x.cause, x.causeMessageId]), [["notify", notice.id]]);
});

test("two notifies about the same thing in one turn still make one surfacing", async t => {
  const { core, take, done, sendEvent } = setup(t);
  await sendEvent({ id: "quote-mail", kind: "sense.testmail.new", source: "pa-sense:testmail", trust: "external", refs: ["testmail:quote"] });
  take("info", 1);
  const { topic } = core.openTopic("info", { goal: "跟进报价承诺", commitment: true, with: ["main"] });
  core.send("info", { topic, to: "main", type: "notify", body: "老王催报价", reason: "对方在等", refs: ["testmail:quote"] });
  core.send("info", { topic, to: "main", type: "notify", body: "老王催报价，请现在说", reason: "对方在等", refs: ["testmail:quote"] });
  done("info", 1);
  take("main", 1);
  core.imSend("main", { topic, text: "老王来催报价了。" });
  done("main", 1);
  const surfaced = core.recentSurfacings();
  assert.equal(surfaced.length, 1);
  assert.equal(surfaced[0].cause, "notify");
});

test("a notify to the topic without a recipient still wakes main and is recorded", async t => {
  const { core, take, done, sendEvent, wakes } = setup(t);
  await sendEvent({ id: "quote-mail", kind: "sense.testmail.new", source: "pa-sense:testmail", trust: "external", refs: ["testmail:quote"] });
  take("info", 1);
  const { topic } = core.openTopic("info", { goal: "跟进报价承诺", commitment: true, with: ["main"] });
  wakes.length = 0;
  const notice = core.send("info", { topic, type: "notify", body: "老王催报价", reason: "对方在等", refs: ["testmail:quote"] });
  done("info", 1);
  await core.tick();
  assert.ok(wakes.includes("main"));
  take("main", 1);
  core.imSend("main", { topic, text: "老王来催报价了。" });
  done("main", 1);
  assert.deepEqual(core.recentSurfacings().map(x => [x.cause, x.causeMessageId]), [["notify", notice.id]]);
});

test("a notify on a card info opened alone still reaches main", async t => {
  const { core, take, done, sendEvent, wakes } = setup(t);
  await sendEvent({ id: "test-mail", kind: "sense.mail.new", source: "pa-sense:mail", trust: "external", refs: ["mail:310"] });
  take("info", 1);
  const { topic } = core.openTopic("info", { goal: "用户发来测试邮件，要求看到就提醒" });
  wakes.length = 0;
  const notice = core.send("info", { topic, type: "notify", body: "用户的测试邮件到了，请转告", reason: "用户要求看到就提醒", refs: ["mail:310"] });
  done("info", 1);
  await core.tick();
  assert.ok(wakes.includes("main"));
  const held = take("main", 1)?.messageIds ?? [];
  assert.ok(held.includes(notice.id));
  core.imSend("main", { topic, text: "测试邮件收到啦。" });
  done("main", 1);
  assert.deepEqual(core.recentSurfacings().map(x => [x.cause, x.causeMessageId]), [["notify", notice.id]]);
});

test("weekly stats use complete local days, count neutral separately and present a durable one-time section", async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pa-reactions-"));
  const dbPath = join(dir.path, "agentmsg.db");
  const { core, move, take, wakes } = setup(t, dbPath);
  move("2026-11-23T09:00:00");
  const late = core.openTopic("info", { goal: "约周五交样品", commitment: true, deadline: iso("2026-11-27T16:00:00") });
  const done = core.openTopic("info", { goal: "周日完成物料盘点", commitment: true, deadline: iso("2026-11-29T20:00:00") });
  const cancelled = core.openTopic("info", { goal: "下月考察", commitment: true, deadline: iso("2026-12-05T18:00:00") });
  const nudge = core.openTopic("info", { goal: "找机会借一本资料", commitment: true });
  move("2026-11-28T08:00:00");
  const reviewed = core.updateCard("info", { topic: late.topic, version: 1, reviewAt: "+7d" });
  assert.equal(reviewed.deadline, iso("2026-11-27T16:00:00"));
  assert.equal(core.updateCard("info", { topic: nudge.topic, version: 1, reviewAt: "+7d" }).deadline, null);
  move("2026-11-29T13:00:00");
  core.updateCard("info", { topic: cancelled.topic, version: 1, status: "已取消", close: true });
  core.updateCard("info", { topic: done.topic, version: 1, status: "已完成", close: true });
  const send = (id: number, wall: string, text: string) => core.recordSurfacing({
    id: `s-${id}`, at: timestamp(wall), text, reason: "核对时间", cause: "notify",
    causeMessageId: `m-${id + 10}`, cardIds: [late.topic], refs: ["mail:8"], imKey: `m-${id}`,
  });
  send(1, "2026-11-22T23:59:59", "上周之前");
  send(2, "2026-11-23T00:00:00", "上周第一件");
  send(3, "2026-11-23T08:00:00", "上周第二件");
  send(4, "2026-11-29T22:00:00", "样品的通知");
  send(5, "2026-11-29T23:59:59", "最后一条");
  core.recordSurfacingReply({ at: timestamp("2026-11-30T00:01:00"), ref: "session:main:1", text: "样品交过了", replyTo: "m-4" });
  core.recordSurfacingReply({ at: timestamp("2026-11-30T00:02:00"), ref: "session:main:2", text: "明天见" });
  core.recordSurfacingReply({ at: timestamp("2026-11-30T00:03:00"), ref: "session:main:3", text: "回了另一条消息", replyTo: "m-unknown" });
  assert.deepEqual(core.yesterdaySurfacings("2026-11-30").map(({ replies }) => replies.map(reply => reply.text)),
    [["样品交过了"], ["明天见"]]);
  assert.equal(core.markSurfacing("2026-11-30", "s-4", "useful", "用户说明样品交过了", "session:main:1"), true);
  assert.equal(core.markSurfacing("2026-11-30", "s-5", "neutral", "没有对这条作出回应", "s-5"), true);
  assert.equal(core.markSurfacing("2026-11-30", "s-3", "annoyed", "不在昨天的记录里", "s-3"), false);
  move("2026-11-30T00:10:00");
  send(6, "2026-11-30T00:00:00", "本周第一件");
  const expected = {
    from: "2026-11-23", through: "2026-11-29", outcomes: { useful: 1, neutral: 1, annoyed: 0, redundant: 0, pending: 2 },
    interruptions: { days: [2, 0, 0, 0, 0, 0, 2], max: 2, average: 4 / 7 }, missed: 1, completed: 1,
  };
  assert.deepEqual(core.weeklyStats(), expected);
  assert.deepEqual(readWeeklyStats(dbPath, undefined, timestamp("2026-11-30T00:10:00")), expected);
  assert.deepEqual(core.recentSurfacings({ query: "样品" }).map(({ outcome }) => outcome), ["useful"]);
  assert.deepEqual(core.recentSurfacings({ days: 1 }).map(({ id }) => id), ["s-6"]);

  const wokeBefore = wakes.length;
  core.publishWeeklyStats("2026-12-01"); // Monday's dream was missed.
  core.publishWeeklyStats("2026-11-30");
  assert.equal(wakes.length, wokeBefore);
  assert.doesNotMatch(take("info", 1)?.text ?? "", /【上周】/);
  await core.close();

  const after = setup(t, dbPath);
  assert.match(after.take("main", 2, { token: false, hasUser: true })?.text ?? "", /【上周】\n2026-11-23 至 2026-11-29/);
  assert.match(printWeeklyStats(expected), /有用 1，中性 1，嫌烦 0/);
  after.core.publishWeeklyStats("2026-12-02");
  assert.doesNotMatch(after.take("main", 3)?.text ?? "", /【上周】/);
  await after.core.close();
});

test("a mixed turn records only sends tied to a proactive topic, never a reply to the user's request", async t => {
  const { core, take, done, sendEvent } = setup(t);
  const inquiry = core.openTopic("main", { goal: "查箱号", with: ["info"] }).topic;
  const check = core.openTopic("info", { goal: "量规维修" }).topic;
  await core.userMessage({ id: "asked", channel: "web", at: iso("2026-11-29T15:00:00"),
    conversation: "web", text: "帮我查箱号", attachments: [] });
  take("main", 1, { userIds: ["asked"] });
  const request = core.send("main", { topic: inquiry, type: "request", to: "info", body: "请查箱号" });
  done("main", 1);
  await sendEvent({ kind: "sense.mail.new", source: "pa-sense:mail", trust: "external", refs: ["mail:17"] });
  const source = take("info", 1)?.messageIds.find(id => core.message(id)?.eventKind === "sense.mail.new");
  assert.ok(source);
  const reply = core.send("info", { topic: inquiry, reply_to: request.id, body: "箱号是 17" });
  const notify = core.send("info", { topic: check, to: "main", type: "notify", body: "量规已修好", reason: "可以领回",
    refs: ["mail:17"], reply_to: source });
  done("info", 1);
  const batch = take("main", 2);
  assert.ok(batch?.messageIds.includes(reply.id) && batch.messageIds.includes(notify.id));
  core.imSend("main", { text: "箱号是 17" });
  core.imSend("main", { topic: inquiry, text: "替你查到了，箱号是 17" });
  core.imSend("main", { topic: check, text: "量规可以领回了" });
  done("main", 2);
  assert.deepEqual(core.recentSurfacings().map(({ causeMessageId, text }) => [causeMessageId, text]),
    [[notify.id, "量规可以领回了"]]);
});

test("a request taking a direct web question alongside a reminder cannot inherit the reminder", async t => {
  const { core, take, done } = setup(t);
  core.watch("main", { at: "+0m", note: "提醒我浇水" });
  await core.tick();
  const held = take("main", 1, { hasUser: true });
  assert.match(held?.text ?? "", /提醒我浇水/);
  const { topic } = core.openTopic("main", { goal: "核对箱号", with: ["info"] });
  const request = core.send("main", { topic, to: "info", type: "request", body: "用户问箱号" });
  assert.equal(core.message(request.id)?.causedBy, null);
  assert.equal(core.message(request.id)?.userInitiated, true);
  done("main", 1);
  take("info", 1);
  core.send("info", { topic, reply_to: request.id, body: "箱号是 17" });
  done("info", 1);
  take("main", 2);
  core.imSend("main", { topic, text: "箱号是 17" });
  done("main", 2);
  assert.deepEqual(core.recentSurfacings(), []);
});

test("one cause per turn appends multiple deliveries and accepts a reply to the later key", async t => {
  const { core, take, done, move, sendEvent } = setup(t);
  await sendEvent();
  take("main", 1);
  const first = core.imSend("main", { text: "晨报第一段" });
  const second = core.imSend("main", { text: "晨报第二段" });
  done("main", 1);
  move("2026-11-30T00:10:00");
  core.recordSurfacingReply({ at: timestamp("2026-11-30T00:10:00"), text: "收到", ref: "user:1", replyTo: second.key });
  const got = core.yesterdaySurfacings("2026-11-30");
  assert.equal(got.length, 1);
  assert.equal(got[0].imKey, first.key);
  assert.equal(got[0].text, "晨报第一段\n晨报第二段");
  assert.equal(got[0].replies[0]?.ref, "user:1");
  assert.equal(core.weeklyStats().interruptions.max, 1);
});

test("opening an already stamped database preserves the reaction records and repairs missing round-two tables", async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pa-reaction-migration-"));
  const path = join(dir.path, "agentmsg.db");
  const first = setup(t, path);
  first.core.publishWeeklyStats("2026-11-30");
  await first.core.close();
  {
    using db = new DatabaseSync(path);
    db.exec("DROP TABLE surfacing_keys; PRAGMA user_version=7");
  }
  const after = setup(t, path);
  assert.match(after.take("main", 1)?.text ?? "", /【上周】/);
  {
    using db = new DatabaseSync(path);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='surfacing_keys'").get());
  }
  await after.core.close();
});
