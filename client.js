/**
 * Input prediction: ghost text inside the composer that completes the reply the
 * user is most likely to write next, judged from the assistant's last answer.
 *
 * It reads the draft through `useInput` and the last settled assistant answer
 * through `useChat` (both standard props of a session-scoped slot), derives a
 * small set of likely replies, and renders the remainder of the matching reply
 * as muted ghost text right after the typed text. Tab (or a click on the key
 * chip) inserts it through `inputActions.insertText`.
 *
 * No model request is made: the suggestion set is a deterministic, bilingual
 * phrase pool classified from the assistant's answer.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-next-prompt',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useLayoutEffect, useMemo, useRef, useState } = React

    /* --- engine:begin ---
     * Pure derivation, kept free of React/DOM so it is exercised directly by
     * the bundle's test harness. */

    /** CJK/kana/hangul count, used to guess the answer's language. */
    function countCjk(text) {
      let count = 0
      for (const character of text) {
        const code = character.codePointAt(0)
        if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x3400 && code <= 0x4dbf)
          || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af)) count += 1
      }
      return count
    }

    /**
     * Guess the reply language from the assistant's answer.
     * @param {string} text - assistant answer.
     * @returns {'zh' | 'en'} primary pool.
     */
    function detectLanguage(text) {
      const sample = text.slice(-700)
      const cjk = countCjk(sample)
      const letters = (sample.match(/[A-Za-z]/g) || []).length
      return cjk >= 2 && cjk * 3 >= letters ? 'zh' : 'en'
    }

    /** Number of numbered/bulleted option lines in the answer tail. */
    function countOptionLines(tail) {
      let numbered = 0
      let bulleted = 0
      for (const line of tail.split('\n')) {
        if (/^\s*\(?\d{1,2}[.)、]\s+\S/.test(line)) numbered += 1
        else if (/^\s*[A-Da-d][.)]\s+\S/.test(line)) numbered += 1
        else if (/^\s*[-*•]\s+\S/.test(line)) bulleted += 1
      }
      return { numbered, bulleted }
    }

    /**
     * Classify the answer's closing intent.
     * @param {string} text - assistant answer.
     * @returns {'fail' | 'choice' | 'permission' | 'continue' | 'question' | 'done' | 'default'} intent.
     */
    function intentOf(text) {
      const tail = text.slice(-700)
      const lower = tail.toLowerCase()
      if (/(失败|报错|出错|错误|无法|异常|不成功|没有成功|failed|failure|error|unable|couldn't|could not)/.test(lower)) return 'fail'
      const options = countOptionLines(tail)
      if (options.numbered >= 2) return 'choice'
      if (options.numbered >= 1 && /(选项|可选|选择|which|option|choose)/i.test(tail)) return 'choice'
      if (/(要我|需要我|要不要我|我可以|是否要|允许我|请问要我|shall i|should i|would you like|do you want me|may i)/i.test(tail)) return 'permission'
      const trimmed = tail.trim()
      const asks = /[?？]\s*$/.test(trimmed) || /(吗|呢)\s*[。！!.]*\s*$/.test(trimmed)
      if (asks && /(继续|下一步|往下|接着|继续做|continue|carry on|go on|proceed|next step)/i.test(tail)) return 'continue'
      if (asks) return 'question'
      if (/(完成|已完成|搞定|弄好|done|completed|finished|all set)/i.test(tail)) return 'done'
      return 'default'
    }

    /** Bilingual reply pools, most specific intent first. */
    const POOLS = {
      zh: {
        fail: ['再试一次', '为什么失败？', '先排查一下原因'],
        choice: ['第一个', '第二个', '你决定就好'],
        permission: ['需要，谢谢', '好的，麻烦你了', '不用了，谢谢'],
        continue: ['继续', '继续，谢谢', '好的，继续'],
        question: ['好的', '是的', '不是，谢谢'],
        done: ['好的，谢谢', '下一步做什么？', '继续'],
        default: ['继续', '好的，谢谢', '谢谢'],
      },
      en: {
        fail: ['Try again', 'Why did it fail?', 'Investigate it first'],
        choice: ['The first one', 'The second one', 'Your call'],
        permission: ['Yes, please', 'Go ahead', "No, that's all"],
        continue: ['Continue', 'Yes, continue', 'Go on'],
        question: ['Yes', 'No', 'Thanks'],
        done: ['Thanks', 'What next?', 'Continue'],
        default: ['Continue', 'Thanks', 'Sounds good'],
      },
    }

    /**
     * Candidate replies for one assistant answer, primary language first.
     * @param {string} answer - last settled assistant answer.
     * @returns {readonly string[]} unique candidates in preference order.
     */
    function candidatesFor(answer) {
      if (typeof answer !== 'string' || answer.trim() === '') return []
      const language = detectLanguage(answer)
      const other = language === 'zh' ? 'en' : 'zh'
      const intent = intentOf(answer)
      const list = []
      const push = (value) => {
        const text = value.trim()
        if (text !== '' && !list.includes(text)) list.push(text)
      }
      for (const pool of [POOLS[language], POOLS[other]]) {
        for (const candidate of pool[intent] || []) push(candidate)
        for (const candidate of pool.default) push(candidate)
      }
      return list
    }

    /**
     * Drafts the ghost must stay out of: reference/command tokens whose inline
     * chips do not measure like their clipboard text, and multi-line drafts,
     * where the overlay cannot follow the caret reliably.
     * @param {string} draft - current draft.
     * @returns {boolean} whether the ghost is suppressed.
     */
    function draftBlocksGhost(draft) {
      if (draft === '' || draft.length > 200) return true
      if (/[\r\n]/.test(draft)) return true
      if (/^\s*\//.test(draft)) return true
      return /(^|\s)[/@](?:"[^"\n]*"?|[\w\-./]*)$/.test(draft)
    }

    /**
     * The shortest completion among candidates that extend the typed draft.
     * @param {string} draft - current draft.
     * @param {readonly string[]} candidates - candidate replies.
     * @returns {{ text: string, rest: string } | null} ghost, or null.
     */
    function findGhost(draft, candidates) {
      if (draft === '' || !Array.isArray(candidates)) return null
      const lowered = draft.toLowerCase()
      let best = null
      for (const candidate of candidates) {
        if (candidate.length <= draft.length) continue
        if (!candidate.toLowerCase().startsWith(lowered)) continue
        const rest = candidate.slice(draft.length)
        if (rest.trim() === '') continue
        if (best === null || rest.length < best.rest.length) best = { text: candidate, rest }
      }
      return best
    }

    /**
     * Text of one assistant node's blocks.
     * @param {unknown} blocks - assistant content blocks.
     * @returns {string} joined text blocks.
     */
    function textOfBlocks(blocks) {
      if (!Array.isArray(blocks)) return ''
      const texts = []
      for (const block of blocks) {
        if (block && block.kind === 'text' && typeof block.text === 'string' && block.text.trim() !== '') texts.push(block.text)
      }
      return texts.join('\n').trim()
    }

    /**
     * Last settled assistant answer of one Chat snapshot, or '' while the newest
     * step is still streaming.
     * @param {unknown} snapshot - Chat snapshot from `useChat`.
     * @returns {string} answer text, possibly empty.
     */
    function lastAssistantAnswer(snapshot) {
      if (!snapshot || typeof snapshot !== 'object') return ''
      const nodes = snapshot.nodes
      if (Array.isArray(snapshot.order) && nodes && typeof nodes.get === 'function') {
        for (let index = snapshot.order.length - 1; index >= 0; index -= 1) {
          let node
          try {
            node = nodes.get(snapshot.order[index])
          } catch {
            node = undefined
          }
          if (!node || node.kind !== 'assistant-step') continue
          const data = node.data || {}
          if (data.status === 'running') return ''
          const text = textOfBlocks(data.blocks)
          if (text !== '') return text
        }
        return ''
      }
      const legacy = snapshot.legacy && snapshot.legacy.nodes
      if (Array.isArray(legacy)) {
        for (let index = legacy.length - 1; index >= 0; index -= 1) {
          const node = legacy[index]
          if (node && node.kind === 'assistant') {
            const text = textOfBlocks(node.blocks)
            if (text !== '') return text
          }
        }
      }
      return ''
    }
    /* --- engine:end --- */

    /** Overlay slot the ghost entry renders into. */
    const SLOT = 'conversation.input.overlay'
    /** Ambient row below the composer card that carries the empty-draft suggestion. */
    const DOCK_SLOT = 'conversation.composer.dock'
    /** Own registration id inside that slot. */
    const ENTRY_ID = 'input-prediction'
    /** Locale namespace for the key-cap and chip copy. */
    const NS = 'composer.prediction'
    /** Left inset of the draft text column inside `.input`. */
    const TEXT_LEFT = 14
    /** Top inset of the first draft line (card padding-top + `.input` padding-top). */
    const TEXT_TOP = 12
    /** Room kept at the right edge before the ghost is withheld. */
    const RIGHT_ROOM = 12

    const DICTS = {
      en: { 'hint.tab': 'Tab', 'dock.fill': 'Fill this suggested reply' },
      zh: { 'hint.tab': 'Tab', 'dock.fill': '填入这条建议回复' },
    }

    const ROOT_STYLE = {
      position: 'absolute',
      top: TEXT_TOP,
      left: TEXT_LEFT,
      display: 'flex',
      alignItems: 'center',
      whiteSpace: 'pre',
      pointerEvents: 'none',
      userSelect: 'none',
      fontFamily: 'var(--dsw-font-family)',
      color: 'var(--dsw-alias-label-caption)',
    }

    const MEASURE_STYLE = { visibility: 'hidden', whiteSpace: 'pre' }
    const EMPTY_ROOT_STYLE = {
      position: 'absolute',
      top: TEXT_TOP,
      left: TEXT_LEFT,
      right: RIGHT_ROOM,
      zIndex: 1,
      display: 'flex',
      alignItems: 'center',
      overflow: 'hidden',
      whiteSpace: 'nowrap',
      pointerEvents: 'none',
      userSelect: 'none',
      fontFamily: 'var(--dsw-font-family)',
      color: 'var(--dsw-alias-label-caption)',
    }
    /** Hide the host placeholder while our empty-draft ghost occupies the first line, keeping the caret visible. */
    const HIDE_HOST_PLACEHOLDER_CSS =
      '[data-composer-card]:has([data-input-prediction="empty"]) [class*="placeholder"]{visibility:hidden!important}'
    const EMPTY_TEXT_STYLE = {
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      pointerEvents: 'none',
    }
    const GHOST_STYLE = { whiteSpace: 'pre', pointerEvents: 'none' }
    const KEY_STYLE = {
      flex: 'none',
      marginLeft: 6,
      padding: '0 4px',
      borderRadius: 4,
      background: 'var(--dsw-alias-interactive-bg-hover)',
      color: 'var(--dsw-alias-label-tertiary)',
      fontSize: 12,
      lineHeight: '16px',
      fontFamily: 'var(--dsw-font-family)',
      pointerEvents: 'auto',
      cursor: 'pointer',
    }

    const DOCK_STYLE = { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, maxWidth: '100%' }
    const CHIP_STYLE = {
      display: 'block',
      maxWidth: 200,
      minWidth: 0,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      padding: '1px 10px',
      border: 'none',
      borderRadius: 999,
      background: 'var(--dsw-alias-interactive-bg-hover)',
      color: 'var(--dsw-alias-label-secondary)',
      fontSize: 12,
      lineHeight: '18px',
      fontFamily: 'var(--dsw-font-family)',
      cursor: 'pointer',
    }

    /** Host endpoint that runs the lightweight LLM prediction call. */
    const PREDICT_URL = '/api/input-prediction/suggest'
    const DEBOUNCE_MS = 450

    /** Shared per-answer suggestion cache so overlay and dock issue only one request. */
    const modelCache = new Map()
    const modelListeners = new Set()
    const notifyModelCache = () => {
      for (const fn of modelListeners) fn()
    }

    function fetchSuggestionsFor(answer) {
      if (!answer || typeof fetch !== 'function') return
      const key = answer.slice(-1500)
      if (modelCache.has(key)) return
      modelCache.set(key, { status: 'loading', suggestions: [] })
      if (modelCache.size > 24) {
        const oldest = modelCache.keys().next().value
        modelCache.delete(oldest)
      }
      fetch(PREDICT_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer: key, draft: '' }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          const list = Array.isArray(data && data.suggestions)
            ? data.suggestions.filter((s) => typeof s === 'string' && s.trim() !== '')
            : []
          modelCache.set(key, { status: list.length > 0 ? 'ready' : 'error', suggestions: list })
          notifyModelCache()
        })
        .catch(() => {
          modelCache.set(key, { status: 'error', suggestions: [] })
          notifyModelCache()
        })
    }

    /** Subscribe to LLM-predicted follow-up replies for the latest settled answer. */
    function useModelSuggestions(answer) {
      const [, bump] = useState(0)
      const key = answer ? answer.slice(-1500) : ''
      useEffect(() => {
        const listener = () => bump((n) => n + 1)
        modelListeners.add(listener)
        return () => { modelListeners.delete(listener) }
      }, [])
      useEffect(() => {
        if (key !== '') fetchSuggestionsFor(key)
      }, [key])
      if (key === '') return { status: 'idle', suggestions: [] }
      return modelCache.get(key) || { status: 'loading', suggestions: [] }
    }

    /**
     * Whether the editor caret sits collapsed at the end of the draft, which is
     * where the ghost is drawn. An unreadable selection counts as "at end".
     * @param {object | undefined} actions - input action face.
     * @param {number} length - current draft length.
     * @returns {boolean} whether insertion at the caret appends.
     */
    function caretAtEnd(actions, length) {
      if (actions === null || actions === undefined) return true
      if (typeof actions.captureInsertion !== 'function') return true
      let span
      try {
        span = actions.captureInsertion()
      } catch {
        return true
      }
      if (!span || typeof span.start !== 'number' || typeof span.end !== 'number') return true
      return span.start === span.end && span.end === length
    }

    /** Ghost entry: muted completion after the typed draft, Tab to accept. */
    function InputPrediction(props) {
      const useInput = props.useInput
      const useChat = props.useChat
      const actions = props.inputActions
      const t = typeof props.t === 'function' ? props.t : undefined

      const draft = (useInput ? useInput((state) => state.draft) : '') || ''
      const phase = (useInput ? useInput((state) => state.phase) : 'plain') || 'plain'
      const chips = (useInput ? useInput((state) => state.occurrences.length) : 0) || 0
      const answer = (useChat ? useChat(lastAssistantAnswer) : '') || ''

      const modelState = useModelSuggestions(answer)
      const candidates = useMemo(() => {
        if (modelState.suggestions.length > 0) return modelState.suggestions
        return modelState.status === 'error' ? candidatesFor(answer) : []
      }, [modelState.status, modelState.suggestions, answer])
      const prefixMatch = useMemo(() => findGhost(draft, candidates), [draft, candidates])

      // When the user types something outside the pre-generated replies, ask the
      // Host LLM for an inline continuation suffix after a short debounce.
      const [liveCompletion, setLiveCompletion] = useState({ draft: '', rest: '' })
      useEffect(() => {
        if (prefixMatch !== null || phase !== 'plain' || chips !== 0
          || answer === '' || draft.trim().length < 2 || draftBlocksGhost(draft)) {
          setLiveCompletion((prev) => (prev.rest === '' ? prev : { draft: '', rest: '' }))
          return
        }
        const controller = new AbortController()
        const timer = setTimeout(() => {
          fetch(PREDICT_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: answer.slice(-1500), draft }),
            signal: controller.signal,
          })
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => {
              if (controller.signal.aborted) return
              const rest = typeof data?.completion === 'string' ? data.completion : ''
              setLiveCompletion({ draft, rest })
            })
            .catch(() => {
              if (!controller.signal.aborted) setLiveCompletion({ draft: '', rest: '' })
            })
        }, DEBOUNCE_MS)
        return () => {
          clearTimeout(timer)
          controller.abort()
        }
      }, [prefixMatch, phase, chips, answer, draft])

      const emptySuggestion = draft === '' && phase === 'plain' && chips === 0 && candidates.length > 0
        ? candidates[0]
        : ''
      const isEmptyMode = emptySuggestion !== ''

      const match = isEmptyMode
        ? { text: emptySuggestion, rest: emptySuggestion }
        : prefixMatch !== null
          ? prefixMatch
          : (liveCompletion.draft === draft && liveCompletion.rest !== ''
            ? { text: draft + liveCompletion.rest, rest: liveCompletion.rest }
            : null)

      const rootRef = useRef(null)
      const ghostRef = useRef(null)
      const keyRef = useRef(null)
      /** 0 = fitted, 1 = key cap hidden, 2 = ghost withheld. */
      const [fit, setFit] = useState(0)
      /** Candidate the user just accepted: its own text shows no extension. */
      const acceptedRef = useRef('')

      const rest = match === null ? '' : match.rest
      const candidate = match === null ? '' : match.text
      // Accepting leaves the draft equal to the candidate; hide the ghost until
      // the next edit instead of immediately offering a longer variant.
      const accepted = acceptedRef.current !== '' && acceptedRef.current === draft
      // Reference chips render wider than their clipboard text, so the measured
      // offset would miss them; the caret must also sit at the draft end.
      const visible = isEmptyMode || (match !== null && phase === 'plain' && chips === 0 && !accepted && !draftBlocksGhost(draft))
      const armed = visible && (isEmptyMode || fit !== 2)
      const stateRef = useRef({ visible: false, draft: '', rest: '' })

      useLayoutEffect(() => {
        stateRef.current = { visible: armed, draft, rest }
      }, [armed, draft, rest])

      // Fit the overlay to the card: the ghost, then the key cap, are dropped
      // when the typed text leaves no room on the first line.
      useLayoutEffect(() => {
        if (!visible || isEmptyMode) {
          setFit((current) => (current === 0 ? current : 0))
          return
        }
        const root = rootRef.current
        const ghost = ghostRef.current
        const card = root === null ? null : root.parentElement
        if (root === null || ghost === null || card === null) return
        const available = card.clientWidth - TEXT_LEFT - RIGHT_ROOM
        const ghostEnd = ghost.getBoundingClientRect().right - root.getBoundingClientRect().left
        const key = keyRef.current
        const needed = ghostEnd + (key === null ? 0 : key.getBoundingClientRect().width + 6)
        // Hidden rather than omitted when the caret is elsewhere: the ghost
        // would point at text it cannot append to.
        const next = !caretAtEnd(actions, draft.length) ? 2 : ghostEnd > available ? 2 : needed > available ? 1 : 0
        setFit((current) => (current === next ? current : next))
      }, [visible, isEmptyMode, draft, rest])

      const accept = () => {
        if (!armed || actions === null || actions === undefined) return false
        if (isEmptyMode) {
          if (typeof actions.setDraft !== 'function') return false
          try {
            actions.setDraft(emptySuggestion)
          } catch {
            return false
          }
          acceptedRef.current = emptySuggestion
          return true
        }
        if (typeof actions.captureInsertion !== 'function' || typeof actions.insertText !== 'function') return false
        let span
        try {
          span = actions.captureInsertion()
        } catch {
          return false
        }
        if (!span || span.start !== span.end || span.start !== draft.length) return false
        try {
          if (actions.insertText(rest, span) === false) return false
        } catch {
          return false
        }
        acceptedRef.current = candidate
        return true
      }
      const acceptRef = useRef(accept)
      useLayoutEffect(() => {
        acceptRef.current = accept
      })

      // Tab accepts while the composer holding this ghost has focus. Listening
      // on the window in the bubble phase lets the editor's own keymap (slash
      // menu, indentation) win first through its preventDefault.
      useEffect(() => {
        const onKeyDown = (event) => {
          const state = stateRef.current
          if (!state.visible || state.rest === '') return
          if (event.defaultPrevented || event.repeat) return
          if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
          const root = rootRef.current
          const card = root === null ? null : root.closest('[data-composer-card]')
          const active = typeof document === 'undefined' ? null : document.activeElement
          if (card === null || active === null || !card.contains(active)) return
          if (!acceptRef.current()) return
          event.preventDefault()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => { window.removeEventListener('keydown', onKeyDown) }
      }, [])

      // The fit effect always runs from the rendered box: a withheld ghost stays
      // mounted but hidden, so a shorter draft can bring it back.
      if (!visible) return null

      const onKeyCapDown = (event) => {
        event.preventDefault()
        event.stopPropagation()
      }
      const onKeyCapClick = (event) => {
        event.preventDefault()
        event.stopPropagation()
        acceptRef.current()
      }

      if (isEmptyMode) {
        return h(
          'div',
          {
            ref: rootRef,
            style: EMPTY_ROOT_STYLE,
            'data-input-prediction': 'empty',
            'aria-hidden': 'true',
          },
          h('style', null, HIDE_HOST_PLACEHOLDER_CSS),
          h('span', { style: EMPTY_TEXT_STYLE }, emptySuggestion),
          h(
            'span',
            {
              style: KEY_STYLE,
              onMouseDown: onKeyCapDown,
              onClick: onKeyCapClick,
            },
            t === undefined ? 'Tab' : t('hint.tab'),
          ),
        )
      }

      return h(
        'div',
        {
          ref: rootRef,
          style: fit === 2 ? { ...ROOT_STYLE, visibility: 'hidden' } : ROOT_STYLE,
          'data-input-prediction': '',
          'aria-hidden': 'true',
        },
        h('span', { style: MEASURE_STYLE }, draft),
        h('span', { style: GHOST_STYLE, ref: ghostRef }, rest),
        // Kept mounted at fit 1 (invisible) so its width stays measurable and the
        // fit never oscillates between showing and hiding it.
        h(
          'span',
          {
            ref: keyRef,
            style: fit === 1 ? { ...KEY_STYLE, visibility: 'hidden' } : KEY_STYLE,
            onMouseDown: onKeyCapDown,
            onClick: onKeyCapClick,
          },
          t === undefined ? 'Tab' : t('hint.tab'),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTS), 'input-prediction: dictionaries')
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: ENTRY_ID,
          order: 10,
          locale: NS,
        }, InputPrediction))
      },
    }
  },
})