// dsh-suggest-replies — Host half.
//
// After a Turn settles, the browser posts the closing answer plus the human's
// previous message, and the Host asks the session's own model for 1–3 concrete
// next messages as a strict JSON array. This route is the only suggestion
// source: there is no local heuristic fallback.
//
// Design constraints, learned from the other profile plugins here:
//   * a plugin installed into a profile cannot resolve @deepseek-ai/* bare
//     imports, so this file is plain ESM with zero runtime dependencies;
//   * the route lives outside /api and is fenced by the shared Host/Origin +
//     browser-session check (`ctx.connection.requestRejection`);
//   * the model route is the configured pair, else the Host default selection;
//   * one in-flight call per Session and a small answer-keyed cache keep the
//     cost bounded when a Session is re-rendered or replayed;
//   * every failure degrades to "no suggestions" — the browser shows no row at
//     all rather than a guessed one.

import { appendFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-suggest-replies'

export { Config } from './config.js'

/** Services required at mount time; `llm` is optional so the plugin loads without a model route. */
export const inject = ['webServer', 'connection']

const DEFAULT_ROUTE = '/plugin/suggest-replies/suggest'
const DEBUG_ROUTE = '/plugin/suggest-replies/debug'
const DEBUG_LOG_MAX_BYTES = 256 * 1024
const MAX_BODY_BYTES = 256 * 1024
const MAX_SUGGESTIONS = 3
const MAX_LABEL_CHARS = 40
const MAX_PROMPT_CHARS = 240

const DEFAULTS = {
  enabled: true,
  provider: undefined,
  model: undefined,
  maxOutputTokens: 900,
  timeoutMs: 75_000,
  minAnswerChars: 24,
  maxAnswerChars: 6_000,
  temperature: 0.3,
  cacheSize: 100,
  debug: true,
  debugLog: undefined,
}

/** Prompt language mirrors the conversation; `auto` follows the answer's script. */
const SYSTEM_PROMPT = [
  'You write suggested replies for the human user of an AI coding assistant.',
  "Given the assistant's last answer and the human's previous message, propose 1-3 short replies the human is most likely to send next.",
  'Rules:',
  '- Reply with a JSON array only. No prose, no Markdown fences.',
  '- Each item is an object: {"label": string, "prompt": string}.',
  '- label: at most 16 CJK characters or 28 latin characters, shown on a button, no trailing period.',
  '- prompt: the exact message to submit, first person, at most 100 characters, no quotes around it.',
  '- Mirror the language of the conversation.',
  "- When the answer asked a question, answer it; when it offered concrete next steps, accept one; otherwise ask for the most plausible continuation (more detail, an example, tests, a fix).",
  '- Never invent file names, numbers, versions, or facts absent from the context.',
  "- Avoid a bare 'continue' unless nothing better applies.",
  '- No duplicates, no commentary about being an AI.',
  '- Keep the whole array short: it must fit in one brief reply, well under 120 words.',
].join('\n')

// ── errors ──────────────────────────────────────────────────────────────────

class SuggestError extends Error {
  constructor(code, status, message) {
    super(message)
    this.name = 'SuggestError'
    this.code = code
    this.status = status
  }
}

// ── pure helpers (exported for tests) ───────────────────────────────────────

/** @returns a positive finite integer, or the fallback. */
function positiveInt(value, fallback) {
  const number = typeof value === 'string' ? Number(value) : value
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

/** @returns the configured temperature clamped to a sane range. */
function clampTemperature(value) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : DEFAULTS.temperature
  return Math.min(1.5, Math.max(0, number))
}

/**
 * Normalize untrusted plugin config.
 * @param {object} [config] raw loader config.
 * @returns resolved policy.
 */
export function resolveOptions(config = {}) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const provider = typeof raw.provider === 'string' && raw.provider !== '' ? raw.provider : undefined
  const model = typeof raw.model === 'string' && raw.model !== '' ? raw.model : undefined
  return {
    route: typeof raw.route === 'string' && raw.route.startsWith('/') ? raw.route : DEFAULT_ROUTE,
    // `semantic: false` was the pre-0.3 spelling of the same kill switch.
    enabled: raw.enabled !== false && raw.semantic !== false,
    provider: provider !== undefined && model !== undefined ? provider : undefined,
    model: provider !== undefined && model !== undefined ? model : undefined,
    maxOutputTokens: positiveInt(raw.maxOutputTokens, DEFAULTS.maxOutputTokens),
    timeoutMs: positiveInt(raw.timeoutMs, DEFAULTS.timeoutMs),
    minAnswerChars: positiveInt(raw.minAnswerChars, DEFAULTS.minAnswerChars),
    maxAnswerChars: positiveInt(raw.maxAnswerChars, DEFAULTS.maxAnswerChars),
    temperature: clampTemperature(raw.temperature),
    cacheSize: positiveInt(raw.cacheSize, DEFAULTS.cacheSize),
    debug: raw.debug !== false,
    debugLog: typeof raw.debugLog === 'string' && raw.debugLog !== '' ? raw.debugLog : undefined,
  }
}

