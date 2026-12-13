/**
 * dsh-repeat-loop-guard — hard stop for repetitive agent loops.
 *
 * The bundled `@deepseek-ai/dsh-repeat-tool-reminder` only *advises*: it counts
 * consecutive identical tool calls and injects a reminder at 3/5/8 occurrences
 * without ever vetoing a call. This plugin closes the loop: after the same
 * call (tool name + canonical arguments) repeats, or the same pattern repeats
 * (A/B/A/B …), or the model asks the user the same question twice, it
 *
 *   1. warns once before the threshold when there is room to warn,
 *   2. denies the triggering attempt with a model-facing stop reason,
 *   3. rejects the next step so the current turn ends (`blocked`),
 *   4. wakes a fresh turn asking for a closing analysis of why the repetition
 *      happened and whether task completion suffered.
 *
 * Repetition is recognised over a trailing window, not only as a straight run:
 * `toolRepeatLimit` identical calls in a row, or a block of `period` calls
 * (1 < period <= `maxCyclePeriod`) repeated `cycleRepeats` times, which is what
 * an A/B/A/B loop looks like. Questions use occurrence counting instead, so
 * asking Q1, then Q2, then Q1 again counts as repeating Q1.
 *
 * Every seam used here is public: `agent/created`, `agent/pre-step`,
 * `tools/pre-execute`, `tools/post-execute`, `session/event`, and the agent
 * inbox. No DSH core change is needed, and the only imports are Node builtins
 * (`node:fs`, `node:url`), so no `@deepseek-ai/*` package is resolved at runtime.
 *
 * Thresholds live in `DEFAULTS`, can be overridden per installation by the
 * `config.json` beside this file (re-read on every counted call, so edits apply
 * without a host restart), and finally by the profile's plugin config.
 *
 * @module dsh-repeat-loop-guard
 */

import { readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'

export const name = 'repeat-loop-guard'

/** Source kind stamped on every message this plugin mints (ContextFormed `notice`). */
const SOURCE_KIND = 'repeat-loop-guard'

/** Live-editable knobs, read next to this file; edits apply without a host reload. */
const CONFIG_FILE = fileURLToPath(new URL('./config.json', import.meta.url))

let configFileCache = { stamp: null, value: {} }

/**
 * Read `config.json` beside this module, caching on mtime+size so an edit is
 * picked up by the next counted call and a steady file costs one `stat`.
 */
export function readConfigFile(file = CONFIG_FILE) {
  try {
    const stats = statSync(file)
    const stamp = `${String(stats.mtimeMs)}:${String(stats.size)}`
    if (configFileCache.stamp === stamp) return configFileCache
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const value = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    configFileCache = { stamp, value }
    return configFileCache
  } catch {
    return { stamp: null, value: {} }
  }
}

const DEFAULTS = {
  /** Identical tool calls in a row that trigger the hard stop. */
  toolRepeatLimit: 5,
  /** Times the same question may be asked (anywhere in the ask window) before the stop. */
  askRepeatLimit: 2,
  /** Rounds an alternating block (A/B, A/B/C, …) must repeat to trigger the stop. */
  cycleRepeats: 2,
  /** Longest block considered an alternating cycle. */
  maxCyclePeriod: 3,
  /** Recent questions consulted when counting a repeated question. */
  askWindowSize: 6,
  /** Tool that carries a human question; counted with `askRepeatLimit`, not `toolRepeatLimit`. */
  askToolName: 'ask_user_question',
  /** Tool names never counted (bookkeeping tools legitimately repeat). */
  exclude: ['todo_write', 'dtodo', 'memory'],
  /** Tool names to count; empty means every non-excluded tool. */
  include: [],
  /** Characters of canonical arguments quoted in the warning / stop messages. */
  argumentsPreviewChars: 240,
  /** Recent calls kept for pattern detection. */
  historySize: 32,
  /** Stops per agent before the guard steps aside (keeps the guard itself from looping). */
  maxStopsPerAgent: 3,
  /** Wake a follow-up turn that asks for the closing analysis. */
  analysisFollowup: true,
  /** Re-queue user messages claimed by the step this guard rejects (never drop user input). */
  requeueClaimedMessages: true,
}

/**
 * Schema for the DSH Settings form (`.volatile()` is what makes a field
 * editable there). Every default mirrors `DEFAULTS`, so the form shows the
 * effective value and a write persists into the profile patch — the highest
 * layer of `resolveConfig`.
 */
export const Config = z.object({
  toolRepeatLimit: z
    .number()
    .default(DEFAULTS.toolRepeatLimit)
    .description('同一工具调用连续重复多少次时强制停止（≥2）')
    .volatile(),
  askRepeatLimit: z
    .number()
    .default(DEFAULTS.askRepeatLimit)
    .description('同一个人工提问出现多少次时强制停止（≥2）')
    .volatile(),
  cycleRepeats: z
    .number()
    .default(DEFAULTS.cycleRepeats)
    .description('同样的调用交替重复几轮（A/B/A/B）时强制停止（≥2）')
    .volatile(),
  maxCyclePeriod: z
    .number()
    .default(DEFAULTS.maxCyclePeriod)
    .description('交替检测的最长块长度（≥1；3 可识别 A/B/C 循环）')
    .volatile(),
  maxStopsPerAgent: z
    .number()
    .default(DEFAULTS.maxStopsPerAgent)
    .description('每个 agent 最多停止几次（≥1），防止插件自己变成循环')
    .volatile(),
  argumentsPreviewChars: z
    .number()
    .default(DEFAULTS.argumentsPreviewChars)
    .description('提醒/停止消息里引用参数的长度上限（≥0）')
    .volatile(),
  exclude: z
    .array(z.string())
    .default(DEFAULTS.exclude)
    .description('不参与计数的工具名（记录类工具常重复）')
    .volatile(),
  include: z
    .array(z.string())
    .default(DEFAULTS.include)
    .description('只统计这些工具名；留空 = 统计所有未排除的工具')
    .volatile(),
  analysisFollowup: z
    .boolean()
    .default(DEFAULTS.analysisFollowup)
    .description('停止后自动开启一轮，判断重复影响并继续或收尾')
    .volatile(),
  requeueClaimedMessages: z
    .boolean()
    .default(DEFAULTS.requeueClaimedMessages)
    .description('停止时把本轮已领取的用户消息放回队列，不丢输入')
    .volatile(),
})

/**
 * Layer members are only trusted when they are plain values. A row whose plugin
 * declares a `Config` hands `apply` a config reference per field — unwrap it
 * with `.get()`, which also keeps `.volatile()` fields live in place — and any
 * field that is neither a ref nor a plain value is treated as "not provided", so
 * the layer below it — or `DEFAULTS` — applies.
 */
function layerEntries(source) {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return {}
  const picked = {}
  for (const [key, raw] of Object.entries(source)) {
    let value = raw
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
      try {
        value = value.get()
      } catch {
        continue
      }
    }
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
      picked[key] = value
    } else if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      picked[key] = value
    }
  }
  return picked
}

/**
 * Resolve config in three layers — {@link DEFAULTS}, then `config.json` beside
 * this module, then the profile's `cordis.patch.yml` config — rejecting
 * unusable values loudly.
 */
export function resolveConfig(config, fileConfig) {
  const merged = { ...DEFAULTS, ...layerEntries(fileConfig), ...layerEntries(config) }
  for (const key of ['toolRepeatLimit', 'askRepeatLimit', 'cycleRepeats']) {
    const value = merged[key]
    if (!Number.isInteger(value) || value < 2) {
      throw new Error(`${name}: ${key} must be an integer >= 2 (received ${JSON.stringify(value)})`)
    }
  }
  for (const [key, min] of [['maxCyclePeriod', 1], ['askWindowSize', 2], ['historySize', 4]]) {
    const value = merged[key]
    if (!Number.isInteger(value) || value < min) {
      throw new Error(`${name}: ${key} must be an integer >= ${String(min)} (received ${JSON.stringify(value)})`)
    }
  }
  if (!Number.isInteger(merged.maxStopsPerAgent) || merged.maxStopsPerAgent < 1) {
    throw new Error(`${name}: maxStopsPerAgent must be an integer >= 1 (received ${JSON.stringify(merged.maxStopsPerAgent)})`)
  }
  const preview = merged.argumentsPreviewChars
  if (!Number.isInteger(preview) || preview < 0) {
    throw new Error(`${name}: argumentsPreviewChars must be a non-negative integer (received ${JSON.stringify(preview)})`)
  }
  for (const key of ['exclude', 'include']) {
    if (!Array.isArray(merged[key])) merged[key] = []
  }
  return merged
}

