import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  apply,
  formatSettings,
  name,
  parseAssignments,
  readConfigFile,
  resolveConfig,
  writeConfigFile,
} from '../index.js'

/** Minimal cordis stand-in: records handlers, lets the test drive each waterfall. */
function makeCtx() {
  const handlers = new Map()
  return {
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    emit(event, ...args) {
      for (const fn of handlers.get(event) ?? []) fn(...args)
    },
    waterfall(event, args, base) {
      const list = handlers.get(event) ?? []
      const run = index => (index < list.length ? list[index](...args, () => run(index + 1)) : base)
      return run(0)
    },
  }
}

const PRE_EXECUTE = 'tools/pre-execute'
const POST_EXECUTE = 'tools/post-execute'
const PRE_STEP = 'agent/pre-step'
const TURN_START = 'turn/start'
const TURN_END = 'turn/end'

function makeAgent(session = { id: 'session-test' }) {
  const inbox = {
    nextStep: [],
    nextTurn: [],
    splice(target, start, deleteCount, inserted = []) {
      const queue = target === 'next-step' ? inbox.nextStep : inbox.nextTurn
      queue.splice(start, deleteCount, ...inserted)
    },
  }
  const agent = {
    session,
    inbox,
    status: 'running',
    followups: [],
    followup(message) {
      agent.followups.push(message)
    },
    whenIdle() {
      agent.status = 'idle'
      return Promise.resolve()
    },
  }
  return agent
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

async function preExecute(ctx, agent, toolName, args) {
  return ctx.waterfall(PRE_EXECUTE, [{ name: toolName, arguments: args, agent }], { kind: 'allow' })
}

async function postExecute(ctx, agent, toolName, args) {
  return ctx.waterfall(
    POST_EXECUTE,
    [{ name: toolName, arguments: args, agent }, { kind: 'success', content: [] }],
    { kind: 'success', content: [] },
  )
}

async function preStep(ctx, agent, messages = []) {
  return ctx.waterfall(PRE_STEP, [{ agent, messages, turn: 1, step: 0 }], { kind: 'accept' })
}

function startTurn(ctx, agent, turn) {
  ctx.emit('session/event', agent.session, { type: TURN_START, data: { turn } })
}

function endTurn(ctx, agent, turn) {
  ctx.emit('session/event', agent.session, { type: TURN_END, data: { turn } })
}

/** One attempt of `toolName(args)` through both waterfalls. */
async function call(ctx, agent, toolName, args) {
  const pre = await preExecute(ctx, agent, toolName, args)
  const post = await postExecute(ctx, agent, toolName, args)
  return { pre, post }
}

/** Drive `count` identical attempts through pre+post. */
async function repeat(ctx, agent, toolName, args, count) {
  const seen = []
  for (let i = 1; i <= count; i += 1) seen.push(await call(ctx, agent, toolName, args))
  return seen
}

function setup(config) {
  const ctx = makeCtx()
  apply(ctx, config)
  const agent = makeAgent()
  ctx.emit('agent/created', { agent })
  startTurn(ctx, agent, 1)
  return { ctx, agent }
}

const textOf = message => message.content.map(part => part.text).join('')

test('exports a cordis plugin name', () => {
  assert.equal(name, 'repeat-loop-guard')
})

test('warns on the 4th identical call and hard-stops the 5th', async () => {
  const { ctx, agent } = setup()
  const args = { path: 'notes.md' }

  const calls = await repeat(ctx, agent, 'read', args, 4)
  calls.forEach((entry, index) => {
    assert.equal(entry.pre.kind, 'allow', `call ${index + 1} should run`)
    const contexts = entry.post.additionalContexts ?? []
    if (index < 3) assert.equal(contexts.length, 0, `no warning before the 4th call (call ${index + 1})`)
    else {
      assert.equal(contexts.length, 1, 'warning attached to the 4th call')
      assert.match(textOf(contexts[0]), /再重复 1 次/)
      assert.equal(contexts[0].role, 'user')
      assert.equal(contexts[0].source.kind, 'repeat-loop-guard')
    }
  })

  const fifth = await call(ctx, agent, 'read', args)
  assert.equal(fifth.pre.kind, 'deny', 'the 5th identical call is denied, not executed')
  assert.match(fifth.pre.reason, /已强制停止/)
  assert.match(fifth.pre.reason, /达到上限：连续 5 次/)
  assert.equal(fifth.post.kind, 'success', 'a denied call still flows through post-execute')

  assert.equal((await preStep(ctx, agent, [])).kind, 'reject', 'the turn is ended at the next step boundary')

  endTurn(ctx, agent, 1)
  await flush()
  assert.equal(agent.followups.length, 1, 'a fresh turn is woken for the analysis')
  const analysis = textOf(agent.followups[0])
  assert.match(analysis, /重复原因/)
  assert.match(analysis, /有没有影响任务结果/)
  assert.match(analysis, /换一种方法继续把原任务做完/, 'no harm: resume the task')
  assert.match(analysis, /立即输出/, 'harm: stop and report right away')
  assert.match(analysis, /把原因放在最后/)
  assert.equal(agent.followups[0].source.kind, 'repeat-loop-guard')
})

test('stops after 2 identical questions regardless of option ids', async () => {
  const { ctx, agent } = setup()
  const first = { questions: [{ id: 'q1', question: '继续吗？', options: [{ label: '是' }, { label: '否' }] }] }
  const second = { questions: [{ id: 'q9', question: '继续吗?  ', options: [{ label: '好' }, { label: '算了' }] }] }

  const one = await call(ctx, agent, 'ask_user_question', first)
  assert.equal(one.pre.kind, 'allow')
  assert.equal((one.post.additionalContexts ?? []).length, 0, 'no warning for the 2-round ask limit')

  const two = await call(ctx, agent, 'ask_user_question', second)
  assert.equal(two.pre.kind, 'deny', 'the second identical question is refused')
  assert.equal((await preStep(ctx, agent, [])).kind, 'reject')
})

test('a changed argument starts a fresh chain', async () => {
  const { ctx, agent } = setup()
  for (let i = 1; i <= 4; i += 1) await call(ctx, agent, 'read', { path: `f${String(i)}.md` })
  const other = await call(ctx, agent, 'read', { path: 'other.md' })
  assert.equal(other.pre.kind, 'allow')
  assert.equal((other.post.additionalContexts ?? []).length, 0)
})

test('key order does not fake a difference', async () => {
  const { ctx, agent } = setup()
  for (let i = 1; i <= 5; i += 1) {
    const args = i % 2 === 0 ? { b: 1, a: 2 } : { a: 2, b: 1 }
    const { pre } = await call(ctx, agent, 'grep', args)
    assert.equal(pre.kind, i < 5 ? 'allow' : 'deny', `call ${i}`)
  }
})

test('a real user message resets the chain and cancels the pending stop', async () => {
  const { ctx, agent } = setup()
  const args = { cmd: 'ls' }
  await repeat(ctx, agent, 'bash', args, 5)
  const decided = await preStep(ctx, agent, [{ id: 'user-1', role: 'user', source: { kind: 'user' }, content: [] }])
  assert.equal(decided.kind, 'accept', 'human input wins over the stop')
  endTurn(ctx, agent, 1)
  await flush()
  assert.equal(agent.followups.length, 0, 'no analysis when a human interjected')

  startTurn(ctx, agent, 2)
  const fresh = await call(ctx, agent, 'bash', args)
  assert.equal(fresh.pre.kind, 'allow', 'the chain restarted from zero')
})

test('excluded tools never count', async () => {
  const { ctx, agent } = setup()
  for (let i = 1; i <= 6; i += 1) {
    const { pre, post } = await call(ctx, agent, 'todo_write', { items: [] })
    assert.equal(pre.kind, 'allow')
    assert.equal((post.additionalContexts ?? []).length, 0)
  }
})

test('claimed messages are re-queued when the stop rejects a step', async () => {
  const { ctx, agent } = setup()
  const args = { x: 1 }
  await repeat(ctx, agent, 'tool_a', args, 5)
  const claimed = [
    { id: 'keep-me', role: 'user', source: { kind: 'other' }, content: [{ type: 'text', text: 'hi' }] },
    { id: 'drop-me', role: 'user', source: { kind: 'repeat-loop-guard', form: 'notice', summary: 'x' }, content: [] },
  ]
  assert.equal((await preStep(ctx, agent, claimed)).kind, 'reject')
  assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), ['keep-me'], 'own notice dropped, real input kept')
})

