// Scripted OpenAI-compatible chat-completions server. No network, no cost.
// The last message decides the reply:
//   last role=user  + "[[tool:ms]]"  -> call probe_wait(ms); "[[slow:ms]]" -> stream text after ms
//   anything else -> "ok: <first 60 chars of last message>"
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
const port = Number(process.argv[2]), log = process.argv[3]
const sleep = ms => new Promise(r => setTimeout(r, ms))
const text = c => typeof c === 'string' ? c : (c ?? []).map(b => b.text ?? '').join('')
createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c
  const body = JSON.parse(raw || '{}')
  const at = Date.now()
  const msgs = (body.messages ?? []).map(m => ({ role: m.role, text: text(m.content), tools: m.tool_calls?.length }))
  appendFileSync(log, JSON.stringify({ at, model: body.model, bytes: raw.length, purpose: body.purpose, msgs }) + '\n')
  // newest "instruction" since the last assistant message
  let i = msgs.length - 1; while (i >= 0 && msgs[i].role !== 'assistant') i--
  const fresh = msgs.slice(i + 1).map(m => m.text).join('\n')
  const tool = /\[\[tool:(\d+)\]\]/.exec(fresh), slow = /\[\[slow:(\d+)\]\]/.exec(fresh)
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = (delta, finish = null) => res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n')
  if (slow) await sleep(Number(slow[1]))
  if (tool) {
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + at, type: 'function', function: { name: 'probe_wait', arguments: JSON.stringify({ ms: Number(tool[1]) }) } }] })
    chunk({}, 'tool_calls')
  } else {
    chunk({ role: 'assistant', content: 'ok: ' + fresh.slice(-60).replace(/\[\[[^\]]*\]\]/g, '') })
    chunk({}, 'stop')
  }
  res.write('data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [], usage: { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 8, total_tokens: Math.ceil(raw.length / 4) + 8 } }) + '\n\n')
  res.end('data: [DONE]\n\n')
}).listen(port, '127.0.0.1')
