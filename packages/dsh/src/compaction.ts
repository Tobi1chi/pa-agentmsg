import type { Agent } from "@deepseek-ai/dsh-agent";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";

export interface ContextSource {
  openCards(): string;
  fresh?: string;
}
export const contextSources = new Map<string, ContextSource>();

export default class PaCompactionEngine extends BasicCompactionEngine {
  static override inject = BasicCompactionEngine.inject;
  static override Config = BasicCompactionEngine.Config;

  protected override async summarize(
    input: Parameters<BasicCompactionEngine["summarize"]>[0], agent: Agent, signal?: AbortSignal,
  ): ReturnType<BasicCompactionEngine["summarize"]> {
    const source = contextSources.get(String(agent.session.id));
    if (source?.fresh !== undefined) {
      return { summary: [{ type: "text", text: source.fresh }], provider: "pa-agentmsg", model: "none" };
    }
    const result = await super.summarize(input, agent, signal);
    const cards = source?.openCards();
    return cards ? { ...result, summary: [...result.summary, { type: "text", text: `【没结束的事】\n${cards}` }] } : result;
  }
}
