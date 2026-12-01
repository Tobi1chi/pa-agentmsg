import { createServer } from "node:http";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export const name = "pa-agentmsg-smoke";
export const inject = ["agents", "attachments", "paAgentmsg", "sessions", "tools"];

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: "fixture_delegate", description: "模拟交办", parameters: {},
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    async execute() { return "已交办"; },
  }));
  const event = data => appendFileSync(process.env.SMOKE_LOG, JSON.stringify(data) + "\n");
  let unregisterGateway;
  const installGateway = () => unregisterGateway ??= ctx.provide("paImGateway", {
    async toContentParts([file]) {
      if (!readFileSync(process.env.SMOKE_LOG, "utf8").includes("image-conversion-started")) {
        event({ kind: "image-conversion-started" });
        await delay(30_000);
      }
      const attachment = await ctx.attachments.saveImage({ data: await readFile(file.path), mediaType: file.mime, name: file.name });
      return [{ type: "image", attachment }];
    },
  });
  if (process.env.SMOKE_GATEWAY) installGateway();
  ctx.tools.register(defineTool({
    name: "im_send", description: "模拟发给用户", parameters: {
      text: { type: "string", required: true }, topic: { type: "string" },
      options: { type: "array", items: { type: "string" } },
    },
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    async execute(args, exec) {
      const result = ctx.paAgentmsg.imSend({ ...args, session: String(exec.agent.session.id) });
      if ("error" in result) return result.error;
      event({ kind: "gateway-send", ...result, text: args.text });
      return "已发";
    },
  }), { when: () => !!ctx.get("paImGateway") });
  const unregister = ctx.paAgentmsg.setUserRecipient({
    id: "smoke",
    relayChannels: ["relayed"],
    async deliver(d) { event({ kind: "delivery", ...d }); return { delivered: true }; },
  });
  let gracefulTurn;
  let finishing = false;
  let rebuild = false;
  ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (payload.agent.id !== "smoke-a" || !rebuild || decision.kind !== "enter") return decision;
    rebuild = false;
    event({ kind: "rebuilt-pre-step" });
    return { ...decision, messages: [...payload.messages] };
  }, { prepend: true });
  ctx.on("session/event", (session, e) => {
    if (session.id !== "smoke-a") return;
    if (e.type === "assistant/message" && e.data.message.content.some(b => b.text === "SMOKE_GRACEFUL_ACK")) {
      gracefulTurn = e.data.turn;
    }
    if (e.type === "turn/end" && e.data.turn === gracefulTurn) finishing = true;
  });
  ctx.on("session/flush", async session => {
    if (session.id !== "smoke-a" || !finishing) return;
    finishing = false;
    event({ kind: "graceful-flushing" });
    await delay(300);
  });
  ctx.on("tools/post-execute", async (exec, result, next) => {
    if (exec.name === "send" && exec.arguments?.body === "SMOKE_CRASH_NOTICE" && String(result.value).startsWith("已发 ")) {
      await ctx.sessions.flush(exec.agent.session);
      event({ kind: "send-committed-before-tool-result" });
      await delay(30_000, undefined, { signal: exec.signal });
    }
    return next();
  });
  const server = createServer(async (req, res) => {
    try {
      const agent = ctx.agents.get("smoke-a");
      if (!agent || !ctx.agents.get("smoke-b")) { res.statusCode = 503; res.end(); return; }
      if (req.url === "/gateway") {
        installGateway();
        res.end("ok");
      } else if (req.url.startsWith("/gateway/")) {
        await agent.whenIdle();
        const mode = req.url.slice("/gateway/".length);
        res.end(JSON.stringify(await ctx.paAgentmsg.userMessage({ id: "gateway:" + mode, channel: "gateway-im",
          conversation: "fixture", text: "SMOKE_GATEWAY_" + mode, at: new Date().toISOString(), attachments: [] })));
      } else if (req.url === "/background") {
        agent.followup(createUserMessage({ source: { kind: "pa-agentmsg" }, content: [{ type: "text", text: "SMOKE_BACKGROUND" }] }));
        res.end("ok");
      } else if (req.url.startsWith("/throw/")) {
        const mode = req.url.slice("/throw/".length);
        res.end(JSON.stringify(await ctx.paAgentmsg.userMessage({ id: "smoke:throw:" + mode, channel: "smoke",
          conversation: "fixture", at: new Date().toISOString(), text: "SMOKE_OWNER_THROW_" + mode, attachments: [] })));
      } else if (req.url.startsWith("/defect/")) {
        const marker = req.url.slice("/defect/".length);
        const at = new Date().toISOString();
        const ack = marker.startsWith("DEFECT_BG_")
          ? await ctx.paAgentmsg.publish({ id: marker, kind: "smoke.defect", source: "smoke", occurredAt: at,
              topic: "T-1", summary: marker, refs: [], asked: false, trust: "system" })
          : await ctx.paAgentmsg.userMessage({ id: marker, channel: "relayed", conversation: "fixture", at, text: marker, attachments: [] });
        res.end(JSON.stringify(ack));
      } else if (req.url === "/owner" || req.url === "/interrupt" || req.url === "/graceful") {
        const interrupt = req.url === "/interrupt";
        const graceful = req.url === "/graceful";
        res.end(JSON.stringify(await ctx.paAgentmsg.userMessage({
          id: graceful ? "smoke:owner:3" : interrupt ? "smoke:owner:2" : "smoke:owner:1",
          channel: "smoke", conversation: "owner", at: new Date().toISOString(),
          text: graceful ? "SMOKE_OWNER_GRACEFUL" : interrupt ? "SMOKE_OWNER_INTERRUPTED" : "SMOKE_OWNER_INTENT", attachments: [],
        })));
      } else if (req.url === "/image-order") {
        const inbound = { channel: "smoke", conversation: "owner", at: new Date().toISOString() };
        const image = ctx.paAgentmsg.userMessage({ ...inbound, id: "smoke:photo", text: "SMOKE_PHOTO_CAPTION",
          attachments: [{ kind: "image", path: join(process.cwd(), "owner-input.png"), name: "owner-input.png", mime: "image/png" }] });
        const text = ctx.paAgentmsg.userMessage({ ...inbound, id: "smoke:after-photo", text: "SMOKE_TEXT_AFTER_PHOTO", attachments: [] });
        res.end(JSON.stringify(await Promise.all([image, text])));
      } else if (req.url === "/legacy-image") {
        await agent.whenIdle();
        await unregisterGateway();
        unregisterGateway = undefined;
        const legacyServiceKey = "pa" + "Channels";
        ctx.provide(legacyServiceKey, {
          async toContentParts() {
            event({ kind: "legacy-converter-called" });
            return [{ type: "text", text: "SMOKE_LEGACY_CONVERTER" }];
          },
        });
        res.end(JSON.stringify(await ctx.paAgentmsg.userMessage({
          id: "smoke:legacy-photo", channel: "smoke", conversation: "owner", at: new Date().toISOString(),
          text: "SMOKE_LEGACY_PHOTO", attachments: [{ kind: "image", path: join(process.cwd(), "owner-input.png"), mime: "image/png" }],
        })));
      } else if (req.url === "/stale") {
        await agent.whenIdle();
        rebuild = true;
        agent.followup(createUserMessage({ content: [{ type: "text", text: "(收件箱)" }], source: { kind: "pa-agentmsg", token: true } }));
        agent.followup(createUserMessage({ content: [{ type: "text", text: "SMOKE_AFTER_STALE" }], source: { kind: "user" } }));
        res.end("ok");
      } else if (req.url === "/warm") {
        for (let i = 0; i < 3; i++) {
          agent.followup(createUserMessage({ content: [{ type: "text", text: "HISTORY_FILL " + ("旧聊天".repeat(850)) }], source: { kind: "user" } }));
          await agent.whenIdle();
        }
        res.end("ok");
      } else if (req.url === "/context") {
        await agent.whenIdle();
        const surface = agent.session.deriveMessages().flatMap(m => m.content.flatMap(block => block.type === "text" ? [block.text] : []));
        const users = agent.session.snapshotEvents().filter(e => e.type === "user/message");
        const seen = users.filter(e => e.data.source?.paMessage?.id === "smoke:owner:2").length;
        const photoMessages = users.filter(e => ["smoke:photo", "smoke:after-photo"].includes(e.data.source?.paMessage?.id));
        res.end(JSON.stringify({ surface, seen, tokens: users.filter(e => e.data.source?.token === true).length,
          photos: photoMessages.map(e => ({ id: e.data.source.paMessage.id, types: e.data.content.map(b => b.type) })) }));
      } else if (req.url === "/compact") {
        await agent.whenIdle();
        const compacted = await ctx.get("compaction").compactNow(agent, new AbortController().signal);
        res.end(JSON.stringify(!!compacted));
      } else {
        res.end("ready");
      }
    } catch (error) { res.statusCode = 500; res.end(error.message); }
  });
  ctx.effect(() => {
    server.listen(Number(process.env.SMOKE_PORT), "127.0.0.1");
    return () => { unregister(); server.close(); server.closeAllConnections(); };
  });
}
