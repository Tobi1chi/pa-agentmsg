// Hidden acceptance tests for @pa-agentmsg/core. CORE env = path to core index.ts
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
const { createCore } = await import(process.env.CORE ?? join(process.env.HOME!, "Workspace/AI/pa-agentmsg/packages/core/src/index.ts"));

const AGENTS = [
  { id: "main", name: "主PA", main: true, can: ["和用户说话"] },
  { id: "info", name: "信息聚合", can: ["看邮件", "判断重要程度"], subscribes: ["mail.*"] },
  { id: "web", name: "浏览器", can: ["查网页", "查餐厅"] },
];
let seq = 0;
function rig(o: any = {}) {
  let now = o.start ?? Date.parse("2026-12-01T10:00:00+08:00");
  const wakes: any[] = [], users: any[] = [], st: Record<string, string> = { main: "idle", info: "idle", web: "idle" };
  const dbPath = o.dbPath ?? join(mkdtempSync(join(tmpdir(), "am-")), "a.db");
  const transport = {
    status: (a: string) => st[a], wake: (a: string, mode: string) => { if (o.wakeThrows?.()) throw new Error("x"); wakes.push([a, mode]); },
    sendUser: (a: string, d: any) => { users.push([a, d]); },
  };
  const r0 = { gw: o.gw ?? true };
  const core = createCore({ dbPath, agents: o.agents ?? AGENTS, transport, now: () => now, limits: o.limits, kinds: o.kinds, statuses: o.statuses, fields: o.fields, filterExternal: o.filterExternal, imGateway: () => r0.gw });
  const turns: Record<string, number> = {};
  const r = {
    r0, core, wakes, users, st, dbPath, get now() { return now; },
    adv: async (ms: number) => { now += ms; await core.tick(); await settleMicro(); },
    // run one whole turn like the host would
    turn: async (a: string, body?: (b: any) => any, outcome = "completed", userIds?: string[]) => {
      const t = (turns[a] = (turns[a] ?? 0) + 1);
      st[a] = "running";
      const b = core.take(a, { turn: t, step: 1, token: !userIds, userIds });
      try { await body?.(b); } finally { core.settle(a, { turn: t, outcome }); st[a] = "idle"; core.idle(a); }
      return b;
    },
    take: (a: string, p: any) => core.take(a, p),
    ev: (x: any = {}) => ({ id: "e" + ++seq, source: "pa-mail", kind: "mail.new", occurredAt: new Date(now).toISOString(), asked: false, summary: "老王来信：周五吃饭改到下周？", refs: ["mail:881"], trust: "external", ...x }),
    um: (x: any = {}) => ({ id: "u" + ++seq, channel: "feishu", conversation: "c1", at: new Date(now).toISOString(), text: "发吧", attachments: [], ...x }),
  };
  core.recover("main"); core.recover("info"); core.recover("web");
  return r;
}
const settleMicro = () => new Promise(r => setTimeout(r, 15));
const recip = (over: any = {}) => { const got: any[] = []; return { got, r: { async deliver(d: any) { got.push(d); return { delivered: true, channel: "feishu" }; }, ...over } }; };
const code = (e: any) => e?.code;
const topic = (r: any, from = "info", a: any = {}) => r.core.openTopic(from, { goal: "和老王改约" + ++seq + "号" + Math.random().toString(36), with: ["web"], ...a }).topic;