/** Deterministic JSON with sorted object keys, so key order never fakes a difference. */
function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return { $number: String(value) }
    if (typeof value === 'bigint') return { $bigint: String(value) }
    if (value === undefined) return { $undefined: true }
    return value
  }
  if (Array.isArray(value)) return value.map(canonicalize)
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key])
  return out
}

/** Recursive freeze matching the harness' immutable-message contract. */
function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  Object.freeze(value)
  for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  return value
}

/** One frozen, JSON-safe user-role message carrying this guard's notice. */
function noticeMessage(text, summary) {
  const bounded = summary.length <= 120 ? summary : `${summary.slice(0, 119)}…`
  return deepFreeze({
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    source: { kind: SOURCE_KIND, form: 'notice', summary: bounded },
    content: [{ type: 'text', text }],
  })
}

const isNotice = message => message?.source?.kind === SOURCE_KIND

/** Full-width punctuation a re-asked question may swap for its ASCII twin. */
const FULLWIDTH = new Map([
  ['，', ','], ['。', '.'], ['、', ','], ['；', ';'], ['：', ':'], ['？', '?'], ['！', '!'],
  ['（', '('], ['）', ')'], ['「', '"'], ['」', '"'], ['『', '"'], ['』', '"'], ['【', '['], ['】', ']'],
  ['～', '~'], ['　', ' '],
])

/** `{kind, key, name}` for a call this guard counts, or `undefined` when it is transparent. */
function classify(exec, config) {
  const toolName = typeof exec.name === 'string' ? exec.name : ''
  if (toolName === '') return undefined
  if (toolName === config.askToolName) return { kind: 'ask', key: askKey(exec.arguments), name: toolName }
  if (config.exclude.includes(toolName)) return undefined
  if (config.include.length > 0 && !config.include.includes(toolName)) return undefined
  return { kind: 'tool', key: toolKey(exec, toolName), name: toolName }
}

function toolKey(exec, toolName) {
  let canonical
  try {
    canonical = JSON.stringify(canonicalize(exec.arguments ?? null))
  } catch {
    canonical = String(exec.arguments)
  }
  return JSON.stringify([toolName, canonical])
}

/** Separator between normalized questions; a rare character, on purpose. */
const BARRIER = String.fromCharCode(10) + '---' + String.fromCharCode(10)

/**
 * Identity of a question: case, spacing and punctuation are cosmetic there, so
 * they are stripped; wording is not, so it is kept.
 */
function normalizeText(value) {
  if (typeof value !== 'string') return ''
  let lowered = ''
  for (const character of value.toLowerCase()) lowered += FULLWIDTH.get(character) ?? character
  return lowered.replace(/[^\p{L}\p{N}]+/gu, '')
}

/** The questions themselves, normalized: ids and cosmetic whitespace never make a repeat unique. */
function askKey(args) {
  const questions = Array.isArray(args?.questions) ? args.questions : []
  return questions.map(question => normalizeText(question?.question)).join(BARRIER)
}

function preview(text, max) {
  if (typeof text !== 'string' || max <= 0) return ''
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function previewArguments(args, max) {
  try {
    return preview(JSON.stringify(canonicalize(args ?? null)), max)
  } catch {
    return ''
  }
}

const sameCall = (left, right) => left.kind === right.kind && left.key === right.key

/** How many times this question already appears inside the trailing ask window. */
function occurrencesInWindow(history, entry, windowSize) {
  let count = 0
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (history.length - index > windowSize) break
    if (sameCall(history[index], entry)) count += 1
  }
  return count
}