/**
 * Bound one answer for the prompt: the opening frames the topic, the tail holds
 * the question or the offered next step, so both are kept around an ellipsis.
 * @param {string} text raw answer text.
 * @param {number} limit maximum characters.
 * @returns the bounded text.
 */
export function boundAnswer(text, limit) {
  const clean = String(text ?? '').replace(/\u0000/g, '').trim()
  if (clean.length <= limit) return clean
  const half = Math.floor((limit - 8) / 2)
  return `${clean.slice(0, half)}\n…\n${clean.slice(clean.length - half)}`
}

/** @returns `zh` for CJK-heavy text, otherwise `en`. */
export function detectLanguage(text, requested) {
  if (requested === 'zh' || requested === 'en') return requested
  const sample = String(text ?? '').slice(-2000)
  const cjk = (sample.match(/[\u3400-\u9fff]/g) ?? []).length
  return cjk >= 8 ? 'zh' : 'en'
}

/**
 * Frame the one user message carrying the context.
 * @returns prompt text.
 */
export function framePrompt({ answer, question, language, limit }) {
  const payload = {
    language,
    human_previous_message: question === undefined || question === null ? '' : boundAnswer(question, 1200),
    assistant_last_answer: boundAnswer(answer, limit),
  }
  return `Context (JSON):\n${JSON.stringify(payload)}\n\nReturn the JSON array of suggested replies.`
}

/** Strip a fenced block, if the model wrapped its array in one. */
function unfence(text) {
  const match = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  return match === null ? text : match[1]
}

/** @returns the outermost JSON array text, or `null`. */
function arraySlice(text) {
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  return start >= 0 && end > start ? text.slice(start, end + 1) : null
}

/**
 * Complete `{…}` objects from possibly truncated model output, honouring
 * strings and escapes. A reply cut off by the output cap still yields the
 * suggestions that arrived whole.
 * @param {string} text raw model text.
 * @returns parsed objects in order, skipping malformed ones.
 */
export function salvageObjects(text) {
  const out = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') {
      if (depth === 0) start = index
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0 && start >= 0) {
        try {
          out.push(JSON.parse(text.slice(start, index + 1)))
        } catch {
          /* a broken object never blocks its neighbours */
        }
        start = -1
      }
      if (depth < 0) depth = 0
    }
  }
  return out
}

