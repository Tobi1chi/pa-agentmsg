import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { defineTool } from '@deepseek-ai/dsh-tools'
export const name = 'vert'
export const inject = ['tools', 'agents', 'paAgentmsg', 'compaction', 'sessions']
const LOG = process.env.VERT_LOG!
const log = (o: any) => appendFileSync(LOG, JSON.stringify({ at: Date.now(), ...o }) + '\n')
const tx = (c: any) => (c ?? []).map((b: any) => b.text ?? '').join('')
export function apply(ctx: any) {
  const tool = (n: string, params: any, fn: any) => ctx.tools.register(defineTool({ name: n, description: n, parameters: params, output: { schema: { type: 'string' }, render: (_a: any, v: string) => [{ type: 'text', text: v }] }, async execute(a: any, e: any) { log({ ev: 'tool', n, a }); return fn(a, e) } } as any))
  const q = { q: { type: 'string', required: true, description: 'q' } }
  tool('mem_lookup', q, () => '老王：老朋友，常约饭'); tool('cal_lookup', q, () => '周四下午有空')
  tool('send_mail', { draft: { type: 'string', required: true, description: 'd' } }, (a: any) => `已发送 ${a.draft}`)
  tool('slow_work', { ms: { type: 'number', required: true, description: 'ms' } }, async (a: any, e: any) => { const t = Date.now(); while (Date.now() - t < a.ms && !e.signal?.aborted) await new Promise(r => setTimeout(r, 20)); return '查完了' })
  ctx.on('agent/pre-step', async (p: any, next: any) => { const d = await next(); log({ ev: 'pre-step', agent: String(p.agent.id), turn: p.turn, step: p.step, claimed: p.messages.map((m: any) => m.source), out: d.kind === 'enter' ? d.messages.map((m: any) => [m.source, tx(m.content)]) : d.kind }); return d })
  ctx.on('session/event', (s: any, e: any) => { if (['turn/start', 'turn/end', 'compaction/end', 'compaction/start'].includes(e.type)) log({ ev: e.type, agent: String(s.id), data: e.data }); if (e.type === 'assistant/message') log({ ev: 'assistant', agent: String(s.id), text: tx(e.data.message?.content) }) })
  ctx.on('agent/status', (p: any) => log({ ev: 'status', agent: String(p.agent.id), status: p.status }))
  ctx.on('agent/inbox/discarded', (p: any) => log({ ev: 'discarded', agent: String(p.agent.id), src: p.message.source }))
  const A = (id: string) => ctx.agents.get(id)
  const view = (a: any) => a && ({ status: a.status, inbox: a.inbox.nextTurn.length + a.inbox.nextStep.length, nodes: a.session.surface.nodes.length, msgs: a.session.deriveMessages().map((m: any) => [m.role, tx(m.content).slice(0, 9000)]) })
  const ops: Record<string, any> = {
    publish: (x: any) => ctx.paAgentmsg.publish(x.event), user: (x: any) => ctx.paAgentmsg.userMessage(x.m), action: (x: any) => ctx.paAgentmsg.userAction(x.a),
    state: (x: any) => view(A(x.agent)), cancel: (x: any) => { A(x.agent).cancel({ kind: 'user' }); return 1 }, idle: (x: any) => A(x.agent).whenIdle(),
    follow: async (x: any) => { const { createUserMessage } = await import('@deepseek-ai/dsh-llm'); A(x.agent)[x.method ?? 'followup'](createUserMessage({ content: [{ type: 'text', text: x.text }], source: { kind: 'user' } })); return 1 },
    compact: async (x: any) => { const r = await ctx.compaction.compactNow(A(x.agent), new AbortController().signal); return r && r.shadowedSeqs.length },
  }
  const off = ctx.paAgentmsg.setUserRecipient({ id: 'vert', relayChannels: ['feishu'], async deliver(d: any) { log({ ev: 'deliver', d }); return { delivered: true, channel: 'feishu' } } } as any)
  ctx.effect(() => {
    const srv = createServer(async (req, res) => { let raw = ''; for await (const c of req) raw += c; const x = JSON.parse(raw); try { res.end(JSON.stringify(await ops[x.op](x) ?? null)) } catch (e: any) { res.end(JSON.stringify({ error: e.stack })) } })
    srv.listen(Number(process.env.VERT_PORT), '127.0.0.1', () => log({ ev: 'ready' }))
    return () => { off(); srv.close(); srv.closeAllConnections() }
  }, 'vert')
}
