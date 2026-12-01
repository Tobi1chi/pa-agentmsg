import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { writeSpool } from "../../packages/dsh/src/spool.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dsh = process.env.DSH_BIN;
const text = content => typeof content === "string" ? content : (content ?? []).map(b => b.text ?? "").join("\n");
const waitFor = async (poll, description, timeout = 12_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await poll();
    if (result) return result;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${description}`);
};

function fakeModel(requests) {
  return createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { messages, model, tools } = JSON.parse(body);
    const last = messages.at(-1);
    const latest = text(last.content);
    const boundary = messages.findLastIndex(m => m.role === "assistant");
    const fresh = messages.slice(boundary + 1).map(m => text(m.content)).join("\n");
    const call = tools?.map(tool => tool.function.name) ?? [];
    let action;
    let answer = "SMOKE_OK";
    const topic = /已开 (T-\d+)/.exec(latest)?.[1];
    const target = /(m-\d+)[^\n]*\[request[^\n]*SMOKE_REQUEST/.exec(latest)?.[1];
    const targetTopic = /(T-\d+) SMOKE_TOPIC/.exec(latest)?.[1];
    const throwMode = /SMOKE_OWNER_THROW_(bubble|delegate)/.exec(fresh)?.[1];
    const custom = /(m-\d+)[^\n]*\[handoff[^\n]*SMOKE_WORK_(bubble|delegate)/.exec(latest);
    const activeText = last.role === "tool"
      ? messages[boundary]?.tool_calls?.[0]?.function?.arguments?.match(/DEFECT_(BG|MAIN)_TOOL(?=_SENT_ONCE)/)?.[0] ?? "" : fresh;
    const defect = ["DEFECT_NEW", "DEFECT_RESUME"].find(tag => activeText.includes(tag)) ?? activeText.match(/DEFECT_[A-Z_]+/)?.[0];
    const prior = requests.filter(r => r.defect === defect);
    const reminder = /用户这句/.test(activeText);
    if (last.role === "tool" && messages[boundary]?.tool_calls?.[0]?.function?.name === "im_send") {
      answer = "";
    } else if (fresh.includes("SMOKE_GATEWAY_send") && call.includes("im_send")) {
      action = ["im_send", { text: "SMOKE_GATEWAY_SENT", topic: "T-1", options: ["继续"] }];
    } else if (fresh.includes("SMOKE_GATEWAY_plain")) {
      answer = "SMOKE_GATEWAY_PLAIN";
    } else if (throwMode && last.role !== "tool" && call.includes("send")) {
      action = ["send", { topic: "T-1", to: "browser", type: " Handoff ", body: "SMOKE_WORK_" + throwMode, " PROOF ": "还有一份发票" }];
    } else if (custom && call.includes("raise")) {
      action = ["raise", { request: custom[1], kind: "缺材料",
        reason: "SMOKE_EXCEPTION_" + custom[2] + " m-900 缺少原件", need: "T-11 补发文件" }];
    } else if (/\[raise\][\s\S]*SMOKE_EXCEPTION_delegate/.test(latest) && call.includes("fixture_delegate")) {
      action = ["fixture_delegate", {}];
    } else if (fresh.includes("SMOKE_BACKGROUND")) {
      answer = "SMOKE_BACKGROUND_OK";
    } else if (defect === "DEFECT_FAIL" || defect === "DEFECT_WAIT") {
      requests.push({ defect, messages: messages.map(m => text(m.content)), status: 500 });
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "fixture failure" } }));
      return;
    } else if (defect === "DEFECT_NEW" || defect === "DEFECT_RESUME") {
      answer = "DEFECT_ANSWER";
    } else if (defect === "DEFECT_BG_TOOL" || defect === "DEFECT_MAIN_TOOL") {
      if (last.role === "tool") answer = "";
      else if (reminder && prior.some(r => r.reminder && r.action)) answer = "DEFECT_TOOLS_ANSWER";
      else action = ["send", { topic: "T-1", to: "user", type: "inform", body: defect + "_SENT_ONCE" }];
    } else if (defect === "DEFECT_BG_PLAIN" || defect === "DEFECT_MAIN_PLAIN") {
      answer = prior.length ? "DEFECT_PLAIN_ANSWER" : "";
    } else if (fresh.includes("SMOKE_OWNER_GRACEFUL")) {
      answer = "SMOKE_GRACEFUL_ACK";
    } else if (last.role === "tool" && latest.includes("已经发过了") && messages.some(m => text(m.content).includes("SMOKE_CRASH_NOTICE"))) {
      answer = "SMOKE_RECOVERED";
    } else if (fresh.includes("SMOKE_OWNER_INTERRUPTED")) {
      action = ["send", { topic: "T-1", to: "user", type: "inform", body: "SMOKE_CRASH_NOTICE" }];
    } else if (fresh.includes("SMOKE_OWNER_INTENT") && call.includes("open_topic")) {
      action = ["open_topic", { goal: "SMOKE_TOPIC", with: ["browser"] }];
    } else if (topic && last.role === "tool" && call.includes("send")) {
      action = ["send", { topic, to: "browser", type: "request", body: "SMOKE_REQUEST",
        refs: [], reply_to: "", status: "accepted", deadline: "", urgent: true, options: [] }];
    } else if (target && targetTopic && call.includes("send")) {
      action = ["send", { topic: targetTopic, to: "a", type: "reply", body: "SMOKE_REPLY", reply_to: target }];
    } else if (latest.includes("SMOKE_REPLY")) {
      answer = "SMOKE_AWAKE";
    } else if (latest.includes("SMOKE_AFTER_STALE")) {
      answer = "SMOKE_STALE_DRAINED";
    } else if (last.role === "tool" && messages.some(m => text(m.content).includes("SMOKE_OWNER_INTENT"))) {
      answer = "SMOKE_OWNER_ACK";
    }
    const imageUrls = messages.flatMap(m => Array.isArray(m.content)
      ? m.content.filter(b => b.type === "image_url").map(b => b.image_url.url) : []);
    requests.push({ latest, action, answer, messages: messages.map(m => text(m.content)), imageUrls, defect, reminder });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta, finish = null) => res.write("data: " + JSON.stringify({
      id: "smoke", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }],
    }) + "\n\n");
    if (action) {
      chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_" + requests.length, type: "function",
        function: { name: action[0], arguments: JSON.stringify(action[1]) },
      }] });
      chunk({}, "tool_calls");
    } else {
      if (answer) chunk({ role: "assistant", content: answer });
      chunk({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

test("real DSH request/reply, shutdown recovery, compaction and owner images", { timeout: 60_000 }, async t => {
  assert.ok(dsh, "Set DSH_BIN to the DSH 0.2.2-rc.5 executable");
  const run = mkdtempSync(join(tmpdir(), "pa-agentmsg-smoke-"));
  const home = join(run, "home"), profile = join(home, "profiles/agentmsg");
  const workspace = join(run, "workspace"), data = join(run, "data");
  mkdirSync(join(profile, "node_modules"), { recursive: true });
  mkdirSync(workspace);
  writeFileSync(join(workspace, "owner-input.png"), Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFElEQVR4nGOoJxEwjGoY1TB8NQAAjTl9EJLDg8QAAAAASUVORK5CYII=", "base64"));
  const packageDir = join(repo, "packages/dsh");
  const testBundle = join(repo, "test/integration/bundle");
  mkdirSync(join(profile, "node_modules/@pa-agentmsg"));
  symlinkSync(packageDir, join(profile, "node_modules/@pa-agentmsg/dsh"));
  symlinkSync(testBundle, join(profile, "node_modules/pa-agentmsg-smoke"));
  writeFileSync(join(profile, "cordis.yml"), "[]\n");
  writeFileSync(join(profile, "package.json"), JSON.stringify({
    name: "dsh-profile-agentmsg", private: true,
    dependencies: { "@pa-agentmsg/dsh": "link:" + packageDir, "pa-agentmsg-smoke": "link:" + testBundle },
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@pa-agentmsg/dsh", "pa-agentmsg-smoke"] } },
  }));
  const requests = [];
  const llm = fakeModel(requests);
  const llmPort = await listen(llm);
  const portProbe = createServer();
  const port = await listen(portProbe);
  await new Promise(resolve => portProbe.close(resolve));
  t.after(() => { llm.close(); llm.closeAllConnections(); });
  writeFileSync(join(profile, "cordis.patch.yml"), `
- id: llm-pi-ai
  config:
    providers:
      fake:
        apiKeyEnv: SMOKE_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:${llmPort}/v1
        compat: { supportsDeveloperRole: false, maxTokensField: max_tokens }
        retryPolicy: { mode: normal, maxRetries: 0 }
        models: [{ id: fake-1, contextWindow: 65536, maxTokens: 4096, input: [text, image] }]
- id: agent-default-model
  config: { provider: fake, model: fake-1 }
- id: pa-agentmsg
  config:
    dataDir: ${JSON.stringify(data)}
    cwd: ${JSON.stringify(workspace)}
    kinds: { handoff: { expectReply: true, wake: true, hint: 交办 } }
    fields: { proof: 相关材料 }
    delegateTools: [fixture_delegate]
    context: { idleMinutes: 0, checkMs: 100, windowStart: "00:00", windowEnd: "00:00" }
    limits: { maxAttempts: 2, retryBackoffMs: [900] }
    agents:
      - { id: a, name: 主PA, session: smoke-a, main: true, tools: [open_topic, send, fixture_delegate, im_send] }
      - { id: browser, name: 信息助理, session: smoke-b, tools: [send, raise], subscribes: [smoke.defect] }
`);
  const log = join(run, "dsh.log"), deliveries = join(run, "deliveries.jsonl");
  writeFileSync(log, "");
  t.diagnostic(`DSH log: ${log}`);
  const op = route => fetch(`http://127.0.0.1:${port}/${route}`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
  async function boot(gateway = false) {
    const child = spawn(dsh, ["--profile", "agentmsg"], {
      cwd: workspace,
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: run, DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1",
        SMOKE_KEY: "fake-local", SMOKE_LOG: deliveries, SMOKE_PORT: String(port), SMOKE_GATEWAY: gateway ? "1" : "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = new Promise((resolve, reject) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", reject);
    });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", data => appendFileSync(log, data));
    const stop = async (signal = "SIGTERM") => {
      child.kill(signal);
      const forced = setTimeout(() => child.kill("SIGKILL"), 3000);
      try { return await exited; } finally { clearTimeout(forced); }
    };
    t.after(() => stop());
    await waitFor(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("DSH exited before the plugin attached");
      return (await op("ready"))?.ok;
    }, "both agents to attach");
    return stop;
  }
  const stop = await boot();
  assert.deepEqual(await (await op("owner")).json(), { accepted: true, duplicate: false });
  const inboxWake = await waitFor(() => requests.find(r => r.answer === "SMOKE_AWAKE"), "A to see B's reply");
  const ownerTurn = requests.find(r => r.action?.[0] === "open_topic");
  assert.match(ownerTurn.messages.join("\n"), /（这轮的正文会直接发给用户，别再 send 给 user 说一遍。）/);
  assert.match(inboxWake.latest, /SMOKE_REPLY[\s\S]*（这轮的正文用户看不到：.*正文写「无」结束。）/);
  assert.equal(requests.filter(r => r.action?.[1].body === "SMOKE_REQUEST").length, 1);
  assert.equal(requests.filter(r => r.action?.[1].body === "SMOKE_REPLY").length, 1);
  assert.equal(requests.filter(r => r.messages.some(m => m.includes("SMOKE_OWNER_INTENT"))).length > 0, true);
  const ownerDelivery = await waitFor(() => existsSync(deliveries) && readFileSync(deliveries, "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).find(d => d.text === "SMOKE_OWNER_ACK"), "owner-channel delivery");
  assert.equal(ownerDelivery.inReplyTo, "smoke:owner:1");
  assert.equal(ownerDelivery.preferChannel, "smoke");
  assert.equal((await op("stale")).ok, true);
  await waitFor(() => requests.some(r => r.answer === "SMOKE_STALE_DRAINED"), "the wake behind a stale token");
  assert.match(readFileSync(deliveries, "utf8"), /rebuilt-pre-step/);
  assert.equal(requests.some(r => r.messages.some(m => m.includes("(收件箱)"))), false);

  assert.equal((await op("interrupt")).ok, true);
  using db = new DatabaseSync(join(data, "agentmsg.db"), { readOnly: true });
  const crashNotice = db.prepare("SELECT delivered FROM deliveries WHERE json_extract(payload,'$.text')='SMOKE_CRASH_NOTICE'");
  await waitFor(() => readFileSync(deliveries, "utf8").includes("send-committed-before-tool-result") && crashNotice.get()?.delivered,
    "the send to commit while the tool result is still pending");
  await stop("SIGKILL");
  const afterCrash = await boot();
  await waitFor(() => requests.some(r => r.answer === "SMOKE_RECOVERED"), "an answer after crash recovery");
  const replay = requests.find(r => r.latest.includes("用户这句还没回") && r.latest.includes("SMOKE_OWNER_INTERRUPTED"));
  assert.match(replay.latest, /上次你已经：发出 m-\d+ 给用户「SMOKE_CRASH_NOTICE」/);
  assert.ok(replay.messages.some(m => m.includes("Its outcome is unknown")));
  assert.equal(crashNotice.all().length, 1);
  await waitFor(() => readFileSync(deliveries, "utf8").includes("SMOKE_RECOVERED"), "the recovered answer to reach the owner");
  const recovered = await (await op("context")).json();
  assert.equal(recovered.seen, 1);
  assert.equal(recovered.tokens, 0);
  assert.equal(requests.filter(r => r.action?.[1].body === "SMOKE_REQUEST").length, 1);
  assert.equal(requests.filter(r => r.action?.[1].body === "SMOKE_REPLY").length, 1);

  assert.equal((await op("warm")).ok, true);
  const beforeDay = requests.length;
  assert.equal(await (await op("compact")).json(), true);
  assert.equal(requests.length, beforeDay + 1);
  assert.ok((await (await op("context")).json()).surface.some(text => text.includes("【没结束的事】") && text.includes("SMOKE_TOPIC")));
  assert.equal((await op("warm")).ok, true);
  const before = requests.length;
  const stamp = new Date().toISOString();
  writeSpool(data, { id: "smoke-dream", source: "pa-mem", kind: "dream.done", occurredAt: stamp,
    asked: false, summary: "夜里整理好了", refs: [], trust: "system", data: { digest: ["SMOKE_DIGEST"] } });
  const context = await waitFor(async () => {
    const response = await op("context");
    if (!response?.ok) return;
    const { surface } = await response.json();
    return surface.find(text => text.includes("【没结束的事】") && text.includes("SMOKE_DIGEST"));
  }, "new context after dream.done", 40_000);
  assert.match(context, /SMOKE_TOPIC/);
  assert.match(context, /【最近几轮】/);
  assert.equal(requests.length, before, "nightly compaction should not ask the model");

  assert.equal((await op("graceful")).ok, true);
  await waitFor(() => readFileSync(deliveries, "utf8").includes("graceful-flushing"), "a completed turn with flush still pending");
  assert.deepEqual(await afterCrash("SIGTERM"), { code: 0, signal: null });
  const beforeImage = await boot(true);
  assert.equal(db.prepare("SELECT state FROM requests").get()?.state, "done");
  assert.equal(db.prepare("SELECT state FROM owner_inbox WHERE id='smoke:owner:3'").get()?.state, "done");
  assert.equal(requests.filter(r => r.answer === "SMOKE_GRACEFUL_ACK").length, 1);

  assert.equal((await op("image-order")).ok, true);
  await waitFor(() => readFileSync(deliveries, "utf8").includes("image-conversion-started"), "image conversion to begin");
  assert.equal(requests.some(r => r.messages.some(m => m.includes("SMOKE_TEXT_AFTER_PHOTO"))), false);
  await beforeImage("SIGKILL");
  const afterImage = await boot(true);
  await t.test("real plugin looks up paImGateway and ignores the legacy service", async () => {
    const withImage = await waitFor(() => requests.find(r => r.imageUrls.some(url => /^data:image\/\w+;base64,/.test(url))),
      "the real DSH model request to include the recovered image");
    await waitFor(() => requests.some(r => r.messages.some(m => m.includes("SMOKE_TEXT_AFTER_PHOTO"))), "the text behind the image");
    assert.match(withImage.messages.join("\n"), /SMOKE_PHOTO_CAPTION/);
    assert.doesNotMatch(withImage.messages.join("\n"), /附件：image/);
    const { photos } = await (await op("context")).json();
    assert.deepEqual(photos, [{ id: "smoke:photo", types: ["text", "image"] }, { id: "smoke:after-photo", types: ["text"] }]);

    assert.deepEqual(await (await op("legacy-image")).json(), { accepted: true, duplicate: false });
    const legacyPhoto = await waitFor(() => requests.find(r => r.messages.some(m => m.includes("SMOKE_LEGACY_PHOTO"))),
      "the real DSH model request to include the legacy photo caption");
    assert.match(legacyPhoto.messages.join("\n"), /附件：image .*owner-input\.png/);
    assert.doesNotMatch(legacyPhoto.messages.join("\n"), /SMOKE_LEGACY_CONVERTER/);
    assert.equal(readFileSync(deliveries, "utf8").includes("legacy-converter-called"), false);
  });

  const receipt = key => readFileSync(deliveries, "utf8").trim().split("\n").map(JSON.parse).filter(d => d.key === key);
  const runDefect = async marker => assert.deepEqual(await (await op("defect/" + marker)).json(), { accepted: true, duplicate: false });
  const background = key => db.prepare(`SELECT i.state,i.attempt FROM inputs x JOIN inbox i USING(seq)
    WHERE x.id=? AND i.agent='browser'`).get(key);
  const reminderRow = key => db.prepare(`SELECT i.state,i.attempt,m.body FROM owner_inbox u
    JOIN messages m ON m.type='system' AND json_extract(m.payload,'$.causedBy')=('m-' || u.seq)
    JOIN inbox i ON i.seq=m.seq AND i.agent='a' WHERE u.id=?`).get(key);
  const seenDefect = (key, answer) => requests.find(r => r.defect === key && (answer === undefined || r.answer === answer));

  await runDefect("DEFECT_BG_TOOL");
  await waitFor(() => background("DEFECT_BG_TOOL")?.state === "done", "tool-complete background turn");
  assert.equal(background("DEFECT_BG_TOOL").attempt, 0);
  assert.equal(requests.filter(r => r.defect === "DEFECT_BG_TOOL").length, 2);
  await runDefect("DEFECT_BG_PLAIN");
  await waitFor(() => background("DEFECT_BG_PLAIN")?.state === "done", "plain empty background turn to retry");
  assert.equal(background("DEFECT_BG_PLAIN").attempt, 1);
  assert.ok(seenDefect("DEFECT_BG_PLAIN", "DEFECT_PLAIN_ANSWER"));

  await runDefect("DEFECT_MAIN_TOOL");
  await waitFor(() => reminderRow("DEFECT_MAIN_TOOL")?.state === "done", "tool reminder to answer after another empty turn");
  assert.equal(reminderRow("DEFECT_MAIN_TOOL").attempt, 1);
  assert.match(reminderRow("DEFECT_MAIN_TOOL").body, /你刚才调过工具/);
  const relayed = readFileSync(deliveries, "utf8").trim().split("\n").map(JSON.parse)
    .find(d => d.inReplyTo === "DEFECT_MAIN_TOOL" && d.text === "DEFECT_TOOLS_ANSWER");
  assert.equal(relayed?.preferChannel, "relayed");
  assert.equal(db.prepare("SELECT count(*) n FROM deliveries WHERE json_extract(payload,'$.text')='DEFECT_MAIN_TOOL_SENT_ONCE'").get().n, 1);
  await runDefect("DEFECT_MAIN_PLAIN");
  await waitFor(() => reminderRow("DEFECT_MAIN_PLAIN")?.state === "done", "plain empty main turn to recover");
  assert.match(reminderRow("DEFECT_MAIN_PLAIN").body, /^用户这句还没回/);

  await runDefect("DEFECT_WAIT");
  await waitFor(() => reminderRow("DEFECT_WAIT")?.state === "pending" && reminderRow("DEFECT_WAIT").attempt === 1, "reminder backoff");
  await runDefect("DEFECT_NEW");
  await waitFor(() => reminderRow("DEFECT_WAIT")?.state === "done", "new owner input to finish the reminder in backoff");
  assert.ok(seenDefect("DEFECT_NEW")?.messages.some(m => m.includes("用户这句还没回：「DEFECT_WAIT」")));
  assert.equal(receipt("undone:DEFECT_WAIT").length, 0);

  await runDefect("DEFECT_FAIL");
  await waitFor(() => db.prepare("SELECT delivered FROM deliveries WHERE key='undone:DEFECT_FAIL'").get()?.delivered,
    "the exhausted owner reminder to be announced once");
  assert.equal(reminderRow("DEFECT_FAIL").attempt, 2);
  assert.equal(receipt("undone:DEFECT_FAIL").length, 1);
  assert.deepEqual(await afterImage("SIGTERM"), { code: 0, signal: null });
  await boot();
  assert.equal(reminderRow("DEFECT_FAIL").state, "dead");
  await runDefect("DEFECT_RESUME");
  await waitFor(() => reminderRow("DEFECT_FAIL")?.state === "done", "the real owner turn to finish the dead reminder");
  assert.ok(seenDefect("DEFECT_RESUME")?.messages.some(m => m.includes("用户这句还没回：「DEFECT_FAIL」")));
  assert.equal(receipt("undone:DEFECT_FAIL").length, 1);
  assert.equal(requests.filter(r => r.defect === "DEFECT_FAIL" && r.status === 500).length, 3);
  assert.equal(requests.filter(r => r.defect === "DEFECT_WAIT" && r.status === 500).length, 2);

  await t.test("real DSH custom request, raise, delegation and background hint", async () => {
    assert.equal((await op("background")).ok, true);
    const bg = await waitFor(() => requests.find(r => r.answer === "SMOKE_BACKGROUND_OK"), "background turn");
    assert.match(bg.latest, /正文用户看不到/);
    for (const mode of ["bubble", "delegate"]) {
      assert.equal((await (await op("throw/" + mode)).json()).accepted, true);
      const raised = await waitFor(() => requests.find(r => r.action?.[0] === "raise"
        && r.action[1].reason.includes("SMOKE_EXCEPTION_" + mode)), mode + " tool call");
      assert.match(raised.latest, /\[handoff[^\]]*\].*（proof：还有一份发票）/);
      const seq = Number(raised.action[1].request.slice(2));
      const result = await waitFor(() => {
        const row = db.prepare(`SELECT i.state,i.caught,r.state AS request_state,x.root FROM requests r JOIN messages m
          ON r.answer=('m-' || m.seq) JOIN raises x ON x.seq=m.seq JOIN inbox i ON i.seq=m.seq
          WHERE r.seq=? AND i.agent='a'`).get(seq);
        return row?.state === "done" && row;
      }, mode + " raise to settle");
      assert.equal(result.request_state, "raised");
      assert.equal(result.caught, mode === "delegate" ? 1 : 0);
      const key = "raise:" + result.root;
      if (mode === "delegate") {
        assert.equal(receipt(key).length, 0);
        assert.equal(db.prepare("SELECT 1 FROM deliveries WHERE key=?").get(key), undefined);
      } else {
        const [d] = await waitFor(() => receipt(key).length && receipt(key), "raised exception to reach the owner");
        assert.equal(d.inReplyTo, "smoke:throw:bubble");
        assert.equal(d.topic, "T-1");
        assert.match(d.text, /缺少原件。需要补发文件。/);
        assert.doesNotMatch(d.text, /m-900|T-11|缺材料/);
        assert.equal(receipt(key).length, 1);
      }
    }
  });

  await t.test("late gateway uses im_send and settles owner input after an empty answer", async () => {
    assert.equal((await op("gateway")).ok, true);
    assert.equal((await (await op("gateway/send")).json()).accepted, true);
    const ownerState = id => db.prepare("SELECT state FROM owner_inbox WHERE id=?").get(id)?.state;
    const sent = await waitFor(() => {
      const result = requests.find(r => r.action?.[0] === "im_send");
      return result && ownerState("gateway:send") === "done" && result;
    }, "im_send and owner turn settlement");
    assert.match(sent.messages.join("\n"), /要让用户看到就用 im_send/);
    assert.doesNotMatch(sent.latest, /正文会直接发给用户|正文用户看不到/);
    assert.equal(reminderRow("gateway:send"), undefined);
    const row = db.prepare("SELECT key,delivered FROM deliveries WHERE json_extract(payload,'$.text')='SMOKE_GATEWAY_SENT'").get();
    assert.ok(row?.delivered);
    const records = receipt(row.key);
    assert.deepEqual(records.map(r => r.kind), ["gateway-send"]);
    assert.deepEqual(records[0].buttons, [{ id: row.key + ":1", label: "继续" }]);
    assert.equal((await (await op("gateway/plain")).json()).accepted, true);
    await waitFor(() => ownerState("gateway:plain") === "done", "the main IM plain-text turn");
    assert.ok(requests.some(r => r.answer === "SMOKE_GATEWAY_PLAIN"));
    assert.equal(db.prepare("SELECT 1 FROM deliveries WHERE json_extract(payload,'$.text')='SMOKE_GATEWAY_PLAIN'").get(), undefined);
  });
});
