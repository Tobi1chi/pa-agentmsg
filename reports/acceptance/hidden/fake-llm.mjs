// Scripted fake model for the "老王改约" vertical. OpenAI chat-completions SSE.
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
const port = Number(process.argv[2]), LOG = process.argv[3], THINK = Number(process.env.THINK_MS ?? 150)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const text = c => typeof c === 'string' ? c : (c ?? []).map(b => b.text ?? '').join('')
const est = s => { let n = 0; for (const ch of s) n += ch.codePointAt(0) > 0x2e80 ? 0.6 : 0.3; return Math.ceil(n) }
let slowNext = 0, mode = {} // mode[who] = { kind: 'empty' | 'empty-end' | '500', n }
createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c
  if (req.url === '/mode') { mode = JSON.parse(raw); return res.end('ok') }
  if (req.url === '/slow') { slowNext = Number(raw); return res.end('ok') }
  const body = JSON.parse(raw)
  const msgs = body.messages.map(m => ({ role: m.role, text: text(m.content), calls: (m.tool_calls ?? []).map(t => ({ n: t.function.name, a: JSON.parse(t.function.arguments || '{}') })) }))
  const sys = msgs.filter(m => m.role === 'system').map(m => m.text).join('\n')
  const who = /AGENT-KEY:(\w+)/.exec(sys)?.[1] ?? '?'
  let i = msgs.length - 1; while (i >= 0 && !(msgs[i].role === 'user' && (i === 0 || msgs[i - 1].role !== 'user'))) i--
  // turn start = first user message after the last assistant without tool calls
  let s = msgs.length - 1; while (s > 0 && !(msgs[s].role === 'assistant' && msgs[s].calls.length === 0)) s--
  const turn = msgs.slice(s + (msgs[s]?.role === 'assistant' ? 1 : 0))
  const input = turn.filter(m => m.role === 'user').map(m => m.text).join('\n')
  // an interrupted call has an unknown outcome: retry it only if the inbox note says it is safe, as a sensible model would
  const safe = /(send|open_topic).*(放心|可以).*(重做|再做|重试)|(重做|再做|重试).*(放心|不会重复)/.test(turn.map(m => m.text).join('\n'))
  const calls = turn.flatMap((m, k) => m.calls.map((c, j) => ({ ...c, r: turn[k + 1 + j]?.text ?? '' }))).filter(c => !(/interrupted after it was recorded|^Error/.test(c.r) && (safe || /lookup/.test(c.n)))).map(c => c.n), results = turn.filter(m => m.role === 'tool').map(m => m.text)
  const all = msgs.map(m => m.text).join('\n')
  const T = (/T-\d+/.exec(results.join('\n') || '') ?? /T-\d+/.exec(input) ?? [...all.matchAll(/T-\d+/g)].at(-1) ?? [])[0]
  const ver = Number((/v(\d+)|version\D{0,4}(\d+)|版本\D{0,3}(\d+)/.exec([...results].reverse().find(r => /v\d+|version|版本/.test(r)) ?? '') ?? []).slice(1).find(Boolean) ?? 1)
  let out = { text: '嗯。' }
  if (who === 'info' && /mail:881|老王/.test(input)) {
    const plan = [['mem_lookup', { q: '老王' }], ['cal_lookup', { q: '周四下午' }], ['open_topic', { goal: '和老王改约', key: 'mail:881', known: '周五取消；双方周四下午都有空', next: '用户同意后发回复草稿 d-1', waiting: '用户' }],
      ['send', { topic: T, to: 'user', type: 'inform', body: '老王周五来不了，想改下周四下午，你那会儿有空。要我回他“周四 15 点老地方”吗？', refs: ['mail:881', 'draft:d-1'], options: ['发吧', '先不'] }]]
    const next = plan.find(([n]) => !calls.includes(n)); out = next ? { tool: next } : { text: '' , end: true }
  } else if (who === 'main' && /发吧/.test(input)) {
    const plan = [['send_mail', { draft: /draft:d-\d+|d-1/.exec(all)?.[0]?.replace('draft:', '') ?? 'UNKNOWN' }], ['read_topic', { topic: T }], ['update_card', { topic: T, version: ver, status: '办完', close: true }]]
    const next = plan.find(([n]) => !calls.includes(n)); out = next ? { tool: next } : { text: '发了，周四 15 点老地方。' }
  } else if (who === 'main' && /慢慢查/.test(input) && !calls.includes('slow_work')) out = { tool: ['slow_work', { ms: 2500 }] }
  else if (who === 'main' && /停一下/.test(input)) out = { text: '好，停了，先说你这句。' }
  else if (who === 'web' && /request/.test(input) && T && !calls.includes('send')) { const rid = /m-\d+/.exec(input)?.[0]; out = { tool: ['send', { topic: T, to: 'info', type: 'reply', reply_to: rid, body: '有位' }] } }
  else if (who === 'info' && /让浏览器查位/.test(input)) { const plan = [['open_topic', { goal: '查周四餐厅', with: ['web'] }], ['send', { topic: T, to: 'web', type: 'request', body: '周四 18 点有位吗' }]]; const next = plan.find(([n]) => !calls.includes(n)); out = next ? { tool: next } : { text: '派了' } }
  const md = mode[who]; let fault = null
  if (md && md.n > 0 && (md.kind !== 'empty-end' || !out.tool)) { md.n--; fault = md.kind; out = { fault } }
  const pt = est(raw)
  appendFileSync(LOG, JSON.stringify({ at: Date.now(), who, images: body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(b => b.type === 'image_url').map(b => b.image_url.url.slice(0, 40)) : []), bytes: raw.length, estTokens: pt, input: input.slice(0, 1500), n: msgs.length, sysCost: est(sys), toolCost: Object.fromEntries((body.tools ?? []).map(t => [t.function.name, est(JSON.stringify(t))])), tools: (body.tools ?? []).map(t => t.function.name), out, roles: msgs.map(m => m.role).join(','), msgs: msgs.map(m => [m.role, m.text.slice(0, 3000)]) }) + '\n')
  const d = slowNext || THINK; slowNext = 0; await sleep(d)
  if (fault === '500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"boom"}}') }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = (delta, f = null) => res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: f }] }) + '\n\n')
  if (out.tool) { chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'c' + Date.now() + Math.random().toString(36).slice(2, 6), type: 'function', function: { name: out.tool[0], arguments: JSON.stringify(out.tool[1]) } }] }); chunk({}, 'tool_calls') }
  else if (fault) { chunk({ role: 'assistant' }); chunk({}, 'stop') }
  else { chunk({ role: 'assistant', content: out.text || '（完）' }); chunk({}, 'stop') }
  res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [], usage: { prompt_tokens: pt, completion_tokens: 20, total_tokens: pt + 20 } }) + '\n\n'); res.end('data: [DONE]\n\n')
}).listen(port, '127.0.0.1')