function flat(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function sanitizeItem(item, index) {
  if (typeof item === 'string') {
    const prompt = flat(item)
    if (prompt === '') return null
    return { id: `m${index}`, label: prompt.slice(0, MAX_LABEL_CHARS), prompt: prompt.slice(0, MAX_PROMPT_CHARS) }
  }
  if (item === null || typeof item !== 'object') return null
  const prompt = flat(item.prompt ?? item.message ?? item.text ?? '')
  if (prompt === '') return null
  const rawLabel = flat(item.label ?? item.title ?? '')
  const label = (rawLabel === '' ? prompt : rawLabel).slice(0, MAX_LABEL_CHARS)
  return { id: `m${index}`, label, prompt: prompt.slice(0, MAX_PROMPT_CHARS) }
}

/**
 * Parse the model's reply into at most three usable suggestions.
 * @param {string} text raw model text.
 * @returns `{ id, label, prompt }[]`.
 */
export function parseSuggestions(text) {
  const source = unfence(String(text ?? ''))
  // A reply cut off before its closing bracket still has a start marker.
  const slice = arraySlice(source) ?? (source.includes('[') ? source.slice(source.indexOf('[')) : null)
  if (slice === null) return []
  let parsed
  try {
    parsed = JSON.parse(slice)
  } catch {
    // Truncated by the output cap: keep every object that arrived whole.
    parsed = salvageObjects(slice)
  }
  if (!Array.isArray(parsed)) return []
  const out = []
  const seen = new Set()
  for (const [index, item] of parsed.entries()) {
    const suggestion = sanitizeItem(item, index)
    if (suggestion === null) continue
    const key = suggestion.prompt.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(suggestion)
    if (out.length >= MAX_SUGGESTIONS) break
  }
  return out
}

/**
 * Validate one request body.
 * @param {unknown} body parsed JSON body.
 * @param {object} options resolved policy.
 * @returns normalized request.
 */
export function normalizeRequest(body, options) {
  if (body === null || typeof body !== 'object') throw new SuggestError('bad-request', 400, 'body must be JSON')
  const answer = typeof body.answer === 'string' ? body.answer.trim() : ''
  if (answer === '') throw new SuggestError('bad-request', 400, 'answer is required')
  if (answer.length < options.minAnswerChars) {
    return { skip: true, key: '', sessionId: '', seq: -1, route: undefined, answer: '', question: '', language: 'en' }
  }
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  if (sessionId === '') throw new SuggestError('bad-request', 400, 'sessionId is required')
  const seq = typeof body.seq === 'number' && Number.isFinite(body.seq) ? body.seq : -1
  const question = typeof body.question === 'string' ? body.question.trim() : ''
  const language = detectLanguage(answer, body.lang)
  // The route that produced the answer wins: the Host default may be a model this
  // token cannot call, and the answer's own model is the contextually right one.
  const provider = typeof body.provider === 'string' && body.provider !== '' ? body.provider : undefined
  const model = typeof body.model === 'string' && body.model !== '' ? body.model : undefined
  const route = provider !== undefined && model !== undefined ? { provider, model } : undefined
  return {
    skip: false,
    key: `${sessionId}#${seq}#${language}#${route === undefined ? '-' : route.provider + '/' + route.model}`,
    sessionId,
    seq,
    route,
    answer: boundAnswer(answer, options.maxAnswerChars),
    question: boundAnswer(question, 1200),
    language,
  }
}

// ── deadline ────────────────────────────────────────────────────────────────

/**
 * A local deadline because this plugin cannot import the host's timeout helper.
 * @param {AbortSignal} parent caller cancellation.
 * @param {number} ms budget.
 * @returns `{ signal, dispose }`.
 */
function deadline(parent, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('suggest-replies: deadline exceeded')), ms)
  if (typeof timer.unref === 'function') timer.unref()
  const onAbort = () => controller.abort(parent.reason)
  if (parent !== undefined && parent !== null) {
    if (parent.aborted === true) onAbort()
    else parent.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer)
      if (parent !== undefined && parent !== null) parent.removeEventListener('abort', onAbort)
    },
  }
}

// ── model call ──────────────────────────────────────────────────────────────

/** @returns the explicit configured route, else the Host default selection. */
function resolveRoute(scoped, options) {
  if (options.provider !== undefined && options.model !== undefined) {
    return { provider: options.provider, model: options.model }
  }
  const defaultModel = typeof scoped.get === 'function' ? scoped.get('agentDefaultModel') : undefined
  let selection
  try {
    selection = typeof defaultModel?.currentSelection === 'function' ? defaultModel.currentSelection() : undefined
  } catch {
    selection = undefined
  }
  if (selection !== undefined && typeof selection.provider === 'string' && typeof selection.model === 'string') {
    return { provider: selection.provider, model: selection.model }
  }
  throw new SuggestError('no-model', 503, 'no model route is available for suggestions')
}

