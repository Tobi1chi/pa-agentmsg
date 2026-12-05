import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AgentmsgError, createCore, morningTopicPrefix } from "../src/index.ts";

const timestamp = (wall: string) => Date.parse(`${wall}+08:00`);
function setup(t: TestContext) {
  let now = timestamp("2026-12-03T08:00:00");
  const core = createCore({
    dbPath: ":memory:", now: () => now, timeZone: "Asia/Shanghai", imGateway: () => true,
    agents: [{ id: "main", name: "主PA", main: true, subscribes: ["digest.morning"] },
      { id: "info", name: "注意力中枢", subscribes: ["sense.*"] }],
    limits: { mergeWindowMs: 0 },
    transport: { status: () => "idle", wake() {}, sendUser() {} },
  });
  t.after(() => core.close());
  return { core, move: (wall: string) => { now = timestamp(wall); } };
}

test("the nightly review lists cards whose work may be over and leaves standing lists out", t => {
  const { core, move } = setup(t);
  const morning = core.openTopic("main", { goal: "2026-12-03 晨报待看", key: `${morningTopicPrefix}2026-12-03`, with: ["info"] });
  core.send("main", { topic: morning.topic, to: "info", type: "request", body: "请给我今天的晨报待看。" });
  core.openTopic("info", { goal: "信息聚合待看清单", key: "待看", deadline: "+365d" });
  core.openTopic("info", { goal: "信息筛选规则", key: "attention-rules", deadline: "+365d" });
  const promise = core.openTopic("info", { goal: "周五前把测量图交给老王", commitment: true });
  move("2026-12-05T00:10:00");

  const cards = core.reviewCards();
  assert.deepEqual(cards.map(c => c.goal), ["2026-12-03 晨报待看", "周五前把测量图交给老王"]);
  const [brief] = cards;
  assert.equal(brief.owner, "主PA");
  assert.equal(brief.openedAt, new Date(timestamp("2026-12-03T08:00:00")).toISOString());
  assert.equal(brief.messages, 1);
  assert.equal(brief.recent[0].body, "请给我今天的晨报待看。");
  assert.equal(brief.recent[0].from, "主PA");

  const closed = core.tidyCard(morning.topic, { close: "12-03 晨报已发出，info 已答复。" });
  assert.equal(closed.closed, true);
  assert.equal(closed.status, "夜间整理结案：12-03 晨报已发出，info 已答复。");
  assert.deepEqual(core.reviewCards().map(c => c.id), [promise.topic]);
  assert.equal(core.openCardsText("main").includes("晨报待看"), false);

  assert.throws(() => core.tidyCard(promise.topic, { close: "看着办完了" }), (error: AgentmsgError) => error.code === "commitment_owner");
  assert.throws(() => core.tidyCard(morning.topic, { close: "再关一次" }), (error: AgentmsgError) => error.code === "topic_closed");
  const standing = core.openTopic("info", { goal: "信息聚合待看清单", key: "待看" });
  assert.throws(() => core.tidyCard(standing.topic, { close: "空了" }), (error: AgentmsgError) => error.code === "standing_card");
});

test("a cut-off goal can be rewritten without touching the rest of the card", t => {
  const { core } = setup(t);
  const cut = "请跟进一封邮件的状态变化：mail:42（发件人 City Book Club，主题「Registration pending approval for 周末读书会";
  const { topic } = core.openTopic("info", { goal: cut, next: "每 12 小时复查", commitment: true });
  const before = core.reviewCards()[0];
  const card = core.tidyCard(topic, { goal: "跟进周末读书会报名审批（mail:42），有结果提醒用户订场地" });
  assert.equal(card.goal, "跟进周末读书会报名审批（mail:42），有结果提醒用户订场地");
  assert.equal(card.closed, false);
  assert.equal(card.status, before.status);
  assert.equal(card.next, "每 12 小时复查");
});
