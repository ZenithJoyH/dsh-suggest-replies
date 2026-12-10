// Host-half tests for dsh-suggest-replies: config, prompt framing, output
// parsing, route selection, the model call, and the HTTP surface.
import assert from 'node:assert'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  __test,
  Config,
  apply,
  resolveOptions,
} from '../lib/index.js'

const {
  SuggestError,
  boundAnswer,
  createCache,
  detectLanguage,
  framePrompt,
  generateSuggestions,
  makeHandler,
  normalizeRequest,
  parseSuggestions,
} = __test

// ---- config ---------------------------------------------------------------
{
  const defaults = resolveOptions()
  assert.strictEqual(defaults.enabled, true)
  assert.strictEqual(defaults.maxOutputTokens, 900)
  assert.strictEqual(defaults.timeoutMs, 75000)
  assert.strictEqual(defaults.maxAnswerChars, 6000)
  assert.strictEqual(defaults.route, '/plugin/suggest-replies/suggest')
  assert.strictEqual(defaults.provider, undefined, 'a lone pair member is dropped')

  const configured = resolveOptions({ provider: 'p', model: 'm', maxOutputTokens: 12, temperature: 9, route: 'nope' })
  assert.strictEqual(configured.provider, 'p')
  assert.strictEqual(configured.maxOutputTokens, 12)
  assert.strictEqual(configured.temperature, 1.5, 'temperature clamps')
  assert.strictEqual(configured.route, '/plugin/suggest-replies/suggest', 'a relative route is refused')
  assert.strictEqual(resolveOptions({ enabled: false }).enabled, false)
  assert.strictEqual(resolveOptions({ semantic: false }).enabled, false, 'the pre-0.3 spelling still works')

  // The Loader schema is optional: it is absent when the host anchor is missing.
  assert.ok(Config === undefined || typeof Config === 'object')
}

// ---- prompt framing -------------------------------------------------------
{
  const long = 'a'.repeat(400) + 'TAIL'
  const bounded = boundAnswer(long, 100)
  assert.ok(bounded.length <= 108, bounded.length)
  assert.ok(bounded.startsWith('a'), 'head kept')
  assert.ok(bounded.endsWith('TAIL'), 'tail kept')
  assert.ok(bounded.includes('…'))

  const prompt = framePrompt({ answer: 'short answer', question: 'prior question', language: 'zh', limit: 500 })
  assert.ok(prompt.includes('"language":"zh"'))
  assert.ok(prompt.includes('"human_previous_message":"prior question"'))
  assert.ok(prompt.includes('"assistant_last_answer":"short answer"'))

  assert.strictEqual(detectLanguage('这是一段足够长的中文回答，包含很多汉字。', 'auto'), 'zh')
  assert.strictEqual(detectLanguage('This is an English answer.', 'auto'), 'en')
  assert.strictEqual(detectLanguage('中文', 'en'), 'en', 'an explicit request wins')
}

// ---- output parsing -------------------------------------------------------
{
  const plain = parseSuggestions('[{"label":"L1","prompt":"P1"},{"label":"L2","prompt":"P2"}]')
  assert.strictEqual(plain.length, 2)
  assert.strictEqual(plain[0].prompt, 'P1')

  const fenced = parseSuggestions('```json\n[{"label":"L","prompt":"P"}]\n```')
  assert.strictEqual(fenced.length, 1)

  const strings = parseSuggestions('["接着做", "先解释一下"]')
  assert.strictEqual(strings.length, 2)
  assert.strictEqual(strings[0].prompt, '接着做')
  assert.strictEqual(strings[0].label, '接着做')

  assert.strictEqual(parseSuggestions('no json here').length, 0)
  assert.strictEqual(parseSuggestions('[{"label":"x"}]').length, 0, 'a missing prompt is dropped')

  const dupes = parseSuggestions('[{"label":"a","prompt":"same"},{"label":"b","prompt":"SAME"}]')
  assert.strictEqual(dupes.length, 1, 'duplicate prompts collapse')

  // A reply cut off by the output cap keeps the objects that arrived whole.
  const truncated = parseSuggestions('[{"label":"A","prompt":"first"},{"label":"B","prompt":"half a sen')
  assert.strictEqual(truncated.length, 1, 'truncated arrays salvage complete objects')
  assert.strictEqual(truncated[0].prompt, 'first')

  const many = parseSuggestions(JSON.stringify(Array.from({ length: 6 }, (_, index) => ({ label: 'L' + index, prompt: 'P' + index }))))
  assert.strictEqual(many.length, 3, 'at most three')

  const longItem = parseSuggestions(JSON.stringify([{ label: 'x'.repeat(120), prompt: 'y'.repeat(600) }]))
  assert.strictEqual(longItem[0].label.length, 40)
  assert.strictEqual(longItem[0].prompt.length, 240)
}

