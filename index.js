/**
 * Host half of the input-prediction bundle.
 *
 * Exposes one authenticated route (`POST /api/input-prediction/suggest`) over
 * `ctx.connection.fetch` that asks the active LLM for either:
 *   - 3 short likely follow-up replies when `draft` is empty (cached by answer),
 *   - or a direct continuation suffix when the user is mid-sentence.
 */

export const inject = ['llm', 'connection']

const ROUTE_PATH = '/api/input-prediction/suggest'
const MAX_ANSWER_CHARS = 1500
const MAX_DRAFT_CHARS = 200
const REQUEST_TIMEOUT_MS = 12_000
const CACHE_LIMIT = 24

/** Pick the active provider/model route, falling back to the first registered model. */
async function resolveRoute(ctx) {
  const defaultModel = ctx.get('agentDefaultModel')
  if (defaultModel && typeof defaultModel.currentSelection === 'function') {
    const sel = defaultModel.currentSelection()
    if (sel && sel.provider && sel.model) return { provider: sel.provider, model: sel.model }
  }
  const providers = ctx.llm.listProviders()
  for (const p of providers) {
    try {
      const models = await ctx.llm.listModels(p.id)
      if (models && models.length > 0) return { provider: p.id, model: models[0].id }
    } catch {
      /* try next provider */
    }
  }
  return null
}

/** Run one short, low-reasoning LLM call and return its plain text output. */
async function callModel(ctx, system, userText, signal) {
  const route = await resolveRoute(ctx)
  if (!route) throw new Error('No LLM provider/model available')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), REQUEST_TIMEOUT_MS)
  const onAbort = () => controller.abort(signal.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  try {
    const prepared = await ctx.llm.prepareCall(
      { provider: route.provider, model: route.model, maxTokens: 120, temperature: 0.3 },
      controller.signal,
      (controls, model) => ({
        ...controls,
        ...(model.reasoning?.efforts?.[0]?.id ? { reasoningEffort: model.reasoning.efforts[0].id } : {}),
      }),
    )
    const stream = prepared.stream({
      ...prepared.config,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
      signal: controller.signal,
    })
    let text = ''
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
        throw new Error(chunk.reason.failure?.message || chunk.reason.kind)
      }
    }
    return text.trim()
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

/** Parse up to 3 clean one-line suggestions from model output. */
function parseSuggestions(raw) {
  const out = []
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = line
      .trim()
      .replace(/^[-*•\d.)、\s]+/, '')
      .replace(/^["'「『“]+|["'」』”]+$/g, '')
      .trim()
    if (cleaned.length >= 2 && cleaned.length <= 40 && !out.includes(cleaned)) {
      out.push(cleaned)
      if (out.length >= 3) break
    }
  }
  return out
}

/** Clean a single-line continuation suffix and strip accidental draft repetition. */
function parseCompletion(raw, draft) {
  let line = (raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0) || '')
    .replace(/^["'「『“]+|["'」』”]+$/g, '')
  if (line.length === 0) return ''
  if (line.toLowerCase().startsWith(draft.toLowerCase())) {
    line = line.slice(draft.length)
  }
  return line.length <= 60 ? line : line.slice(0, 60)
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

export function apply(ctx) {
  const suggestCache = new Map()
  const remember = (key, value) => {
    if (suggestCache.has(key)) suggestCache.delete(key)
    suggestCache.set(key, value)
    if (suggestCache.size > CACHE_LIMIT) {
      const oldest = suggestCache.keys().next().value
      suggestCache.delete(oldest)
    }
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return jsonResponse({ error: 'invalid json' }, 400)
      }
      const answer = typeof body?.answer === 'string' ? body.answer.trim().slice(-MAX_ANSWER_CHARS) : ''
      const draft = typeof body?.draft === 'string' ? body.draft.slice(0, MAX_DRAFT_CHARS) : ''
      if (answer === '') return jsonResponse({ suggestions: [], completion: '' })

      if (draft === '') {
        const cached = suggestCache.get(answer)
        if (cached) return jsonResponse({ suggestions: cached, cached: true })
        try {
          const system = [
            'You predict the user\'s most likely next message in an AI assistant chat based on the assistant\'s last reply.',
            'Output exactly 3 short, natural follow-up messages the user might type next, one per line.',
            'Rules: use the same language as the assistant\'s reply; each line under 25 characters (or 8 words in English); no numbering, bullets, quotes, or explanations.',
          ].join('\n')
          const raw = await callModel(ctx, system, `Assistant's last reply:\n${answer}`, request.signal)
          const suggestions = parseSuggestions(raw)
          if (suggestions.length > 0) remember(answer, suggestions)
          return jsonResponse({ suggestions })
        } catch (error) {
          ctx.logger?.warn?.('input-prediction: suggest failed', error)
          return jsonResponse({ suggestions: [], error: error?.message || String(error) })
        }
      }

      try {
        const system = [
          'You are an inline ghost-text autocomplete engine for a chat input box.',
          'Given the assistant\'s last reply and the user\'s partial draft, output ONLY the immediate continuation suffix that completes the user\'s sentence.',
          'Rules: do NOT repeat the user\'s draft; output one short plain-text line (under 25 chars); no quotes or explanation; if no natural completion exists, output nothing.',
        ].join('\n')
        const userText = `Assistant's last reply:\n${answer}\n\nUser's partial draft:\n${draft}`
        const raw = await callModel(ctx, system, userText, request.signal)
        const completion = parseCompletion(raw, draft)
        return jsonResponse({ completion })
      } catch (error) {
        ctx.logger?.warn?.('input-prediction: completion failed', error)
        return jsonResponse({ completion: '', error: error?.message || String(error) })
      }
    },
  }), 'input-prediction: suggest route')
}