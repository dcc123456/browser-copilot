/**
 * `ai-agent` block executor.
 *
 * A workflow step that hands control to the same tool-calling agent loop the
 * side panel and scheduled tasks use (`runAgentTurn`, wrapped for unattended
 * runs by `runUnattendedPrompt`). At runtime it:
 *
 *   1. Reads the text of the user-configured target element (CSS/XPath) from
 *      the page the workflow is driving — an empty selector skips this and the
 *      agent reads the page itself via its tools.
 *   2. Builds a task message from that element text, an optional instruction to
 *      snapshot the page first, and the user's (interpolated) prompt.
 *   3. Runs the agent:
 *      - `actOnPage: false` (default) → read-only mode: the agent may read /
 *        snapshot the page and answer, but every action tool is withheld so it
 *        cannot click, type, or navigate.
 *      - `actOnPage: true` → full-auto mode: the agent acts on the page
 *        without per-step confirmation (there is no panel to confirm on during
 *        a workflow run); every tool step is streamed into the run log.
 *      - The node's `disabledTools` deny list and `enabledSkills` allow list
 *        ride along, so a block pays only for the capabilities its author left
 *        enabled. A fixed set of tools is always denied (see
 *        {@link AI_AGENT_FORBIDDEN_TOOLS}): they change state outside the page
 *        being automated and no run has a panel to approve them.
 *   4. Stores the agent's final text answer in the configured output variable
 *      (and `lastAIAgent`).
 *
 * The element-reader is injected as a top-level, closure-free function so
 * `chrome.scripting.executeScript` can serialize it.
 *
 * @module background/workflow-engine/ai-agent-executor
 */

import { getSettings } from '../../lib/storage'
import { providerHasCredentials } from '../../lib/providers'
import { AI_AGENT_FORBIDDEN_TOOLS } from '../../lib/tool-catalog'
import { interpolate } from '../../lib/workflow/interpolate'
import { sanitizeModelAnswer } from '../../lib/model-output'
import type { AgentMode } from '../../lib/types'
import { resolveAutomationTab } from '../driver'
import { runUnattendedPrompt } from '../agent-unattended'
import type { BlockExecutor, WorkflowExecCtx } from './executors'

/** Cap the element text shipped to the model so one node can't blow context. */
const ELEMENT_TEXT_CAP = 4000

/** Result of reading a targeted element from the page. */
interface ElementReadResult {
  /** Whether the element exists in the DOM. */
  exists: boolean
  /** The trimmed text content (empty when the element has no text or is visual-only). */
  text: string
}

/**
 * Top-level injected function (no closure): read the first element matching a
 * CSS selector. Returns whether the element exists AND its text content.
 * Visual-only elements (images, canvas) return exists=true but text=''.
 */
function readElementTextInPage(selector: string): ElementReadResult {
  try {
    // Same `:has-text` fallback as the get-text read: native querySelector
    // throws on the Playwright-style suffix, so split and filter in JS.
    const hasText = /:has-text\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)$/.exec(selector)
    let el: Element | null = null
    if (hasText && hasText.index > 0) {
      const base = selector.slice(0, hasText.index)
      const needle = (hasText[1] ?? '').slice(1, -1).replace(/\\(.)/g, '$1').toLowerCase()
      el =
        Array.from(document.querySelectorAll(base)).find((candidate) =>
          ((candidate as HTMLElement).innerText || candidate.textContent || '')
            .toLowerCase()
            .includes(needle),
        ) ?? null
    } else {
      el = document.querySelector(selector)
    }
    if (!el) return { exists: false, text: '' }
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    return { exists: true, text }
  } catch {
    return { exists: false, text: '' }
  }
}

/**
 * Read the configured element's text from the page the run is driving.
 * Prefers the run-pinned tab (`ctx.tabId`), then the active tab. Returns
 * `{ exists, text }` where `exists` indicates whether the element is in the
 * DOM and `text` is its text content (empty for visual-only elements like
 * images/canvas). XPath selectors are resolved in-page.
 */