test('configuration overrides reach the guard', async () => {
  const { ctx, agent } = setup({ toolRepeatLimit: 3, askRepeatLimit: 2 })
  const args = { q: 1 }
  assert.equal((await call(ctx, agent, 'read', args)).pre.kind, 'allow')
  const second = await call(ctx, agent, 'read', args)
  assert.equal(second.pre.kind, 'allow')
  assert.equal((second.post.additionalContexts ?? []).length, 1, 'warning at limit-1 (2nd of 3)')
  assert.equal((await call(ctx, agent, 'read', args)).pre.kind, 'deny', 'stop at 3')
})

test('the guard steps aside after maxStopsPerAgent', async () => {
  const { ctx, agent } = setup({ maxStopsPerAgent: 1 })

  const stopOnce = async turn => {
    const args = { n: turn }
    await repeat(ctx, agent, 'read', args, 5)
    assert.equal((await preStep(ctx, agent, [])).kind, 'reject')
    endTurn(ctx, agent, turn)
    await flush()
  }

  await stopOnce(1)
  assert.equal(agent.followups.length, 1)
  startTurn(ctx, agent, 2)
  await stopOnce(2)
  assert.equal(agent.followups.length, 1, 'no second analysis turn')
})

test('an alternating A/B loop is stopped after two rounds', async () => {
  const { ctx, agent } = setup()
  const a = { path: 'a.md' }
  const b = { path: 'b.md' }

  assert.equal((await call(ctx, agent, 'read', a)).pre.kind, 'allow')
  assert.equal((await call(ctx, agent, 'read', b)).pre.kind, 'allow')
  assert.equal((await call(ctx, agent, 'read', a)).pre.kind, 'allow')
  const fourth = await call(ctx, agent, 'read', b)
  assert.equal(fourth.pre.kind, 'deny', 'A/B/A/B is a loop, not two independent calls')
  assert.match(fourth.pre.reason, /交替重复了 2 轮/)
  assert.equal((await preStep(ctx, agent, [])).kind, 'reject')
})

