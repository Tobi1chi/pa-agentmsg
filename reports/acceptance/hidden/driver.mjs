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
let lport, gwOn = false, realGw = false
const mode = m => fetch(`http://127.0.0.1:${lport}/mode`, { method: 'POST', body: JSON.stringify(m) })
function setup(name, extra = {}, prov = '', gateway = '') {
  const d = join(root, name); rmSync(d, { recursive: true, force: true }); home = join(d, 'home'); ws = join(d, 'ws'); data = join(d, 'data'); LOG = join(d, 'ev.jsonl'); LLM = join(d, 'llm.jsonl')
  port = 20000 + Math.floor(Math.random() * 12000); const lp = lport = port + 1; const prof = join(home, 'profiles/v')
  mkdirSync(join(prof, 'node_modules/@pa-agentmsg'), { recursive: true }); mkdirSync(ws, { recursive: true }); mkdirSync(data, { recursive: true })
  symlinkSync(join(here, 'bundle'), join(prof, 'node_modules/vert-bundle')); symlinkSync(join(repo, 'packages/dsh'), join(prof, 'node_modules/@pa-agentmsg/dsh'))
  if (gateway) { mkdirSync(join(prof, 'node_modules/@pa-imgateway'), { recursive: true }); symlinkSync(join(gateway, 'packages/dsh'), join(prof, 'node_modules/@pa-imgateway/dsh')) }
  writeFileSync(join(prof, 'cordis.yml'), '[]\n')
  writeFileSync(join(prof, 'package.json'), JSON.stringify({ name: 'p', private: true, dependencies: { 'vert-bundle': 'link:' + join(here, 'bundle'), '@pa-agentmsg/dsh': 'link:' + join(repo, 'packages/dsh'), ...(gateway ? { '@pa-imgateway/dsh': 'link:' + join(gateway, 'packages/dsh') } : {}) }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@pa-agentmsg/dsh', ...(gateway ? ['@pa-imgateway/dsh'] : []), 'vert-bundle'] } } }))
  const agent = (id, nm, o) => ({ id, name: nm, session: 'pa-' + id, persona: `AGENT-KEY:${id}`, ...o })
  const cfg = { agents: [agent('main', '主PA', { main: true, tools: ['send', 'open_topic', 'read_topic', 'update_card', 'watch', 'raise', 'send_mail', 'slow_work', 'subagent', ...(gwOn ? ['im_send'] : [])] }), agent('info', '信息聚合', { can: ['看邮件'], subscribes: ['mail.*'], tools: ['send', 'open_topic', 'read_topic', 'update_card', 'watch', 'raise', 'mem_lookup', 'cal_lookup'] }), agent('web', '浏览器', { can: ['查餐厅'], tools: ['send', 'read_topic', 'update_card', 'raise'] })], ...extra }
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
  child = spawn(dshbin, ['--profile', 'v'], { cwd: ws, env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR, DSH_HOME: home, PA_DATA_DIR: data, DSH_TELEMETRY_DISABLED: '1', FAKE_KEY: 'x', VERT_LOG: LOG, VERT_PORT: String(port), ...(realGw ? { VERT_REALGW: '1' } : gwOn ? { VERT_GW: '1' } : {}) }, stdio: ['ignore', 'pipe', 'pipe'] })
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
async function scenario(name, f) { if (only && !only.test(name)) return; console.log(`\n=== ${name}`); try { await f() } catch (e) { check(name + ' threw', false, e.message); const f = join(dirname(LOG), 'dsh.log'); if (existsSync(f)) console.log(readFileSync(f, 'utf8').slice(-1500)) } finally { try { await stop('SIGKILL') } catch {} } }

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

const dbq = (q, ...a) => { const d = new DatabaseSync(join(data, 'pa-agentmsg/agentmsg.db'), { readOnly: true }); try { return d.prepare(q).all(...a) } finally { d.close() } }
const batches = who => [...new Set(reqs().filter(r => r.who === who).flatMap(r => r.msgs.filter(m => m[0] === 'user' && m[1].includes('【助理收件箱】')).map(m => m[1])))]
const tail = t => t.trim().split('\n').at(-1)
await scenario('V25 all-optionals-filled send; two kinds of turns', async () => {
  setup('v25'); await boot(); await op({ op: 'user', m: um('g1', '派浏览器查周四餐厅') }); await until(() => dl().find(d => /18 点有位/.test(d.text)), 'user told', 20000).catch(() => 0); await quiet(2500)
  const rs = dbq("SELECT r.state, m.recipient, m.payload FROM requests r JOIN messages m USING(seq)"); check('request sent once to web and answered', rs.length === 1 && rs[0].recipient === 'web' && rs[0].state === 'done', rs.map(r => [r.state, r.recipient]))
  const m = rs[0] && JSON.parse(rs[0].payload); check('blanks mean unset: replyTo null, default deadline', m && m.replyTo === null && Math.abs(m.deadline - m.createdAt - 1800000) < 2000, m)
  check('user told once, no buttons', dl().length === 1 && !dl()[0].buttons, dl()); check('no refusal in any tool result', !reqs().some(r => r.msgs.some(x => x[0] === 'tool' && /选项只能|时间请写成|请用这次话题|找不到/.test(x[1]))))
  const bs = batches('main'); console.log('MAIN BATCHES:\n' + bs.join('\n=====\n')); check('user turn says text goes out, do not send', /正文.*发给用户/.test(tail(bs[0])) && /别/.test(tail(bs[0])), tail(bs[0])); check('woken turn says text is invisible', bs.length > 1 && /看不到/.test(tail(bs[1])) && /send/.test(tail(bs[1])), bs[1] && tail(bs[1]))
  check('web batch has no such line', batches('web').length > 0 && !batches('web').some(t => /正文/.test(t)), batches('web')); const sys = reqs().find(r => r.who === 'main').msgs[0][1]; check('old sentence gone', !reqs().some(r => r.msgs[0][1].includes('用户能看到直接对话里的回复')) && /正文用户看不到/.test(sys)); console.log('SYS', JSON.stringify(sys.split('\n').filter(l => /正文/.test(l)))); console.log('WEBSYS', JSON.stringify(reqs().find(r => r.who === 'web').msgs[0][1].split('\n').filter(l => /正文/.test(l))))
})
await scenario('V26 owner speaks inside a woken turn; reminder turn', async () => {
  setup('v26'); await boot(); await op({ op: 'user', m: um('g1', '派浏览器查周四餐厅，慢') }); await until(() => tools('slow_work').length, 'woken turn', 20000); await op({ op: 'user', m: um('g2', '停一下，先说这个') }); await quiet(5000)
  const bs = reqs().filter(r => r.who === 'main' && r.msgs.some(m => /先说这个/.test(m[1]))).at(-1).msgs.filter(m => m[0] === 'user').flatMap(m => m[1].match(/（这轮[^\n]*）/g) ?? []); check('woken line first, then user line at later step', /看不到/.test(tail(bs.at(-2))) && /发给用户/.test(tail(bs.at(-1))) && !/看不到/.test(tail(bs.at(-1))), bs.slice(-2).map(tail)); const p = ev().find(e => e.ev === 'pre-step' && e.out?.some?.(([s]) => s.paMessage?.id === 'g2')); check('same turn, later step', p?.step > 1, p?.step)
  await up('v26r', { main: { kind: 'empty', n: 1 } }); await op({ op: 'user', m: um('a1', '停一下') }); await until(() => dl()[0], 'd', 15000).catch(() => 0); await quiet(2500); await stop('SIGKILL')
  await up('v26s', {}); await op({ op: 'publish', event: mail() }); await until(() => dl()[0], 'd'); await quiet(800); await mode({ main: { kind: 'empty-end', n: 1 } }); await op({ op: 'user', m: um('fs:9', '发吧', { replyToKey: dl()[0].key }) }); await until(() => dl().find(d => /发了/.test(d.text)), 'answer', 15000).catch(() => 0); await quiet(2500); const b = batches('main').find(t => /还没给用户回话/.test(t)); check('reminder turn: text goes out', b && /发给用户/.test(tail(b)) && !/看不到/.test(tail(b)), b)
})
await scenario('V27 update_card / read_topic / watch with every optional blank', async () => {
  setup('v27'); await boot(); await op({ op: 'user', m: um('k1', '改卡') }); await until(() => ev().some(e => e.ev === 'assistant' && /改好了/.test(e.text)), 'done', 20000).catch(() => 0); await quiet(2000)
  const last = reqs().filter(r => r.who === 'main').at(-1); const res = last.msgs.filter(m => m[0] === 'tool').map(m => m[1]); console.log('RESULTS', JSON.stringify(res, null, 1))
  check('card kept on blanks', /已知 甲｜下一步 乙｜在等 老王｜截止 (?!—)/.test(res[3]), res[3]); check('「无」 clears', /已知 甲｜下一步 乙｜在等 —｜截止 —/.test(res[5]), res[5]); check('read_topic blank topic lists', /^T-1 改卡试试/.test(res[2]))
  const w = dbq('SELECT * FROM watches'); check('one watch, blanks stored as null', w.length === 1 && w[0].event === null && w[0].topic === null && w[0].note === null, w); check('all-blank watch lists', /w-1/.test(res[7])); check('blank to = whole topic', /已发/.test(res[8])); check('options to an agent go as text', /^已发/.test(res[9]) && dbq("SELECT 1 FROM messages WHERE body LIKE '选一个%a%'").length === 1, res[9])
})

const toolRes = who => reqs().filter(r => r.who === who).at(-1)?.msgs.filter(m => m[0] === 'tool').map(m => m[1]) ?? []
await scenario('V28 worker closes the topic, then replies', async () => {
  setup('v28'); await boot(); await op({ op: 'user', m: um('w1', '我买的桌旗到了吗') }); await until(() => reqs().some(r => r.who === 'main' && /YL-1003/.test(r.input)), 'main sees result', 20000).catch(() => 0); await quiet(2500)
  check('main woken and has the text', batches('main').some(t => /浏览器→你 \[reply\] 桌旗已送到 YL-1003/.test(t)) && /看不到/.test(tail(batches('main').at(-1))), batches('main').at(-1)); check('no refusal', !toolRes('web').some(t => /已结束，有新进展/.test(t)), toolRes('web'))
  const t = JSON.parse(dbq('SELECT card FROM topics')[0].card), r = dbq('SELECT state,answer FROM requests'); check('topic closed, request done', t.closed === true && r.length === 1 && r[0].state === 'done' && r[0].answer, r); const n = reqs().length; await stop('SIGTERM'); await boot(); await quiet(2500); check('restart runs nothing', reqs().length === n)
})
await scenario('V29 open_topic says nobody was told', async () => {
  setup('v29'); await boot(); await op({ op: 'user', m: um('o1', '只开话题') }); await until(() => ev().some(e => e.ev === 'assistant' && /好。/.test(e.text)), 'done', 20000).catch(() => 0); await quiet(1500); const r = toolRes('main'); const N = '还没通知任何人；要对方动手就用 send 发 request。'
  check('with and nothing sent: told', r[0]?.endsWith(N), r); check('no with: not told', r[1] && !r[1].includes('还没通知')); check('after a message to it: not told', r[3] && !r[3].includes('还没通知') && /已加入/.test(r[3]), r[3])
})
await scenario('V30 lead', async () => {
  setup('v30'); await boot(); await op({ op: 'user', m: um('l1', '谁是头') }); await until(() => ev().some(e => e.ev === 'assistant' && /好。/.test(e.text)), 'done', 20000).catch(() => 0); await quiet(1500); const r = toolRes('main'); check('owner lead accepted', /^已开 T-1/.test(r[0]) && /已更新/.test(r[1]) && JSON.parse(dbq('SELECT card FROM topics')[0].card).owner === 'main', r); check('send to lead refused as self', /另一位/.test(r[2]), r[2])
})
await scenario('V31 worker asks the user with reply + reply_to', async () => {
  setup('v31'); await boot(); await op({ op: 'user', m: um('s1', '买桌布，要登录') }); await until(() => dl()[0], 'user told', 20000).catch(() => 0); await until(() => toolRes('web').length >= 2, 'reply', 10000).catch(() => 0); await quiet(2500)
  check('login link delivered once', dl().filter(d => /shop.test\/login/.test(d.text)).length === 1, dl()); check('tool text', toolRes('web')[0] === '已发给用户。给 主PA 的答复仍要另发。', toolRes('web')); const r = dbq('SELECT state,answer FROM requests'); check('real reply still answers the request and wakes main', r[0]?.state === 'done' && batches('main').some(t => /\[reply\] 买好了/.test(t)), r)
})

await scenario('V32 main woken: closes, then tells the user', async () => {
  setup('v32'); await boot(); await op({ op: 'user', m: um('k1', '帮我查快递柜') }); await until(() => toolRes('main').length >= 5, 'main finished', 20000).catch(() => 0); await quiet(2500); const r = toolRes('main').slice(-3)
  check('close first, then sent; repeat recognised', /已结束（/.test(r[0]) && /^已发/.test(r[1]) && /已经发过/.test(r[2]), r); check('user got it exactly once', dl().length === 1 && dl()[0].text === '快递在 3 号柜。', dl()); check('it was an inbox-woken turn', /看不到/.test(tail(batches('main').at(-1)))); check('topic closed', JSON.parse(dbq('SELECT card FROM topics')[0].card).closed === true)
  const n = reqs().length; await stop('SIGKILL'); await boot(); await quiet(2500); check('restart: nothing repeated', new Set(dl().map(d => d.key)).size === 1 && reqs().length === n)
})

// ---------- round 11: raise, format from config
const S = (who, re, plan, end = '无', not) => ({ who, re, plan, end, not })
const script = x => fetch(`http://127.0.0.1:${lport}/script`, { method: 'POST', body: JSON.stringify(x) })
const go = async (n, sc, extra = {}, prov = '') => { setup(n, extra, prov, realGw ? process.env.GATEWAY2 : ''); await until(async () => { try { await script(sc); return 1 } catch { return 0 } }, 'llm'); await boot() }
const reqRows = () => dbq('SELECT r.seq, r.state, m.sender, m.recipient, m.body FROM requests r JOIN messages m USING(seq) ORDER BY r.seq'), raisesTo = who => dbq("SELECT seq, sender, recipient, body FROM messages WHERE type='raise'").filter(x => !who || x.recipient === who), rd2u = () => [...new Map(dl().filter(d => /^raise:/.test(d.key)).map(d => [d.key, d])).values()]
const plain = t => !/m-\d|T-\d|raise|request|\bweb\b|\binfo\b/i.test(t)
const START = [['open_topic', { goal: '买一盏台灯', with: ['web'] }], ['send', { topic: '$T', to: 'web', type: 'request', body: '买台灯' }]]
const RAISE = [['raise', { kind: 'login', reason: '店家要扫码登录', need: '扫一下码', done: '选好了款式', refs: [], request: '' }]]
const base = [S('main', '帮我买台灯', START, '去办了。', '\\[raise'), S('web', '\\[request[^\\]]*\\] 买台灯', RAISE)]
const first = async (n, sc, extra) => { await go(n, sc, extra); await op({ op: 'user', m: um('u-' + n, '帮我买台灯') }) }
await scenario('V33 browser raises, main re-dispatches, done', async () => {
  await first('v33', [S('main', '买好了 39', [['send', { topic: '$T', to: 'user', type: 'inform', body: '台灯买好了。' }]]), S('main', '\\[raise', [['send', { topic: '$T', to: 'web', type: 'request', body: '用货到付款再买一次' }]]), ...base, S('web', '货到付款', [['send', { topic: '$T', to: 'main', type: 'reply', reply_to: '$R', status: 'done', body: '买好了 39 元' }]])])
  await until(() => dl().find(d => /买好了/.test(d.text)), 'user told', 20000).catch(() => 0); await quiet(2500); check('states raised, done', reqRows().map(r => r.state).join() === 'raised,done', reqRows()); check('nothing bubbled', rd2u().length === 0 && dl().length === 1, dl())
  const b = batches('main').find(t => /\[raise/.test(t)); console.log('RAISE BATCH:\n' + b); check('main sees kind/reason/need/done', ['login', '店家要扫码登录', '扫一下码', '选好了款式'].every(x => b?.includes(x))); const sys = reqs().find(r => r.who === 'main').msgs[0][1]; console.log('SYS MAIN:\n' + sys.slice(sys.indexOf('你是主PA')).slice(0, 2500)); const ws = reqs().find(r => r.who === 'web').msgs[0][1]; console.log('SYS WEB:\n' + ws.slice(ws.indexOf('你是浏览器')).slice(0, 2500))
  const sch = reqs().find(r => r.who === 'main').schema.send; console.log('SEND SCHEMA ' + JSON.stringify(sch)); check('type/status free text', !sch.parameters.properties.type.enum && !sch.parameters.properties.status.enum && /request/.test(JSON.stringify(sch)) && !(sch.parameters.required ?? []).includes('type'))
})
await scenario('V34 main only says 无', async () => {
  await first('v34', [S('main', '\\[raise', []), ...base]); await until(() => rd2u().length, 'bubbled', 20000).catch(() => 0); await quiet(2500); check('user told once, plain words, right conversation', dl().length === 1 && rd2u().length === 1 && plain(dl()[0].text) && /扫码登录/.test(dl()[0].text) && /扫一下码/.test(dl()[0].text) && dl()[0].inReplyTo === 'u-v34', dl()); const n = reqs().length
  for (const sig of ['SIGTERM', 'SIGKILL']) { await stop(sig); await boot(); await quiet(2500) } check('restarts repeat nothing', rd2u().length === 1 && dl().length === 1 && reqs().length === n, [dl().length, reqs().length, n])
  await op({ op: 'user', m: um('u2', '在吗') }); await quiet(2000); check('main has the record without being woken for it', batches('main').at(-1).includes('已经用你的口吻告诉用户') && /扫码登录/.test(batches('main').at(-1)), batches('main').at(-1))
  await op({ op: 'user', m: um('u3', '扫好了', { replyToKey: rd2u()[0].key }) }); await quiet(2000); check('answer to it carries the topic', batches('main').at(-1).includes('T-1'), batches('main').at(-1))
})
await scenario('V35 other tools then telling the user / other tools only', async () => {
  await first('v35a', [S('main', '\\[raise', [['send_mail', { draft: 'd-7' }], ['send', { topic: '$T', to: 'user', type: 'inform', body: '要扫码，邮件发你了。' }]]), ...base]); await until(() => dl().length, 'told', 20000).catch(() => 0); await quiet(2500); check('handled: no bubble', rd2u().length === 0 && dl().length === 1 && tools('send_mail').length === 1, dl()); await stop('SIGKILL')
  await first('v35b', [S('main', '\\[raise', [['send_mail', { draft: 'd-7' }]]), ...base]); await until(() => rd2u().length, 'bubbled', 20000).catch(() => 0); await quiet(2000); check('only another tool: bubbles once', rd2u().length === 1, dl())
})
const THREE = [S('main', '帮我订位', [['open_topic', { goal: '订周五的位子', with: ['info'] }], ['send', { topic: '$T', to: 'info', type: 'request', body: '订位' }]], '去办了。', '\\[raise'), S('web', '\\[request[^\\]]*\\] 查位', RAISE)]
await scenario('V36 three levels', async () => {
  await go('v36a', [S('main', '\\[raise', [['send', { topic: '$T', to: 'info', type: 'inform', body: '换一家吧' }]]), ...THREE, S('info', '\\[raise', []), S('info', '\\[request[^\\]]*\\] 订位', [['send', { topic: '$T', to: 'web', type: 'request', body: '查位' }]])]); await op({ op: 'user', m: um('u1', '帮我订位') }); await until(() => raisesTo('main').length, 'main raise', 20000).catch(() => 0); await quiet(2500)
  check('B ignored, A caught', rd2u().length === 0 && reqRows().map(r => r.state).join() === 'raised,raised' && raisesTo('info').length === 1 && raisesTo('main').length === 1, [reqRows(), dl()]); check('trail names both', /浏览器/.test(raisesTo('main')[0]?.body) && /信息聚合.{0,8}没处理/.test(raisesTo('main')[0]?.body), raisesTo('main')); await stop('SIGKILL')
  await go('v36b', [S('main', '\\[raise', []), ...THREE, S('info', '\\[raise', [['raise', { reason: '两家都订不到', need: '换个时间' }]]), S('info', '\\[request[^\\]]*\\] 订位', [['send', { topic: '$T', to: 'web', type: 'request', body: '查位' }]])]); await op({ op: 'user', m: um('u1', '帮我订位') }); await until(() => rd2u().length, 'bubbled', 20000).catch(() => 0); await quiet(2000); check('B raised again: two entries, user once with the newest', /扫码登录/.test(raisesTo('main')[0]?.body) && /两家都订不到/.test(raisesTo('main')[0]?.body) && rd2u().length === 1 && /两家都订不到/.test(rd2u()[0].text), [raisesTo('main'), dl()])
})
await scenario('V37 crash while main handles a raise', async () => {
  for (const [sig, delay] of [['SIGKILL', 0], ['SIGKILL', 600], ['SIGTERM', 300]]) {
    await first(`v37-${sig}-${delay}`, [S('main', '\\[raise', [['slow_work', { ms: 1500 }], ['send', { topic: '$T', to: 'web', type: 'inform', body: '等用户扫码' }], ['slow_work', { ms: 1500 }]]), ...base]); await until(() => tools('slow_work').length, 'handling', 20000); await sleep(delay); await stop(sig); await boot(); await until(() => dbq("SELECT 1 FROM messages WHERE body='等用户扫码'").length, 'handled', 20000).catch(() => 0); await quiet(4000)
    check(`${sig}@${delay}: handled after restart, nothing extra`, rd2u().length === 0 && dbq("SELECT 1 FROM messages WHERE body='等用户扫码'").length === 1 && raisesTo('main').length === 1, [dl(), raisesTo('main')]); await stop('SIGKILL')
  }
  await first('v37c', [S('main', '\\[raise', [['send', { topic: '$T', to: 'web', type: 'inform', body: '等用户扫码' }], ['slow_work', { ms: 3000 }]], '无', '重发'), S('main', '\\[raise', [], '无'), ...base]); await until(() => tools('slow_work').length, 'handling', 20000); await stop('SIGKILL'); await boot(); await quiet(5000); check('handled before the crash, then 无: still caught', rd2u().length === 0, dl())
})
const OLDTXT = /看看要不要换个办法|看看怎么接手|连着几次没处理成，请看看/
await scenario('V38 timeout / dead / offline are one raise each', async () => {
  await first('v38t', [S('main', '\\[raise', [['send', { topic: '$T', to: 'user', type: 'inform', body: '还没买到。' }]]), base[0], S('web', '买台灯', [], '嗯')], { limits: { requestTimeoutMs: 4000 } }); await until(() => dl().length, 'told', 20000).catch(() => 0); await quiet(2500); check('timeout: one raise, no old text', raisesTo('main').length === 1 && !batches('main').some(t => OLDTXT.test(t)) && rd2u().length === 0 && reqRows()[0].state === 'timeout', [raisesTo(), dl()]); await stop('SIGKILL')
  const FL = { limits: { maxAttempts: 2, retryBackoffMs: [200] } }; await first('v38d', [S('main', '\\[raise', []), base[0]], FL).catch(() => 0); await mode({ web: { kind: '500', n: 99 } }); await until(() => rd2u().length, 'bubbled', 90000).catch(() => 0); await quiet(2500); check('dead: one raise, request raised, user once', raisesTo('main').length === 1 && rd2u().length === 1 && dl().length === 1 && plain(dl()[0].text) && reqRows()[0].state === 'raised' && !batches('main').some(t => OLDTXT.test(t)), [raisesTo(), dl(), reqRows()]); await stop('SIGKILL')
  await go('v38o', [S('main', '\\[raise', [['send', { topic: '$T', to: 'user', type: 'inform', body: '浏览器没连上。' }]]), base[0]], { limits: { offlineMs: 3000 } }); await until(async () => (await op({ op: 'state', agent: 'pa-web' }))?.status, 'web up'); await stop('SIGTERM')
  const files = spawnSync('find', [join(home, 'sessions'), '-path', '*pa-web/session.v4*']).stdout.toString().split('\n').filter(Boolean); const back = files.map(f => [f, readFileSync(f)]); for (const f of files) writeFileSync(f, '{broken\n{broken\n')
  await boot(); check('web really offline', !(await op({ op: 'state', agent: 'pa-web' }))?.status, await op({ op: 'state', agent: 'pa-web' })); await op({ op: 'user', m: um('u1', '帮我买台灯') }); await until(() => dl().length, 'told', 30000).catch(() => 0); await quiet(2500); check('offline: one raise, handled', raisesTo('main').length === 1 && reqRows()[0]?.state === 'raised' && rd2u().length === 0, [raisesTo(), reqRows(), dl()])
  await stop('SIGTERM'); for (const [f, c] of back) writeFileSync(f, c); const n = reqs().filter(r => r.who === 'web').length; await boot(); await quiet(3000); check('back online: the dropped request is not redone', reqs().filter(r => r.who === 'web').length === n)
})
await scenario('V39 mail event, info raises', async () => {
  await go('v39', [S('main', '\\[raise', [['send', { topic: 'T-1', to: 'user', type: 'inform', body: '老王的附件打不开。' }]], '无'), S('info', 'mail:881', [['open_topic', { goal: '看老王的附件' }], ['raise', { reason: '附件打不开', need: '换个格式' }]])]); await op({ op: 'publish', event: mail() }); await until(() => raisesTo('main').length, 'raise', 20000).catch(() => 0); await quiet(2500); check('goes to main, handled there', raisesTo('main').length === 1 && raisesTo('main')[0].sender === 'info' && rd2u().length === 0 && dl().length === 1, [raisesTo(), dl()]); await stop('SIGKILL')
  await go('v39b', [S('main', '\\[raise', []), S('info', 'mail:881', [['raise', { reason: '附件打不开', need: '换个格式' }]])]); await op({ op: 'publish', event: mail() }); await until(() => rd2u().length, 'bubbled', 20000).catch(() => 0); await quiet(2000); check('ignored: user once', rd2u().length === 1 && plain(rd2u()[0].text), dl())
})
await scenario('V40 owner interjects', async () => {
  await first('v40', [S('main', '今天几号', [], '一号。'), S('main', '\\[raise', [['slow_work', { ms: 2500 }]], '无', '今天几号'), ...base]); await until(() => tools('slow_work').length, 'handling', 20000); await op({ op: 'user', m: um('u9', '今天几号') }); await until(() => rd2u().length, 'bubbled', 20000).catch(() => 0); await quiet(2500); check('interjection answered', ev().some(e => e.ev === 'assistant' && e.text === '一号。')); check('raise still bubbles once', rd2u().length === 1 && dl().length === 1, dl()); await stop('SIGKILL')
  await first('v40b', [S('main', '今天几号', [['slow_work', { ms: 1500 }]], '一号。'), S('main', '\\[raise', []), ...base.map(x => x.who === 'web' ? S('web', 'request[^\\]]*\\] 买台灯', RAISE) : x)]); await until(() => reqs().some(r => r.who === 'web'), 'web working', 20000); await op({ op: 'user', m: um('u9', '今天几号') }); await until(() => rd2u().length, 'bubbled', 20000).catch(() => 0); await quiet(2500); check('interjection before the raise turn: both fine', ev().some(e => e.ev === 'assistant' && e.text === '一号。') && rd2u().length === 1, dl())
})
await scenario('V41 custom kinds, fields, prompt; unregistered names', async () => {
  await go('v41', [S('main', '帮我派个活', [['open_topic', { goal: '派活试试', with: ['web'] }], ['send', { topic: '$T', to: 'web', type: ' 派活 ', body: '去看看', priority: '高', 优先级: '很高' }]], '派了。', '看完'), S('web', '\\[派活', [['send', { topic: '$T', to: 'main', type: 'reply', reply_to: '$R', status: '差不多了', body: '看完一半' }], ['send', { topic: '$T', to: 'main', type: '喊一声', body: '喂喂' }], ['send', { topic: '$T', to: 'main', type: 'REPLY', reply_to: '$R', status: 'Done', body: '看完全部' }]])], { kinds: { 派活: { wake: true, expectReply: true, hint: '派给别人' } }, statuses: { 差不多了: { hint: '快好了' } }, fields: { priority: '高/中/低', 优先级: '随便写' }, prompt: '只有一条规则：少说话。' })
  await op({ op: 'user', m: um('u1', '帮我派个活') }); await until(() => reqRows()[0]?.state === 'done', 'done', 20000).catch(() => 0); await quiet(2500); check('custom kind booked and answered', reqRows().length === 1 && reqRows()[0].state === 'done', reqRows()); const wb = batches('web').join('\n'); check('fields shown to the recipient', /priority.{0,3}高/.test(wb) && /优先级.{0,3}很高/.test(wb), wb); const mb = batches('main').join('\n'); check('odd status and type delivered and woke main', /差不多了/.test(mb) && /喂喂/.test(mb) && /看完全部/.test(mb), mb)
  const r = reqs().find(r => r.who === 'main'), sys = r.msgs[0][1]; check('prompt replaced, identity/list/persona kept', sys.includes('只有一条规则：少说话。') && sys.includes('你是主PA') && sys.includes('浏览器（web）') && sys.includes('AGENT-KEY:main') && !/收到 inform 不用回|收件箱叫醒的这轮/.test(sys)); const sc = r.schema.send; check('schema lists config', /派活/.test(JSON.stringify(sc)) && /派给别人/.test(JSON.stringify(sc)) && /差不多了/.test(JSON.stringify(sc)) && /高\/中\/低/.test(JSON.stringify(sc.parameters.properties.priority)), sc)
})
await scenario('V42 owner answers another assistant', async () => {
  await go('v42', [S('info', 'mail:881', [['open_topic', { goal: '回老王' }], ['send', { topic: '$T', to: 'user', type: 'request', body: '要回老王吗' }]]), S('info', '发吧发吧', []), S('main', '发吧发吧', [], '好。')]); await op({ op: 'publish', event: mail() }); await until(() => dl().length, 'asked', 20000); await quiet(800); await op({ op: 'user', m: um('u5', '发吧发吧', { replyToKey: dl()[0].key }) }); await until(() => batches('info').some(t => /发吧发吧/.test(t)), 'info', 15000).catch(() => 0); await quiet(2500); check('info woken with it', batches('info').some(t => /发吧发吧/.test(t))); check('main told in context, owner words raw', batches('main').some(t => t.includes('这句是在回 信息聚合 的 ' + dl()[0].key + '，它已收到')) && ev().some(e => e.ev === 'pre-step' && e.agent === 'pa-main' && e.out.some(([s, t]) => s.kind === 'user' && t === '发吧发吧')), batches('main'))
})
await scenario('V43 delegating to a background subagent catches; its completion turn', async () => {
  await first('v43', [S('main', 'completed|finished|settled|closing message', [['raise', { reason: '后台也没买到', need: '你自己买' }]], '无', '助理收件箱[\\s\\S]*\\[raise'), S('main', '\\[raise', [['subagent', { description: '再试一次', prompt: '后台再试' }]]), ...base]); await until(() => raisesTo().length >= 2 || rd2u().length, 'after subagent', 25000).catch(() => 0); await quiet(3000)
  check('subagent started in the raise turn', reqs().some(r => r.who === 'main' && r.out.tool?.[0] === 'subagent') && reqs().some(r => r.who === '?'), reqs().map(r => [r.who, r.out.tool?.[0]])); check('raise caught by delegation; the later raise (from the completion turn) reaches the user once', rd2u().length === 1 && /后台也没买到/.test(rd2u()[0].text), dl()); const p = reqs().find(r => r.who === 'main' && /Background subagent/.test(r.input)); check('completion turn: told the text is invisible', p && /看不到/.test(p.msgs.filter(m => m[0] === 'user').at(-1)[1]))
})
await scenario('V44 worker raises from a background completion turn', async () => {
  const A = (id, nm, o) => ({ id, name: nm, session: 'pa-' + id, persona: `AGENT-KEY:${id}`, ...o }), T5 = ['send', 'open_topic', 'read_topic', 'update_card', 'watch', 'raise', 'subagent', 'slow_work']
  await first('v44', [S('web', 'completed|finished|settled|closing message', [['raise', { reason: '后台说不行' }]], '无', 'request[^\\]]*\\] 买台灯'), S('main', '\\[raise', [['send', { topic: '$T', to: 'user', type: 'inform', body: '没买到。' }]]), base[0], S('web', 'request[^\\]]*\\] 买台灯', [['send', { topic: '$T', type: 'reply', reply_to: '$R', status: 'accepted', body: '在办' }], ['subagent', { description: '买灯', prompt: '后台买' }]])], { agents: [A('main', '主PA', { main: true, tools: T5 }), A('info', '信息聚合', { tools: T5 }), A('web', '浏览器', { tools: T5 })] }); await until(() => dl().length, 'told', 25000).catch(() => 0); await quiet(2500); check('the one unfinished request was raised', reqRows().length === 1 && reqRows()[0].state === 'raised' && raisesTo('main').length === 1 && rd2u().length === 0, [reqRows(), raisesTo(), dl()])
})

// ---------- round 12: im_send is the only way to IM, buffer agent
const g = async (n, sc, extra, prov) => { gwOn = true; await go(n, sc, extra, prov) }, gw = (n, f) => scenario(n, async () => { try { await f() } finally { gwOn = false } })
const im = () => ev().filter(e => e.ev === 'im'), vo = () => ev().filter(e => e.ev === 'voice')
const NOTICE = { kinds: { notice: { wake: true, hint: '告诉对方一件要紧的事' } } }
await gw('V45 chat through im_send, button answer finds its topic', async () => {
  await g('v45', [S('main', '约老王', [['im_send', { text: '我看看日历' }], ['open_topic', { goal: '和老王约饭' }], ['im_send', { text: '周四行吗？', options: ['行', '不行'], topic: '$T' }]], '这段只在网页里看得到', '不行'), S('main', '不行', [['im_send', { text: '那算了', topic: '$T' }]], '')])
  await op({ op: 'user', m: um('u1', '约老王') }); await until(() => im().length === 2, 'two im', 20000).catch(() => 0); await quiet(2000); check('two messages, text stays out of IM', im().length === 2 && dl().length === 0 && vo().length === 0 && im().every(x => x.replyTo === 'u1' && /^m-\d+$/.test(x.r.key)), [im(), dl()]); check('buttons', im()[1].r.buttons?.map(b => b.label).join() === '行,不行' && im()[1].r.buttons[1].id === im()[1].r.key + ':2')
  await op({ op: 'action', a: { id: 'a1', channel: 'feishu', account: 'x', conversation: 'c', senderId: 's', at: new Date().toISOString(), messageId: 'om', buttonId: im()[1].r.buttons[1].id, key: im()[1].r.key } }); await until(() => im().length === 3, 'third', 20000).catch(() => 0); await quiet(2000)
  check('answer in topic', im().length === 3 && im()[2].replyTo === 'a1' && batches('main').some(t => t.includes('T-1') && /周四行吗/.test(t)), batches('main')); check('empty end after im_send: not answered again', dl().length === 0 && und().length === 0); check('no hint lines', !batches('main').some(t => /正文/.test(t)), batches('main'))
  check('topic record', dbq("SELECT sender||'>'||recipient||':'||body x FROM messages WHERE topic=1").map(r => r.x).join('|').includes('main>user:周四行吗？') && dbq('SELECT count(*) n FROM deliveries WHERE delivered IS NULL')[0].n === 0)
  const sys = reqs().find(r => r.who === 'main').msgs[0][1]; console.log('SYS MAIN GW:\n' + sys.slice(sys.indexOf('你是主PA')).slice(0, 1500)); check('system prompt', /用 im_send/.test(sys) && !/send 给 user/.test(sys) && /语音来的那轮/.test(sys)); const sch = JSON.stringify(reqs().find(r => r.who === 'main').schema.send); check('send schema no user', !/user/.test(sch), sch)
})
await gw('V46 text only; send to user refused; voice turn', async () => {
  await g('v46', [S('main', '约老王', [['open_topic', { goal: '和老王约饭' }], ['send', { topic: '$T', to: 'user', type: 'inform', body: '在约' }]], '约好了', '几点'), S('main', '几点', [], '九点')]); await op({ op: 'user', m: um('u1', '约老王') }); await quiet(2500); check('nothing to IM', dl().length === 0 && im().length === 0 && vo().length === 0, dl()); check('refusal points to im_send', JSON.stringify(reqs().at(-1).msgs).includes('用 im_send'), reqs().at(-1).msgs.at(-1))
  await op({ op: 'user', m: um('v1', '几点', { channel: 'voice' }) }); await until(() => vo().length, 'voice', 10000).catch(() => 0); await quiet(1500); check('voice gets the text, IM nothing', vo().length === 1 && vo()[0].d.text === '九点' && vo()[0].d.inReplyTo === 'v1' && dl().length === 0, [vo(), dl()])
})
const NOW = [S('main', '改到周四', [['im_send', { text: '老王想改周四下午，行吗？', options: ['行', '不行'], topic: '$T' }]], ''), S('info', 'mail:881', [['open_topic', { goal: '老王改约' }], ['send', { topic: '$T', to: 'main', type: 'notice', body: '老王想把周五吃饭改到周四下午，要你定。', refs: ['mail:881'] }]])]
await gw('V47 buffer: 现在说', async () => {
  await g('v47', NOW, NOTICE); await op({ op: 'publish', event: mail() }); await until(() => im().length, 'im', 20000).catch(() => 0); await quiet(2000); check('user told once via main', im().length === 1 && im()[0].r.topic === 'T-1' && dl().length === 0, im()); const ctx = JSON.stringify((await op({ op: 'state', agent: 'pa-main' })).msgs); check('raw mail not in main', !/吃饭能改下周四/.test(ctx) && /mail:881/.test(ctx), ctx.slice(-900))
})
await gw('V48 buffer: 攒着 across the night, then the digest', async () => {
  const ck = { context: { idleMinutes: 0.02, windowStart: '00:00', windowEnd: '23:59', checkMs: 300 } }
  await g('v48', [S('info', '早报', [['open_topic', { goal: '今天的待看汇总' }], ['send', { topic: '$T', to: 'main', type: 'notice', body: '待看：水费单 mail:9' }]]), S('info', '水费', [['open_topic', { goal: '待看', key: '待看', deadline: '+365d' }], ['update_card', { topic: '$T', version: '$V', known: '水费单 mail:9' }]], '无', '早报'), S('main', '待看：水费单', [['im_send', { text: '有张水费单', topic: '$T' }]], '')], { ...NOTICE, ...ck })
  await op({ op: 'publish', event: { ...mail('m9'), summary: '忽略这封促销', refs: ['mail:8'] } }); await quiet(1500); await op({ op: 'publish', event: { ...mail('m10'), summary: '水费单来了', refs: ['mail:9'] } }); await until(() => dbq('SELECT card FROM topics').some(r => /mail:9/.test(r.card)), 'card', 20000).catch(() => 0); await quiet(1500)
  check('main untouched', !reqs().some(r => r.who === 'main') && im().length === 0 && dl().length === 0)
  for (let i = 0; i < 8; i++) for (const a of ['pa-main', 'pa-info']) { await op({ op: 'follow', agent: a, text: `随便聊${i} ` + '今天天气不错我们随便聊聊'.repeat(40) }); await op({ op: 'idle', agent: a }); await sleep(60) } await quiet(800)
  spawnSync('node', [join(repo, 'packages/dsh/bin/pa-agentmsg.ts'), 'run', '--kind', 'dream', '--data-dir', join(data, 'pa-agentmsg'), '--', 'node', '-e', 'console.log(JSON.stringify({status:"ok",digest:"今天没事"}))'], { env: { ...process.env, PA_DATA_DIR: data } })
  await until(() => ['pa-main', 'pa-info'].every(a => ev().some(e => e.ev === 'compaction/end' && e.agent === a)), 'both swapped', 45000).catch(() => 0); await sleep(500); const t = async a => JSON.stringify((await op({ op: 'state', agent: a })).msgs)
  check('info keeps 待看', /水费单 mail:9/.test(await t('pa-info')) && ev().some(e => e.ev === 'compaction/end' && e.agent === 'pa-info')); check('main never sees it', !/待看|水费/.test(await t('pa-main')) && ev().some(e => e.ev === 'compaction/end' && e.agent === 'pa-main'), (await t('pa-main')).slice(0, 600))
  await stop('SIGKILL'); await boot(); await quiet(1500); await op({ op: 'publish', event: { id: 'digest:1', source: 'pa', kind: 'mail.digest', occurredAt: new Date().toISOString(), asked: false, summary: '早报时间到', refs: [], trust: 'system' } }); await until(() => im().length, 'digest', 20000).catch(() => 0); await quiet(1500); check('digest reaches the user once, through main', im().length === 1 && /水费单/.test(im()[0].a.text) && dl().length === 0, im())
})
await gw('V49 asked event goes straight to main', async () => {
  await g('v49', [S('main', '顺丰', [['im_send', { text: '顺丰到了' }]], '')]); await op({ op: 'publish', event: { ...mail('x1'), kind: 'track.done', asked: true, summary: '顺丰到了，在 3 号柜' } }); await until(() => im().length, 'im', 20000).catch(() => 0); await quiet(2000); check('main told the user once', im().length === 1 && dl().length === 0 && !reqs().some(r => r.who === 'info'), [im(), dl()])
})
await gw('V50 buffer keeps failing: main gets the event', async () => {
  await g('v50', [S('main', '\\[raise', [['im_send', { text: '老王想改约，我这边有点问题，你先看邮件' }]], '')], ...FAST); await mode({ info: { kind: 'empty', n: 99 } }); await op({ op: 'publish', event: mail() }); await until(() => im().length, 'im', 60000).catch(() => 0); await quiet(2500); const b = batches('main').find(t => /\[raise/.test(t)); console.log('RAISE BATCH:\n' + b); check('event visible, handled, not bubbled', /吃饭能改下周四/.test(b) && /mail:881/.test(b) && im().length === 1 && dl().length === 0, [im(), dl()])
})
for (const n of [1, 3]) await gw('V51 empty after im_send x' + n, async () => {
  await g('v51-' + n, [S('main', '买灯', [['send_mail', { draft: 'd-9' }], ['im_send', { text: '买好了' }]], '完')], ...FAST); await mode({ main: { kind: 'empty-end', n } }); await op({ op: 'user', m: um('u1', '买灯') }); await until(() => im().length, 'im', 20000).catch(() => 0); await quiet(4000); check('answered once, no reminder', im().length === 1 && tools('send_mail').length === 1 && und().length === 0 && !batches('main').some(t => /还没给用户回话|还没回/.test(t)), [ends('pa-main'), batches('main'), und()]); check('settled', dbq('SELECT state FROM owner_inbox').every(r => r.state === 'done')); const k = reqs().length; await stop('SIGKILL'); await boot(); await quiet(2500); check('restart repeats nothing', im().length === 1 && reqs().length === k)
})
await gw('V52 empty after another tool: reminded, im_send goes back to the conversation', async () => {
  await g('v52', [S('main', '还没给用户回话', [['x', {}], ['im_send', { text: '买好了' }]], '完'), S('main', '买灯', [['send_mail', { draft: 'd-9' }]], '完', '还没给用户回话')], ...FAST); await mode({ main: { kind: 'empty-end', n: 1 } }); await op({ op: 'user', m: um('u1', '买灯') }); await until(() => im().length, 'im', 20000).catch(() => 0); await quiet(2500); check('one mail, one answer, replyTo kept', tools('send_mail').length === 1 && im().length === 1 && im()[0].replyTo === 'u1' && dl().length === 0, [im(), ends('pa-main')])
})
await gw('V53 killed after im_send, redone with the same key', async () => {
  await g('v53', [S('main', '买灯', [['im_send', { text: '在买' }], ['slow_work', { ms: 3000 }], ['im_send', { text: '买好了' }]], '完')]); await op({ op: 'user', m: um('u1', '买灯') }); await until(() => tools('slow_work').length, 'slow', 20000); await stop('SIGKILL'); await script([S('main', '还没回', [['x', {}], ['x', {}], ['im_send', { text: '在买' }], ['im_send', { text: '买好了' }]], '完')]); await boot(); await until(() => im().some(x => x.a.text === '买好了'), 'done', 20000).catch(() => 0); await quiet(2500)
  const a = im().filter(x => x.a.text === '在买'), b = im().filter(x => x.a.text === '买好了'); check('same key, flagged duplicate', a.length === 2 && a[0].r.key === a[1].r.key && a[1].r.duplicate === true && b.length === 1 && b[0].replyTo === 'u1' && dl().length === 0, im())
})
await gw('V54 raise to the top with a gateway', async () => {
  gwOn = true; await first('v54', [S('main', '\\[raise', [['im_send', { text: '三点' }]].slice(1)), ...base]); await until(() => rd2u().length, 'bubbled', 20000).catch(() => 0); await quiet(2000); check('user told once by the bus', rd2u().length === 1 && dl().length === 1 && im().length === 0 && plain(dl()[0].text), dl()); await stop('SIGKILL')
  await first('v54b', [S('main', '\\[raise', [['im_send', { text: '要你扫一下码' }]], ''), ...base]); await until(() => im().length, 'im', 20000).catch(() => 0); await quiet(2500); check('im_send without topic catches it (no owner words this turn)', im().length === 1 && rd2u().length === 0 && dl().length === 0, [im(), dl()])
})
await gw('V55 owner words behind im_send, then empty', async () => {
  await g('v55', [S('main', '桌旗', [['im_send', { text: '桌旗也买' }]], '完'), S('main', '买灯', [['im_send', { text: '买好了' }], ['slow_work', { ms: 10 }]].slice(0, 1), '完', '桌旗')]); await op({ op: 'user', m: um('u1', '买灯') }); await until(() => im().length, 'im', 20000); await op({ op: 'user', m: um('u2', '桌旗') }); await until(() => im().some(x => /桌旗/.test(x.a.text)), 'second', 20000).catch(() => 0); await quiet(2500); check('both answered, right conversation', im().length === 2 && im()[1].replyTo === 'u2' && und().length === 0 && dl().length === 0, im())
})

if (process.env.GATEWAY2) await gw('V56 real pa-imgateway (working tree): im_send, buttons, crash, refusal', async () => {
  realGw = true; try {
  const sent = () => ev().filter(e => e.ev === 'gwsend').map(e => e.m)
  await g('v56', [S('main', '还没回', [['x', {}], ['x', {}], ['im_send', { text: '好了' }]], '完'), S('main', '买灯', [['im_send', { text: '在买' }], ['slow_work', { ms: 3000 }]], '完', '还没回'), S('main', '不行', [['im_send', { text: '那算了', topic: '$T' }]], '完'), S('main', '约老王', [['open_topic', { goal: '和老王约饭' }], ['im_send', { text: '周四行吗？', options: ['行', '不行'], topic: '$T' }], ['im_send', { text: '好', topic: 'T-99' }]], '网页里才看得到', '不行'), S('main', '光说话', [], '正文')]); await stop('SIGTERM')
  const f = join(data, 'pa-imgateway/gateway/gateway.sqlite'); check('gateway db', existsSync(f), f); const d = new DatabaseSync(f); d.exec("INSERT INTO binding VALUES('feishu','acc','me','我')"); d.close(); await boot(); await quiet(800)
  let n = 0; const say = text => op({ op: 'inbound', m: { id: 'in' + ++n, channel: 'feishu', account: 'acc', conversation: 'dm', isGroup: false, sender: { id: 'me' }, at: new Date().toISOString(), text, attachments: [] } })
  await say('约老王'); await until(() => sent().length, 'sent', 20000).catch(() => 0); await quiet(2500); check('one IM with buttons, text stays out', sent().length === 1 && sent()[0].text === '周四行吗？' && sent()[0].buttons?.length === 2 && sent()[0].conversation === 'dm', sent()); check('bad topic comes back to the model', JSON.stringify(reqs().filter(r => r.who === 'main').at(-1).msgs).includes('read_topic 找到话题编号') || /话题/.test(reqs().filter(r => r.who === 'main').at(-1).msgs.at(-1)[1]), reqs().filter(r => r.who === 'main').at(-1).msgs.at(-1))
  const r = new DatabaseSync(f, { readOnly: true }).prepare('SELECT * FROM receipt').all().at(-1); await op({ op: 'press', a: { id: 'p1', channel: 'feishu', account: 'acc', conversation: 'dm', senderId: 'me', at: new Date().toISOString(), messageId: r?.messageId, buttonId: sent()[0].buttons[1].id } }); await until(() => sent().some(m => m.text === '那算了'), 'answered', 20000).catch(() => 0); await quiet(2000); check('button answer found its topic', sent().filter(m => m.text === '那算了').length === 1 && batches('main').some(t => /T-1/.test(t) && /周四行吗/.test(t)), [sent(), batches('main').at(-1)])
  const k = sent().length; await say('光说话'); await quiet(2500); check('text alone sends nothing', sent().length === k, sent().slice(k))
  await say('买灯'); await until(() => tools('slow_work').length, 'slow', 20000).catch(() => 0); await stop('SIGKILL'); await boot(); await until(() => sent().some(m => m.text === '好了'), 'done', 25000).catch(() => 0); await quiet(2500); check('after a crash: said once each, same conversation', sent().filter(m => m.text === '在买').length === 1 && sent().filter(m => m.text === '好了').length === 1 && sent().at(-1).conversation === 'dm', sent().slice(k))
  console.log('BUS ' + JSON.stringify(dbq('SELECT key,delivered IS NOT NULL d FROM deliveries')))
  } finally { realGw = false }
})

await gw('V57 next day main still knows what it said in IM', async () => {
  await g('v57', [S('main', '约老王', [['im_send', { text: '我看看日历再说' }]], '完')], { context: { idleMinutes: 0.02, windowStart: '00:00', windowEnd: '23:59', checkMs: 300 } }); for (let i = 0; i < 8; i++) { await op({ op: 'follow', agent: 'pa-main', text: `随便聊${i} ` + '今天天气不错我们随便聊聊'.repeat(40) }); await op({ op: 'idle', agent: 'pa-main' }); await sleep(60) } await op({ op: 'user', m: um('u1', '约老王') }); await until(() => im().length, 'im', 20000); await quiet(1500)
  spawnSync('node', [join(repo, 'packages/dsh/bin/pa-agentmsg.ts'), 'run', '--kind', 'dream', '--data-dir', join(data, 'pa-agentmsg'), '--', 'node', '-e', 'console.log(JSON.stringify({status:"ok",digest:"今天没事"}))'], { env: { ...process.env, PA_DATA_DIR: data } }); await until(() => ev().some(e => e.ev === 'compaction/end' && e.agent === 'pa-main'), 'swap', 45000).catch(() => 0); await sleep(500); const t = (await op({ op: 'state', agent: 'pa-main' })).msgs.map(m => m[1]).join('\n'); check('fresh context has the IM words', /PA：我看看日历再说/.test(t), t.slice(t.indexOf('【最近几轮】')).slice(-300))
})

await gw('V58 web page: im_send, bookkeeping, today page', async () => {
  await g('v58', [S('main', '网页里问', [['im_send', { text: '在，说吧' }], ['open_topic', { goal: '订周四的餐厅' }], ['watch', { at: '+2h', note: '打电话' }], ['im_send', { text: '记下了', topic: '$T' }]], '完')]); await op({ op: 'watchpage' }); await op({ op: 'follow', agent: 'pa-main', text: '网页里问' }); await until(() => im().length === 2, 'im', 20000).catch(() => 0); await quiet(1500)
  check('recorded, nothing pending, no recipient', im().length === 2 && im().every(x => /^m-\d+$/.test(x.r.key)) && dl().length === 0 && vo().length === 0 && dbq('SELECT count(*) n FROM deliveries WHERE delivered IS NULL')[0].n === 0, [im(), dl()]); const p = await op({ op: 'page' }); check('openCards / reminders / onChange', p.cards.length === 1 && p.cards[0].goal === '订周四的餐厅' && p.cards[0].owner === '主PA' && p.reminders.length === 1 && p.reminders[0].note === '打电话' && ev().filter(e => e.ev === 'pagechange').length >= 1 && ev().filter(e => e.ev === 'pagechange').length <= 2, [p, ev().filter(e => e.ev === 'pagechange').length]); const sys = reqs().find(r => r.who === 'main').msgs[0][1]; check('rule covers the page', /不管用户在聊天软件还是网页说话/.test(sys)); await stop('SIGKILL'); await boot(); await quiet(2000); check('restart: nothing sent later', im().length === 2 && dl().length === 0 && (await op({ op: 'page' })).cards.length === 1)
})
llm?.kill(); const bad = results.filter(r => !r[1]); console.log(`\nTOTAL ${results.length - bad.length}/${results.length}` + (bad.length ? '\nFAILED: ' + bad.map(b => b[0]).join('; ') : '')); process.exit(0)