/**
 * Detect a repeating tail of `history`: either one call repeated, or a block of
 * `period` calls repeated as a cycle. Returns the match, or undefined.
 */
function repeatedTail(history, kind, straightLimit, cycleLimit, maxPeriod) {
  if (history.length === 0) return undefined
  for (let period = 1; period <= maxPeriod; period += 1) {
    const min = period === 1 ? straightLimit : cycleLimit
    const maxRepeats = Math.floor(history.length / period)
    for (let repeats = maxRepeats; repeats >= min; repeats -= 1) {
      const start = history.length - period * repeats
      const tail = history.slice(start)
      if (!tail.every(item => item.kind === kind)) continue
      let periodic = true
      for (let index = start + period; index < history.length; index += 1) {
        if (history[index].key !== history[index - period].key) {
          periodic = false
          break
        }
      }
      if (!periodic) continue
      // A straight run is periodic for every period, so a "cycle" must actually
      // alternate between at least two different calls; otherwise period 1 owns it.
      if (period > 1) {
        const block = new Set(tail.slice(0, period).map(item => item.key))
        if (block.size < 2) continue
      }
      const labels = []
      for (const item of tail.slice(0, period)) if (!labels.includes(item.name)) labels.push(item.name)
      return { kind, period, repeats, limit: min, labels }
    }
  }
  return undefined
}

/**
 * Would `history` (the current call already appended) count as repetition?
 * `adjust` shrinks every threshold by that much, which is how the near-miss
 * warning is computed.
 */
function detect(history, kind, config, adjust = 0) {
  const last = history[history.length - 1]
  if (last === undefined || last.kind !== kind) return undefined
  if (kind === 'ask') {
    const limit = Math.max(2, config.askRepeatLimit + adjust)
    const count = occurrencesInWindow(history, last, config.askWindowSize)
    return count >= limit ? { kind, period: 0, repeats: count, limit, labels: [last.name] } : undefined
  }
  return repeatedTail(
    history,
    kind,
    Math.max(2, config.toolRepeatLimit + adjust),
    Math.max(2, config.cycleRepeats + adjust),
    config.maxCyclePeriod,
  )
}

/** Short, bounded description of what repeated, for the model-facing text. */
function describe(exec, detected, config) {
  const args = previewArguments(exec.arguments, config.argumentsPreviewChars)
  const suffix = args === '' ? '' : `（参数：${args}）`
  if (detected.kind === 'ask') {
    const questions = Array.isArray(exec.arguments?.questions) ? exec.arguments.questions : []
    const first = typeof questions[0]?.question === 'string' ? questions[0].question : ''
    return `同样的提问已出现 ${String(detected.repeats)} 次：「${preview(first, config.argumentsPreviewChars)}」`
  }
  if (detected.period === 1) {
    return `用相同参数连续调用 ${exec.name} ${String(detected.repeats)} 次${suffix}`
  }
  return `同样的调用交替重复了 ${String(detected.repeats)} 轮（${detected.labels.join(' → ')}，参数始终相同）`
}

/** The threshold this pattern is measured against, independent of a near-miss hint. */
function limitFor(detected, config) {
  if (detected.kind === 'ask') return config.askRepeatLimit
  return detected.period === 1 ? config.toolRepeatLimit : config.cycleRepeats
}

/** The notice that rides the attempt just before the threshold. */
function warningText(exec, detected, config) {
  const what = describe(exec, detected, config)
  const remaining = Math.max(1, limitFor(detected, config) - detected.repeats)
  if (detected.kind === 'ask') {
    const unit = `${String(remaining)} 次`
    return `[${name}] 提醒：${what}。再重复 ${unit}，本轮就会被强制停止。
请先确认这个问题是否已经有答案，或者换一种方式推进；不要重复向用户提问。`
  }
  const unit = detected.period === 1 ? `${String(remaining)} 次` : `${String(remaining)} 轮`
  return `[${name}] 提醒：${what}。再重复 ${unit}，该调用将被拒绝，本轮会被强制结束。
请先分析上一次的结果，换一种方法（改参数、换工具），或者停下来总结当前状态。`
}

