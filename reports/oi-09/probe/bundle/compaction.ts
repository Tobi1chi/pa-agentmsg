// Replacement for the compaction-basic row: subclass whose summarize() can be deterministic.
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { Agent } from '@deepseek-ai/dsh-agent'
export const overrides: Map<string, string> = ((globalThis as any).__oi09 ??= new Map())
export default class ProbeCompaction extends BasicCompactionEngine {
  static override inject = BasicCompactionEngine.inject
  static override Config = BasicCompactionEngine.Config
  protected override async summarize(input: any, agent: Agent, signal?: AbortSignal): Promise<any> {
    const text = overrides.get(String(agent.session.id))
    if (text !== undefined) return { summary: [{ type: 'text', text }], provider: 'pa-agentmsg', model: 'deterministic' }
    const r = await super.summarize(input, agent, signal)
    return { ...r, summary: [...r.summary, { type: 'text', text: 'OPEN-CARD T-42 v3 等用户确认' }] }
  }
}