// ---- request validation ---------------------------------------------------
{
  const options = resolveOptions()
  assert.throws(() => normalizeRequest(null, options), SuggestError)
  assert.throws(() => normalizeRequest({ answer: '   ' }, options), SuggestError)
  assert.throws(() => normalizeRequest({ answer: 'a'.repeat(50) }, options), SuggestError, 'sessionId required')

  const skipped = normalizeRequest({ answer: 'short', sessionId: 's' }, options)
  assert.strictEqual(skipped.skip, true, 'a short answer is not worth a call')

  const request = normalizeRequest(
    { answer: '这是一段足够长的中文回答，用来触发语义建议，并且超过最短长度限制，确保不会被跳过。', question: '上一句', sessionId: 'session-1', seq: 7, lang: 'auto' },
    options,
  )
  assert.strictEqual(request.skip, false)
  assert.strictEqual(request.language, 'zh')
  assert.strictEqual(request.key, 'session-1#7#zh#-')

  // The answer's own route is captured and keys the cache.
  const routed = normalizeRequest(
    { answer: '这是一段足够长的中文回答，需要语义建议，并且超过最短长度。', sessionId: 'session-1', seq: 8, provider: 'p', model: 'm' },
    options,
  )
  assert.strictEqual(routed.route.provider, 'p')
  assert.strictEqual(routed.route.model, 'm')
  assert.strictEqual(routed.key, 'session-1#8#zh#p/m')
}

// ---- route + model call ---------------------------------------------------
{
  const fake = (text, finishKind = 'stop') => {
    const seen = { prepare: null, options: null }
    return {
      seen,
      llm: {
        async prepareCall(config, signal, configure) {
          seen.prepare = { config, aborted: signal?.aborted }
          const controls = configure({ maxTokens: config.maxTokens }, { reasoning: { efforts: [{ id: 'low' }] } })
          return {
            config: { ...config, ...controls },
            async *stream(options) {
              seen.options = options
              yield { type: 'text-delta', text }
              yield { type: 'finish', reason: { kind: finishKind } }
            },
          }
        },
      },
    }
  }

  const context = (llm, selection) => ({
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return selection === undefined ? undefined : { currentSelection: () => selection }
      return undefined
    },
    logger: { warn() {} },
  })

  {
    const { llm, seen } = fake('[{"label":"L","prompt":"P"}]')
    const scoped = context(llm, { provider: 'default-p', model: 'default-m' })
    const items = await generateSuggestions(scoped, resolveOptions(), {
      answer: 'answer', question: 'q', language: 'en', sessionId: 's', seq: 1, route: { provider: 'answer-p', model: 'answer-m' },
    })
    assert.strictEqual(items.length, 1)
    assert.strictEqual(seen.prepare.config.provider, 'answer-p', "the answer's route wins over the host default")
    assert.strictEqual(seen.prepare.config.maxTokens, 900)
    assert.strictEqual(seen.options.reasoningEffort, 'low')
    assert.strictEqual(seen.options.system.includes('JSON array'), true)
    assert.strictEqual(seen.options.purpose, 'suggest-replies')
    assert.strictEqual(seen.options.sessionId, 's')
  }

  {
    const { llm, seen } = fake('[{"label":"L","prompt":"P"}]')
    const scoped = context(llm)
    await generateSuggestions(scoped, resolveOptions({ provider: 'p', model: 'm', temperature: 0.1 }), {
      answer: 'answer', question: '', language: 'en', sessionId: '', seq: 1,
    })
    assert.strictEqual(seen.prepare.config.provider, 'p', 'the configured pair is the fallback')
    assert.strictEqual(seen.options.sessionId, undefined)
  }

  {
    const scoped = context(undefined)
    await assert.rejects(
      generateSuggestions(scoped, resolveOptions(), { answer: 'a', question: '', language: 'en', sessionId: 's', seq: 1 }),
      (error) => error instanceof SuggestError && error.code === 'no-llm',
    )
  }
}