/**
 * Ask the model for next-message candidates.
 * @param {object} scoped context exposing optional `llm`.
 * @param {object} options resolved policy.
 * @param {object} request normalized request.
 * @returns at most three suggestions.
 */
export async function generateSuggestions(scoped, options, request, log = async () => {}) {
  const llm = typeof scoped.get === 'function' ? scoped.get('llm') : undefined
  if (llm === undefined || llm === null || typeof llm.prepareCall !== 'function') {
    throw new SuggestError('no-llm', 503, 'the llm service is unavailable')
  }
  const route = request.route ?? resolveRoute(scoped, options)
  await log('route', { ...route, source: request.route === undefined ? 'host-default' : 'answer' })
  const startedAt = Date.now()
  const { signal, dispose } = deadline(undefined, options.timeoutMs)
  try {
    const call = await llm.prepareCall(
      { ...route, maxTokens: options.maxOutputTokens, temperature: options.temperature },
      signal,
      (controls, model) => {
        // Spend the route's least supported reasoning effort: this is a small,
        // latency-sensitive classification, not a coding task.
        const effort = model?.reasoning?.efforts?.[0]?.id
        return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
      },
    )
    if (signal.aborted) throw new SuggestError('timeout', 504, 'suggestion request timed out')
    const messages = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: framePrompt({
              answer: request.answer,
              question: request.question,
              language: request.language,
              limit: options.maxAnswerChars,
            }),
          },
        ],
      },
    ]
    const optionsForCall = {
      ...call.config,
      messages,
      system: SYSTEM_PROMPT,
      purpose: 'suggest-replies',
      signal,
      ...(request.sessionId === '' ? {} : { sessionId: request.sessionId }),
    }
    let text = ''
    const blocks = []
    let finish
    for await (const chunk of call.stream(optionsForCall)) {
      if (chunk === null || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'block-end') {
        // Some adapters report the final text block without usable deltas.
        if (chunk.block?.type === 'text' && typeof chunk.block.text === 'string') blocks.push(chunk.block.text)
      } else if (chunk.type === 'finish') finish = chunk.reason
    }
    if (text === '' && blocks.length > 0) text = blocks.join('\n')
    await log('model-output', {
      finish: finish === undefined ? null : finish.kind,
      chars: text.length,
      ms: Date.now() - startedAt,
      preview: text.slice(0, 400),
    })
    if (finish !== undefined && finish !== null) {
      if (finish.kind === 'error' || finish.kind === 'aborted') {
        throw new SuggestError('model-error', 502, finish.failure?.message ?? 'the model call failed')
      }
    }
    const parsed = parseSuggestions(text)
    if (parsed.length === 0 && text.trim() !== '') {
      await log('parse-failed', { chars: text.length, preview: text.slice(0, 400) })
    }
    return parsed
  } finally {
    dispose()
  }
}

// ── debug log ───────────────────────────────────────────────────────────────

/**
 * One NDJSON debug sink under DSH_HOME. The feature is intentionally quiet in
 * the UI, so this file is the only way to see why a row did not appear.
 * @param {object} options resolved policy.
 * @returns async `(event, data) => void`.
 */
