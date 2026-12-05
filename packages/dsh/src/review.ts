import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { AgentmsgError, type Core } from "@pa-agentmsg/core";

const string = { type: "string" } as const;
const required = { ...string, required: true } as const;
const output = { schema: string, render: (_: unknown, text: string) => [{ type: "text" as const, text }] };
const clip = (text: string, max: number) => [...text].length > max ? [...text].slice(0, max).join("") + "…" : text;

function attempt(run: () => string) {
  try { return run(); }
  catch (error) { if (error instanceof AgentmsgError) return error.message; throw error; }
}

/** Nightly tools to look over open cards and tidy the ones whose work is over. */
export function mountDreamCards(scope: Context, core: Pick<Core, "reviewCards" | "tidyCard">) {
  scope.tools.register(Object.assign(defineTool({
    name: "cards_review",
    description: "看还开着的现状卡，每张带最近三条消息。长期清单不在这里。",
    parameters: {}, output,
    async execute() {
      const cards = core.reviewCards().map(c => ({
        ...c, known: clip(c.known, 600), recent: c.recent.map(m => ({ ...m, body: clip(m.body, 200) })),
      }));
      return cards.length ? JSON.stringify(cards) : "没有开着的现状卡。";
    },
  }), { readOnly: true }));
  scope.tools.register(defineTool({
    name: "card_close",
    description: "给已经办完、过时或被别的卡取代的现状卡结案。reason 写一句依据，会写进卡的进度。用户自己的承诺卡不能在这里结案。",
    parameters: { topic: { ...required, description: "话题编号" }, reason: { ...required, description: "结案依据" } }, output,
    async execute({ topic, reason }) {
      if (!reason.trim()) return "写一句结案依据。";
      return attempt(() => `${core.tidyCard(topic, { close: reason }).id} 已结束。`);
    },
  }));
  scope.tools.register(defineTool({
    name: "card_retitle",
    description: "现状卡的目标截断了或写错了，改写成一句完整的话。",
    parameters: { topic: { ...required, description: "话题编号" }, goal: { ...required, description: "新的目标" } }, output,
    async execute({ topic, goal }) {
      if (!goal.trim()) return "写一句这个话题要办什么。";
      return attempt(() => `${core.tidyCard(topic, { goal }).id} 的目标已改。`);
    },
  }));
}