/** The model-facing reason attached to the denied (stop) attempt. */
function stopText(exec, detected, config) {
  const what = describe(exec, detected, config)
  const limit = limitFor(detected, config)
  const reach = detected.kind === 'ask'
    ? `达到上限：${String(limit)} 次提问`
    : detected.period === 1
      ? `达到上限：连续 ${String(limit)} 次`
      : `达到上限：重复 ${String(limit)} 轮`
  return `[${name}] 已强制停止：${what}，${reach}。本次调用被拒绝，当前轮即将结束。
停止前提醒：重复调用通常意味着没有消化上一次的结果——不要再重试同样的调用，也不要换个顺序把同样的调用再走一遍。
本轮结束后会自动开启新一轮：先判断这次重复有没有影响任务结果——没影响就换个方法继续做完，最后说明原因；有影响就直接输出原因与影响面。`
}

/**
 * The instruction delivered as the waking message of the analysis turn: judge
 * first, then either resume the task (no harm done) or stop and report (harm
 * done). The reason always lands in whatever output that turn produces.
 */
function analysisText(exec, detected, config, stoppedAt) {
  const what = describe(exec, detected, config)
  return `[${name}] 上一轮被强制停止：${what}。
本轮的第一步是判断：这次重复有没有影响任务结果？判断依据是任务实际交付物（文件是否写出、命令是否生效、结论是否有依据），不是重复本身的次数。

- 没有影响（重复的是已完成或可跳过的步骤，结果仍然可用）：换一种方法继续把原任务做完——改参数、换工具、先分析再动手，不要重复同样的调用。做完后在最终输出里写一句"重复原因 + 无影响 + 已继续"，把原因放在最后。
- 有影响（因此漏做、做错、结果不可用，或无法判断影响面）：不要再动手，立即输出：重复原因、受影响的交付物、当前状态与建议下一步（停在 ${stoppedAt}）。

任务确实已经完成时，直接给最终输出即可，同样在最后说明重复原因。`
}