function createLog(options) {
  if (options.debug !== true) return async () => {}
  const path = options.debugLog ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'suggest-replies.log')
  let writing = Promise.resolve()
  return (event, data) => {
    writing = writing.then(async () => {
      try {
        const info = await stat(path).catch(() => undefined)
        if (info !== undefined && info.size > DEBUG_LOG_MAX_BYTES) await writeFile(path, '')
        await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), event, data })}\n`)
      } catch {
        /* diagnosis must never break a request */
      }
    })
    return writing
  }
}

// ── HTTP surface ────────────────────────────────────────────────────────────

async function readJsonBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new SuggestError('payload-too-large', 413, 'request body is too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new SuggestError('bad-request', 400, 'request body must be JSON')
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** Answer-keyed LRU-ish cache; Map insertion order is the eviction order. */
function createCache(limit) {
  const entries = new Map()
  const inflight = new Map()
  return {
    get(key) {
      return entries.get(key)
    },
    has(key) {
      return entries.has(key)
    },
    set(key, value) {
      entries.set(key, value)
      while (entries.size > limit) {
        const oldest = entries.keys().next().value
        entries.delete(oldest)
      }
    },
    inflight,
  }
}

function makeHandler(scoped, options, cache, log = async () => {}) {
  return async function handleSuggest(req, res) {
    try {
      const connection = scoped.connection
      const rejection = connection === undefined ? undefined : connection.requestRejection(req)
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('unauthorized')
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      const request = normalizeRequest(await readJsonBody(req), options)
      await log('request', {
        sessionId: request.sessionId,
        seq: request.seq,
        answerChars: request.answer.length,
        language: request.language,
        skip: request.skip === true,
      })
      if (request.skip === true) {
        sendJson(res, 200, { ok: true, suggestions: [] })
        return
      }
      if (options.enabled !== true) {
        sendJson(res, 200, { ok: true, suggestions: [], disabled: true })
        return
      }
      const cached = cache.get(request.key)
      if (cached !== undefined) {
        sendJson(res, 200, { ok: true, suggestions: cached, cached: true })
        return
      }
      let pending = cache.inflight.get(request.key)
      if (pending === undefined) {
        pending = generateSuggestions(scoped, options, request, log)
        cache.inflight.set(request.key, pending)
        const clear = () => cache.inflight.delete(request.key)
        pending.then(clear, clear)
      }
      const suggestions = await pending
      cache.set(request.key, suggestions)
      await log('result', { sessionId: request.sessionId, seq: request.seq, count: suggestions.length })
      sendJson(res, 200, { ok: true, suggestions })
    } catch (error) {
      await log('error', { message: String(error?.message ?? error), code: error?.code ?? null })
      if (error instanceof SuggestError) {
        sendJson(res, error.status, { ok: false, code: error.code, message: error.message })
        return
      }
      const logger = scoped.logger
      if (logger !== undefined && typeof logger.warn === 'function') logger.warn(`[dsh-suggest-replies] ${String(error)}`)
      else console.error('[dsh-suggest-replies]', error)
      sendJson(res, 500, { ok: false, code: 'internal', message: 'failed to suggest replies' })
    }
  }
}

/**
 * Host-side debug sink for the browser half: the row is silent by design, so
 * the browser reports what it saw here when a row did not appear.
 * @param {object} scoped context.
 * @param {Function} log debug sink.
 * @returns route handler.
 */
function makeDebugHandler(scoped, log) {
  return async function handleDebug(req, res) {
    try {
      const rejection = scoped.connection === undefined ? undefined : scoped.connection.requestRejection(req)
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('unauthorized')
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' })
        res.end('method not allowed')
        return
      }
      const body = await readJsonBody(req)
      await log('client', body === null || typeof body !== 'object' ? { body } : body)
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('bad request')
    }
  }
}

/**
 * Mount the Host half.
 * @param {object} ctx Cordis context.
 * @param {object} [config] loader config.
 */
export function apply(ctx, config = {}) {
  const options = resolveOptions(config)
  const cache = createCache(options.cacheSize)
  const log = createLog(options)
  ctx.inject(['webServer', 'connection'], (scoped) => {
    const handler = makeHandler(scoped, options, cache, log)
    const debugHandler = makeDebugHandler(scoped, log)
    scoped.effect(
      () => scoped.webServer.register({ kind: 'exact', path: options.route, handler }),
      `dsh-suggest-replies: ${options.route}`,
    )
    if (options.debug === true) {
      scoped.effect(
        () => scoped.webServer.register({ kind: 'exact', path: DEBUG_ROUTE, handler: debugHandler }),
        `dsh-suggest-replies: ${DEBUG_ROUTE}`,
      )
    }
  })
}

export const __test = {
  SuggestError,
  boundAnswer,
  createCache,
  detectLanguage,
  framePrompt,
  generateSuggestions,
  makeHandler,
  normalizeRequest,
  parseSuggestions,
  resolveOptions,
  salvageObjects,
  resolveRoute,
}
