// Hidden integration: node driver.mjs <workroot> <pa-agentmsg dir>
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync, symlinkSync, existsSync, readFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
const here = dirname(fileURLToPath(import.meta.url)), root = process.argv[2], repo = process.argv[3], dshbin = process.argv[4]
const sleep = ms => new Promise(r => setTimeout(r, ms))
let home, ws, LOG, LLM, data, port, child, llm
const rd = f => { if (!existsSync(f)) return []; const t = readFileSync(f, 'utf8'); return t.slice(0, t.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(l => JSON.parse(l)) } // ignore a half-written last line
const ev = () => rd(LOG), reqs = () => rd(LLM)
const op = async q => (await fetch(`http://127.0.0.1:${port}`, { method: 'POST', body: JSON.stringify(q) })).json()
const until = async (f, what, ms = 20000) => { const e = Date.now() + ms; while (Date.now() < e) { const r = await f(); if (r) return r; await sleep(10) } throw new Error('timeout: ' + what) }
const results = []
const check = (n, ok, info = '') => { results.push([n, !!ok]); console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${info !== '' ? '  ' + (typeof info === 'string' ? info : JSON.stringify(info)) : ''}`) }
let lport
const mode = m => fetch(`http://127.0.0.1:${lport}/mode`, { method: 'POST', body: JSON.stringify(m) })
function setup(name, extra = {}, prov = '', gateway = '') {
  const d = join(root, name); rmSync(d, { recursive: true, force: true }); home = join(d, 'home'); ws = join(d, 'ws'); data = join(d, 'data'); LOG = join(d, 'ev.jsonl'); LLM = join(d, 'llm.jsonl')
  port = 20000 + Math.floor(Math.random() * 20000); const lp = lport = port + 1; const prof = join(home, 'profiles/v')
  mkdirSync(join(prof, 'node_modules/@pa-agentmsg'), { recursive: true }); mkdirSync(ws, { recursive: true }); mkdirSync(data, { recursive: true })
  symlinkSync(join(here, 'bundle'), join(prof, 'node_modules/vert-bundle')); symlinkSync(join(repo, 'packages/dsh'), join(prof, 'node_modules/@pa-agentmsg/dsh'))
  if (gateway) { mkdirSync(join(prof, 'node_modules/@pa-imgateway'), { recursive: true }); symlinkSync(join(gateway, 'packages/dsh'), join(prof, 'node_modules/@pa-imgateway/dsh')) }
  writeFileSync(join(prof, 'cordis.yml'), '[]\n')
  writeFileSync(join(prof, 'package.json'), JSON.stringify({ name: 'p', private: true, dependencies: { 'vert-bundle': 'link:' + join(here, 'bundle'), '@pa-agentmsg/dsh': 'link:' + join(repo, 'packages/dsh'), ...(gateway ? { '@pa-imgateway/dsh': 'link:' + join(gateway, 'packages/dsh') } : {}) }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@pa-agentmsg/dsh', ...(gateway ? ['@pa-imgateway/dsh'] : []), 'vert-bundle'] } } }))
  const agent = (id, nm, o) => ({ id, name: nm, session: 'pa-' + id, persona: `AGENT-KEY:${id}`, ...o })
  const cfg = { agents: [agent('main', '主PA', { main: true, tools: ['send', 'open_topic', 'read_topic', 'update_card', 'watch', 'send_mail', 'slow_work'] }), agent('info', '信息聚合', { can: ['看邮件'], subscribes: ['mail.*'], tools: ['send', 'open_topic', 'read_topic', 'update_card', 'watch', 'mem_lookup', 'cal_lookup'] }), agent('web', '浏览器', { can: ['查餐厅'], tools: ['send', 'read_topic'] })], ...extra }
  writeFileSync(join(prof, 'cordis.patch.yml'), `- id: llm-pi-ai
  config:
    providers:
      fake: { apiKeyEnv: FAKE_KEY, api: openai-completions, baseURL: "http://127.0.0.1:${lp}/v1", compat: { supportsDeveloperRole: false, maxTokensField: max_tokens }, ${prov} models: [{ id: fake-1, contextWindow: 65536, maxTokens: 4096, input: [text, image] }] }
- id: agent-default-model
  config: { provider: fake, model: fake-1 }
- id: pa-agentmsg
  config: ${JSON.stringify(cfg)}
`)
  llm?.kill(); llm = spawn('node', [join(here, 'fake-llm.mjs'), String(lp), LLM], { stdio: 'inherit' })
}
async function boot() {
  const n = ev().length
  child = spawn(dshbin, ['--profile', 'v'], { cwd: ws, env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR, DSH_HOME: home, PA_DATA_DIR: data, DSH_TELEMETRY_DISABLED: '1', FAKE_KEY: 'x', VERT_LOG: LOG, VERT_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const s of [child.stdout, child.stderr]) s.on('data', d => appendFileSync(join(dirname(LOG), 'dsh.log'), d))
  await until(() => ev().slice(n).find(e => e.ev === 'ready'), 'boot', 60000); await until(async () => (await op({ op: 'state', agent: 'pa-main' }))?.status === 'idle' && (await op({ op: 'state', agent: 'pa-info' }))?.status, 'agents attached', 15000)
}
const stop = async sig => { const c = child; if (c.exitCode !== null || c.signalCode) return; const p = new Promise(r => c.once('exit', r)); c.kill(sig); await p }
const mail = (id = 'pa-mail:a:881') => ({ id, source: 'pa-mail', kind: 'mail.new', occurredAt: new Date().toISOString(), asked: false, summary: '老王：周五临时有事，吃饭能改下周四下午吗？', refs: ['mail:881'], trust: 'external' })
const um = (id, text, o = {}) => ({ id, channel: 'feishu', conversation: 'c', at: new Date().toISOString(), text, attachments: [], ...o })
const quiet = async (ms = 1500) => { let n = -1; while (true) { const m = reqs().length + ev().length; if (m === n) return; n = m; await sleep(ms) } }
const tools = n => ev().filter(e => e.ev === 'tool' && e.n === n)
const row = (e, a) => ({ ...e, a })
const only = process.env.ONLY && new RegExp(process.env.ONLY)
async function scenario(name, f) { if (only && !only.test(name)) return; console.log(`\n=== ${name}`); try { await f() } catch (e) { check(name + ' threw', false, e.message); console.log(readFileSync(join(dirname(LOG), 'dsh.log'), 'utf8').slice(-1500)) } finally { try { await stop('SIGKILL') } catch {} } }

await scenario('V1 happy path', async () => {
  setup('v1'); await boot(); const t0 = Date.now(); const a = await op({ op: 'publish', event: mail() }); check('publish accepted', a.accepted && !a.duplicate)
  const d = await until(() => ev().find(e => e.ev === 'deliver'), 'deliver'); await quiet()
  const ps = ev().find(e => e.ev === 'pre-step' && e.agent === 'pa-info'); check('wake latency <1s', ps.at - t0 < 1000, `publish→info pre-step ${ps.at - t0}ms; publish→user ${d.at - t0}ms`)
  check('user text in PA voice w/ topic, buttons', /老王/.test(d.d.text) && /^T-\d+$/.test(d.d.topic) && d.d.buttons?.length === 2, d.d)
  check('main not woken by it', !ev().some(e => e.ev === 'pre-step' && e.agent === 'pa-main'))
  const n1 = reqs().length; const t1 = Date.now(); await op({ op: 'user', m: um('fs:1', '发吧', { replyToKey: d.d.key }) })
  const p2 = await until(() => ev().find(e => e.ev === 'pre-step' && e.agent === 'pa-main'), 'main pre-step'); await until(() => ev().some(e => e.ev === 'assistant' && /发了/.test(e.text)), 'main answer'); await quiet()
  check('user→main latency <300ms', p2.at - t1 < 300, `${p2.at - t1}ms`)
  check('owner words raw, kind user + paMessage', p2.out.some(([s, t]) => s.kind === 'user' && s.paMessage?.id === 'fs:1' && t === '发吧'))
  { const r = reqs().find(r => r.who === 'main'); const u = r.msgs.filter(m => m[0] === 'user').map(m => m[1]); check('context names the topic', u.some(t => t.includes('助理收件箱') && t.includes(d.d.topic)), u.filter(t => !t.includes('system-reminder')).join('\n---\n')) }
  check('sent exactly the right draft once', tools('send_mail').length === 1 && tools('send_mail')[0].a.draft === 'd-1', tools('send_mail').map(x => x.a))
  check('reply not delivered twice (relayed channel)', ev().filter(e => e.ev === 'deliver').length === 1)
  check('no token text reaches model', !reqs().some(r => r.msgs.some(m => m[1] === '(收件箱)')))
  check('tools visible only as configured', reqs().find(r => r.who === 'web') === undefined && !reqs()[0].tools.includes('send_mail') && reqs()[0].tools.includes('send'), reqs()[0].tools)
  console.log('tokens per model step (est):', JSON.stringify(reqs().map(r => [r.who, r.out.tool?.[0] ?? 'text', r.estTokens]))); console.log('INFO BATCH:\n' + reqs().find(r => r.who === 'info').msgs.filter(m => m[0] === 'user' && !m[1].includes('system-reminder')).map(m => m[1]).join('\n---\n')); console.log('tool schema est tokens', JSON.stringify(reqs()[0].toolCost), 'system est', reqs()[0].sysCost)
  console.log('SYSTEM (info):\n' + reqs()[0].msgs[0][1].slice(-1800))
  const pre = reqs().filter(r => r.who === 'info'); check('system prompt stable across turns', new Set(reqs().filter(r => r.who === 'main').map(r => r.msgs[0][1])).size === 1)
  // duplicates
  const k = reqs().length; const dup = await op({ op: 'publish', event: mail() }); const du = await op({ op: 'user', m: um('fs:1', '发吧') }); await quiet(); check('duplicate publish / user message do nothing', dup.duplicate && du.duplicate && reqs().length === k)
  // restart after done: nothing re-runs
  await stop('SIGTERM'); await boot(); await quiet(); check('clean restart runs nothing', reqs().length === k, `${reqs().length} vs ${k}`)
})
await scenario('V2 SIGTERM / SIGKILL at every point', async () => {
  for (const sig of ['SIGTERM', 'SIGKILL']) for (const delay of [0, 120, 350, 500, 700, 900, 1200]) {
    setup(`v2-${sig}-${delay}`); await boot(); await op({ op: 'publish', event: mail() }); await sleep(delay); await stop(sig); await boot()
    const d = await until(() => ev().find(e => e.ev === 'deliver'), `${sig}@${delay} deliver`, 30000).catch(() => null); await quiet(2500)
    const keys = new Set(ev().filter(e => e.ev === 'deliver').map(e => e.d.key)); const st = new DatabaseSync(join(data, 'pa-agentmsg/agentmsg.db'), { readOnly: true }); st.close()
    check(`${sig} @${delay}ms: user told, once (distinct keys=1)`, d && keys.size === 1, `keys=${keys.size} info turns=${ev().filter(e => e.ev === 'turn/start' && e.agent === 'pa-info').length}`); await stop('SIGKILL')
  }
})
await scenario('V3 owner message survives restart', async () => {
  for (const [sig, delay] of [['SIGTERM', 0], ['SIGTERM', 80], ['SIGKILL', 0], ['SIGKILL', 60], ['SIGKILL', 120], ['SIGKILL', 400]]) {
    setup(`v3-${sig}-${delay}`); await boot(); await op({ op: 'publish', event: mail() }); await until(() => ev().find(e => e.ev === 'deliver'), 'd'); await quiet(800)
    const d = ev().find(e => e.ev === 'deliver').d; await op({ op: 'user', m: um('fs:9', '发吧', { replyToKey: d.key }) }); await sleep(delay); await stop(sig); await boot()
    await until(() => ev().some(e => e.ev === 'assistant' && /发了/.test(e.text)), `${sig}@${delay} answered`, 20000).catch(() => 0); await quiet(1500)
    check(`owner msg ${sig}@${delay}ms answered`, ev().some(e => e.ev === 'assistant' && /发了/.test(e.text)), `send_mail x${tools('send_mail').length}`); await stop('SIGKILL')
  }
})
await scenario('V4 interrupt while running', async () => {
  setup('v4'); await boot(); await op({ op: 'user', m: um('u1', '慢慢查') }); await until(() => tools('slow_work').length, 'slow'); const t = Date.now(); await op({ op: 'user', m: um('u2', '停一下，先说别的') })
  await until(() => ev().some(e => e.ev === 'assistant' && /停了/.test(e.text)), 'answer'); await quiet(); const p = ev().find(e => e.ev === 'pre-step' && e.out?.some?.(([s]) => s.paMessage?.id === 'u2'))
  check('interjection lands in the same turn at next step', p.step > 1, `turn ${p.turn} step ${p.step}, ${p.at - t}ms (tool had ~2.5s)`); check('one turn only', ev().filter(e => e.ev === 'turn/start' && e.agent === 'pa-main').length === 1)
})
await scenario('V5 stop button', async () => {
  setup('v5'); await boot(); await op({ op: 'user', m: um('u1', '慢慢查') }); await until(() => tools('slow_work').length, 'slow'); await op({ op: 'cancel', agent: 'pa-main' }); await quiet(3000)
  check('stopped work not auto re-run', tools('slow_work').length === 1); await op({ op: 'user', m: um('u2', '停一下') }); await until(() => ev().some(e => e.ev === 'assistant' && /停了/.test(e.text)), 'answer'); check('still answers afterwards', true)
})
await scenario('V6 agent-to-agent request/reply', async () => {
  setup('v6'); await boot(); const t = Date.now(); await op({ op: 'follow', agent: 'pa-info', text: '让浏览器查位' }); await until(() => reqs().some(r => r.who === 'info' && /有位/.test(r.input)), 'info got reply'); await quiet()
  const w = ev().filter(e => e.ev === 'pre-step' && e.step === 1).map(e => [e.agent, e.at - t]); console.log('turn starts', JSON.stringify(w))
  check('info→web→info, 3 turns, no ping-pong', w.length === 3, w); await sleep(1000); check('stays quiet', ev().filter(e => e.ev === 'pre-step' && e.step === 1).length === 3)
})
await scenario('V7 burst while running merges', async () => {
  setup('v7'); await boot(); await op({ op: 'publish', event: mail('e0') }); await until(() => ev().some(e => e.ev === 'turn/start' && e.agent === 'pa-info'), 'run'); for (let i = 1; i <= 5; i++) await op({ op: 'publish', event: { ...mail('e' + i), summary: `新邮件${i}`, refs: ['x:' + i] } }); await quiet()
  const ts = ev().filter(e => e.ev === 'turn/start' && e.agent === 'pa-info').length; const all = reqs().filter(r => r.who === 'info').map(r => r.input).join('\n'); check('5 events in at most one extra turn', ts <= 2 && [1, 2, 3, 4, 5].every(i => all.includes('新邮件' + i)), `turns=${ts}`)
})
await scenario('V8 spool + CLI while DSH off', async () => {
  setup('v8'); const sp = join(data, 'pa-agentmsg/spool'); mkdirSync(sp, { recursive: true }); writeFileSync(join(sp, 'a.json'), JSON.stringify(mail())); writeFileSync(join(sp, 'bad.json'), '{oops'); await boot(); await until(() => ev().find(e => e.ev === 'deliver'), 'deliver'); await sleep(500); check('spool consumed, bad quarantined', !existsSync(join(sp, 'a.json')) && !existsSync(join(sp, 'bad.json')))
  const r = spawnSync('node', [join(repo, 'packages/dsh/bin/pa-agentmsg.ts'), 'status', '--data-dir', join(data, 'pa-agentmsg')], { env: { ...process.env, PA_DATA_DIR: data }, encoding: 'utf8' }); check('status CLI', r.status === 0 && r.stdout.length > 10, (r.stdout + r.stderr).slice(0, 400))
})
await scenario('V9 context change after dream', async () => {
  setup('v9', { context: { idleMinutes: 0.02, windowStart: '00:00', windowEnd: '23:59', checkMs: 300 } }); await boot(); await op({ op: 'publish', event: mail() }); await until(() => ev().find(e => e.ev === 'deliver'), 'deliver'); await quiet(800)
  for (let i = 0; i < 8; i++) { await op({ op: 'user', m: um('h' + i, `闲聊${i} ` + '今天天气不错我们随便聊聊'.repeat(40)) }); await op({ op: 'idle', agent: 'pa-main' }); await sleep(100) } await quiet(800)
  const b = await op({ op: 'state', agent: 'pa-main' }); const n = ev().length, q = reqs().length
  const r = spawnSync('node', [join(repo, 'packages/dsh/bin/pa-agentmsg.ts'), 'run', '--kind', 'dream', '--data-dir', join(data, 'pa-agentmsg'), '--', 'node', '-e', 'console.log("log");console.log(JSON.stringify({status:"ok",digest:"今天 15 点和老王吃饭"}))'], { env: { ...process.env, PA_DATA_DIR: data }, encoding: 'utf8' }); check('run exit 0', r.status === 0, r.stderr.slice(0, 200))
  await until(() => ev().slice(n).some(e => e.ev === 'compaction/end' && e.agent === 'pa-main'), 'compaction', 45000); await sleep(500); const a = await op({ op: 'state', agent: 'pa-main' }); const txt = JSON.stringify(a.msgs)
  check('same session, smaller, no model call', a.nodes < b.nodes && reqs().length === q, `${b.nodes}→${a.nodes} nodes, extra model calls ${reqs().length - q}`); check('open card kept', /T-\d+/.test(txt) && /双方周四下午都有空/.test(txt)); check('digest kept', /15 点和老王/.test(txt)); check('recent turns kept, old gone', /闲聊7/.test(txt) && !/闲聊0 /.test(txt) && !/闲聊1 /.test(txt)); console.log('FRESH:\n' + a.msgs[1]?.[1])
  const d = ev().find(e => e.ev === 'deliver').d; await op({ op: 'user', m: um('later', '发吧', { replyToKey: d.key }) }); await until(() => ev().some(e => e.ev === 'assistant' && /发了/.test(e.text)), 'answer'); check('next day "发吧" still works', tools('send_mail')[0]?.a.draft === 'd-1' || tools('send_mail').length === 1, tools('send_mail').map(x => x.a))
  const c = ev().filter(e => e.ev === 'compaction/end' && e.agent === 'pa-main').length; await sleep(2500); check('one swap per night', ev().filter(e => e.ev === 'compaction/end' && e.agent === 'pa-main').length === c)
  await stop('SIGTERM'); await boot(); check('survives restart', /T-\d+/.test(JSON.stringify((await op({ op: 'state', agent: 'pa-main' })).msgs)))
})
await scenario('V10 dream failed -> no change; model compaction keeps cards', async () => {
  setup('v10', { context: { idleMinutes: 0.02, windowStart: '00:00', windowEnd: '23:59', checkMs: 300 } }); await boot(); await op({ op: 'publish', event: mail() }); await until(() => ev().find(e => e.ev === 'deliver'), 'deliver'); await quiet(800)
  for (let i = 0; i < 6; i++) { await op({ op: 'user', m: um('h' + i, `闲聊${i} ` + '今天天气不错我们随便聊聊'.repeat(40)) }); await op({ op: 'idle', agent: 'pa-main' }) }
  const r = spawnSync('node', [join(repo, 'packages/dsh/bin/pa-agentmsg.ts'), 'run', '--kind', 'dream', '--data-dir', join(data, 'pa-agentmsg'), '--', 'node', '-e', 'process.exit(3)'], { env: { ...process.env, PA_DATA_DIR: data } }); check('exit code passed through', r.status === 3); await sleep(4000); check('no swap', !ev().some(e => e.ev === 'compaction/start'))
  await op({ op: 'compact', agent: 'pa-main' }); check('card in model compaction', /T-\d+/.test(JSON.stringify((await op({ op: 'state', agent: 'pa-main' })).msgs)) && /双方周四下午都有空/.test(JSON.stringify((await op({ op: 'state', agent: 'pa-main' })).msgs)))
})
await scenario('V11 empty-token does not strand queued work', async () => {
  setup('v11'); await boot(); await op({ op: 'follow', agent: 'pa-main', text: '慢慢查' }); await until(() => tools('slow_work').length, 's'); await op({ op: 'follow', agent: 'pa-main', text: '停一下A' }); await op({ op: 'follow', agent: 'pa-main', text: '停一下B' }); await quiet(4000); const s = await op({ op: 'state', agent: 'pa-main' }); check('inbox drained', s.inbox === 0 && s.msgs.filter(m => /停一下[AB]/.test(m[1])).length === 2)
})
await scenario('V12 voice channel gets reply through deliver', async () => {
  setup('v12'); await boot(); await op({ op: 'user', m: um('vv1', '停一下', { channel: 'voice' }) }); const d = await until(() => ev().find(e => e.ev === 'deliver'), 'deliver').catch(() => null); check('inReplyTo + preferChannel', d?.d.inReplyTo === 'vv1' && d?.d.preferChannel === 'voice', d?.d)
})
await scenario('V13 reply after crash reaches owner even on relayed channel', async () => {
  setup('v13'); await boot(); await op({ op: 'user', m: um('r1', '停一下') }); await until(() => reqs().some(r => r.who === 'main'), 'model started'); await stop('SIGKILL'); await boot(); const d = await until(() => ev().find(e => e.ev === 'deliver'), 'deliver', 15000).catch(() => null); await quiet(); check('answer delivered once', d && ev().filter(e => e.ev === 'deliver').length === 1 && /停了/.test(d.d.text), d?.d)
})
await scenario('V14 cancels with empty text, attachments only', async () => {
  setup('v14'); await boot(); await op({ op: 'user', m: um('c1', '慢慢查') }); await until(() => tools('slow_work').length, 's'); await op({ op: 'user', m: um('c2', '', { cancels: 'c1' }) }); await op({ op: 'user', m: um('c3', '', { attachments: [{ kind: 'image', path: '/x/a.png', mime: 'image/png' }] }) }); await quiet(4000)
  const us = ev().filter(e => e.ev === 'pre-step').flatMap(e => e.out).filter(([s]) => s.kind === 'user').map(x => x[1]); check('no empty user text; attachment visible; cancel told', !us.includes('') && reqs().some(r => /a\.png/.test(JSON.stringify(r.msgs))) && reqs().some(r => /不用了/.test(JSON.stringify(r.msgs))), us)
})
await scenario('V15 100 idle wakes latency', async () => {
  setup('v15'); process.env.X = 1; await boot(); const xs = []; for (let i = 0; i < 30; i++) { const n = ev().length; const t = Date.now(); await op({ op: 'publish', event: { ...mail('z' + i), summary: '杂信' + i, refs: ['n:' + i] } }); const p = await until(() => ev().slice(n).find(e => e.ev === 'pre-step' && e.agent === 'pa-info'), 'wake'); xs.push(p.at - t); await op({ op: 'idle', agent: 'pa-info' }); await sleep(30) }
  xs.sort((a, b) => a - b); check('event wake p95 < 600ms', xs[28] < 600, { p50: xs[15], p95: xs[28], max: xs[29] }); const ys = []; for (let i = 0; i < 30; i++) { const n = ev().length; const t = Date.now(); await op({ op: 'user', m: um('y' + i, '早' + i) }); const p = await until(() => ev().slice(n).find(e => e.ev === 'pre-step' && e.agent === 'pa-main'), 'wake'); ys.push(p.at - t); await op({ op: 'idle', agent: 'pa-main' }); await sleep(30) } ys.sort((a, b) => a - b); check('owner wake p95 < 100ms', ys[28] < 100, { p50: ys[15], p95: ys[28], max: ys[29] })
})
await scenario('V16 crash inside send: model is told, no double', async () => {
  for (const delay of [1010, 1060, 1100, 1140]) { setup('v16-' + delay); await boot(); await op({ op: 'publish', event: mail() }); await sleep(delay); await stop('SIGKILL'); await boot(); await until(() => ev().some(e => e.ev === 'deliver'), 'd', 20000).catch(() => 0); await quiet(2500)
    const ks = ev().filter(e => e.ev === 'deliver').map(e => e.d.key), ds = new Set(ev().filter(e => e.ev === 'deliver').map(e => e.d.text)); const re = reqs().flatMap(r => r.msgs.map(m => m[1])).find(t => /重发/.test(t)); check('SIGKILL@' + delay + ' one key', new Set(ks).size === 1, { ks, note: re?.slice(re.indexOf('（重发'), re.indexOf('（重发') + 120) }); await stop('SIGKILL') }
})
await scenario('V17 stays asleep while idle', async () => {
  setup('v17'); await boot(); await op({ op: 'publish', event: { ...mail('vv'), kind: 'voice.ended', source: 'pa-voice', summary: '通话结束', trust: 'system' } }); await quiet(4000); check('voice.ended does not call the model', reqs().length === 0, reqs().length); await op({ op: 'user', m: um('q1', '停一下') }); await quiet(); check('but main sees it next time', reqs().some(r => r.who === 'main' && JSON.stringify(r.msgs).includes('通话结束')))
})
const FAST = [{ limits: { retryBackoffMs: [200], maxAttempts: 3, userRetryMs: [200] } }, 'retryPolicy: { mode: normal, maxRetries: 0 },']
const up = async (n, m) => { setup(n, ...FAST); await until(async () => { try { await mode(m); return 1 } catch { return 0 } }, 'llm'); await boot() }
const dl = () => ev().filter(e => e.ev === 'deliver').map(e => e.d), und = () => dl().filter(d => /你说的/.test(d.text) && /一直没处理成/.test(d.text)), turns = a => ev().filter(e => e.ev === 'turn/start' && e.agent === a).length, ends = a => ev().filter(e => e.ev === 'turn/end' && e.agent === a).map(e => e.data.reason.error?.code ?? e.data.reason.kind)
await scenario('V18 background agent: empty after tools', async () => {
  await up('v18', { info: { kind: 'empty-end', n: 99 } }); await op({ op: 'publish', event: mail() }); await until(() => dl()[0], 'd'); await quiet(3000)
  check('one turn, one delivery', turns('pa-info') === 1 && dl().length === 1, ends('pa-info')); const n = reqs().length; await stop('SIGTERM'); await boot(); await quiet(2500); check('restart runs nothing', reqs().length === n)
})
await scenario('V18b background agent: empty without tools retried', async () => {
  await up('v18b', { info: { kind: 'empty', n: 2 } }); await op({ op: 'publish', event: mail() }); await until(() => dl()[0], 'd'); await quiet(2500); check('3 turns, one delivery', turns('pa-info') === 3 && dl().length === 1, ends('pa-info'))
})
const toMail = async (name, n) => { await up(name, {}); await op({ op: 'publish', event: mail() }); await until(() => dl()[0], 'd'); await quiet(800); await mode({ main: { kind: 'empty-end', n } }); await op({ op: 'user', m: um('fs:9', '发吧', { replyToKey: dl()[0].key }) }) }
for (const n of [1, 2, 3]) await scenario('V19 main: mail sent then empty x' + n, async () => {
  await toMail('v19-' + n, n); await until(() => dl().find(d => /发了/.test(d.text)), 'answer', 15000).catch(() => 0); await quiet(2500)
  const a = dl().filter(d => /发了/.test(d.text)); const last = reqs().filter(r => r.who === 'main').at(-1).msgs.filter(m => m[0] === 'user').map(m => m[1]).join('\n')
  check('mail once; answered once, to the conversation', tools('send_mail').length === 1 && a.length === 1 && a[0].inReplyTo === 'fs:9' && a[0].preferChannel === 'feishu', { ends: ends('pa-main'), a })
  check('model got the hint; owner words not re-steered', /还没给用户回话/.test(last) && ev().filter(e => e.ev === 'pre-step').flatMap(e => e.out).filter(([s]) => s.paMessage?.id === 'fs:9').length === 1, last.slice(-260)); check('no failure notice', und().length === 0)
})
await scenario('V19k killed right after the empty turn', async () => {
  await toMail('v19k', 1); await until(() => ends('pa-main').length, 'end'); await stop('SIGKILL'); await boot(); await until(() => dl().find(d => /发了/.test(d.text)), 'answer', 15000).catch(() => 0); await quiet(2500); check('mail once, answered once', tools('send_mail').length === 1 && dl().filter(d => /发了/.test(d.text)).length === 1, ends('pa-main'))
})
await scenario('V19x empty forever after mail', async () => {
  await toMail('v19x', 99); await until(() => und()[0], 'undone', 20000).catch(() => 0); await quiet(3000); check('mail once, bounded, told once', tools('send_mail').length === 1 && und().length === 1 && turns('pa-main') <= 5, { ends: ends('pa-main'), und: und() })
})
await scenario('V20 main: empty without tools', async () => {
  await up('v20', { main: { kind: 'empty', n: 1 } }); await op({ op: 'user', m: um('a1', '停一下') }); await until(() => dl()[0], 'd', 15000).catch(() => 0); await quiet(2500); check('retried and answered once', dl().length === 1 && dl()[0].inReplyTo === 'a1' && /停了/.test(dl()[0].text), { ends: ends('pa-main'), dl: dl() })
})
await scenario('V21 500 until exhausted', async () => {
  await up('v21', { main: { kind: '500', n: 999 } }); await op({ op: 'user', m: um('a1', '停一下，订周五的票') }); await until(() => und()[0], 'undone', 20000).catch(() => 0); await quiet(2500)
  check('told once, right conversation', und().length === 1 && und()[0].inReplyTo === 'a1' && /订周五的票/.test(und()[0].text), { ends: ends('pa-main'), und: und() }); const n = reqs().length; await stop('SIGKILL'); await boot(); await quiet(3000); check('restart: nothing repeated, model not called', und().length === 1 && reqs().length === n)
  await op({ op: 'user', m: um('a2', '另一件事') }); await until(() => und().length === 2, 'second', 20000).catch(() => 0); await quiet(2500); const t = und().map(d => d.text).join('|'); check('second message announced alone', t.split('订周五的票').length === 2 && t.split('另一件事').length === 2, t)
  await mode({}); await op({ op: 'user', m: um('a3', '早') }); await quiet(2500); const last = reqs().filter(r => r.who === 'main').at(-1); check('recovers: next owner turn carries the unfinished ones', /没回[\s\S]*订周五的票/.test(last.msgs.filter(m => m[1].includes('收件箱')).map(m => m[1]).join('\n')), last.msgs.filter(m => m[0] === 'user').at(-1)[1].slice(0, 400)); check('no further notice', und().length === 2)
})
await scenario('V22 owner speaks during backoff', async () => {
  setup('v22', { limits: { retryBackoffMs: [4000], maxAttempts: 3 } }, FAST[1]); await until(async () => { try { await mode({ main: { kind: '500', n: 2 } }); return 1 } catch { return 0 } }, 'llm'); await boot(); await op({ op: 'user', m: um('b1', '订周五的票') }); await until(() => ends('pa-main').length >= 2, 'two fails'); await op({ op: 'user', m: um('b2', '在吗') }); await quiet(6000)
  check('handled together, no retry later, no notice', turns('pa-main') === 3 && und().length === 0, { ends: ends('pa-main') })
})
await scenario('V23 killed at the moment of exhaustion', async () => {
  for (const d of [0, 5, 20, 60]) { await up('v23-' + d, { main: { kind: '500', n: 999 } }); await op({ op: 'user', m: um('a1', '订周五的票') }); await until(() => ends('pa-main').length >= 4, 'fails', 20000).catch(() => 0); await sleep(d); await stop('SIGKILL'); await boot(); await until(() => und()[0], 'u', 10000).catch(() => 0); await quiet(2500); check('+' + d + 'ms: exactly one notice key', new Set(und().map(x => x.key)).size === 1, { ends: ends('pa-main').length, n: und().length }); await stop('SIGKILL') }
})
if (process.env.GATEWAY) await scenario('V24 real pa-imgateway: image block and voice transcript reach the model', async () => {
  setup('v24', {}, '', process.env.GATEWAY); await boot(); const f = join(dirname(LOG), 'a.png'); writeFileSync(f, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
  await op({ op: 'user', m: um('img1', '这是什么', { attachments: [{ kind: 'image', path: f, mime: 'image/png' }] }) }); await quiet(3000)
  const r = reqs().find(r => r.who === 'main'); check('image_url in model request', r?.images?.some(u => /^data:image\/png;base64,/.test(u)), r?.images)
  await op({ op: 'user', m: um('img2', '听这段', { attachments: [{ kind: 'voice', path: f, mime: 'audio/ogg', transcript: '周五带伞' }] }) }); await quiet(3000); const q = reqs().filter(r => r.who === 'main').at(-1); check('voice transcript in owner message', q.msgs.some(m => /听这段/.test(m[1]) && /语音转写）周五带伞/.test(m[1])), q.msgs.filter(m => m[0] === 'user').at(-1))
  await op({ op: 'user', m: um('img3', '', { attachments: [{ kind: 'image', path: f, mime: 'image/png' }] }) }); await quiet(3000); check('image-only message too', reqs().filter(r => r.who === 'main').at(-1).images.length >= 2)
})
llm?.kill(); const bad = results.filter(r => !r[1]); console.log(`\nTOTAL ${results.length - bad.length}/${results.length}` + (bad.length ? '\nFAILED: ' + bad.map(b => b[0]).join('; ') : '')); process.exit(0)