import { DatabaseSync } from "node:sqlite";
const L = (b: any) => b?.text ?? "";
const noIds = (t: string) => { assert.doesNotMatch(t, /m-\d|T-\d|raise|request|web\b|info\b|kind/i, t); };
let tn = 9000;
async function ask(r: any, from = "main", to = "web", body = "买桌布") { // owner words -> request in a new topic, ready to be taken
  let um: any; const n = ++tn; if (from === "main") { um = r.um({ text: "帮我" + body }); await r.core.userMessage(um); r.core.take("main", { turn: n, step: 1, token: false, userIds: [um.id] }); }
  const t = topic(r, from, { with: [to], goal: body + "这件事" + Math.random().toString(36).repeat(2) }); const q = r.core.send(from, { topic: t, to, type: "request", body });
  if (um) { r.core.settle("main", { turn: n, outcome: "completed" }); r.core.idle("main"); }
  await r.adv(400); return { t, q, um };
}
const rig2 = (o: any = {}) => { const r: any = rig(o); const u = recip(); r.core.setUserRecipient(u.r); r.u = u; return r; };
const raised = (u: any) => u.got.filter((d: any) => /^raise:/.test(d.key));
const R = { kind: "login", reason: "店家要扫码登录", need: "扫一下码", done: "已经选好货" };


const say = (r: any, a: any, who = "main") => r.core.imSend(who, a);
const msgsTo = (r: any, who: string) => r.core; 
const db = (r: any, q: string, ...a: any[]) => { const d = new DatabaseSync(r.dbPath); try { return d.prepare(q).all(...a); } finally { d.close(); } };
const wakesOf = (r: any, a: string) => r.wakes.filter((w: any) => w[0] === a).length;
const owner = async (r: any, x: any = {}) => { const um = r.um(x); await r.core.userMessage(um); return um; };