export function apply(ctx, config) {
  // `config.json` beside this module wins over DEFAULTS; the profile config wins
  // over both. Both layers are re-read on every counted call — the profile one
  // through its field refs, so a `.volatile()` edit applies at once — and a bad
  // `config.json` edit keeps the last known-good values.
  let cfg = resolveConfig(config, readConfigFile().value)

  function currentConfig() {
    try {
      cfg = resolveConfig(config, readConfigFile().value)
    } catch (error) {
      log('warn', `config.json ignored, keeping the previous values: ${error instanceof Error ? error.message : String(error)}`)
    }
    return cfg
  }
  /** Per-agent detection state; entries die with the agent. */
  const states = new Map()
  /** Live agents by session, for the session-event lookup. */
  const agentBySession = new Map()
  const disposed = new WeakSet()

  const log = (level, message) => {
    const logger = ctx.logger
    if (logger !== undefined && typeof logger[level] === 'function') logger[level](`[${name}] ${message}`)
  }

  function stateFor(agent) {
    let state = states.get(agent)
    if (state === undefined) {
      state = { history: [], turn: undefined, armed: undefined, pendingAnalysis: undefined, stops: 0, analysisScheduled: false }
      states.set(agent, state)
    }
    return state
  }

  function reset(state) {
    state.history = []
  }

  ctx.on('agent/created', ({ agent }) => {
    if (agent === undefined) return
    stateFor(agent)
    if (agent.session !== undefined) agentBySession.set(agent.session, agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent === undefined) return
    disposed.add(agent)
    states.delete(agent)
    if (agent.session !== undefined && agentBySession.get(agent.session) === agent) agentBySession.delete(agent.session)
  })

  // Decide before the call runs, so the triggering call is never executed.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent
    if (agent === undefined) return next()
    currentConfig()
    const info = classify(exec, cfg)
    if (info === undefined) return next()
    const state = stateFor(agent)
    const detected = detect([...state.history, info], info.kind, cfg)
    if (detected === undefined) return next()
    state.armed = { exec, detected, turn: state.turn }
    const shape = detected.period > 1 ? `cycle(${String(detected.period)})` : 'run'
    log('warn', `${info.kind} ${shape} on "${exec.name}" reached the limit (${String(detected.repeats)}/${String(detected.limit)}); denying the call and ending the turn`)
    return { kind: 'deny', reason: stopText(exec, detected, cfg) }
  }, { prepend: true })

  // Record every attempt (denied ones flow through here too) and attach the pre-stop warning.
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const agent = exec.agent
    if (agent === undefined) return next()
    currentConfig()
    const info = classify(exec, cfg)
    if (info === undefined) return next()
    const state = stateFor(agent)
    const downstream = await next()
    state.history.push(info)
    if (state.history.length > cfg.historySize) state.history.splice(0, state.history.length - cfg.historySize)
    if (detect(state.history, info.kind, cfg) !== undefined) return downstream
    const near = detect(state.history, info.kind, cfg, -1)
    if (near === undefined) return downstream
    return {
      ...downstream,
      additionalContexts: [
        noticeMessage(warningText(exec, near, cfg), `${exec.name} × ${String(near.repeats)} · 继续将强制停止`),
        ...(downstream.additionalContexts ?? []),
      ],
    }
  })

  // Close an armed turn at its next step boundary.
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    const state = states.get(agent)
    if (state === undefined) return next()
    currentConfig()
    if (messages.some(message => message.source?.kind === 'user')) {
      // A human interjection changes the context: this is not a loop.
      reset(state)
      state.armed = undefined
      return next()
    }
    const armed = state.armed
    if (armed === undefined) return next()
    state.armed = undefined
    state.pendingAnalysis = armed
    reset(state)
    if (cfg.requeueClaimedMessages) {
      const keep = messages.filter(message => !isNotice(message))
      if (keep.length > 0) {
        try {
          agent.inbox.splice('next-turn', 0, 0, keep)
        } catch (error) {
          log('warn', `could not requeue ${String(keep.length)} claimed message(s): ${String(error)}`)
        }
      }
    }
    return { kind: 'reject' }
  }, { prepend: true })

  ctx.on('session/event', (session, event) => {
    const agent = agentBySession.get(session)
    if (agent === undefined) return
    const state = states.get(agent)
    if (state === undefined) return
    if (event.type === 'turn/start') {
      state.turn = event.data.turn
      return
    }
    if (event.type !== 'turn/end') return
    const turn = event.data.turn
    const armed = state.pendingAnalysis ?? state.armed
    state.turn = undefined
    state.armed = undefined
    state.pendingAnalysis = undefined
    reset(state)
    if (armed === undefined) return
    scheduleAnalysis(agent, state, armed, turn)
  })

  function scheduleAnalysis(agent, state, armed, turn) {
    state.stops += 1
    if (!cfg.analysisFollowup) return
    if (state.stops > cfg.maxStopsPerAgent) {
      log('warn', `stop #${String(state.stops)} exceeds maxStopsPerAgent; no analysis turn`)
      return
    }
    if (state.analysisScheduled) {
      log('warn', 'an analysis turn is already pending; not stacking another')
      return
    }
    state.analysisScheduled = true
    const text = analysisText(armed.exec, armed.detected, cfg, `turn ${String(turn)}`)
    void agent.whenIdle().then(() => {
      state.analysisScheduled = false
      if (disposed.has(agent) || agent.status === 'running') return
      agent.followup(noticeMessage(text, `判断重复影响并继续/收尾（${armed.exec.name} × ${String(armed.detected.repeats)}）`))
    }).catch(error => {
      state.analysisScheduled = false
      log('warn', `analysis follow-up failed: ${String(error)}`)
    })
  }
}