// ---- cache ----------------------------------------------------------------
{
  const cache = createCache(2)
  cache.set('a', 1)
  cache.set('b', 2)
  cache.set('c', 3)
  assert.strictEqual(cache.get('a'), undefined, 'oldest entry evicted')
  assert.strictEqual(cache.get('c'), 3)
  assert.strictEqual(cache.inflight instanceof Map, true)
}

// ---- HTTP surface ---------------------------------------------------------
function fakeReq(method, body) {
  const payload = Buffer.from(JSON.stringify(body))
  return {
    method,
    async *[Symbol.asyncIterator]() {
      yield payload
    },
  }
}

function fakeRes() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(body) {
      this.body = body ?? ''
    },
  }
}

function scopedWith({ llm, selection, reject } = {}) {
  return {
    connection: { requestRejection: () => reject },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return selection === undefined ? undefined : { currentSelection: () => selection }
      return undefined
    },
    logger: { warn() {} },
  }
}

const okLlm = {
  async prepareCall(config) {
    return {
      config,
      async *stream() {
        yield { type: 'text-delta', text: '[{"label":"L","prompt":"P"}]' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  },
}

{
  const options = resolveOptions()
  const handler = makeHandler(scopedWith({ llm: okLlm, selection: { provider: 'p', model: 'm' } }), options, createCache(10))
  const res = fakeRes()
  await handler(fakeReq('POST', { answer: '这是一段足够长的中文回答，用于语义建议，长度足够触发一次模型调用。', sessionId: 's1', seq: 3 }), res)
  assert.strictEqual(res.status, 200)
  const data = JSON.parse(res.body)
  assert.strictEqual(data.ok, true)
  assert.strictEqual(data.suggestions[0].prompt, 'P')

  // Same answer: cache hit, no second model call.
  const res2 = fakeRes()
  await handler(fakeReq('POST', { answer: '这是一段足够长的中文回答，用于语义建议，长度足够触发一次模型调用。', sessionId: 's1', seq: 3 }), res2)
  assert.strictEqual(JSON.parse(res2.body).cached, true)
}

{
  const options = resolveOptions()
  const handler = makeHandler(scopedWith({ llm: okLlm, selection: { provider: 'p', model: 'm' } }), options, createCache(10))
  const unauthorized = fakeRes()
  const rejectingHandler = makeHandler(scopedWith({ llm: okLlm, reject: 403 }), options, createCache(10))
  await rejectingHandler(fakeReq('POST', { answer: 'a'.repeat(40), sessionId: 's' }), unauthorized)
  assert.strictEqual(unauthorized.status, 403)

  const wrongMethod = fakeRes()
  await handler(fakeReq('GET', {}), wrongMethod)
  assert.strictEqual(wrongMethod.status, 405)

  const badBody = fakeRes()
  await handler({ method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from('{oops') } }, badBody)
  assert.strictEqual(badBody.status, 400)
}

{
  // enabled:false short-circuits without touching the model.
  const options = resolveOptions({ enabled: false })
  const handler = makeHandler(scopedWith({ llm: undefined, selection: undefined }), options, createCache(10))
  const res = fakeRes()
  await handler(fakeReq('POST', { answer: 'a'.repeat(40), sessionId: 's' }), res)
  assert.strictEqual(res.status, 200)
  assert.strictEqual(JSON.parse(res.body).disabled, true)
}

// ---- apply mounts one exact route ----------------------------------------
{
  const registered = []
  const ctx = {
    inject(services, callback) {
      assert.deepStrictEqual(services, ['webServer', 'connection'])
      callback({
        webServer: { register(route) { registered.push(route); return () => {} } },
        connection: {},
        effect(fn) { fn() },
        get: () => undefined,
      })
    },
    effect(fn) { fn() },
  }
  apply(ctx, { route: '/plugin/custom/suggest', debug: false })
  assert.strictEqual(registered.length, 1, 'no debug route when disabled')
  assert.strictEqual(registered[0].kind, 'exact')
  assert.strictEqual(registered[0].path, '/plugin/custom/suggest')

  // Debug logging mounts a second, separate route.
  registered.length = 0
  apply(ctx, { debugLog: join(tmpdir(), 'dsh-suggest-replies-test.log') })
  assert.strictEqual(registered.length, 2)
  assert.strictEqual(registered[1].path, '/plugin/suggest-replies/debug')
}

console.log('dsh-suggest-replies: host tests passed')