test("G01 send to user refused with the way out, in and out of reply_to", async () => {
  const r = rig2(); const t = topic(r);
  assert.throws(() => r.core.send("main", { topic: t, to: "user", body: "好" }), (e: any) => /im_send/.test(e.message));
  assert.throws(() => r.core.send("info", { topic: t, to: "user", body: "好" }), (e: any) => /主PA/.test(e.message) && !/im_send/.test(e.message));
  const um = await owner(r); const b = await r.turn("main", undefined, "completed", [um.id]); 
  const mid = db(r, "SELECT seq FROM messages WHERE type='user'")[0].seq;
  assert.throws(() => r.core.send("main", { topic: t, reply_to: "m-" + mid, body: "好" }), (e: any) => /im_send/.test(e.message));
  assert.throws(() => r.core.send("main", { topic: t, to: "谁", body: "好" }), (e: any) => !/user|用户/.test(e.message));
  await r.adv(1000); assert.equal(r.u.got.length, 0);
  r.r0.gw = false; r.core.send("main", { topic: t, to: "user", body: "好" }); await r.adv(1000); assert.equal(r.u.got.length, 1);
});
test("G02 imSend records, never delivers, answers come back to the topic", async () => {
  const r = rig2(); const t = topic(r, "info"); const x = say(r, { text: "改周四吗？", options: ["改", "不改", "再说"], topic: t });
  assert.match(x.key, /^m-\d+$/); assert.equal(x.duplicate, false); assert.equal(x.topic, t); assert.deepEqual(x.buttons, ["改", "不改", "再说"].map((label, i) => ({ id: `${x.key}:${i + 1}`, label })));
  await r.adv(3600_000); assert.equal(r.u.got.length, 0); assert.equal(r.core.stats().undeliveredToUser, 0);
  const m = r.core.message(x.key); assert.equal(m.from, "main"); assert.equal(m.to, "user"); assert.equal(m.topic, t);
  const c = r.core.card(t); assert.ok(c.participants.includes("main")); 
  await r.core.userAction({ id: "a1", channel: "feishu", account: "x", conversation: "c", senderId: "s", at: new Date(r.now).toISOString(), messageId: "om", buttonId: x.key + ":2", key: x.key });
  const um = r.users.at(-1)[1]; assert.equal(um.text, "不改"); const b = await r.turn("main", undefined, "completed", ["a1"]); assert.match(b.text, new RegExp(t)); assert.match(b.text, /改周四吗/);
  const v = r.core.readTopic("info", { topic: t }); assert.ok(v.messages.some((m: any) => m.body === "改周四吗？" && m.to === "user")); assert.ok(v.messages.some((m: any) => m.body === "不改" && m.from === "user"));
  // quoting
  await owner(r, { id: "q1", text: "那下周呢", replyToKey: x.key }); const b2 = await r.turn("main", undefined, "completed", ["q1"]); assert.match(b2.text, new RegExp(t));
});
test("G03 imSend errors; same words twice are two messages; no topic", async () => {
  const r = rig2(); for (const a of [{ text: "  " }, { text: "好", topic: "T-99" }]) assert.throws(() => say(r, a));
  assert.equal(db(r, "SELECT count(*) n FROM messages")[0].n, 0);
  const a = say(r, { text: "好了" }), b = say(r, { text: "好了" }); assert.notEqual(a.key, b.key); assert.equal(b.duplicate, false); assert.ok(!a.topic); assert.ok(!a.buttons?.length);
  assert.throws(() => say(r, { text: "x" }, "info"));
});
test("G04 replay after a crash gives the old key", async () => {
  const r = rig2(); const um = await owner(r, { text: "买桌布" }); r.core.take("main", { turn: 1, step: 1, token: false, userIds: [um.id] });
  const x = say(r, { text: "在买", options: ["好"] }); const y0 = say(r, { text: "在买", options: ["好"] }); assert.notEqual(x.key, y0.key);
  r.core.recover("main", { seenIds: [um.id] }); await r.adv(400);
  const b = r.core.take("main", { turn: 2, step: 1, token: true }); assert.equal(b.replyTo, um.id); assert.match(b.text, /给用户「在买」/);
  const y = say(r, { text: "在买", options: ["好"] }); assert.equal(y.duplicate, true); assert.equal(y.key, x.key); assert.deepEqual(y.buttons, x.buttons);
  const z = say(r, { text: "买好了" }); assert.equal(z.duplicate, false);
  r.core.settle("main", { turn: 2, outcome: "completed" }); const w = say(r, { text: "在买" }); assert.equal(w.duplicate, false);
});
test("G05 hints gone with gateway, present without", async () => {
  for (const gw of [true, false]) { const r = rig2({ gw }); const t = topic(r, "info"); r.core.send("info", { topic: t, to: "main", type: "request", body: "看下" }); await r.adv(400);
    const b = await r.turn("main"); assert.equal(/正文/.test(b.text), !gw, b.text);
    const um = await owner(r); const b2 = await r.turn("main", undefined, "completed", [um.id]); assert.equal(/正文/.test(L(b2)), !gw, L(b2));
    const b3 = r.core.take("main", { turn: 50, step: 1, token: false }); assert.equal(!!b3?.text, !gw); r.core.settle("main", { turn: 50, outcome: "completed" }); await r.core.close(); }
});
test("G06 agentSaid: nothing to IM, voice only to voice, also after crash", async () => {
  const r: any = rig(); const gw = recip({ id: "pa-imgateway" }); let up = true; const voice: any = { got: [] }; r.core.setUserRecipient(gw.r); r.core.setUserRecipient({ id: "voice", priority: 100, async deliver(d: any) { voice.got.push(d); return { delivered: up }; } });
  const go = async (n: number, ch: string) => { const um = await owner(r, { channel: ch, text: "几点了" }); r.core.take("main", { turn: n, step: 1, token: false, userIds: [um.id] }); r.core.agentSaid("main", { turn: n, text: "九点" }); r.core.settle("main", { turn: n, outcome: "completed" }); await r.adv(500); return um; };
  await go(1, "feishu"); assert.equal(gw.got.length + voice.got.length, 0);
  const u = await go(2, "voice"); assert.equal(gw.got.length, 0); assert.equal(voice.got.length, 1); assert.equal(voice.got[0].inReplyTo, u.id);
  up = false; await go(3, "voice"); await r.adv(1000); await r.adv(700_000); assert.equal(gw.got.length, 0, "never falls back to IM");
  for (const [ch, n] of [["feishu", 10], ["voice", 20]] as any) { up = true; voice.got.length = 0; const um = await owner(r, { channel: ch, text: "几点" + ch }); r.core.take("main", { turn: n, step: 1, token: false, userIds: [um.id] }); r.core.recover("main", { seenIds: [um.id] }); await r.adv(400);
    r.core.take("main", { turn: n + 1, step: 1, token: true }); r.core.agentSaid("main", { turn: n + 1, text: "十点" }); r.core.settle("main", { turn: n + 1, outcome: "completed" }); await r.adv(500); assert.equal(gw.got.length, 0); assert.equal(voice.got.some((d: any) => d.text === "十点" && d.inReplyTo === um.id), ch === "voice"); }
});
test("G07 events: subscribers only; asked wakes main, not the user", async () => {
  const r = rig2(); await r.core.publish(r.ev({ summary: "促销打折" })); await r.adv(400); assert.equal(wakesOf(r, "main"), 0); assert.equal(wakesOf(r, "info"), 1);
  const um = await owner(r); const b = await r.turn("main", undefined, "completed", [um.id]); assert.doesNotMatch(L(b), /促销/); await r.turn("info");
  r.wakes.length = 0; await r.core.publish(r.ev({ asked: true, summary: "顺丰到了" })); await r.adv(400); assert.equal(wakesOf(r, "main"), 1); assert.equal(wakesOf(r, "info"), 0); assert.equal(r.u.got.length, 0);
  const b2 = await r.turn("main"); assert.match(b2.text, /顺丰到了/); assert.match(b2.text, /仅供参考/); assert.doesNotMatch(b2.text, /已直接告诉用户/); await r.adv(60_000); assert.equal(r.u.got.length, 0);
  const r2 = rig2({ gw: false }); await r2.core.publish(r2.ev({ asked: true, summary: "顺丰到了" })); await r2.adv(400); assert.equal(r2.u.got.length, 1); assert.equal(wakesOf(r2, "main"), 0);
});
test("G08 asked event nobody could handle reaches the user once", async () => {
  const r = rig2({ limits: { retryBackoffMs: [1] } }); await r.core.publish(r.ev({ asked: true, summary: "顺丰到了" })); for (let i = 0; i < 4; i++) { await r.adv(400); await r.turn("main", undefined, "error"); } await r.adv(1000);
  assert.equal(raised(r.u).length, 1); assert.match(raised(r.u)[0].text, /顺丰到了/); noIds(raised(r.u)[0].text);
});
test("G09 buffer fails: main sees the event", async () => {
  const r = rig2({ limits: { retryBackoffMs: [1] } }); await r.core.publish(r.ev({ summary: "老王改约周四", refs: ["mail:881"] })); await r.core.publish(r.ev({ summary: "房东催租", refs: ["mail:882"] }));
  for (let i = 0; i < 4; i++) { await r.adv(400); await r.turn("info", undefined, "error"); } await r.adv(400);
  assert.equal(wakesOf(r, "main"), 1); const b = await r.turn("main", (b: any) => { for (const s of ["老王改约周四", "房东催租", "mail:881", "mail:882", "仅供参考"]) assert.ok(b.text.includes(s), s + "\n" + b.text); say(r, { text: "老王想改周四" }); });
  await r.adv(60_000); assert.equal(raised(r.u).length, 0);
});
test("G10 buffer raises on an event: main sees the event", async () => {
  const r = rig2(); await r.core.publish(r.ev({ summary: "老王改约周四", refs: ["mail:881"] })); await r.adv(400); await r.turn("info", () => r.core.raise("info", { reason: "邮件读不了" })); await r.adv(400);
  const b = await r.turn("main"); assert.match(b.text, /老王改约周四/); assert.match(b.text, /mail:881/); await r.adv(400); // uncaught -> user
  assert.equal(raised(r.u).length, 1); noIds(raised(r.u)[0].text); assert.doesNotMatch(raised(r.u)[0].text, /仅供参考/);
});
test("G11 待看: only the buffer sees it; survives a fresh context; main's lists are its own", async () => {
  const r = rig2(); const t = r.core.openTopic("info", { goal: "待看", key: "待看", deadline: "+365d", known: "房东催租 mail:882" }).topic;
  const a = r.core.openTopic("main", { goal: "订周四的餐厅" }).topic; const o = r.core.openTopic("info", { goal: "老王吃饭换时间", owner: "main" }).topic;
  assert.doesNotMatch(r.core.openCardsText("main"), /待看|催租/); assert.match(r.core.openCardsText("main"), /餐厅[\s\S]*|/); for (const x of [a, o]) assert.ok(r.core.openCardsText("main").includes(x));
  assert.deepEqual(r.core.readTopic("main", {}).topics.map((c: any) => c.id).sort(), [a, o].sort()); assert.match(r.core.openCardsText("info"), /催租/);
  for (let i = 1; i < 30; i++) r.core.updateCard("info", { topic: t, version: i, known: "第" + i });
  await r.adv(8 * 86_400_000); assert.equal((db(r, "SELECT count(*) n FROM inbox WHERE agent='main' AND seq IN (SELECT seq FROM messages WHERE topic=?)", Number(t.slice(2)))[0] as any).n, 0, "nothing about 待看 in main's inbox");
  r.core.contextReset("info"); assert.match(r.core.openCardsText("info"), /第29/); assert.ok(r.core.readTopic("main", { topic: t }).card, "by number still works");
  assert.equal(r.core.openTopic("info", { goal: "别的写法", key: "待看" }).topic, t);
  await r.core.close(); const r2 = rig2({ dbPath: r.dbPath, start: r.now }); assert.match(r2.core.openCardsText("info"), /第29/); assert.doesNotMatch(r2.core.openCardsText("main"), /待看/);
});
test("G12 topic reminders: owner; main only when in it", async () => {
  for (const inIt of [false, true]) { const r = rig2({ limits: { noProgressMessages: 3, topicMaxMessages: 6 } }); const t = topic(r, "info", { with: inIt ? ["web", "main"] : ["web"] }); r.wakes.length = 0;
    for (let i = 0; i < 8; i++) r.core.send(i % 2 ? "web" : "info", { topic: t, to: i % 2 ? "info" : "web", type: "inform", body: "第" + i }); await r.adv(400);
    const q = (a: string) => db(r, "SELECT body FROM inbox JOIN messages USING(seq) WHERE agent=? AND type='system'", a).map((x: any) => x.body).join("\n");
    assert.match(q("info"), /还没更新/); assert.match(q("info"), /已经很多/); assert.equal(/还没更新/.test(q("main")), inIt); assert.equal(/已经很多/.test(q("main")), inIt); await r.core.close(); }
  const r = rig2({ limits: { topicMaxAgeMs: 1000 } }); const t = topic(r, "info"); await r.adv(2000); await r.adv(400); assert.equal(wakesOf(r, "main"), 0); assert.equal(wakesOf(r, "info"), 1);
});
test("G13 raise caught by imSend: topic / no topic / with owner words", async () => {
  const mk = async () => { const r = rig2(); const { t, q } = await ask(r); await r.turn("web", () => r.core.raise("web", R)); await r.adv(400); return { r, t }; };
  const run = async (x: any, f: (r: any, t: string) => any, o: any = {}) => { const { r, t } = x; const n = 700; const ids: string[] = []; if (o.owner) { const um = await owner(r, o.owner(r, t)); ids.push(um.id); }
    r.core.take("main", { turn: n, step: 1, token: true, userIds: ids }); f(r, t); r.core.settle("main", { turn: n, outcome: "completed" }); r.core.idle("main"); await r.adv(1000); const k = raised(r.u).length; await r.core.close(); return k; };
  const other = (r: any) => r.core.openTopic("main", { goal: "另外一件不相干的事情" + Math.random() }).topic;
  assert.equal(await run(await mk(), (r, t) => say(r, { text: "要扫码", topic: t })), 0);
  assert.equal(await run(await mk(), r => say(r, { text: "要扫码" })), 0);
  assert.equal(await run(await mk(), r => say(r, { text: "要扫码", topic: other(r) })), 1);
  assert.equal(await run(await mk(), () => {}), 1);
  assert.equal(await run(await mk(), r => say(r, { text: "三点了" }), { owner: () => ({ text: "几点了" }) }), 1);
  assert.equal(await run(await mk(), (r, t) => say(r, { text: "要扫码", topic: t }), { owner: () => ({ text: "几点了" }) }), 0);
  assert.equal(await run(await mk(), r => say(r, { text: "要扫码" }), { owner: (_r: any, t: string) => ({ text: "桌布呢", topic: t }) }), 0);
  assert.equal(await run(await mk(), r => r.core.agentSaid("main", { turn: 700, text: "要扫码" }), { owner: (_r: any, t: string) => ({ text: "桌布呢", topic: t }) }), 1, "text is not seen in IM");
  { const x = await mk(); x.r.core.setUserRecipient({ id: "voice", priority: 9, async deliver() { return { delivered: true }; } }); assert.equal(await run(x, r => r.core.agentSaid("main", { turn: 700, text: "要扫码" }), { owner: (_r: any, t: string) => ({ text: "桌布呢", topic: t, channel: "voice" }) }), 0); }
});
test("G14 raise at the top still goes to the user through recipients", async () => {
  const r = rig2(); const { t } = await ask(r); await r.turn("web", () => r.core.raise("web", R)); await r.adv(400); await r.turn("main", () => r.core.raise("main", { reason: "要你扫码" })); await r.adv(400); assert.equal(raised(r.u).length, 1);
  const um = await owner(r); const b = await r.turn("main", undefined, "completed", [um.id]); assert.match(L(b), /已经用你的口吻告诉用户/);
  const { t: t2 } = await ask(r, "main", "web", "买灯"); for (let i = 0; i < 6; i++) { const u2 = i === 0 ? await owner(r, { text: "在吗" }) : null; void u2; } assert.ok(t2);
});
test("G15 EMPTY after imSend counts as answered; new owner words don't", async () => {
  const st = (r: any, id: string) => (db(r, "SELECT state FROM owner_inbox WHERE id=?", id)[0] as any).state;
  const r = rig2(); const um = await owner(r, { text: "发邮件" }); r.core.take("main", { turn: 1, step: 1, token: false, userIds: [um.id] }); say(r, { text: "发了" });
  r.core.settle("main", { turn: 1, outcome: "error", lastSuccessfulToolStep: 1, imSendStep: 1 }); r.core.idle("main"); await r.adv(1000);
  assert.equal(st(r, um.id), "done"); await r.adv(700_000); r.core.recover("main", { seenIds: [um.id] }); await r.adv(1000); assert.equal(wakesOf(r, "main"), 0); assert.equal(r.u.got.length, 0);
});
test("G15b duplicate im_send then empty; raise taken too; later step and failed im_send keep the reminder", async () => {
  const st = (r: any, id: string) => (db(r, "SELECT state FROM owner_inbox WHERE id=?", id)[0] as any).state;
  { const r = rig2(); const um = await owner(r, { text: "发邮件" }); r.core.take("main", { turn: 1, step: 1, token: false, userIds: [um.id] }); const a = say(r, { text: "发了" }); r.core.recover("main", { seenIds: [um.id] }); await r.adv(400);
    r.core.take("main", { turn: 2, step: 1, token: true }); assert.equal(say(r, { text: "发了" }).key, a.key); r.core.settle("main", { turn: 2, outcome: "error", lastSuccessfulToolStep: 1, imSendStep: 1 }); r.core.idle("main"); r.wakes.length = 0; await r.adv(700_000); assert.equal(wakesOf(r, "main"), 0); assert.equal(r.u.got.length, 0); await r.core.close(); }
  { const r = rig2(); const um = await owner(r, { text: "发邮件" }); r.core.take("main", { turn: 1, step: 1, token: false, userIds: [um.id] }); assert.throws(() => say(r, { text: "发了", topic: "T-77" })); r.core.settle("main", { turn: 1, outcome: "error", lastSuccessfulToolStep: 1, imSendStep: 1 }); r.core.idle("main"); await r.adv(400); assert.equal(wakesOf(r, "main"), 1); assert.match(L(await r.turn("main")), /还没给用户回话/); await r.core.close(); }
  { const r = rig2(); const a = await owner(r, { text: "发邮件" }); r.core.take("main", { turn: 1, step: 1, token: false, userIds: [a.id] }); say(r, { text: "发了" }); const b = await owner(r, { text: "再买灯" }); r.core.take("main", { turn: 1, step: 2, token: false, userIds: [b.id] }); r.core.settle("main", { turn: 1, outcome: "error", lastSuccessfulToolStep: 1 }); assert.equal(st(r, b.id), "recover"); await r.core.close(); }
});
test("G16 reminder batch replyTo, only without new owner words", async () => {
  const r = rig2(); const um = await owner(r, { text: "买桌布" }); r.core.take("main", { turn: 1, step: 1, token: false, userIds: [um.id] }); r.core.recover("main", { seenIds: [um.id] }); await r.adv(400);
  const n = await owner(r, { text: "还要桌旗" }); const b = r.core.take("main", { turn: 2, step: 1, token: true, userIds: [n.id] }); assert.match(b.text, /还没回/); assert.equal(b.replyTo, undefined);
  r.core.recover("main", { seenIds: [um.id, n.id] }); await r.adv(400); const b2 = r.core.take("main", { turn: 3, step: 1, token: true }); assert.equal(b2.replyTo, n.id, "newest");
});
test("G17 closed topic, purge, uninvolved topics", async () => {
  const r = rig2(); const t = topic(r, "main"); r.core.updateCard("main", { topic: t, version: 1, close: true }); const x = say(r, { text: "补一句", topic: t, options: ["好"] }); assert.equal(x.duplicate, false); assert.equal(r.core.card(t).closed, true);
  await r.adv(40 * 86_400_000); assert.equal(r.core.stats().undeliveredToUser, 0); assert.equal(r.u.got.length, 0);
  await r.core.userAction({ id: "a9", channel: "feishu", account: "x", conversation: "c", senderId: "s", at: "x", messageId: "om", buttonId: x.key + ":1", key: x.key });
});
test("G18 v4 database opens unchanged", async () => {
  const r = rig2(); await r.core.close(); assert.equal((db(r, "PRAGMA user_version")[0] as any).user_version, 4);
});

