// OI-09 probes. Usage: node driver.mjs <workroot with node_modules>
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync, symlinkSync, existsSync, readFileSync, appendFileSync, watch, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
const here = dirname(fileURLToPath(import.meta.url)), root = process.argv[2]
const only = process.argv[3]
const sleep = ms => new Promise(r => setTimeout(r, ms))
const home = join(root, 'home'), ws = join(root, 'workspace'), LOG = join(root, 'probe.jsonl'), LLM = join(root, 'llm.jsonl')
rmSync(home, { recursive: true, force: true }); for (const f of [LOG, LLM]) rmSync(f, { force: true })
const llmPort = 20000 + Math.floor(Math.random() * 20000), ctl = llmPort + 1
const prof = join(home, 'profiles/oi09')
mkdirSync(join(prof, 'node_modules'), { recursive: true }); mkdirSync(ws, { recursive: true })
symlinkSync(join(here, 'bundle'), join(prof, 'node_modules/oi09-bundle'))
writeFileSync(join(prof, 'cordis.yml'), '[]\n')
writeFileSync(join(prof, 'package.json'), JSON.stringify({ name: 'dsh-profile-oi09', private: true, dependencies: { 'oi09-bundle': 'link:' + join(here, 'bundle') }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'oi09-bundle'] } } }))
writeFileSync(join(prof, 'cordis.patch.yml'), `- id: llm-pi-ai
  config:
    providers:
      fake:
        apiKeyEnv: FAKE_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:${llmPort}/v1
        compat: { supportsDeveloperRole: false, maxTokensField: max_tokens }
        models: [{ id: fake-1, contextWindow: 65536, maxTokens: 4096 }]
- id: agent-default-model
  config: { provider: fake, model: fake-1 }
`)
const llm = spawn('node', [join(here, 'fake-llm.mjs'), String(llmPort), LLM], { stdio: 'inherit' })
let child
const events = () => existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
const op = async q => (await fetch(`http://127.0.0.1:${ctl}`, { method: 'POST', body: JSON.stringify(q) })).json()
const until = async (f, ms = 20000) => { const e = Date.now() + ms; while (Date.now() < e) { const r = f(events()); if (r) return r; await sleep(5) } throw new Error('timeout ' + f) }
async function boot() {
  const n = events().length
  child = spawn(join(root, 'node_modules/.bin/dsh'), ['--profile', 'oi09'], { cwd: ws, env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', FAKE_KEY: 'x', OI09_LOG: LOG, OI09_PORT: String(ctl) }, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const s of [child.stdout, child.stderr]) s.on('data', d => appendFileSync(join(root, 'dsh.log'), d))
  child.on('exit', (c, s) => console.log(`  dsh exit code=${c} sig=${s}`))
  const t = Date.now(); await until(es => es.slice(n).find(e => e.ev === 'ready'), 60000); console.log(`  boot ${Date.now() - t}ms`)
}
const stop = async sig => { const p = new Promise(r => child.once('exit', r)); child.kill(sig); await p }
const llmReqs = () => existsSync(LLM) ? readFileSync(LLM, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
const send = (agent, method, text, id) => op({ op: 'send', agent, method, text, id })
const lat = async (agent, method, text) => { const n = events().length; const r = await send(agent, method, text); const st = await until(es => es.slice(n).find(e => e.ev === 'pre-step' && e.agent === agent && e.texts.some(t => t.includes(text))), 8000).catch(() => null); return { statusAfter: r.status, toPreStepMs: st ? st.at - r.at : null, turn: st?.turn, step: st?.step, batch: st?.texts } }
const pct = a => { a.sort((x, y) => x - y); return { n: a.length, p50: a[a.length >> 1], p95: a[Math.floor(a.length * .95)], max: a.at(-1) } }
const show = (t, o) => console.log(`## ${t}\n` + JSON.stringify(o, null, 1))
try {
  await boot()
  // 1 idle wake latency
  for (const m of ['followup', 'steer']) { const xs = []; for (let i = 0; i < 20; i++) { xs.push((await lat('a', m, `idle-${m}-${i}`)).toPreStepMs); await op({ op: 'idle', agent: 'a' }) } show(`1 idle ${m}: send->pre-step ms`, pct(xs)) }
  // 2 idle inject
  { const n = events().length; const r = await send('a', 'inject', 'idle-inject'); await sleep(1500); const woke = events().slice(n).some(e => e.ev === 'pre-step'); const st = await op({ op: 'state', agent: 'a' }); const f = await lat('a', 'followup', 'wake-after-inject'); await op({ op: 'idle', agent: 'a' }); show('2 idle inject', { statusAfter: r.status, wokeWithin1500ms: woke, pendingNextStep: st.nextStep.length, thenFollowup: f }) }
  // 3 running (inside tool 1200ms): steer/followup/inject
  for (const m of ['steer', 'followup', 'inject']) { await send('a', 'followup', `run [[tool:1200]] ${m}`); await sleep(400); const x = await lat('a', m, `during-tool-${m}`); await op({ op: 'idle', agent: 'a' }); show(`3 running tool(1200ms, sent at 400ms) ${m}`, x) }
  // 4 running during model stream (no tools), single-step turn
  for (const m of ['steer', 'followup', 'inject']) { const n = events().length; await send('a', 'followup', `run [[slow:1200]] ${m}`); await sleep(400); const x = await lat('a', m, `during-llm-${m}`); await op({ op: 'idle', agent: 'a' }); show(`4 running model stream(1200ms, sent at 400ms) ${m}`, { ...x, pending: await op({ op: 'state', agent: 'a' }).then(s => [s.nextTurn.length, s.nextStep.length]), turns: events().slice(n).filter(e => e.ev === 'turn/start' && e.agent === 'a').length }) }
  // 5 several followups queued: one per turn?
  { const n = events().length; await send('a', 'followup', 'q0 [[slow:300]]'); for (let i = 1; i < 4; i++) await send('a', 'followup', 'q' + i); await op({ op: 'idle', agent: 'a' }); show('5 4 queued followups', events().slice(n).filter(e => e.ev === 'pre-step').map(e => [e.turn, e.step, e.texts])) }
  // 6 cancel
  for (const keepInbox of [false, true]) { await send('a', 'followup', 'c [[tool:3000]]'); await sleep(300); await send('a', 'steer', 'c-steer'); await send('a', 'inject', 'c-inject'); await send('a', 'followup', 'c-followup'); const n = events().length; const after = await op({ op: 'cancel', agent: 'a', keepInbox }); await sleep(600); await op({ op: 'idle', agent: 'a' }); const st = await op({ op: 'state', agent: 'a' }); show(`6 cancel keepInbox=${keepInbox}`, { pendingRightAfter: after, discarded: events().slice(n).filter(e => e.ev === 'inbox/discarded').map(e => e.text), ranAfter: events().slice(n).filter(e => e.ev === 'pre-step').map(e => e.texts), pendingLater: [st.nextTurn, st.nextStep] }); await op({ op: 'cancel', agent: 'a' }) }
  // 7 dispose (agent only) then resume
  { await op({ op: 'ensure', agent: 'b' }); await send('b', 'followup', 'd [[tool:3000]]'); await sleep(300); await send('b', 'steer', 'd-steer'); await send('b', 'inject', 'd-inject'); await send('b', 'followup', 'd-followup'); const n = events().length; const before = await op({ op: 'dispose', agent: 'b' }); const ens = await op({ op: 'ensure', agent: 'b' }); show('7 dispose running agent then resume', { pendingBefore: before, discarded: events().slice(n).filter(e => e.ev === 'inbox/discarded').map(e => e.text), pendingAfterResume: ens, turnEnd: events().slice(n).filter(e => e.ev === 'turn/end').map(e => e.data.reason) }) }
  // 7b dispose idle agent with a pending inject
  { await send('b', 'followup', 'warm'); await op({ op: 'idle', agent: 'b' }); await send('b', 'inject', 'idle-pending'); await op({ op: 'dispose', agent: 'b' }); show('7b dispose idle agent with pending inject, resume', await op({ op: 'ensure', agent: 'b' })) }
  // 8 SIGTERM restart
  { await send('b', 'followup', 't [[tool:3000]]'); await sleep(300); for (const m of ['steer', 'inject', 'followup']) await send('b', m, 't-' + m); await sleep(200); const n = events().length; const t = Date.now(); await stop('SIGTERM'); const ms = Date.now() - t; await boot(); const ens = await op({ op: 'ensure', agent: 'b' }); await sleep(1000); show('8 SIGTERM mid-turn, restart', { stopMs: ms, discarded: events().slice(n).filter(e => e.ev === 'inbox/discarded').map(e => e.text), pendingAfter: ens, autoRan: events().slice(n).filter(e => e.ev === 'pre-step').length }) }
  // 9 SIGKILL restart, immediately and after a delay
  for (const wait of [0, 500]) { await send('b', 'followup', `k${wait} [[tool:3000]]`); await sleep(300); for (const m of ['steer', 'inject', 'followup']) await send('b', m, `k${wait}-` + m); await sleep(wait); const n = events().length; await stop('SIGKILL'); await boot(); const ens = await op({ op: 'ensure', agent: 'b' }); await sleep(1000); const auto = events().slice(n).filter(e => e.ev === 'pre-step').length; const st = await op({ op: 'state', agent: 'b' }); show(`9 SIGKILL ${wait}ms after send, restart`, { pendingAfter: ens, autoRanWithin1s: auto, lastMsgs: st.text?.slice(-4) }); const x = await lat('b', 'followup', `after-kill-${wait}`); await op({ op: 'idle', agent: 'b' }); show(`9b then one new followup drains`, { x, batches: events().slice(n).filter(e => e.ev === 'pre-step').map(e => e.texts) }) }
  // 9c SIGKILL while model request in flight for admitted message
  { await send('b', 'followup', `admit [[slow:3000]]`); await sleep(800); const n = events().length; await stop('SIGKILL'); await boot(); const ens = await op({ op: 'ensure', agent: 'b' }); await sleep(800); const st = await op({ op: 'state', agent: 'b' }); show('9c SIGKILL while model answering an admitted message', { pending: ens, autoRan: events().slice(n).filter(e => e.ev === 'pre-step').length, lastMsgs: st.text?.slice(-3) }) }
  // 10 context change
  { for (let i = 0; i < 8; i++) { await send('a', 'followup', `历史第${i}轮 ` + '闲聊内容'.repeat(120) + (i === 5 ? ' [[tool:20]]' : '')); await op({ op: 'idle', agent: 'a' }) }
    const s0 = await op({ op: 'state', agent: 'a' }); const r0 = llmReqs().length
    const r = await op({ op: 'newctx', agent: 'a', text: '【没结束的现状卡】T-42 和老王改约 v3 等用户\n【今天要注意】周四 15:00\n【最近几轮】用户：发吧' })
    const s1 = await op({ op: 'state', agent: 'a' })
    const llmDuring = llmReqs().length - r0
    const f = await lat('a', 'followup', '换上下文后第一句'); await op({ op: 'idle', agent: 'a' }); const q = llmReqs().at(-1)
    show('10 custom compaction = new context, same session', { result: r, llmCallsDuring: llmDuring, surfaceBefore: s0.surface, surfaceAfter: s1.surface, msgsAfter: s1.text, nextRequest: { roles: q.msgs.map(m => m.role), bytes: q.bytes, hasOld: q.msgs.some(m => /历史第[0-6]轮/.test(m.text)), hasCard: q.msgs.some(m => m.text.includes('T-42')) }, prevBytes: llmReqs()[r0 - 1].bytes, f }) }
  // 10b on tiny context
  { const r = await op({ op: 'newctx', agent: 'a', text: 'x'.repeat(4000) }); show('10b summary bigger than history', r) }
  // 10c while running / message arriving during compaction
  { await send('a', 'followup', 'busy [[slow:800]]'); await sleep(100); show('10c newctx while running', await op({ op: 'newctx', agent: 'a', text: 'x' })); await op({ op: 'idle', agent: 'a' }) }
  // 10d LLM compaction path appends open card
  { for (let i = 0; i < 5; i++) { await send('a', 'followup', `又一轮${i} ` + '聊天'.repeat(200)); await op({ op: 'idle', agent: 'a' }) } const r = await op({ op: 'compact', agent: 'a' }); const s = await op({ op: 'state', agent: 'a' }); show('10d llm /compact keeps open card', { r, text: s.text?.slice(0, 3).map(x => [x[0], x[1].slice(-200)]) }) }
  // 10e restart after context change keeps it
  { await stop('SIGTERM'); await boot(); const s = await op({ op: 'state', agent: 'a' }); show('10e context survives restart', { surface: s.surface, first: s.text?.slice(0, 3).map(x => [x[0], x[1].slice(0, 120)]) }) }
  // 11 external CLI -> process notification latency
  { const db = join(root, 'n.db'); rmSync(db, { force: true }); const d = new DatabaseSync(db); d.exec('PRAGMA journal_mode=WAL; CREATE TABLE ev(id INTEGER PRIMARY KEY, at INTEGER)'); const dv = d.prepare('PRAGMA data_version'); const xs = []; let last = dv.get().data_version; const sel = d.prepare('SELECT max(id) m, max(at) at FROM ev'); let seen = 0
    for (let i = 0; i < 15; i++) { const p = spawn('node', ['-e', `const{DatabaseSync:D}=require('node:sqlite');const d=new D(${JSON.stringify(db)});d.prepare('INSERT INTO ev(at) VALUES(?)').run(Date.now())`], { stdio: 'ignore' }); while (true) { await sleep(250); const v = dv.get().data_version; if (v !== last) { last = v; const r = sel.get(); if (r.m > seen) { seen = r.m; xs.push(Date.now() - r.at); break } } } await new Promise(r => p.exitCode !== null ? r() : p.once('exit', r)) }
    const t0 = performance.now(); for (let i = 0; i < 10000; i++) dv.get(); const us = (performance.now() - t0) / 10
    const dir = join(root, 'spool'); mkdirSync(dir, { recursive: true }); const ys = []; let cb; const w = watch(dir, (e, f) => f?.endsWith('.json') && cb?.()); for (let i = 0; i < 15; i++) { const got = new Promise(r => cb = () => r(Date.now())); const p = join(dir, i + '.tmp'); writeFileSync(p, '{}'); const at = Date.now(); renameSync(p, join(dir, i + '.json')); ys.push(await got - at) } w.close()
    show('11 CLI->process: sqlite data_version poll 250ms / fs.watch spool', { sqliteMs: pct(xs), pollCostUs: us, spoolMs: pct(ys) }) }
} catch (e) { console.log('FAILED', e.stack) } finally { try { child.kill('SIGKILL') } catch {} llm.kill() }