async function readElementText(
  selector: string,
  findBy: string,
  ctx: WorkflowExecCtx,
): Promise<ElementReadResult> {
  // Resolve the page the run is driving: the run-pinned tab first, otherwise
  // the normal automation-tab resolution (which, when launched from the editor
  // popup, falls back to the last viewed http(s) tab rather than the extension
  // page).
  const tab = await resolveAutomationTab(ctx.tabId, ctx.scope).catch(() => undefined)
  const tabId = typeof tab?.id === 'number' ? tab.id : undefined
  if (typeof tabId !== 'number') return { exists: false, text: '' }

  if (findBy === 'xpath') {
    const func = (xpath: string): ElementReadResult => {
      try {
        const result = document.evaluate(
          xpath,
          document,
          null,
          XPathResult.FIRST_ORDERED_NODE_TYPE,
          null,
        )
        const node = result.singleNodeValue
        if (!node) return { exists: false, text: '' }
        const text =
          (node as Element).textContent !== undefined
            ? ((node as Element).textContent ?? '')
            : (node?.nodeValue ?? '')
        return { exists: true, text: text.replace(/\s+/g, ' ').trim() }
      } catch {
        return { exists: false, text: '' }
      }
    }
    try {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId },
        func,
        args: [selector],
      })
      const result = (injection?.result as ElementReadResult | undefined) ?? {
        exists: false,
        text: '',
      }
      return { exists: result.exists, text: result.text.slice(0, ELEMENT_TEXT_CAP) }
    } catch {
      return { exists: false, text: '' }
    }
  }

  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId },
      func: readElementTextInPage,
      args: [selector],
    })
    const result = (injection?.result as ElementReadResult | undefined) ?? {
      exists: false,
      text: '',
    }
    return { exists: result.exists, text: result.text.slice(0, ELEMENT_TEXT_CAP) }
  } catch {
    return { exists: false, text: '' }
  }
}

/** Compose the business prompt handed to the agent. */
export function buildAgentPrompt(parts: {
  userPrompt: string
  selector: string
  elementText: string
  elementFound: boolean
  useSnapshot: boolean
  actOnPage: boolean
}): string {
  const lines: string[] = []
  lines.push('You are running as one step inside a Browser Copilot workflow.')
  lines.push(
    parts.actOnPage
      ? 'You MAY act on the current page (click, fill, navigate) to complete the task. Work step by step and take a fresh snapshot after any navigation.'
      : 'You are in READ-ONLY mode: analyze the provided content and answer. Do NOT click, type, navigate, or change anything on the page.',
  )
  if (parts.useSnapshot) {
    lines.push(
      'Start by calling snapshot_page to see the current page and its interactive elements, then use that context for your task.',
    )
  }
  if (parts.selector) {
    lines.push('', `The workflow is targeting this element (selector: ${parts.selector}):`)
    lines.push('"""')
    if (!parts.elementFound) {
      lines.push('(element not found — selector did not match anything on the page)')
    } else if (!parts.elementText) {
      lines.push(
        '(element EXISTS but has NO text content — it is likely a visual element like an image, canvas, or captcha. snapshot_page is a TEXT snapshot and cannot see it. Call recognize_image with `selector` set to the element selector above to capture and read it; pass `prompt` to say exactly what to extract, e.g. "the captcha text" or "decode the QR code". If the element capture fails, fall back to `screenshot`.)',
      )
    } else {
      lines.push(parts.elementText)
    }
    lines.push('"""')
  }
  lines.push('', 'Task / instruction from the workflow author:')
  lines.push(parts.userPrompt || '(no instruction provided)')
  lines.push(
    '',
    'How to finish:',
    '- Only a response with NO tool calls counts as your final answer. Text written in a response that also calls a tool is narration and is discarded, so put the answer in its own tool-free response.',
    '- Once you already have the answer, write it and call no tool. Do not call a tool to double-check, recompute, or "confirm" a result you already hold — including arithmetic you can do yourself, content from the element above, or an earlier tool result.',
    '- Call a tool only when a fact you still need is missing.',
    '',
    'Output requirements for your FINAL reply (it is stored into a workflow variable and consumed verbatim by later steps — filled into form fields, compared, parsed):',
    '- Reply with the final result only. Do NOT include your reasoning, planning, or <think> blocks — thinking content is junk to the workflow.',
    '- Do NOT wrap the answer in markdown code fences unless the task explicitly asks for code.',
    '- If the task asks for data (JSON, a number, a list), output exactly that data and nothing else.',
  )
  return lines.join('\n')
}