test('an alternating A/B/C loop is stopped after two rounds', async () => {
  const { ctx, agent } = setup()
  const keys = ['x', 'y', 'z']
  const seen = []
  for (let round = 0; round < 2; round += 1) {
    for (const key of keys) seen.push(await call(ctx, agent, 'tool_' + key, { key }))
  }
  assert.deepEqual(seen.map(entry => entry.pre.kind), ['allow', 'allow', 'allow', 'allow', 'allow', 'deny'])
  assert.match(seen[5].pre.reason, /tool_x → tool_y → tool_z/)
})

test('the cycle length is configurable', async () => {
  const { ctx, agent } = setup({ cycleRepeats: 3 })
  const a = { path: 'a.md' }
  const b = { path: 'b.md' }
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await call(ctx, agent, 'read', a)).pre.kind, 'allow')
    assert.equal((await call(ctx, agent, 'read', b)).pre.kind, 'allow')
  }
  assert.equal((await call(ctx, agent, 'read', a)).pre.kind, 'allow', 'two rounds are still tolerated')
  assert.equal((await call(ctx, agent, 'read', b)).pre.kind, 'deny', 'the third round trips it')
})

test('unrelated calls do not accumulate into a false positive', async () => {
  const { ctx, agent } = setup()
  const seen = []
  for (const key of ['a', 'x1', 'a', 'x2', 'a', 'x3']) seen.push(await call(ctx, agent, 'read', { path: key }))
  assert.ok(seen.every(entry => entry.pre.kind === 'allow'), 'scattered repeats of one call are not a loop')
})

test('the same question asked twice around another one is still a repeat', async () => {
  const { ctx, agent } = setup()
  const q1 = { questions: [{ question: '要不要继续？' }] }
  const q2 = { questions: [{ question: '用哪个模型？' }] }
  assert.equal((await call(ctx, agent, 'ask_user_question', q1)).pre.kind, 'allow')
  assert.equal((await call(ctx, agent, 'ask_user_question', q2)).pre.kind, 'allow')
  const again = await call(ctx, agent, 'ask_user_question', q1)
  assert.equal(again.pre.kind, 'deny', 'Q1 → Q2 → Q1 asks Q1 a second time')
  assert.match(again.pre.reason, /同样的提问已出现 2 次/)
})

test('a malformed limit is rejected at load time', () => {
  assert.throws(() => apply(makeCtx(), { toolRepeatLimit: 1 }), /must be an integer >= 2/)
})

test('config.json overrides the defaults, the profile config overrides config.json', () => {
  const fromFile = resolveConfig({}, { toolRepeatLimit: 3, maxStopsPerAgent: 1 })
  assert.equal(fromFile.toolRepeatLimit, 3, 'config.json beats DEFAULTS')
  assert.equal(fromFile.maxStopsPerAgent, 1)
  assert.equal(fromFile.askRepeatLimit, 2, 'untouched knobs keep their default')

  const both = resolveConfig({ toolRepeatLimit: 7 }, { toolRepeatLimit: 3 })
  assert.equal(both.toolRepeatLimit, 7, 'the profile config has the last word')
})

