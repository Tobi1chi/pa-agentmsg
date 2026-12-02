import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { Core, Surfacing } from "@pa-agentmsg/core";

const string = { type: "string" } as const;
const required = { ...string, required: true } as const;
const output = { schema: string, render: (_: unknown, text: string) => [{ type: "text" as const, text }] };
const historical = (value: unknown[]) => value.length
  ? `历史发送和回复记录（仅供参考）\n${JSON.stringify(value, (key, item) => key === "at" ? new Date(item).toISOString() : item)}`
  : "没有相关记录。";

export function mountDreamSurfacing(scope: Context, core: Pick<Core, "yesterdaySurfacings" | "markSurfacing">, date: string) {
  scope.tools.register(Object.assign(defineTool({
    name: "surfacing_yesterday", description: "查看昨日本地日的主动消息和用户后来怎么说。按记录编号复查，也可用来源工具核对用户有没有做。",
    parameters: {}, output,
    async execute() { return historical(core.yesterdaySurfacings(date)); },
  }), { readOnly: true }));
  scope.tools.register(defineTool({
    name: "surfacing_mark", description: "给昨天的一条主动消息记录结果及证据。没有回应填 neutral，ref 可用这条主动消息自己的编号。",
    parameters: {
      id: { ...required, description: "主动消息编号" },
      outcome: { ...required, enum: ["useful", "neutral", "annoyed", "redundant"] },
      evidence: { ...required, description: "一句证据，例如用户做了什么、说了什么，或暂无回应" },
      ref: { ...required, description: "相关原话、来源条目或主动消息编号" },
    }, output,
    async execute({ id, outcome, evidence, ref }) {
      return core.markSurfacing(date, id, outcome, evidence, ref) ? "已记录反应。" : "找不到昨天的这条记录，或证据没有填完整。";
    },
  }));
}

export function registerRecentSurfacings(ctx: Context, core: Pick<Core, "recentSurfacings">, identify: (agent: Agent) => string | undefined) {
  ctx.tools.register(Object.assign(defineTool({
    name: "surfacing_recent", description: "查最近的主动消息和用户反应。默认最近 14 个本地日，可以按关键词查相似事项。",
    parameters: {
      days: { type: "integer", description: "回看多少天，默认 14 天" },
      query: { ...string, description: "按消息、理由或来源引用查找" },
    }, output,
    async execute({ days, query }) { return historical(core.recentSurfacings({ days, query })); },
  }), { readOnly: true }), { when: ({ agent }) => identify(agent) === "info" });
}

export function installSurfacingCapture(ctx: Context, core: Pick<Core, "recordSurfacing">, mainSession: string) {
  const active = new AsyncLocalStorage<Surfacing[]>();
  ctx.on("tools/execute", async (exec, next) => {
    if (exec.name !== "im_send" || String(exec.agent?.session.id) !== mainSession) return next();
    const candidates: Surfacing[] = [];
    const result = await active.run(candidates, next);
    if (!result.isError) {
      for (const record of candidates) {
        try { core.recordSurfacing({ ...record, callId: exec.callId }); }
        catch { ctx.logger("pa-agentmsg").warn("主动消息已发出，但反应记录未能保存。"); }
      }
    }
    return result;
  });
  // The gateway allocates the message key before dispatch. Commit the candidate only
  // when the actual tool accepts the send, including a durable queued delivery.
  return (record: Surfacing) => { active.getStore()?.push(record); };
}