test("G19 words typed on the web page count as owner words", async () => {
  for (const [args, want] of [[{ text: "三点了" }, 1], [{ text: "要扫码", topic: 1 }, 0]] as any) for (const step of [1, 2]) { const r = rig2(); const { t } = await ask(r); await r.turn("web", () => r.core.raise("web", R)); await r.adv(400);
    r.core.take("main", { turn: 800, step: 1, token: true, ...(step === 1 ? { hasUser: true } : {}) }); if (step === 2) r.core.take("main", { turn: 800, step: 2, token: false, hasUser: true }); r.core.take("main", { turn: 800, step: 3, token: false });
    say(r, { ...args, ...(args.topic ? { topic: t } : {}) }); r.core.settle("main", { turn: 800, outcome: "completed" }); r.core.idle("main"); await r.adv(1000); assert.equal(raised(r.u).length, want); await r.core.close(); }
  const r = rig2(); await ask(r); await r.turn("web", () => r.core.raise("web", R)); await r.adv(400); r.core.take("main", { turn: 799, step: 1, token: false, hasUser: true }); r.core.settle("main", { turn: 799, outcome: "lost" }); r.core.recover("main"); await r.adv(400);
  r.core.take("main", { turn: 801, step: 1, token: true }); say(r, { text: "要扫码" }); r.core.settle("main", { turn: 801, outcome: "completed" }); await r.adv(1000); assert.equal(raised(r.u).length, 0, "the flag is per turn");
});
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
test("G20 openCards / reminders for the page", async () => {
  const r = rig2(); const t = r.core.openTopic("info", { goal: "待看", key: "待看", deadline: "+365d", known: "水费" }).topic; await r.adv(1000); const a = r.core.openTopic("main", { goal: "订周四的餐厅", next: "打电话", waiting: "老王" }).topic; const z = r.core.openTopic("web", { goal: "已经办完的旧事情啊" }).topic; r.core.updateCard("web", { topic: z, version: 1, close: true });
  const c = r.core.openCards(); assert.deepEqual(c.map((x: any) => x.id), [a, t]); assert.deepEqual(Object.keys(c[0]).sort(), ["deadline", "goal", "id", "next", "owner", "status", "updatedAt", "waiting"]); assert.equal(c[0].owner, "主PA"); assert.equal(c[0].next, "打电话"); assert.equal(c[0].waiting, "老王"); assert.equal(c[0].deadline, null); assert.equal(c[1].owner, "信息聚合"); assert.match(c[1].deadline, /^\d{4}-.*Z$/);
  r.core.watch("main", { event: "mail.*" }); r.core.watch("main", { topic: t }); const w1 = r.core.watch("main", { at: "+2h", note: "带伞" }).id, w2 = r.core.watch("info", { at: "+1h" }).id;
  assert.deepEqual(r.core.reminders().map((x: any) => [x.id, x.note]), [[w2, ""], [w1, "带伞"]]); assert.equal(Date.parse(r.core.reminders()[1].at), r.now + 7200_000); assert.deepEqual(Object.keys(r.core.reminders()[0]).sort(), ["at", "id", "note"]);
  await r.adv(3600_001); assert.deepEqual(r.core.reminders().map((x: any) => x.id), [w1]); r.core.watch("main", { cancel: w1 }); assert.deepEqual(r.core.reminders(), []);
  assert.doesNotMatch(r.core.openCardsText("main"), /待看/);
});
test("G21 onChange", async () => {
  const r = rig2(); let n = 0, m = 0; r.core.onChange(() => { throw new Error("x"); }); const off = r.core.onChange(() => { n++; }); const off2 = r.core.onChange(() => { m++; });
  const one = async (f: any, want = 1, why = "") => { n = 0; await f(); await wait(260); assert.equal(n, want, why); };
  let t = ""; await one(() => { t = r.core.openTopic("main", { goal: "订周四的餐厅" }).topic; for (let i = 1; i < 6; i++) r.core.updateCard("main", { topic: t, version: i, status: "第" + i }); }, 1, "merged");
  await one(() => r.core.send("main", { topic: t, to: "web", type: "inform", body: "看看" }), 0, "message"); await one(() => r.core.imSend("main", { text: "好" }), 0, "im"); await one(async () => { await r.core.publish(r.ev()); await owner(r); }, 0, "inputs"); await one(() => r.core.openTopic("main", { goal: "订周四的餐厅" }), 0, "joined existing").catch(() => {});
  let w = ""; await one(() => { w = r.core.watch("main", { at: "+1h" }).id; }, 1, "set"); await one(() => r.core.watch("main", { cancel: w }), 1, "cancel"); await one(() => r.core.watch("main", {}), 0, "list"); r.core.watch("main", { at: "+1m" }); await wait(260); await one(() => r.adv(61_000), 1, "fired");
  await one(() => r.core.updateCard("main", { topic: t, version: r.core.card(t).version, close: true }), 1, "closed"); await one(() => r.core.send("main", { topic: t, to: "web", type: "request", body: "再来" }), 1, "reopened");
  assert.throws(() => r.core.updateCard("main", { topic: t, version: 1, status: "旧" })); assert.ok(m > 0); off(); await one(() => r.core.openTopic("main", { goal: "另一件完全无关的大事" }), 0, "off"); off2(); r.core.onChange(() => { n++; }); r.core.openTopic("main", { goal: "第三件毫不相干的小事" }); await one(() => r.core.close(), 0, "closed core");
});