test('config.json is re-read when it changes, and a bad edit is rejected', () => {
  const file = join(tmpdir(), `repeat-loop-guard-${randomUUID()}.json`)
  writeFileSync(file, '{"toolRepeatLimit": 3}')
  assert.equal(readConfigFile(file).value.toolRepeatLimit, 3)

  writeFileSync(file, '{"toolRepeatLimit": 4, "cycleRepeats": 3}')
  assert.equal(readConfigFile(file).value.toolRepeatLimit, 4, 'an edit invalidates the cache')

  assert.throws(() => resolveConfig({}, { toolRepeatLimit: 1 }), /must be an integer >= 2/, 'a bad value is refused, not applied')
  rmSync(file, { force: true })
})

test('a Config reference object is read through get(), so a volatile edit is live', () => {
  let value = 6
  const ref = { get: () => value }
  assert.equal(resolveConfig({ toolRepeatLimit: ref }, {}).toolRepeatLimit, 6, 'the reference is unwrapped')
  value = 2
  assert.equal(resolveConfig({ toolRepeatLimit: ref }, {}).toolRepeatLimit, 2, 'the next read sees the new value')
  assert.equal(resolveConfig({ toolRepeatLimit: { get: () => undefined } }, {}).toolRepeatLimit, 5, 'an unset reference keeps DEFAULTS')
})

test('/repeat-guard assignments are typed, validated and refuse unknown knobs', () => {
  assert.deepEqual(parseAssignments(''), {}, 'no body means "show the values"')
  assert.deepEqual(
    parseAssignments('toolRepeatLimit=3 analysisFollowup=false exclude=a,b'),
    { toolRepeatLimit: 3, analysisFollowup: false, exclude: ['a', 'b'] },
  )
  assert.deepEqual(parseAssignments('exclude=-'), { exclude: [] }, '"-" clears the list')
  assert.throws(() => parseAssignments('toolRepeatLimit=1'), /≥ 2/, 'below the minimum is refused')
  assert.throws(() => parseAssignments('toolRepeatLimit=2.5'), /整数/, 'non-integer is refused')
  assert.throws(() => parseAssignments('analysisFollowup=maybe'), /true 或 false/)
  assert.throws(() => parseAssignments('noSuchKnob=1'), /未知配置项/)
  assert.throws(() => parseAssignments('toolRepeatLimit'), /key=value/)
})

test('the command writes config.json, keeps foreign keys, and null deletes a knob', () => {
  const file = join(tmpdir(), `repeat-loop-guard-${randomUUID()}.json`)
  writeFileSync(file, '{"_note": "kept", "toolRepeatLimit": 3, "other": "kept"}')
  assert.equal(readConfigFile(file).value.toolRepeatLimit, 3, 'warm the cache')

  writeConfigFile({ askRepeatLimit: 4, toolRepeatLimit: null }, file)
  const written = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(written, { _note: 'kept', other: 'kept', askRepeatLimit: 4 }, 'null deletes, foreign keys survive')
  assert.equal(readConfigFile(file).value.toolRepeatLimit, undefined, 'the write invalidates the cache')
  assert.equal(readConfigFile(file).value.askRepeatLimit, 4)
  rmSync(file, { force: true })
})

test('formatSettings lists every knob, falling back to DEFAULTS', () => {
  const text = formatSettings({ toolRepeatLimit: 3 })
  assert.match(text, /toolRepeatLimit: 3/)
  assert.match(text, /askRepeatLimit: 2/, 'an absent knob shows its default')
  assert.match(text, /exclude: \["todo_write","dtodo","memory"\]/)
})

test('apply() registers /repeat-guard and routes bad input to an error result', () => {
  const ctx = makeCtx()
  let registered
  ctx.commands = { register(definition) { registered = definition; return () => {} } }
  ctx.effect = fn => fn()
  apply(ctx, {})

  assert.equal(registered.name, 'repeat-guard', 'the composer command exists while the plugin is loaded')
  const listing = registered.handler({ rawInput: '  ' })
  assert.equal(listing.kind, 'success')
  assert.match(listing.text, /toolRepeatLimit: \d+/, 'no body prints the effective values')
  assert.match(registered.handler({ rawInput: 'nope=1' }).text, /未知配置项/)
  assert.match(registered.handler({ rawInput: 'toolRepeatLimit=1' }).text, /≥ 2/)
})