/** Read a block param as a boolean (Automa checkboxes persist literal booleans). */
function asBool(value: unknown, fallback: boolean): boolean {
  if (value === true || value === false) return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

/**
 * Read a block param as a list of names. Absent/partial data reads as an empty
 * list, which for `disabledTools` means "nothing disabled" — the block's
 * default, so an old node or a hand-edited one keeps every tool.
 */
function asNames(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
}

/**
 * Skill access is an allowlist: an array limits the turn to those names, and an
 * ABSENT key is the legacy all-on path (nodes saved before the switch existed).
 * That is why the raw value decides — an empty array is meaningful ("no
 * skills"), so it must not collapse into the absent case.
 */
function asOptionalNames(value: unknown): string[] | undefined {
  return Array.isArray(value) ? asNames(value) : undefined
}

export const aiAgent: BlockExecutor = async (data, ctx) => {
  if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError')

  const selector =
    (typeof data['selector'] === 'string' && data['selector']) ||
    (typeof data['cssSelector'] === 'string' && data['cssSelector']) ||
    ''
  const findBy = typeof data['findBy'] === 'string' ? data['findBy'] : 'cssSelector'
  const userPrompt = interpolate(String(data['prompt'] ?? ''), ctx.variables, ctx.refData)
  const actOnPage = asBool(data['actOnPage'], false)
  // The forbidden set is a floor, not a default: authored data, old runs and a
  // hallucinated call all pass through this union, so none of those tools can
  // reach dispatch.
  const disabledTools = [
    ...new Set([...asNames(data['disabledTools']), ...AI_AGENT_FORBIDDEN_TOOLS]),
  ]
  const enabledSkills = asOptionalNames(data['enabledSkills'])
  const wantsPage = actOnPage || selector !== ''
  /**
   * `useSnapshot` orders the agent to OPEN with `snapshot_page` (see
   * `buildAgentPrompt`). For a node that neither acts on the page nor targets an
   * element, there is nothing to snapshot — and the default `true` made every
   * generated content-writing node obey an instruction to go look at the page,
   * spend its whole round budget on observations, and die with "Stopped after 12
   * tool rounds" (round 55, step 20 of 24: an ai-agent node whose only job was to
   * write the article body). A content producer answers from its prompt alone.
   */
  const useSnapshot = wantsPage ? asBool(data['useSnapshot'], true) : false
  const variable = String(data['variableName'] ?? 'lastAIAgent') || 'lastAIAgent'
  /**
   * Round budget. The floor is TWELVE, not one or two: a round that calls a tool
   * spends itself on the call, and the answer arrives in the NEXT round, so a
   * budget that fits the number of tool calls the node actually makes ends the
   * turn with no answer and the block fails. Generation wrote `maxToolRounds: 1`
   * in round 6 of the harness (the run stored the model's pre-tool narration as
   * the note text it typed into the page) and `maxToolRounds: 2` in two later
   * graphs — both of which spent their budget on `load_tools` + `use_skill` and
   * died with "Stopped after 2 tool rounds to avoid a loop." Round 17 raised the
   * floor again: an 8-round node died mid-task on replay (step 11/16 failed) even
   * though it only had to produce text, because the rounds went on tool
   * round-trips and never on the answer. Twelve leaves room for a dynamic-tool
   * load, a few observations, and the round that finally answers.
   */
  const rounds = Math.min(50, Math.max(12, Number(data['maxToolRounds'] ?? 20) || 20))

  /**
   * Config/runtime failures THROW, not emit-and-continue: the engine's
   * per-block onError machinery then applies (retry → fallback edge → fail
   * the run). The previous "emit + return null" kept the run flowing to
   * downstream blocks while the AI had produced NO result — from the user's
   * view the workflow "didn't wait for the AI". Downstream must never run on
   * an empty output variable, so pre-set it to '' before bailing.
   */
  const fail = (text: string): never => {
    ctx.variables[variable] = ''
    throw new Error(text)
  }

  if (!userPrompt.trim() && !selector) {
    fail('AI 智能体: 请填写提示词或选择目标元素')
  }

  // Fail fast with a clear message when no model is configured (mirrors the
  // ai-prompt block), instead of letting the agent loop throw opaquely.
  const settings = await getSettings()
  const provider = settings.providers.find((p) => p.id === settings.activeProviderId)
  if (!provider || !providerHasCredentials(provider)) {
    return fail('AI 智能体: 未配置模型 provider / API Key')
  }

  let elementText = ''
  let elementFound = false
  if (selector) {
    ctx.emit('status', `读取目标元素: ${selector}`)
    const elementResult = await readElementText(selector, findBy, ctx)
    elementFound = elementResult.exists
    elementText = elementResult.text
    if (!elementFound) {
      ctx.emit('info', 'AI 智能体: 未找到目标元素（选择器无匹配或页面不可注入）')
    } else if (!elementText) {
      // Element exists but has no text (e.g., image, canvas, visual-only captcha)
      ctx.emit('info', 'AI 智能体: 元素已找到但无文本内容（图片/画布等视觉元素），将使用截图分析')
    }
  }

  const prompt = buildAgentPrompt({
    userPrompt,
    selector,
    elementText,
    elementFound,
    useSnapshot,
    actOnPage,
  })

  const mode: AgentMode = actOnPage ? 'full' : 'readonly'
  ctx.emit('status', actOnPage ? 'AI 智能体开始（可操作页面）' : 'AI 智能体开始（只读分析）')

  const conversationId = `workflow-ai-agent:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

  const result = await runUnattendedPrompt(prompt, conversationId, mode, {
    // This node's model calls are the workflow's spend: the conversation id is
    // a per-run nonce, so the run's attribution has to ride along explicitly.
    ...(ctx.attribution ? { attribution: ctx.attribution } : {}),
    disabledTools,
    // `[]` is a real value here (no skills); only an absent key means "all on".
    ...(enabledSkills !== undefined ? { enabledSkills } : {}),
    signal: ctx.signal,
    maxToolRounds: rounds,
    // Pin the nested turn to THIS workflow's window: without it the nested
    // turn would re-resolve "the plugin window" and, with several plugin
    // windows open, could act in the wrong one.
    ...(ctx.scope ? { scopeWindowId: ctx.scope.windowId } : {}),
    onStep: (kind, text) => {
      if (kind === 'error') ctx.emit('error', text)
      else if (kind === 'result') ctx.emit('result', text)
      else ctx.emit('status', kind === 'tool' ? `🤖 ${text}` : text)
    },
  })

  if (result.cancelled) {
    // Deliberate cancellation: the run is aborting anyway; no error, no throw.
    ctx.variables[variable] = ''
    ctx.emit('info', 'AI 智能体已取消')
    return null
  }

  if (!result.ok) {
    // No answer → the block FAILS (see `fail` above): downstream blocks must
    // not run on an empty result, and the engine's retry/fallback now applies.
    fail(`AI 智能体: ${result.error ?? '运行失败'}`)
  }

  // Defense in depth at the workflow boundary (the unattended runner already
  // cleans): strip reasoning-model `<think>` blocks, a wrapping ``` fence, and
  // trim, so the variable downstream blocks consume never carries wrapper junk.
  const answer = sanitizeModelAnswer(result.answer ?? '')
  if (!answer) {
    // The turn "finished" but produced nothing usable (thinking-only reply,
    // empty fence). FAIL like the no-answer path above — downstream must never
    // run on an empty output variable, and onError (retry → fallback) applies.
    fail('AI 智能体: 模型未输出有效内容（仅思考过程或空回复）')
  }
  ctx.variables[variable] = answer
  ctx.variables['lastAIAgent'] = answer
  ctx.emit('result', answer.slice(0, 200))
  return null
}
