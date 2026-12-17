/**
 * The in-page kernel: every DOM operation Browser Copilot can perform.
 *
 * ## The one rule
 *
 * `runOp` is serialized by `chrome.scripting.executeScript` and evaluated in
 * the page. Serialization captures the function *source only*, not its
 * closure, so every helper it uses must be nested inside it. A reference to
 * anything at module scope compiles fine and then fails in the page with
 * `x is not defined`, where the stack trace is least useful.
 *
 * Types are exempt: they erase at compile time, so `import type` is safe.
 *
 * The kernel is synchronous: waiting and retries are the driver's job. Each
 * injection makes one observation or performs one action and returns. An
 * in-page `await` would hold the injection open across navigations, which is
 * exactly when the context is destroyed.
 *
 * @module inpage/kernel
 */

import type {
  FieldCheck,
  FieldVerdict,
  FormFieldEntry,
  FormFillField,
  FormFillOutcome,
  Op,
  OpResult,
  PageSnapshot,
  SnapshotElement,
  Target,
  TargetSpec,
} from '../lib/ops'

/**
 * Performs one operation in the current frame. Never throws: every failure
 * comes back as `ok: false` with a human-readable message.
 */
export function runOp(op: Op): OpResult {
  const frameUrl = location.href
  const isTopFrame = window.self === window.top

  function base(): OpResult {
    return { ok: false, found: false, frameUrl, isTopFrame }
  }
  function fail(error: string, found = true): OpResult {
    return { ...base(), found, error }
  }
  function notFound(error: string): OpResult {
    return { ...base(), found: false, error }
  }

  function collapse(text: string): string {
    return text.replace(/[\s\u00a0]+/g, ' ').trim()
  }
  function truncateText(text: string, limit: number): { text: string; truncated: boolean } {
    if (text.length <= limit) return { text, truncated: false }
    return { text: text.slice(0, limit), truncated: true }
  }

  function visibleText(element: Element): string {
    const html = element as HTMLElement
    if (typeof html.innerText === 'string' && html.innerText.length > 0) {
      return collapse(html.innerText)
    }
    const clone = element.cloneNode(true) as HTMLElement
    clone
      .querySelectorAll('script, style, noscript, template, svg, canvas, iframe, object, embed')
      .forEach((node) => node.remove())
    return collapse(clone.textContent ?? '')
  }

  function hasLayout(): boolean {
    const root = document.documentElement
    if (!root || typeof root.getBoundingClientRect !== 'function') return false
    const rect = root.getBoundingClientRect()
    return rect.width > 0 || rect.height > 0
  }
  function styleOf(element: Element): CSSStyleDeclaration | null {
    try {
      return window.getComputedStyle(element)
    } catch {
      return null
    }
  }
  function isVisible(element: Element): boolean {
    if (!element.isConnected) return false
    const html = element as HTMLElement
    if (html.hidden === true) return false
    if (element.getAttribute('aria-hidden') === 'true') return false
    if (element instanceof HTMLInputElement && element.type === 'hidden') return false

    let node: Element | null = element
    while (node) {
      const style = styleOf(node)
      if (style) {
        if (style.display === 'none') return false
        if (style.visibility === 'hidden' || style.visibility === 'collapse') return false
        if (style.opacity !== '' && Number(style.opacity) === 0) return false
      }
      node = node.parentElement
    }
    if (hasLayout()) {
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 && rect.height <= 0) {
        let anyChildBox = false
        for (const child of element.children) {
          if (child.getBoundingClientRect().width > 0 || child.getBoundingClientRect().height > 0) {
            anyChildBox = true
            break
          }
        }
        if (!anyChildBox) return false
      }
    }
    return true
  }
  function isInViewport(element: Element): boolean {
    if (!hasLayout()) return true
    const rect = element.getBoundingClientRect()
    const h = window.innerHeight || document.documentElement.clientHeight || 0
    const w = window.innerWidth || document.documentElement.clientWidth || 0
    return rect.bottom > 0 && rect.right > 0 && rect.top < h && rect.left < w
  }
  function isDisabled(element: Element): boolean {
    if ((element as HTMLInputElement).disabled === true) return true
    if (element.getAttribute('aria-disabled') === 'true') return true
    const fieldset = element.closest('fieldset[disabled]')
    if (fieldset && !element.closest('fieldset[disabled] > legend:first-of-type')) return true
    return false
  }

  // --- Roles & names ---------------------------------------------------------

  function roleOf(element: Element): string {
    const explicit = element.getAttribute('role')
    if (explicit) return explicit.trim().split(/\s+/)[0] ?? ''
    const tag = element.tagName.toLowerCase()
    if (tag === 'a') return element.hasAttribute('href') ? 'link' : 'generic'
    if (tag === 'button') return 'button'
    if (tag === 'select') return (element as HTMLSelectElement).multiple ? 'listbox' : 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'summary') return 'button'
    if (tag === 'img') return 'img'
    if (tag === 'nav') return 'navigation'
    if (tag === 'main') return 'main'
    if (tag === 'table') return 'table'
    if (tag === 'form') return 'form'
    if (tag === 'ul' || tag === 'ol') return 'list'
    if (tag === 'li') return 'listitem'
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'input') {
      const type = ((element as HTMLInputElement).type || 'text').toLowerCase()
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image')
        return 'button'
      if (type === 'range') return 'slider'
      if (type === 'number') return 'spinbutton'
      if (type === 'search') return 'searchbox'
      if (type === 'hidden') return 'none'
      return 'textbox'
    }
    return 'generic'
  }

  function accessibleName(element: Element): string {
    const labelledBy = element.getAttribute('aria-labelledby')
    if (labelledBy) {
      const parts: string[] = []
      for (const id of labelledBy.trim().split(/\s+/)) {
        const ref = document.getElementById(id)
        if (ref) parts.push(visibleText(ref))
      }
      const joined = collapse(parts.join(' '))
      if (joined) return joined
    }
    const ariaLabel = element.getAttribute('aria-label')
    if (ariaLabel && collapse(ariaLabel)) return collapse(ariaLabel)

    const labelable = element as HTMLInputElement
    if (typeof labelable.labels !== 'undefined' && labelable.labels) {
      const parts: string[] = []
      for (let i = 0; i < labelable.labels.length; i += 1) {
        const label = labelable.labels[i]
        if (label) parts.push(visibleText(label))
      }
      const joined = collapse(parts.join(' '))
      if (joined) return joined
    } else if (element.id) {
      const escaped = element.id.replace(/["\\]/g, '\\$&')
      const label = document.querySelector(`label[for="${escaped}"]`)
      if (label) {
        const text = visibleText(label)
        if (text) return text
      }
    }
    const wrapping = element.closest('label')
    if (wrapping) {
      const text = visibleText(wrapping)
      if (text) return text
    }
    const placeholder = element.getAttribute('placeholder')
    if (placeholder && collapse(placeholder)) return collapse(placeholder)
    const title = element.getAttribute('title')
    if (title && collapse(title)) return collapse(title)
    const alt = element.getAttribute('alt')
    if (alt && collapse(alt)) return collapse(alt)
    if (element instanceof HTMLInputElement) {
      const type = (element.type || '').toLowerCase()
      if (type === 'submit' || type === 'button' || type === 'reset') {
        if (collapse(element.value)) return collapse(element.value)
      }
      return ''
    }
    const own = visibleText(element)
    return own.length <= 120 ? own : own.slice(0, 120)
  }

  // --- Selectors -------------------------------------------------------------

  const TEST_ID_ATTRIBUTES = [
    'data-testid',
    'data-test-id',
    'data-test',
    'data-cy',
    'data-qa',
    'data-automation-id',
  ]

  /**
   * ARIA role names the `role` locator can match. In kernel-built specs the
   * role lives in `role` and the accessible name in `value`; but targets
   * authored by a model (or a workflow saved from a conversation) sometimes
   * carry ONLY the role name in `value` ("role|textbox") — for those, value
   * is honored as the role. `generic`/`none` are excluded: they match almost
   * every element and would turn a name-based spec into noise.
   */
  const ROLE_NAME_TOKENS = new Set([
    'textbox',
    'searchbox',
    'spinbutton',
    'slider',
    'checkbox',
    'radio',
    'switch',
    'button',
    'combobox',
    'listbox',
    'option',
    'link',
    'menuitem',
    'tab',
    'img',
    'heading',
    'list',
    'listitem',
    'table',
    'form',
    'navigation',
    'main',
    'article',
    'dialog',
  ])

  function looksUnstable(value: string): boolean {
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > 64) return true
    const patterns = [
      /^[0-9]/,
      /^(?:ember|react|vue|ng|mui|css|sc|jss|radix|headlessui)[-_]?[a-z]*[-_]?\d/i,
      /^:r[0-9a-z]+:$/i,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      /^[0-9a-f]{16,}$/i,
      /\d{5,}/,
      /^[a-z0-9_-]*[a-f0-9]{6,}[a-z0-9_-]*$/i,
    ]
    return patterns.some((pattern) => pattern.test(trimmed))
  }
  function quoteAttr(value: string): string {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  function indexAmongType(element: Element): number {
    let index = 1
    let sibling = element.previousElementSibling
    while (sibling) {
      if (sibling.tagName === element.tagName) index += 1
      sibling = sibling.previousElementSibling
    }
    return index
  }
  function cssPath(element: Element): string {
    const parts: string[] = []
    let node: Element | null = element
    let depth = 0
    while (node && node.nodeType === 1 && depth < 12) {
      const tag = node.tagName.toLowerCase()
      if (tag === 'html' || tag === 'body') {
        parts.unshift(tag)
        break
      }
      if (node.id && !looksUnstable(node.id)) {
        parts.unshift(`${tag}[id=${quoteAttr(node.id)}]`)
        break
      }
      const parent: Element | null = node.parentElement
      const sameTagSiblings = parent
        ? Array.prototype.filter.call(
            parent.children,
            (child: Element) => child.tagName === node?.tagName,
          ).length
        : 1
      parts.unshift(sameTagSiblings > 1 ? `${tag}:nth-of-type(${indexAmongType(node)})` : tag)
      node = parent
      depth += 1
    }
    return parts.join(' > ')
  }

  function scoreSpec(spec: TargetSpec): number {
    const table: Record<string, number> = {
      testid: 100,
      id: 80,
      name: 70,
      role: 60,
      text: 40,
      css: 20,
    }
    let score = table[spec.how] ?? 0
    if (typeof spec.nth === 'number' && spec.nth > 0) score -= 8
    if (spec.how === 'css') score -= Math.min(15, spec.value.split('>').length)
    if (spec.how === 'text' && spec.value.length > 40) score -= 5
    return score
  }
  function serializeSpec(spec: TargetSpec): string {
    const parts = [spec.how, spec.value]
    if (spec.role) parts.push(`role=${spec.role}`)
    if (spec.tag) parts.push(`tag=${spec.tag}`)
    if (typeof spec.nth === 'number') parts.push(`nth=${spec.nth}`)
    return parts.join('|')
  }

  /**
   * Every root the kernel can query: the document plus each OPEN shadow root,
   * outermost first (shadow roots are discovered by walking hosts). A CLOSED
   * shadow root's `.shadowRoot` is null — invisible to JS by design; those
   * targets are resolved by the driver's chrome.debugger (CDP) channel.
   */
  function openRoots(): ParentNode[] {
    const roots: ParentNode[] = [document]
    const visit = (root: ParentNode): void => {
      let hosts: NodeListOf<Element>
      try {
        hosts = root.querySelectorAll('*')
      } catch {
        return
      }
      for (let i = 0; i < hosts.length; i += 1) {
        const el = hosts[i]
        if (!el) continue
        const sr = (el as HTMLElement).shadowRoot
        if (sr && sr.nodeType === 11) {
          roots.push(sr)
          visit(sr)
        }
      }
    }
    visit(document)
    return roots
  }

  function querySelectorIn(roots: ParentNode[], selector: string): Element[] {
    const out: Element[] = []
    for (const root of roots) {
      try {
        const list = root.querySelectorAll(selector)
        for (let i = 0; i < list.length; i += 1) {
          const el = list[i]
          if (el) out.push(el)
        }
      } catch {
        /* invalid selector for this root */
      }
    }
    return out
  }

  /**
   * Automa's `isXPath` rule (`/^([(/@]|id\()/`), plus our explicit `xpath:`
   * prefix. Bare XPath reaches here from Automa-style block fields such as
   * `loop-data.elementSelector`; CSS selectors never start with these tokens.
   */
  function xpathExpressionOf(selector: string): string | null {
    const trimmed = selector.trim()
    if (trimmed.startsWith('xpath:')) return trimmed.slice('xpath:'.length)
    return /^([(/@]|id\()/.test(trimmed) ? trimmed : null
  }

  /**
   * Trailing Playwright-style text qualifier: `base:has-text("needle")`.
   * The element picker's "Include innerText" option emits this shape so a CSS
   * selector can discriminate repeated rows by their visible copy. Native
   * `querySelectorAll` rejects `:has-text` outright, so every CSS query site
   * splits it off here and applies the text filter in JS. Only the trailing
   * form is recognized (what the picker builds and what the docs advertise);
   * quoting follows the CSS functional-pseudo grammar: `'` or `"`, `\"`/`\\`
   * escapes.
   */
  const HAS_TEXT_SUFFIX = /:has-text\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)$/
  function hasTextOf(selector: string): { base: string; needle: string } | null {
    const match = HAS_TEXT_SUFFIX.exec(selector)
    if (!match || match.index === 0) return null
    const raw = (match[1] ?? '').slice(1, -1)
    const needle = raw.replace(/\\(.)/g, '$1')
    if (!needle) return null
    return { base: selector.slice(0, match.index), needle }
  }
  /** `:has-text` semantics (Playwright): rendered text CONTAINS the needle, case-insensitive. */
  function elementHasText(element: Element, needle: string): boolean {
    return visibleText(element).toLowerCase().includes(needle.toLowerCase())
  }

  /** Query every open root (document + open shadow roots). */
  function safeQuery(selector: string): Element[] {
    const xpath = xpathExpressionOf(selector)
    if (xpath !== null) return xpathInRoots(openRoots(), xpath)
    const hasText = hasTextOf(selector)
    if (hasText)
      return querySelectorIn(openRoots(), hasText.base).filter((element) =>
        elementHasText(element, hasText.needle),
      )
    return querySelectorIn(openRoots(), selector)
  }

  /** Resolve an XPath in one root (7 = ORDERED_NODE_SNAPSHOT). */
  function xpathInRoots(roots: ParentNode[], xpath: string): Element[] {
    const out: Element[] = []
    for (const root of roots) {
      try {
        const doc = root.nodeType === 9 ? (root as Document) : (root as ShadowRoot).ownerDocument
        if (!doc) continue
        const result = doc.evaluate(xpath, root, null, 7, null)
        for (let i = 0; i < result.snapshotLength; i += 1) {
          const n = result.snapshotItem(i)
          if (n && (n as Node).nodeType === 1) out.push(n as Element)
        }
      } catch {
        /* bad expression in this root */
      }
    }
    return out
  }

  /**
   * Follow a shadow-host chain (each entry a CSS selector for a host within
   * its parent root) and return the final root to query inside. Returns null
   * when there is no chain (caller queries every open root), or an empty array
   * when the chain cannot be followed — notably a CLOSED shadow root, which JS
   * cannot enter (the driver routes those ops through chrome.debugger).
   */
  function descendShadowHosts(hosts: string[] | undefined): ParentNode[] | null {
    if (!hosts || hosts.length === 0) return null
    let root: ParentNode = document
    for (let i = 0; i < hosts.length; i += 1) {
      const hostSel = hosts[i] as string
      let host: Element | null = null
      try {
        host = root.querySelector(hostSel)
      } catch {
        host = null
      }
      if (!host) return []
      const sr = (host as HTMLElement).shadowRoot
      if (!sr) return [] // closed shadow root (or host changed): unreachable in-page
      root = sr
    }
    return [root]
  }

  function queryAll(spec: TargetSpec): Element[] {
    // Specs produced for CLOSED shadow-root elements are never resolvable
    // in-page; the kernel skips them so the driver routes the op through CDP.
    if (spec.how === 'cdp-shadow' || spec.closedShadow) return []
    const descended = descendShadowHosts(spec.shadowHosts)
    const roots = descended ?? openRoots()
    if (roots.length === 0) return []
    const tagPrefix = spec.tag ?? ''
    switch (spec.how) {
      case 'testid': {
        const sep = spec.value.indexOf('=')
        const attr = sep === -1 ? 'data-testid' : spec.value.slice(0, sep)
        const value = sep === -1 ? spec.value : spec.value.slice(sep + 1)
        return querySelectorIn(roots, `${tagPrefix}[${attr}=${quoteAttr(value)}]`)
      }
      case 'id':
        return querySelectorIn(roots, `${tagPrefix}[id=${quoteAttr(spec.value)}]`)
      case 'name':
        return querySelectorIn(roots, `${tagPrefix}[name=${quoteAttr(spec.value)}]`)
      case 'css':
        // XPath locators are encoded with an `xpath:` prefix by the engine
        // (Automa blocks can set findBy='xpath'); resolve them via evaluate.
        if (spec.value.startsWith('xpath:')) {
          return xpathInRoots(roots, spec.value.slice('xpath:'.length))
        }
        {
          const hasText = hasTextOf(spec.value)
          if (hasText)
            return querySelectorIn(roots, hasText.base).filter((element) =>
              elementHasText(element, hasText.needle),
            )
        }
        return querySelectorIn(roots, spec.value)
      case 'role': {
        const wanted = (spec.role ?? '').toLowerCase()
        // A spec with the role name in `value` but no `role` field ("role|
        // textbox") means "any element of this role": honor that reading so
        // model-authored targets resolve. Without this, an empty `role` made
        // the role check skip EVERY element (nothing has an empty role).
        if (!wanted && ROLE_NAME_TOKENS.has(spec.value.trim().toLowerCase())) {
          const roleWanted = spec.value.trim().toLowerCase()
          return querySelectorIn(roots, '*').filter(
            (candidate) => roleOf(candidate).toLowerCase() === roleWanted,
          )
        }
        const all = querySelectorIn(roots, '*')
        const found: Element[] = []
        for (const candidate of all) {
          if (wanted && roleOf(candidate).toLowerCase() !== wanted) continue
          if (spec.value && accessibleName(candidate) !== spec.value) continue
          found.push(candidate)
        }
        return found
      }
      case 'text': {
        const wanted = spec.value
        const all = querySelectorIn(roots, tagPrefix || '*')
        // The tightest element whose text holds: an element qualifies only when
        // none of its own descendants qualifies, so a word never resolves to the
        // page-wide container that happens to contain it.
        const tightest = (holds: (text: string) => boolean): Element[] => {
          const found: Element[] = []
          for (const candidate of all) {
            if (!holds(visibleText(candidate))) continue
            let deeper = false
            const descendants = candidate.querySelectorAll(tagPrefix || '*')
            for (let i = 0; i < descendants.length; i += 1) {
              const descendant = descendants[i]
              if (descendant && holds(visibleText(descendant))) {
                deeper = true
                break
              }
            }
            if (!deeper) found.push(candidate)
          }
          return found
        }
        const exact = tightest((text) => text === wanted)
        if (exact.length > 0) return exact
        // Round 68 replayed 19/19 steps and really saved the draft, and the one
        // unmet row was its own goal condition «文本包含 "草稿"»: the page says
        // 「草稿箱(100)」, and an exact-only text locator can never see a word it
        // abbreviated. The fallback only runs when the exact pass found NOTHING,
        // so it cannot re-point a spec that already resolved — and where the
        // looser pass matches several elements, the existing reliability layer
        // scores them and refuses on ambiguity, exactly as it does today.
        return tightest((text) => text.includes(wanted))
      }
    }
  }

  /**
   * For an element inside an OPEN shadow root, the chain of shadow hosts from
   * the document root to it (outermost first), each as a selector relative to
   * the root it lives in (cssPath stops at the shadow boundary, so each step is
   * scoped to its own root). Empty for light-DOM elements. The spec is
   * annotated with it so `queryAll` descends back into the same open roots.
   */
  function shadowHostChain(element: Element): string[] {
    const hosts: string[] = []
    let el: Element | null = element
    let root: Node = el.getRootNode ? el.getRootNode() : el.ownerDocument
    // nodeType 11 === DOCUMENT_FRAGMENT_NODE (a ShadowRoot). Walk out through
    // every shadow boundary; cssPath stops at the boundary, so each host step
    // is relative to the root it lives in.
    while (root && root.nodeType === 11) {
      const host = (root as ShadowRoot).host
      if (!host) break
      hosts.unshift(cssPath(host))
      el = host
      root = host.getRootNode ? host.getRootNode() : host.ownerDocument
    }
    void el
    return hosts
  }

  /**
   * Absolute `:nth-child` path from `body`/`html` down to `element`.
   *
   * Unique BY CONSTRUCTION (every step pins an absolute child index), which is
   * exactly what {@link cssPath} cannot promise. Used only as the fallback for
   * {@link uniqueCssPath}; returns null when the element lives in a shadow root,
   * because a CSS selector cannot cross that boundary.
   */
  function positionalPath(element: Element): string | null {
    const parts: string[] = []
    let node: Element | null = element
    while (node && node.nodeType === 1) {
      const tag = node.tagName.toLowerCase()
      if (tag === 'html' || tag === 'body') {
        parts.unshift(tag)
        break
      }
      const parent: Element | null = node.parentElement
      if (!parent) return null
      let position = 1
      let sibling = node.previousElementSibling
      while (sibling) {
        position += 1
        sibling = sibling.previousElementSibling
      }
      parts.unshift(`${tag}:nth-child(${position})`)
      node = parent
    }
    return parts.length > 0 ? parts.join(' > ') : null
  }

  /**
   * A CSS selector that matches `element` and nothing else.
   *
   * `cssPath` is preferred because it stays readable and survives a DOM shift
   * (ids, `data-testid`s, stable ancestors). It is only *aimed* at uniqueness,
   * so it is verified by re-querying; a path that still matches several
   * elements would make a `loop-elements` body act on the WRONG element every
   * iteration, silently. Falls back to the positional path, then to null.
   */
  function uniqueCssPath(element: Element): string | null {
    const preferred = cssPath(element)
    try {
      if (preferred && safeQuery(preferred).length === 1) return preferred
    } catch {
      /* unusable path (shadow boundary, bad attribute) — fall through */
    }
    const positional = positionalPath(element)
    if (!positional) return null
    try {
      return safeQuery(positional).length === 1 ? positional : null
    } catch {
      return null
    }
  }

  function specsFor(element: Element): TargetSpec[] {
    const specs: TargetSpec[] = []
    const tag = element.tagName.toLowerCase()
    const shadowHosts = shadowHostChain(element)
    const scope = (spec: TargetSpec): TargetSpec =>
      shadowHosts.length ? { ...spec, shadowHosts } : spec
    const withIndex = (raw: TargetSpec): TargetSpec => {
      const spec = scope(raw)
      const matches = queryAll(spec)
      if (matches.length <= 1) return spec
      const position = matches.indexOf(element)
      if (position <= 0) return position === 0 ? spec : { ...spec, nth: 0 }
      return { ...spec, nth: position }
    }
    for (const attribute of TEST_ID_ATTRIBUTES) {
      const value = element.getAttribute(attribute)
      if (value && value.trim()) {
        const stored = attribute === 'data-testid' ? value : `${attribute}=${value}`
        specs.push(withIndex({ how: 'testid', value: stored }))
        break
      }
    }
    if (element.id && !looksUnstable(element.id)) {
      specs.push(withIndex({ how: 'id', value: element.id }))
    }
    const name = element.getAttribute('name')
    if (name && name.trim() && !looksUnstable(name)) {
      specs.push(withIndex({ how: 'name', value: name, tag }))
    }
    const role = roleOf(element)
    const label = accessibleName(element)
    if (role && role !== 'generic' && role !== 'none' && label && label.length <= 80) {
      specs.push(withIndex({ how: 'role', value: label, role }))
    }
    const own = visibleText(element)
    if (own && own.length <= 80 && element.children.length === 0) {
      specs.push(withIndex({ how: 'text', value: own, tag }))
    }
    specs.push(withIndex({ how: 'css', value: cssPath(element) }))
    return specs
  }

  function targetFor(element: Element): Target {
    const specs = specsFor(element)
    const unique: TargetSpec[] = []
    const seen: Record<string, boolean> = {}
    for (const spec of specs) {
      const key = serializeSpec(spec)
      if (seen[key]) continue
      seen[key] = true
      unique.push(spec)
    }
    unique.sort((a, b) => scoreSpec(b) - scoreSpec(a))
    const primary = unique[0] ?? { how: 'css' as const, value: cssPath(element) }
    const label = accessibleName(element) || visibleText(element).slice(0, 60)
    const built: Target = { primary, fallbacks: unique.slice(1) }
    if (!isTopFrame) built.frameHint = frameUrl
    if (label) built.label = label
    return built
  }

  interface Resolution {
    element: Element
    matched: number
    usedSpec: string
    usedFallback: boolean
    /**
     * Set when a `rank` policy had to fall below the clean strict winner to
     * reach an element — how far down the ladder it went, and the evidence it
     * passed over. Absent means "the authored locator won on its own merits".
     */
    degrade?: {
      rung: 2 | 3 | 4
      from: string
      to: string
      matchCount: number
      candidates: { strategy: string; score: number }[]
    }
  }

  /**
   * A strict-mode refusal: the target matched, but not in a way the policy
   * lets us act on. Carries the evidence (distinct match count + the matched
   * specs and their scores) — structured fields, never a DOM dump.
   */
  interface ResolveRefusal {
    refusal: {
      code: 'LOCATOR_NOT_FOUND' | 'LOCATOR_AMBIGUOUS'
      matchCount: number
      candidates: { strategy: string; score: number }[]
      error: string
    }
  }

  type ResolveOutcome = Resolution | ResolveRefusal | null

  /**
   * The strict locator score, mirroring `lib/workflow/locator-score`
   * (identity beats position). The kernel is serialized without closures, so
   * the table lives here as a nested copy — kept intentionally small and
   * labelled so the two stay in sync:
   *   testid 100/92 · role+name 95 · stable id 90/78 · name 85 ·
   *   stable data-* 75 · text 70 · css 35 (depth demoted) · xpath 25 ·
   *   positional (nth / generated value) 10.
   */
  function strictScoreOf(spec: TargetSpec): number {
    const POSITIONAL = 10
    if (typeof spec.nth === 'number' && spec.nth > 0) return POSITIONAL
    const value = spec.value.trim()
    let base: number
    switch (spec.how) {
      case 'testid':
        base = 100
        break
      case 'role':
        // Role + accessible name; a role spec without a name matches broadly.
        base = value ? 95 : 40
        break
      case 'id':
        base = looksUnstable(value) ? POSITIONAL : 90
        break
      case 'name':
        base = looksUnstable(value) ? POSITIONAL : 85
        break
      case 'text':
        base = 70
        break
      case 'css':
        if (value.startsWith('xpath:')) return 25
        {
          // Depth demotion + unstable-class demotion, mirroring the lib scorer.
          const steps = (value.match(/[>\s]+/) ?? []).length
          base = Math.max(1, 35 - Math.min(15, steps))
          const classPattern = /\.([A-Za-z0-9_-]+)/g
          let match: RegExpExecArray | null
          while ((match = classPattern.exec(value)) !== null) {
            if (looksUnstable(match[1] ?? '')) return POSITIONAL
          }
        }
        break
      default:
        base = 0
    }
    return base
  }

  /**
   * The words the element was picked with, as the node still carries them: its
   * `text`/`role` specs (a `role` spec's value is its accessible name) and its
   * recorded label. A locator is machine-readable evidence; this is the only
   * HUMAN-READABLE evidence in the node, and so the only thing a locator match
   * can be checked against.
   */
  function identityWordsOf(target: Target): string[] {
    const words: string[] = []
    for (const spec of [target.primary, ...(target.fallbacks ?? [])]) {
      if (!spec || typeof spec.value !== 'string') continue
      if (spec.how !== 'text' && spec.how !== 'role') continue
      const word = spec.value.trim()
      if (word) words.push(word)
    }
    const label = (target as { label?: unknown }).label
    if (typeof label === 'string' && label.trim()) words.push(label.trim())
    return words
  }

  /** Whether a spec is a machine locator (as opposed to a human string). */
  function isLocatorSpec(spec: TargetSpec): boolean {
    return spec.how === 'css' || spec.how === 'id' || spec.how === 'testid' || spec.how === 'name'
  }

  /**
   * Does the element still carry the words it was chosen for?
   *
   * A locator can match exactly ONE element and still be the wrong one: a
   * positional `nth-of-type` chain that outlived a layout change pointed at
   * 草稿箱 where it was recorded on 上传图文, the run clicked straight through into
   * that drawer, and the modal then obscured every later step. Comparing the
   * match against the recorded words turns that silent misclick into something
   * the identity can overrule.
   */
  function elementCarriesWords(element: Element, words: readonly string[]): boolean {
    const haystacks = [visibleText(element).trim(), accessibleName(element).trim()].filter(
      (text) => text !== '',
    )
    for (const word of words) {
      const needle = word.toLowerCase()
      for (const hay of haystacks) {
        const text = hay.toLowerCase()
        if (text.includes(needle) || needle.includes(text)) return true
      }
    }
    return false
  }

  function resolve(target: Target | undefined): ResolveOutcome {
    if (!target) return null
    const policy = op.resolvePolicy
    const candidates: TargetSpec[] = [target.primary, ...(target.fallbacks ?? [])]
    const tried = candidates.map((spec) => serializeSpec(spec)).join(', ')
    const strict =
      policy?.mode === 'strict' &&
      (policy.ambiguity === 'score' || policy.ambiguity === 'error' || policy.ambiguity === 'rank')

    if (!strict) {
      // Two-tier resolution. A spec that matches EXACTLY ONE element is almost
      // certainly the element the user picked; a looser spec that matches many is
      // often a positional CSS path outliving a layout change, and acting on its
      // first match clicks the wrong element in silence. So an exact match
      // anywhere in the candidate list wins over an earlier multi-match, and the
      // first multi-match is remembered as the fallback — preserving the legacy
      // "first visible of many" behavior for targets with no exact spec at all.
      let loose: Resolution | null = null
      let looseAgreeing: Resolution | null = null
      let exactVetoed: Resolution | null = null
      const words = identityWordsOf(target)
      for (let index = 0; index < candidates.length; index += 1) {
        const spec = candidates[index]
        if (!spec) continue
        const all = queryAll(spec)
        if (all.length === 0) continue
        let chosen: Element | undefined
        if (typeof spec.nth === 'number') {
          chosen = all[spec.nth]
        } else {
          const visible = all.filter((element) => isVisible(element))
          chosen = visible[0] ?? all[0]
        }
        if (!chosen) continue
        const resolution: Resolution = {
          element: chosen,
          matched: all.length,
          usedSpec: serializeSpec(spec),
          usedFallback: index > 0,
        }
        // A human-string spec agrees with its own words by construction; only a
        // locator match has to be checked.
        const agrees =
          words.length === 0 || !isLocatorSpec(spec) || elementCarriesWords(chosen, words)
        if (all.length === 1) {
          if (agrees) return resolution
          // Unique, but it does not say what the node says it should say. Keep it
          // as the answer of last resort and look for a spec whose match agrees.
          if (!exactVetoed) exactVetoed = resolution
          continue
        }
        if (agrees && !looseAgreeing) looseAgreeing = resolution
        if (!loose) loose = resolution
      }
      // An agreeing-but-ambiguous element beats a unique one that contradicts the
      // recorded words; when nothing agrees, the legacy answer stands (this can
      // only ever be as wrong as it was before, never more).
      return looseAgreeing ?? exactVetoed ?? loose
    }

    // --- strict: never guess ------------------------------------------------
    // Score every matched spec; a winner must point at exactly ONE element,
    // reach minScore, and beat the runner-up by minMargin. Everything else is
    // a refusal with structured evidence.
    const matched: { spec: TargetSpec; all: Element[]; score: number; index: number }[] = []
    const union = new Set<Element>()
    for (let index = 0; index < candidates.length; index += 1) {
      const spec = candidates[index]
      if (!spec) continue
      const all = queryAll(spec)
      if (all.length === 0) continue
      matched.push({ spec, all, score: strictScoreOf(spec), index })
      for (const element of all) union.add(element)
    }
    if (union.size === 0) {
      return {
        refusal: {
          code: 'LOCATOR_NOT_FOUND',
          matchCount: 0,
          candidates: [],
          error: `定位不确定：没有任何候选命中。Tried: ${tried}`,
        },
      }
    }
    if (union.size === 1) {
      const element = union.values().next().value as Element | undefined
      const hit = element !== undefined ? matched.find((m) => m.all.includes(element)) : undefined
      if (element && hit) {
        return {
          element,
          matched: 1,
          usedSpec: serializeSpec(hit.spec),
          usedFallback: hit.index > 0,
        }
      }
    }
    const evidence = matched.map((m) => ({ strategy: serializeSpec(m.spec), score: m.score }))
    const refuse = (why: string): ResolveRefusal => ({
      refusal: {
        code: 'LOCATOR_AMBIGUOUS',
        matchCount: union.size,
        candidates: evidence,
        error: `定位不确定（${why}），拒绝在 ${union.size} 个候选中猜测。Tried: ${tried}`,
      },
    })
    if (policy?.ambiguity === 'error') return refuse('ambiguity=error')
    // Score policy: only a spec matching EXACTLY ONE element may win, and
    // only above the floor with a wide-enough margin over the runner-up.
    const minScore = typeof policy?.minScore === 'number' ? policy.minScore : 70
    const minMargin = typeof policy?.minMargin === 'number' ? policy.minMargin : 12
    const authored = serializeSpec(candidates[0]!)
    /**
     * Act on a matched candidate, tagging how far down the degradation ladder
     * the decision had to fall. Rung 1 is the clean strict winner and reports
     * nothing; 2 waives the margin, 3 waives the score floor, 4 is the legacy
     * first-visible guess.
     */
    const take = (
      hit: { spec: TargetSpec; all: Element[]; index: number },
      rung: 1 | 2 | 3 | 4,
      element?: Element,
    ): Resolution => {
      const chosen = element ?? hit.all[0]
      const usedSpec = serializeSpec(hit.spec)
      return {
        element: chosen as Element,
        matched: hit.all.length,
        usedSpec,
        usedFallback: hit.index > 0,
        ...(rung === 1
          ? {}
          : {
              degrade: {
                rung,
                from: authored,
                to: usedSpec,
                matchCount: union.size,
                candidates: evidence,
              },
            }),
      }
    }
    const eligible = matched
      .filter((m) => m.all.length === 1 && m.score >= minScore)
      .sort((a, b) => b.score - a.score || a.index - b.index)
    const rank = policy?.ambiguity === 'rank'
    if (eligible.length > 0) {
      const top = eligible[0]!
      const runnerUp = eligible[1]
      if (!runnerUp || top.score - runnerUp.score >= minMargin) return take(top, 1)
      // rung 2 — a single-element winner above the score floor; the only thing
      // missing was distance from the runner-up.
      if (rank) return take(top, 2)
      return refuse('前两名分差不足 minMargin')
    }
    if (rank) {
      // rung 3 — any candidate that provably points at ONE element, in the
      // order it was recorded: the caller's chain order is intent we can honour
      // even when our own score table dislikes the locator.
      const unique = matched.filter((m) => m.all.length === 1).sort((a, b) => a.index - b.index)[0]
      if (unique) return take(unique, 3)
      // rung 4 — the legacy resolver: the first visible match of the first spec
      // that matched anything. This is the rung that can pick the WRONG row, so
      // it is reported, never silent.
      for (const hit of matched) {
        let chosen: Element | undefined
        if (typeof hit.spec.nth === 'number') {
          chosen = hit.all[hit.spec.nth]
        } else {
          const visible = hit.all.filter((element) => isVisible(element))
          chosen = visible[0] ?? hit.all[0]
        }
        if (chosen) return take(hit, 4, chosen)
      }
    }
    return refuse('最高分不足 minScore')
  }

  /**
   * How many DISTINCT elements a target matches, counting its primary and
   * every fallback. Existence/counting questions must be answerable without an
   * ambiguity verdict, so this deliberately bypasses `resolve` and its policy.
   */
  function countTargetMatches(target: Target): number {
    const union = new Set<Element>()
    for (const spec of [target.primary, ...(target.fallbacks ?? [])]) {
      if (!spec) continue
      for (const element of queryAll(spec)) union.add(element)
    }
    return union.size
  }

  // --- Interaction helpers ---------------------------------------------------

  function scrollIntoView(element: Element): void {
    try {
      element.scrollIntoView({ block: 'center', inline: 'center' })
    } catch {
      try {
        ;(element as HTMLElement).scrollIntoView()
      } catch {
        /* nothing */
      }
    }
  }
  function describeElement(element: Element): string {
    const tag = element.tagName.toLowerCase()
    const name = accessibleName(element)
    return name ? `<${tag}> "${name}"` : `<${tag}>`
  }
  function dispatchMouse(element: Element, type: string): void {
    const rect = hasLayout()
      ? element.getBoundingClientRect()
      : ({ left: 0, top: 0, width: 0, height: 0 } as DOMRect)
    const init: MouseEventInit = {
      bubbles: true,
      cancelable: true,
      view: document.defaultView ?? undefined,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
      buttons: type === 'mouseup' || type === 'click' ? 0 : 1,
    }
    try {
      if (typeof PointerEvent === 'function' && type.startsWith('pointer')) {
        element.dispatchEvent(new PointerEvent(type, { ...init, pointerId: 1, isPrimary: true }))
        return
      }
      element.dispatchEvent(new MouseEvent(type, init))
    } catch {
      element.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }))
    }
  }
  function setControlValue(element: Element, value: string): void {
    const prototype =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : element instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value')
    if (descriptor && descriptor.set) {
      descriptor.set.call(element, value)
    } else {
      ;(element as HTMLInputElement).value = value
    }
  }
  function fireInputAndChange(element: Element): void {
    const inputEvent =
      typeof InputEvent === 'function'
        ? new InputEvent('input', { bubbles: true, cancelable: false })
        : new Event('input', { bubbles: true })
    element.dispatchEvent(inputEvent)
    element.dispatchEvent(new Event('change', { bubbles: true }))
  }
  function focusElement(element: Element): void {
    try {
      ;(element as HTMLElement).focus({ preventScroll: true })
    } catch {
      try {
        ;(element as HTMLElement).focus()
      } catch {
        /* not focusable */
      }
    }
  }

  /**
   * The LIVE value of one form control — what the user (or a previous step) has
   * actually put there, not the HTML `value` attribute, which stays at its
   * default and would report stale content.
   *
   * Per-type on purpose, mirroring the bulk `read_form` op so a workflow can
   * read one field or all of them and get the same shapes:
   *   - checkbox → boolean (`checked`)
   *   - radio    → its value when selected, '' when not (an unselected radio's
   *                value means nothing)
   *   - select   → the value, or an array when `multiple`
   *   - textarea / input / contenteditable → the text
   *
   * @returns the value, or null when the element is not something you can read
   *   a value from (the caller turns that into a precise error).
   */
  function readControlValue(element: Element): string | boolean | string[] | null {
    if (element instanceof HTMLTextAreaElement) return element.value
    if (element instanceof HTMLSelectElement) {
      return element.multiple
        ? Array.prototype.slice
            .call(element.selectedOptions)
            .map((option: HTMLOptionElement) => option.value)
        : element.value
    }
    if (element instanceof HTMLInputElement) {
      const type = (element.type || 'text').toLowerCase()
      if (type === 'checkbox') return element.checked
      if (type === 'radio') return element.checked ? element.value : ''
      if (type === 'file') return null
      return element.value
    }
    const editable = element.getAttribute('contenteditable')
    if (editable === '' || editable === 'true') return (element.textContent ?? '').trim()
    return null
  }

  /** One-line preview of a read value, for the op's `note`. */
  function readPreview(value: string | boolean | string[]): string {
    if (typeof value === 'boolean') return value ? '已勾选 (true)' : '未勾选 (false)'
    if (Array.isArray(value)) return value.length ? value.join(', ') : '(空)'
    return value === '' ? '(空)' : value
  }

  // --- Control writers -------------------------------------------------------
  //
  // The write half of `fill` / `select_option` / `set_checkbox`, factored out of
  // those branches so the batched `fill_form` op drives the SAME code. A second
  // copy would be a form that fills differently depending on how the caller
  // asked. Focus, the disabled check and the contenteditable path deliberately
  // stay at the call sites (they differ per op); these write and nothing else.

  /**
   * Text into an input/textarea. Assumes the element is not a rich editor.
   * `append` keeps the existing content (`fill`'s `clear: false`); the batch
   * op always replaces.
   */
  function writeTextControl(element: Element, value: string, append: boolean): OpResult {
    const isField =
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    if (!isField)
      return fail(`${describeElement(element)} is not a text field, select, or textarea.`)
    if (element instanceof HTMLInputElement) {
      const type = (element.type || 'text').toLowerCase()
      if (type === 'checkbox' || type === 'radio')
        return fail(`${describeElement(element)} is a ${type}; use set_checkbox.`)
      if (type === 'file') return fail('File inputs cannot be filled by an extension.')
    }
    const current = String((element as HTMLInputElement).value ?? '')
    if (append) {
      setControlValue(element, `${current}${value}`)
      fireInputAndChange(element)
      return { ...base(), ok: true, found: true }
    }
    // Content already equal to the target: do NOT clear-and-retype. The
    // forms fill then never wipes content an earlier step (an AI agent, a
    // previous fill, the page itself) already wrote correctly.
    if (value !== '' && current === value) {
      return {
        ...base(),
        ok: true,
        found: true,
        note: '字段内容已是目标值，跳过填写（不清空已填写内容）',
      }
    }
    setControlValue(element, value)
    fireInputAndChange(element)
    return { ...base(), ok: true, found: true }
  }

  /** Select the given options (single or multiple) and fire the events. */
  function applyChosenOptions(
    element: HTMLSelectElement,
    chosen: readonly HTMLOptionElement[],
  ): OpResult {
    focusElement(element)
    if (element.multiple) {
      for (let i = 0; i < element.options.length; i += 1) {
        const option = element.options[i]
        if (option) option.selected = chosen.indexOf(option) !== -1
      }
    } else {
      const first = chosen[0]
      if (first) setControlValue(element, first.value)
    }
    fireInputAndChange(element)
    return { ...base(), ok: true, found: true }
  }

  /** Match wanted values/labels against a `<select>` and choose the winner(s). */
  function chooseOptionByLabel(element: Element, wanted: readonly string[]): OpResult {
    if (!(element instanceof HTMLSelectElement))
      return fail(`${describeElement(element)} is not a <select>.`)
    const available: string[] = []
    const chosen: HTMLOptionElement[] = []
    for (let i = 0; i < element.options.length; i += 1) {
      const option = element.options[i]
      if (!option) continue
      const label = collapse(option.textContent ?? '')
      available.push(label || option.value)
      if (wanted.indexOf(option.value) !== -1 || wanted.indexOf(label) !== -1) chosen.push(option)
    }
    if (chosen.length === 0)
      return fail(`No option matched ${JSON.stringify(wanted)}. Available: ${available.join(', ')}`)
    return applyChosenOptions(element, chosen)
  }

  /** Check or uncheck a checkbox / radio (a click, so page handlers run). */
  function writeCheckControl(element: Element, desired: boolean): OpResult {
    const input = element as HTMLInputElement
    const type = (input.type || '').toLowerCase()
    if (type !== 'checkbox' && type !== 'radio')
      return fail(`${describeElement(element)} is not a checkbox or radio.`)
    if (isDisabled(element)) return fail(`${describeElement(element)} is disabled.`)
    if (input.checked === desired)
      return { ...base(), ok: true, found: true, note: 'already in desired state' }
    ;(element as HTMLElement).click()
    const ok = input.checked === desired
    return {
      ...base(),
      ok,
      found: true,
      ...(ok ? {} : { error: 'The control did not change state.' }),
    }
  }

  /**
   * Which checked state a caller asked for on a checkbox or radio.
   *
   * Two shapes arrive in practice: a boolean, and the option's OWN text — a model
   * that mirrors what `form_fields` showed it. The second is unambiguous only for a
   * radio, whose ref already names the choice. Coercing anything else to `false`
   * would silently UNCHECK a field, and the read-back compares against that same
   * value, so the batch would report a field it never filled.
   */
  function checkableWanted(
    element: Element,
    kind: 'checkbox' | 'radio',
    value: string | string[] | boolean,
  ): { checked: boolean } | { error: string } {
    if (typeof value === 'boolean') return { checked: value }
    const text = collapse(Array.isArray(value) ? value.join(' ') : String(value ?? ''))
    if (/^(true|false)$/i.test(text)) return { checked: text.toLowerCase() === 'true' }
    if (text === '') return { checked: false }
    if (kind === 'radio') {
      const name = accessibleName(element)
      const own = String((element as HTMLInputElement).value ?? '')
      const choiceName = name || own
      const lowered = text.toLowerCase()
      if (lowered === collapse(own).toLowerCase() || lowered === choiceName.toLowerCase())
        return { checked: true }
      return {
        error: `A radio is chosen by its ref: pass true on the ref of the option you want (this ref is "${choiceName}", the value you passed was "${text}").`,
      }
    }
    return { error: `A checkbox wants true or false (the value you passed was "${text}").` }
  }

  /** Which verification rule an element needs, derived from the element itself. */
  function fieldKindOf(
    element: Element,
  ): 'text' | 'select' | 'checkbox' | 'radio' | 'password' | 'other' {
    if (element instanceof HTMLSelectElement) return 'select'
    if (element instanceof HTMLInputElement) {
      const type = (element.type || 'text').toLowerCase()
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'password') return 'password'
      return 'text'
    }
    if (element instanceof HTMLTextAreaElement) return 'text'
    return 'other'
  }

  /** Visible labels of the selected options — the caller often names labels. */
  function selectedOptionText(element: HTMLSelectElement): string[] {
    const out: string[] = []
    for (let i = 0; i < element.options.length; i += 1) {
      const option = element.options[i]
      if (option && option.selected) out.push(collapse(option.textContent ?? '') || option.value)
    }
    return out
  }

  /**
   * Does the control's LIVE value match what the batch asked for?
   *
   * Compared in page rather than by shipping values back: a password must never
   * travel into the transcript, and only the page knows an option's label. The
   * rules are the ones real pages drift on — a `<select>` stores a VALUE while
   * callers pass the visible LABEL, a multi-select stores a set, and text
   * round-trips through whitespace collapsing.
   */
  function fieldMatchesWanted(element: Element, wanted: string | string[] | boolean): boolean {
    const kind = fieldKindOf(element)
    if (kind === 'checkbox' || kind === 'radio') {
      // The SAME rule as the write, so a value the writer refused can never be
      // "verified" by accident.
      const desired = checkableWanted(element, kind, wanted)
      if ('error' in desired) return false
      return (element as HTMLInputElement).checked === desired.checked
    }
    const accepted = Array.isArray(wanted) ? wanted.map(String) : [String(wanted ?? '')]
    if (kind === 'select' && element instanceof HTMLSelectElement) {
      const stored = element.multiple
        ? Array.prototype.slice
            .call(element.selectedOptions)
            .map((option: HTMLOptionElement) => option.value)
        : [element.value]
      const labels = selectedOptionText(element)
      return accepted.every(
        (wish) => stored.indexOf(wish) !== -1 || labels.indexOf(collapse(wish)) !== -1,
      )
    }
    const read = readControlValue(element)
    if (read === null || typeof read !== 'string') return false
    const actual = collapse(read)
    return accepted.every((wish) => collapse(wish) === actual)
  }

  /** Short, transcript-safe preview of a value; secrets report only their length. */
  function previewValue(value: string | string[] | boolean, secret: boolean): string {
    if (secret) return typeof value === 'string' ? `${value.length} chars (hidden)` : String(value)
    const text = Array.isArray(value) ? value.join(', ') : String(value ?? '')
    return text.length > 80 ? `${text.slice(0, 80)}…` : text
  }

  /**
   * Resolve one bulk field's locator. Bulk ops carry no single `op.target`, so
   * the per-field failure is reported as text rather than as the op's own
   * not-found result — one stale field must not fail the whole batch.
   */
  function resolveBulkTarget(target: Target | undefined): { element: Element } | { error: string } {
    const resolution = resolve(target)
    if (resolution && !('refusal' in resolution)) return { element: resolution.element }
    return {
      error:
        resolution && 'refusal' in resolution
          ? resolution.refusal.error
          : 'No element matched this locator.',
    }
  }

  /**
   * Write one bulk field, routed by what the element IS. The caller never
   * declares a kind, which is what keeps a batch of mixed text fields, dropdowns
   * and checkboxes down to two schema lines.
   */
  function writeBulkField(
    element: Element,
    kind: 'text' | 'select' | 'checkbox' | 'radio' | 'password' | 'other',
    value: string | string[] | boolean,
  ): OpResult {
    if (kind === 'select')
      return chooseOptionByLabel(
        element,
        Array.isArray(value) ? value.map(String) : [String(value ?? '')],
      )
    if (kind === 'checkbox' || kind === 'radio') {
      const wanted = checkableWanted(element, kind, value)
      if ('error' in wanted) return fail(wanted.error)
      return writeCheckControl(element, wanted.checked)
    }
    focusElement(element)
    return writeTextControl(
      element,
      Array.isArray(value)
        ? value.join('\n')
        : typeof value === 'boolean'
          ? String(value)
          : String(value ?? ''),
      false,
    )
  }

  // --- Simulated typing (stateful rich editors) ------------------------------
  //
  // DraftJS editors (Zhihu articles, Medium…) keep their content in React
  // state: writing `textContent` paints the pixels but the editor's internal
  // EditorState still says "empty", so word counts stay 0 and publish buttons
  // stay disabled. The sequence a real keypress produces is what such editors
  // listen for: Chrome fires a legacy `textInput` TextEvent per insertion
  // (React's BeforeInputEventPlugin turns it into DraftJS's onBeforeInput),
  // modern editors (Lexical/Slate/ProseMirror) read `beforeinput` instead, and
  // Enter/Backspace handling is driven by `keydown`. These helpers replay that
  // sequence; `typeIntoEditable` verifies the editor actually changed and
  // reports `registered: false` so the driver can escalate to CDP trusted
  // keyboard input when it did not.

  function keyCodeForKey(key: string): number {
    const named: Record<string, number> = {
      Backspace: 8,
      Tab: 9,
      Enter: 13,
      Shift: 16,
      Control: 17,
      Alt: 18,
      Escape: 27,
      ' ': 32,
      PageUp: 33,
      PageDown: 34,
      End: 35,
      Home: 36,
      ArrowLeft: 37,
      ArrowUp: 38,
      ArrowRight: 39,
      ArrowDown: 40,
      Insert: 45,
      Delete: 46,
    }
    if (named[key] !== undefined) return named[key]
    if (key.length === 1) {
      const code = key.toUpperCase().charCodeAt(0)
      return code >= 32 && code <= 126 ? code : 0
    }
    return 0
  }

  function codeForKey(key: string): string {
    if (/^[a-zA-Z]$/.test(key)) return `Key${key.toUpperCase()}`
    if (/^[0-9]$/.test(key)) return `Digit${key}`
    return key
  }

  /**
   * Dispatch a KeyboardEvent that carries the legacy `keyCode`/`which` fields.
   * DraftJS's key handling reads `e.which`; Chrome honors the deprecated init
   * fields but jsdom (and some pages' wrappers) do not, so they are forced onto
   * the instance when missing.
   */
  /**
   * `Control+A` into the key Chrome would report plus the modifier flags.
   *
   * The `press-key` block's catalog value is a combo string, and dispatching it
   * whole gave the page `key === 'Control+A'` with no modifiers set — the
   * shortcut never fired for any listener.
   */
  function parseKeyCombo(key: string): {
    key: string
    modifiers: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean }
  } {
    const parts = key.split('+')
    const modifiers: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean } = {}
    if (parts.length < 2 || key === '+') return { key, modifiers }
    for (const part of parts.slice(0, -1)) {
      const name = part.trim().toLowerCase()
      if (name === 'control' || name === 'ctrl') modifiers.ctrl = true
      else if (name === 'shift') modifiers.shift = true
      else if (name === 'alt' || name === 'option') modifiers.alt = true
      else if (name === 'meta' || name === 'command' || name === 'cmd') modifiers.meta = true
    }
    let main = (parts[parts.length - 1] ?? key).trim()
    // A real keydown reports a bare letter lowercase unless Shift is held.
    if (/^[a-z]$/i.test(main))
      main = modifiers.shift === true ? main.toUpperCase() : main.toLowerCase()
    return { key: main, modifiers }
  }

  function dispatchKey(
    element: Element,
    type: string,
    key: string,
    modifiers: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean } = {},
  ): void {
    const keyCode = keyCodeForKey(key)
    const init: KeyboardEventInit = {
      key,
      code: codeForKey(key),
      bubbles: true,
      cancelable: true,
      view: document.defaultView ?? undefined,
      ctrlKey: modifiers.ctrl === true,
      metaKey: modifiers.meta === true,
      shiftKey: modifiers.shift === true,
      altKey: modifiers.alt === true,
      keyCode,
      charCode: type === 'keypress' && keyCode ? keyCode : 0,
    }
    const event = new KeyboardEvent(type, init)
    if (keyCode) {
      if (event.keyCode !== keyCode) Object.defineProperty(event, 'keyCode', { value: keyCode })
      if (event.which !== keyCode) Object.defineProperty(event, 'which', { value: keyCode })
    }
    element.dispatchEvent(event)
  }

  /**
   * Build the insertion events for one chunk of text. `beforeinput` for modern
   * editors, `textInput` for the React/DraftJS pipeline. Both constructors can
   * be missing (jsdom), so degrade to a plain Event carrying `data`.
   */
  function makeDataEvent(type: string, data: string): Event {
    const init = { data, bubbles: true, cancelable: true }
    if (type === 'textInput') {
      try {
        const Ctor = (
          window as unknown as {
            TextEvent?: new (t: string, i: typeof init) => Event
          }
        ).TextEvent
        if (typeof Ctor === 'function') return new Ctor(type, init)
      } catch {
        /* fall through */
      }
    }
    try {
      if (typeof InputEvent === 'function') {
        const event = new InputEvent(type, { ...init, inputType: 'insertText' })
        if ((event as InputEvent).data === data) return event
      }
    } catch {
      /* fall through */
    }
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'data', { value: data })
    return event
  }

  /** Dispatch one chunk through both event families editors listen for. */
  function insertTextEvents(element: Element, text: string): void {
    element.dispatchEvent(makeDataEvent('beforeinput', text))
    element.dispatchEvent(makeDataEvent('textInput', text))
  }

  function placeCaretAtEnd(element: HTMLElement): void {
    const selection = window.getSelection()
    if (!selection) return
    try {
      const range = document.createRange()
      range.selectNodeContents(element)
      range.collapse(false)
      selection.removeAllRanges()
      selection.addRange(range)
    } catch {
      /* editor without selection support */
    }
  }

  function selectAllContents(element: HTMLElement): void {
    const selection = window.getSelection()
    if (!selection) return
    try {
      const range = document.createRange()
      range.selectNodeContents(element)
      selection.removeAllRanges()
      selection.addRange(range)
    } catch {
      /* ignore */
    }
  }

  /** Whitespace-free form, so paragraph/block restructuring cannot break the comparison. */
  function stripWhitespace(text: string): string {
    return text.replace(/\s+/g, '')
  }

  /** A document.querySelector path for the element, for the driver's CDP fallback. */
  function cssPathOf(element: Element): string {
    const parts: string[] = []
    let node: Element | null = element
    while (node && node !== document.documentElement && parts.length < 8) {
      if (node.id && /^[A-Za-z][\w-]*$/.test(node.id)) {
        parts.unshift(`#${node.id}`)
        break
      }
      const tag = node.tagName.toLowerCase()
      let nth = 1
      let sibling: Element | null = node
      while ((sibling = sibling.previousElementSibling)) nth += 1
      parts.unshift(`${tag}:nth-of-type(${nth})`)
      node = node.parentElement
    }
    if (parts.length === 0) return 'body'
    return (parts[0] ?? '').startsWith('#') ? parts.join(' > ') : `body > ${parts.join(' > ')}`
  }

  /**
   * Fill a contenteditable through simulated key events, then verify the
   * editor registered the input. Returns `ok: false` with
   * `data.registered: false` + `data.cssPath` when it did not, which the
   * driver escalates to CDP trusted keyboard input.
   *
   * DraftJS flushes its pending beforeInput state on the next React commit,
   * so every insertion is followed by a short wait: the Enter that splits the
   * next paragraph must observe the updated caret, not the stale one.
   */
  async function typeIntoEditable(
    element: HTMLElement,
    value: string,
    clear: boolean,
  ): Promise<OpResult> {
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
    const readEditorText = (): string => {
      const html = element as HTMLElement
      if (typeof html.innerText === 'string' && html.innerText.length > 0) return html.innerText
      return element.textContent ?? ''
    }

    try {
      focusElement(element)
      // Already-correct content: skip the clear+retype entirely. Clearing a
      // stateful editor that already holds the target text risks LOSING it
      // (some editors drop simulated input after an internal-state clear),
      // and an equal re-type is a no-op anyway — "已填写的内容" survives.
      if (clear && value !== '' && stripWhitespace(readEditorText()) === stripWhitespace(value)) {
        return {
          ...base(),
          ok: true,
          found: true,
          note: '编辑器内容已是目标文本，跳过填写（不清空已填写内容）',
          data: { contenteditable: true, registered: true, cssPath: cssPathOf(element) },
        }
      }
      if (clear) {
        // 1) The editor's own keybinding path: ctrl/meta+A then Backspace
        //    operate on the internal selection (DraftJS and friends).
        dispatchKey(element, 'keydown', 'a', { ctrl: true, meta: true })
        dispatchKey(element, 'keyup', 'a', { ctrl: true, meta: true })
        await sleep(30)
        // 2) The generic path: a DOM selection (selectionchange syncs the
        //    editor's internal caret) + a Backspace keydown.
        selectAllContents(element)
        await sleep(30)
        dispatchKey(element, 'keydown', 'Backspace')
        dispatchKey(element, 'keyup', 'Backspace')
        await sleep(60)
        // 3) Legacy editors that only react to execCommand.
        if (stripWhitespace(readEditorText()) !== '') {
          selectAllContents(element)
          try {
            document.execCommand?.('delete')
          } catch {
            /* unsupported */
          }
          await sleep(60)
        }
      }
      placeCaretAtEnd(element)
      // Let selectionchange handlers sync the editor's internal caret with
      // the DOM selection just placed.
      await sleep(60)

      const paragraphs = value.split('\n')
      for (let i = 0; i < paragraphs.length; i += 1) {
        if (i > 0) {
          // Editors split blocks on keydown Enter (DraftJS: 'split-block').
          dispatchKey(element, 'keydown', 'Enter')
          dispatchKey(element, 'keyup', 'Enter')
          await sleep(30)
        }
        const paragraph = paragraphs[i] ?? ''
        if (!paragraph) continue
        insertTextEvents(element, paragraph)
        await sleep(30)
      }
      // Keep the legacy "set value + input event" contract for editors that
      // only watch those (harmless for React/DraftJS).
      fireInputAndChange(element)
      await sleep(100)

      const expected = stripWhitespace(value)
      const verify = (): boolean => {
        const actual = stripWhitespace(readEditorText())
        if (expected === '') return actual === ''
        return clear ? actual === expected : actual.endsWith(expected)
      }
      let registered = verify()
      if (!registered) {
        // Slow React commits / debounced editors get one more chance.
        await sleep(250)
        registered = verify()
      }

      const data = {
        contenteditable: true,
        registered,
        cssPath: cssPathOf(element),
        textAfter: collapse(readEditorText()).slice(0, 120),
      }
      if (registered) {
        return {
          ...base(),
          ok: true,
          found: true,
          note: `已模拟键盘输入 ${Array.from(value).length} 字`,
          data,
        }
      }
      return {
        ...base(),
        ok: false,
        found: true,
        error: '编辑器未接受模拟输入（内部状态未更新，字数仍为 0）。将尝试通过受信任键盘输入重试。',
        data,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return fail(`模拟键盘输入失败: ${message}`)
    }
  }
  function mayNavigate(element: Element): boolean {
    const tag = element.tagName.toLowerCase()
    if (tag === 'a' && element.hasAttribute('href')) {
      const href = element.getAttribute('href') ?? ''
      return !href.startsWith('#') && !href.toLowerCase().startsWith('javascript:')
    }
    if (element instanceof HTMLInputElement && element.type === 'submit') return true
    if (element instanceof HTMLButtonElement) {
      const type = (element.getAttribute('type') ?? 'submit').toLowerCase()
      return type === 'submit' && element.form !== null
    }
    return false
  }
  function occludedBy(element: Element): Element | null {
    if (!hasLayout() || typeof document.elementFromPoint !== 'function') return null
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const top = document.elementFromPoint(x, y)
    if (!top || top === element) return null
    // Light-DOM containment: the hit target is the element or an ancestor/
    // descendant of it in the same tree.
    if (element.contains(top) || top.contains(element)) return null
    // Shadow DOM: elementFromPoint returns the LIGHT-DOM shadow HOST, never the
    // shadowed element beneath. The hit reaches `element` when element is on
    // the hit test's composed path (open shadow), or the hit host is any host
    // in element's own host chain.
    const elementRoot = element.getRootNode ? element.getRootNode() : element.ownerDocument
    if (elementRoot && (elementRoot as ShadowRoot).nodeType === 11) {
      try {
        const path =
          typeof document.elementsFromPoint === 'function'
            ? document.elementsFromPoint(x, y)
            : [top]
        for (let i = 0; i < path.length; i += 1) {
          if (path[i] === element) return null
        }
      } catch {
        /* fall through to host-chain check */
      }
      let root: Node = elementRoot
      while (root && (root as ShadowRoot).nodeType === 11) {
        const host = (root as ShadowRoot).host
        if (host === top) return null
        root = host && host.getRootNode ? host.getRootNode() : host?.ownerDocument
      }
    }
    return top
  }

  /**
   * Is a RUNNING animation on the element or one of its ancestors still able
   * to move the element's rect? An entry transition mid-flight is exactly the
   * case the driver's two-sample stability check exists to wait out; when
   * nothing on the chain animates geometry, that check is pure cost (one extra
   * injection + 120 ms). The walk covers the element's OWN chain only: the
   * kernel's click dispatches the event ON the element, so a sibling's layout
   * shift cannot make the event miss its target — and an unrelated subtree's
   * infinite spinner must not veto the fast path forever.
   */
  function animatesGeometry(element: Element): boolean {
    const GEOMETRY =
      /^(transform|translate|scale|rotate|width|height|inline-size|block-size|top|left|right|bottom|inset|margin|padding|position|flex|gap|font-size|line-height|zoom|grid-template)/
    let node: Element | null = element
    for (let hops = 0; node && hops <= 8; hops += 1) {
      const animations = typeof node.getAnimations === 'function' ? node.getAnimations() : []
      for (let i = 0; i < animations.length; i += 1) {
        const animation = animations[i]
        if (!animation || animation.playState !== 'running') continue
        // Duck-typed KeyframeEffect: the isolated world has the global, but a
        // non-keyframe effect (nothing the kernel animates today) must not
        // throw the probe.
        const effect = animation.effect as { getKeyframes?: () => Array<{ property?: string }> }
        if (!effect || typeof effect.getKeyframes !== 'function') continue
        let frames: Array<{ property?: string }>
        try {
          frames = effect.getKeyframes()
        } catch {
          continue
        }
        for (let j = 0; j < frames.length; j += 1) {
          const property = frames[j]?.property
          if (property && GEOMETRY.test(property)) return true
        }
      }
      node = node.parentElement
    }
    return false
  }

  // --- Snapshot --------------------------------------------------------------

  /**
   * Result-based progress digest (spec R1): URL + interactive controls + text.
   *
   * Deliberately EXCLUDES scroll position: scrolling without revealing new
   * content must not look like progress. Values are hashed, never returned, and
   * a password field contributes nothing so its digest cannot leak a secret.
   */
  function progressSignature(): string {
    const hash = (text: string): string => {
      let value = 0x811c9dc5
      for (let i = 0; i < text.length; i += 1) {
        value ^= text.charCodeAt(i)
        value = Math.imul(value, 0x01000193) >>> 0
      }
      return value.toString(16).padStart(8, '0')
    }
    const controls = document.querySelectorAll(
      'a,button,input,select,textarea,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="tab"],[contenteditable="true"]',
    )
    const parts: string[] = []
    const limit = Math.min(controls.length, 200)
    for (let i = 0; i < limit; i += 1) {
      const element = controls[i] as HTMLElement & {
        value?: string
        checked?: boolean
      }
      const type = (element.getAttribute('type') ?? '').toLowerCase()
      const name = (
        element.getAttribute('aria-label') ??
        element.getAttribute('name') ??
        element.textContent ??
        ''
      )
        .trim()
        .slice(0, 80)
      const value = type === 'password' ? '' : String(element.value ?? '').slice(0, 80)
      parts.push(
        [
          element.tagName,
          element.getAttribute('role') ?? '',
          type,
          name,
          value,
          element.hasAttribute('disabled') ? '1' : '0',
          element.checked ? '1' : '0',
        ].join('\u0001'),
      )
    }
    const text = document.body ? (document.body.textContent ?? '') : ''
    const capped = text.length > 50_000 ? text.slice(0, 50_000) : text
    return [
      location.href,
      document.readyState,
      String(text.length),
      hash(capped),
      hash(parts.join('\u0002')),
    ].join('|')
  }

  function buildSnapshot(maxChars: number, maxElements: number): PageSnapshot {
    const interactiveSelector = [
      'a[href]',
      'button',
      'input',
      'select',
      'textarea',
      'summary',
      '[role]',
      '[tabindex]',
      '[contenteditable="true"]',
      '[onclick]',
    ].join(', ')

    const seen: Element[] = []
    for (const candidate of safeQuery(interactiveSelector)) {
      const role = roleOf(candidate)
      if (role === 'none' || role === 'presentation') continue
      if (!isVisible(candidate)) continue
      if (seen.indexOf(candidate) !== -1) continue
      seen.push(candidate)
    }

    // Second pass: clickable text leaves. Plain divs/spans wired to JS clicks
    // (an "upload" affordance is rarely a real <button>) are invisible to the
    // selector list above. A leaf whose rendered text is non-empty and whose
    // computed cursor is pointer is the best in-page click signal; append these
    // AFTER the standard set (real controls keep priority) and skip any already
    // inside a captured element (a <span> inside a <button> duplicates it).
    for (const el of safeQuery('*')) {
      if (el.children.length !== 0) continue
      const style = styleOf(el)
      if (!style || style.cursor !== 'pointer') continue
      const own = visibleText(el)
      if (!own || own.length > 80) continue
      if (seen.indexOf(el) !== -1) continue
      let ancestor: Element | null = el.parentElement
      let insideSeen = false
      while (ancestor) {
        if (seen.indexOf(ancestor) !== -1) {
          insideSeen = true
          break
        }
        ancestor = ancestor.parentElement
      }
      if (insideSeen) continue
      seen.push(el)
    }

    const elements: SnapshotElement[] = []
    const limit = Math.max(1, maxElements)
    for (let i = 0; i < seen.length && elements.length < limit; i += 1) {
      const element = seen[i]
      if (!element) continue
      const tag = element.tagName.toLowerCase()
      const input = element as HTMLInputElement
      const type = tag === 'input' ? (input.type || 'text').toLowerCase() : undefined
      const entry: SnapshotElement = {
        ref: `e${elements.length + 1}`,
        role: roleOf(element),
        name: accessibleName(element),
        tag,
        inViewport: isInViewport(element),
        target: targetFor(element),
      }
      if (type) entry.type = type
      if (type !== 'password' && (tag === 'input' || tag === 'textarea' || tag === 'select')) {
        const value = String(input.value ?? '')
        if (value) entry.value = value.length > 120 ? `${value.slice(0, 120)}…` : value
      }
      const placeholder = collapse(element.getAttribute('placeholder') ?? '')
      if (placeholder && placeholder !== entry.name) entry.placeholder = placeholder
      if (tag === 'a') {
        const href = (element as HTMLAnchorElement).href
        if (href) entry.href = href.length > 200 ? `${href.slice(0, 200)}…` : href
      }
      if (isDisabled(element)) entry.disabled = true
      if ((element as HTMLInputElement).required) entry.required = true
      if (type === 'checkbox' || type === 'radio') entry.checked = input.checked === true
      elements.push(entry)
    }

    const refByElement = new Map<Element, string>()
    for (let i = 0; i < elements.length; i += 1) {
      const element = seen[i]
      const entry = elements[i]
      if (element && entry) refByElement.set(element, entry.ref)
    }

    const forms: PageSnapshot['forms'] = []
    for (const form of safeQuery('form')) {
      if (!isVisible(form)) continue
      const fields: PageSnapshot['forms'][number]['fields'] = []
      // Form controls can live in light DOM or in an open shadow root within
      // the form's subtree; gather from every open root and keep only those
      // inside this form's composed subtree (the form itself, or a field whose
      // host chain leads up to it).
      const controls: Element[] = []
      for (const ctrl of querySelectorIn(openRoots(), 'input, select, textarea')) {
        if (form.contains(ctrl)) {
          controls.push(ctrl)
          continue
        }
        // Field inside a shadow root contained in the form: walk host chain.
        let hostNode: Node | null = ctrl.getRootNode ? ctrl.getRootNode() : ctrl.ownerDocument
        let within = false
        while (hostNode && (hostNode as ShadowRoot).nodeType === 11) {
          const h: Element | null = (hostNode as ShadowRoot).host
          if (h && form.contains(h)) {
            within = true
            break
          }
          hostNode = h ? (h.getRootNode ? h.getRootNode() : h.ownerDocument) : null
        }
        if (within) controls.push(ctrl)
      }
      for (let i = 0; i < controls.length; i += 1) {
        const control = controls[i]
        if (!control || !isVisible(control)) continue
        const ref = refByElement.get(control)
        if (!ref) continue
        const tag = control.tagName.toLowerCase()
        const field: PageSnapshot['forms'][number]['fields'][number] = {
          ref,
          label: accessibleName(control),
          tag,
        }
        if (tag === 'input')
          field.type = ((control as HTMLInputElement).type || 'text').toLowerCase()
        if ((control as HTMLInputElement).required) field.required = true
        if (control instanceof HTMLSelectElement) {
          const options: string[] = []
          for (let o = 0; o < control.options.length; o += 1) {
            const option = control.options[o]
            if (option) options.push(collapse(option.textContent ?? '') || option.value)
          }
          field.options = options
        }
        fields.push(field)
      }
      if (fields.length > 0) {
        forms.push({
          name: form.getAttribute('name') ?? form.id ?? accessibleName(form),
          fields,
        })
      }
    }

    const body = document.body ?? document.documentElement
    const rawText = body ? visibleText(body) : ''
    const { text, truncated } = truncateText(rawText, Math.max(200, maxChars))
    const selection = collapse(window.getSelection()?.toString() ?? '')

    return {
      url: location.href,
      title: document.title,
      text,
      truncated,
      selection,
      elements,
      elementsTruncated: seen.length > elements.length,
      frameUrl,
      isTopFrame,
      forms,
      scrollHeight: document.documentElement.scrollHeight,
      scrollY: window.scrollY,
      viewportHeight: window.innerHeight,
    }
  }

  // --- Capture (full-page / element) -----------------------------------------

  /**
   * Renders a DOM node (the document or a matched element) to a PNG data URL by
   * serializing it into an `<svg><foreignObject>`, drawing that into a canvas,
   * and reading `toDataURL`. Returns `null` when the target is missing or the
   * canvas is tainted (e.g. cross-origin images without CORS).
   *
   * Media content bypasses the serialization entirely: an `<img>` resolves to
   * its source URL, a `<canvas>` (its own bitmap is not part of the DOM
   * serialization) and text-less containers wrapping one resolve to real
   * pixels — see the media branch below.
   *
   * Element lookup prefers `op.target` (the kernel resolver — pierces open
   * shadow roots, honors fallback specs) and falls back to the raw
   * `op.value` CSS selector. When the element is missing, `op.waitFor` polls
   * up to that many milliseconds before failing — workflow ocr blocks run
   * right after page load, where captcha images often render late.
   */
  async function captureNode(op: Op): Promise<OpResult> {
    const selector = op.value ? String(op.value) : ''
    const waitMs = typeof op.waitFor === 'number' && op.waitFor > 0 ? op.waitFor : 0
    const findHost = (): HTMLElement | null => {
      if (op.target) {
        const resolution = resolve(op.target)
        if (resolution && !('refusal' in resolution)) return resolution.element as HTMLElement
      }
      if (selector) return (document.querySelector(selector) as HTMLElement | null) ?? null
      // No selector → the whole page, like before.
      return document.documentElement
    }
    let host = findHost()
    if (!host && waitMs > 0) {
      const deadline = Date.now() + waitMs
      while (!host && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150))
        host = findHost()
      }
    }
    if (!host) {
      return {
        ...base(),
        ok: false,
        found: false,
        error: `capture: 未找到元素 "${selector || (op.target?.primary?.value ?? '')}"`,
      }
    }
    // <img> elements resolve to their SOURCE resource instead of being
    // rasterized through an SVG foreignObject: the SVG data-URL load is
    // subject to the page's CSP (blocked on many sites) and always renders one
    // resample blurrier than the original pixels — fatal for small captchas.
    // Relative srcs resolve against the page location; the worker downloads
    // the URL itself (with cookies, so session-bound captchas work).
    if (host instanceof HTMLImageElement) {
      const rawSrc = host.currentSrc || host.src
      if (rawSrc && /^(https?:|data:image\/)/i.test(rawSrc)) {
        const src = /^https?:/i.test(rawSrc) ? new URL(rawSrc, location.href).href : rawSrc
        return { ...base(), ok: true, found: true, note: 'captured-img-src', data: src }
      }
    }

    /**
     * Classifies one element as directly capturable media, or null. Only
     * VISIBLE media qualifies (zero-size rects are hidden); an img needs an
     * http(s) / data / blob src — the only kinds that carry real pixels.
     */
    function classifyMedia(
      el: Element,
    ): { kind: 'canvas' | 'url' | 'blob'; area: number; el: Element; value: string } | null {
      const rect = el.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) return null
      const area = rect.width * rect.height
      if (el instanceof HTMLCanvasElement) return { kind: 'canvas', area, el, value: '' }
      // currentSrc is the RESOLVED url in real browsers; the raw attribute may
      // still be relative (and is all jsdom/test environments expose).
      let raw = (el as HTMLImageElement).currentSrc || el.getAttribute('src') || ''
      if (raw && !/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
        try {
          raw = new URL(raw, location.href).href
        } catch {
          /* keep raw */
        }
      }
      if (/^https?:/i.test(raw)) {
        return { kind: 'url', area, el, value: raw }
      }
      if (/^data:image\//i.test(raw)) return { kind: 'url', area, el, value: raw }
      if (/^blob:/i.test(raw)) return { kind: 'blob', area, el, value: raw }
      return null
    }

    /**
     * Finds the real-pixel media source to capture: the largest visible
     * <canvas>, else the largest <img> with a capturable src — checking `root`
     * itself first, then its subtree INCLUDING open shadow roots. Recursive
     * threading of the running best avoids cross-closure mutable state.
     */
    function findMediaSource(
      root: Element,
    ): { kind: 'canvas'; el: HTMLCanvasElement } | { kind: 'url' | 'blob'; value: string } | null {
      type MediaCandidate = {
        kind: 'canvas' | 'url' | 'blob'
        area: number
        el: Element
        value: string
      }
      // Canvas wins ties: its bitmap NEVER survives serialization, while a
      // data:-src img at least might.
      const betterOf = (a: MediaCandidate, b: MediaCandidate): MediaCandidate =>
        a.area > b.area || (a.area === b.area && a.kind === 'canvas' && b.kind !== 'canvas') ? a : b
      const visit = (scope: ParentNode, current: MediaCandidate | null): MediaCandidate | null => {
        let best = current
        let media: Element[]
        try {
          media = Array.from(scope.querySelectorAll('canvas, img'))
        } catch {
          media = []
        }
        for (const el of media) {
          const found = classifyMedia(el)
          if (!found) continue
          best = best ? betterOf(best, found) : found
        }
        let all: Element[]
        try {
          all = Array.from(scope.querySelectorAll('*'))
        } catch {
          all = []
        }
        for (const el of all) {
          const shadow = (el as HTMLElement).shadowRoot
          if (shadow && shadow.nodeType === 11) best = visit(shadow, best)
        }
        return best
      }
      const best = visit(root, classifyMedia(root))
      if (!best) return null
      if (best.kind === 'canvas') return { kind: 'canvas', el: best.el as HTMLCanvasElement }
      return { kind: best.kind as 'url' | 'blob', value: best.value }
    }

    // Containers wrapping media would serialize to a blank or background-only
    // image: a <canvas>'s bitmap is NOT part of the DOM serialization, and an
    // SVG loaded as an image executes no scripts and loads no external
    // resources. Canvas-drawn captchas (and boxes wrapping one) therefore came
    // back as valid-looking PNGs with NO glyphs. Capture the real pixels
    // instead — but only when the element carries no text of its own, so
    // containers with actual content keep the full-subtree SVG path.
    if (!collapse(visibleText(host))) {
      const media = findMediaSource(host)
      if (media && media.kind === 'canvas') {
        try {
          const url = media.el.toDataURL('image/png')
          if (url && url.startsWith('data:image/')) {
            return { ...base(), ok: true, found: true, note: 'captured-canvas', data: url }
          }
        } catch {
          /* tainted canvas (cross-origin pixels) — fall through to the SVG path */
        }
      } else if (media && media.kind === 'url') {
        return { ...base(), ok: true, found: true, note: 'captured-img-src', data: media.value }
      } else if (media && media.kind === 'blob') {
        // The page can read its own blob: URLs (the worker cannot); inline the
        // pixels here so the worker receives a self-contained data URL.
        try {
          const blob = await fetch(media.value).then((r) => r.blob())
          const url = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
            reader.onerror = () => reject(reader.error)
            reader.readAsDataURL(blob)
          })
          if (url.startsWith('data:image/')) {
            return { ...base(), ok: true, found: true, note: 'captured-img-src', data: url }
          }
        } catch {
          /* unreadable blob — fall through to the SVG path */
        }
      }
    }
    try {
      const width = host.scrollWidth || host.offsetWidth || 1280
      const height = host.scrollHeight || host.offsetHeight || 800
      const markup = new XMLSerializer().serializeToString(host)
      const data = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup)
      const image = new Image()
      const decoded = await new Promise<HTMLImageElement>((resolve, reject) => {
        image.onload = (): void => resolve(image)
        // No "capture:" prefix here — the catch below adds it; nesting the
        // prefix produced "capture: capture: SVG 加载失败".
        image.onerror = (): void => reject(new Error('SVG 加载失败'))
        image.src = data
      })
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('无法创建画布')
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, width, height)
      context.drawImage(decoded, 0, 0, width, height)
      return {
        ...base(),
        ok: true,
        found: true,
        note: 'captured',
        data: canvas.toDataURL('image/png'),
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      return { ...base(), ok: false, found: true, error: `capture: ${text}` }
    }
  }

  // --- Dispatch --------------------------------------------------------------

  try {
    if (op.action === 'snapshot') {
      const page = buildSnapshot(op.maxChars ?? 8000, op.maxElements ?? 120)
      return { ...base(), ok: true, found: true, page }
    }
    if (op.action === 'page_signature') {
      // Cheap quiescence probe: the driver polls this and treats two
      // identical consecutive signatures as "the page has settled" before
      // capturing an auto-observation, so the snapshot reflects the state
      // AFTER the action's async handlers (fetch/render) have applied.
      const sig = `${location.href}|${document.readyState}|${
        document.documentElement.getElementsByTagName('*').length
      }|${(document.body ? (document.body.textContent ?? '') : '').length}`
      return { ...base(), ok: true, found: true, data: sig }
    }
    if (op.action === 'progress_signature') {
      return { ...base(), ok: true, found: true, data: progressSignature() }
    }
    if (op.action === 'actionability') {
      // One-shot readiness probe for the driver's pre-action poll. The kernel
      // is synchronous, so animation stability (a rect that keeps moving) is
      // the DRIVER's job: it samples this op twice and compares rects.
      const resolution = resolve(op.target)
      if (!resolution || 'refusal' in resolution) {
        // Unresolvable under the strict policy (or absent): the pre-check is
        // fail-open, so report missing — the real op reports the refusal.
        return { ...base(), ok: true, found: false, data: { state: 'missing' } }
      }
      const element = resolution.element
      const rect = element.getBoundingClientRect()
      const visible = isVisible(element) && rect.width > 0 && rect.height > 0
      const enabled = !isDisabled(element)
      const occluded = occludedBy(element) != null
      return {
        ...base(),
        ok: true,
        found: true,
        data: {
          state: visible && enabled && !occluded ? 'ready' : 'blocked',
          // The three facts, not just their conjunction: a waiter on
          // `visible` must not be blocked by an occlusion, and a waiter on
          // `enabled` must not be blocked by a scroll position.
          visible,
          enabled,
          occluded,
          // `input[type=file]` is the element pages hide on purpose behind a
          // styled drop zone, so a wait for it to become visible has no chance
          // of ending. The waiter needs that distinction from a merely
          // not-yet-rendered element; see the `hopeless` readiness result.
          fileInput: element instanceof HTMLInputElement && element.type === 'file',
          // A running geometry animation on the element's own chain: the
          // driver may skip its stability sampling when this is false and the
          // state is `ready` (see `animatesGeometry`).
          animating: animatesGeometry(element),
          rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
        },
      }
    }

    if (op.action === 'readiness_probe') {
      // One injection for the whole element before-wait: the match COUNT
      // (counted directly, never through `resolve`, so a strict ambiguity
      // refusal cannot read as "absent" — see `element_exists`) plus the
      // actionability facts. The gate asks present + visible + enabled of the
      // same target every node; three sequential injections for one look was
      // the fixed cost the user watches as a stutter between form fields.
      const count = op.target ? countTargetMatches(op.target) : 0
      const resolution = op.target ? resolve(op.target) : undefined
      if (!resolution || 'refusal' in resolution || count === 0) {
        return { ...base(), ok: true, found: false, data: { count, state: 'missing' } }
      }
      const element = resolution.element
      const rect = element.getBoundingClientRect()
      const visible = isVisible(element) && rect.width > 0 && rect.height > 0
      const enabled = !isDisabled(element)
      const occluded = occludedBy(element) != null
      return {
        ...base(),
        ok: true,
        found: count > 0,
        data: {
          count,
          state: visible && enabled && !occluded ? 'ready' : 'blocked',
          visible,
          enabled,
          occluded,
          fileInput: element instanceof HTMLInputElement && element.type === 'file',
          animating: animatesGeometry(element),
          rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
        },
      }
    }

    if (op.action === 'capture') {
      // Returns a Promise; chrome.scripting.executeScript awaits it. The driver
      // reads `injection.result` after resolution, which is an OpResult.
      return captureNode(op) as unknown as OpResult
    }

    if (op.action === 'scroll' && !op.target) {
      const spec = op.scroll ?? { mode: 'by' as const, y: 600 }
      const behavior: ScrollBehavior =
        spec.mode === 'incremental' || ('smooth' in spec && spec.smooth) ? 'smooth' : 'auto'
      try {
        if (spec.mode === 'top') window.scrollTo({ top: 0, left: 0, behavior })
        else if (spec.mode === 'bottom')
          window.scrollTo({ top: document.documentElement.scrollHeight ?? 0, left: 0, behavior })
        else if (spec.mode === 'to')
          window.scrollTo({
            left: (spec.x ?? 0) + (spec.xIncremental ? window.scrollX : 0),
            top: (spec.y ?? 0) + (spec.yIncremental ? window.scrollY : 0),
            behavior,
          })
        else
          window.scrollBy({
            top: 'y' in spec ? (spec.y ?? 0) : 0,
            left: 'x' in spec ? (spec.x ?? 0) : 0,
            behavior,
          })
      } catch {
        /* no scrolling */
      }
      return { ...base(), ok: true, found: true, note: `scrolled ${spec.mode}` }
    }

    if (op.action === 'press_key' && !op.target) {
      const combo = parseKeyCombo(String(op.value ?? ''))
      if (!combo.key) return fail('press_key needs a key name.')
      const active = (document.activeElement ?? document.body) as Element
      dispatchKey(active, 'keydown', combo.key, combo.modifiers)
      dispatchKey(active, 'keypress', combo.key, combo.modifiers)
      dispatchKey(active, 'keyup', combo.key, combo.modifiers)
      return { ...base(), ok: true, found: true, note: `pressed ${combo.key}` }
    }

    if (op.action === 'element_exists' || op.action === 'count_elements') {
      // Two payload shapes are legitimate here and both are used: a flat CSS
      // string (`op.value`, the driver's `elementExists(selector)`) and a rich
      // target (`op.target`, the readiness/condition probes). A probe asks
      // "is it there", so it resolves leniently — it must never be able to
      // answer "no" merely because the strict ambiguity policy declined to
      // pick one element out of several matches.
      const selector = String(op.value ?? '')
      const count = selector
        ? safeQuery(selector).length
        : op.target
          ? countTargetMatches(op.target)
          : 0
      if (op.action === 'count_elements')
        return { ...base(), ok: true, found: true, note: `count=${count}`, data: count }
      return {
        ...base(),
        ok: true,
        found: count > 0,
        note: count > 0 ? `存在 ${count} 个匹配元素` : '未找到匹配元素',
        data: count,
      }
    }

    if (op.action === 'element_selector_at') {
      // Powers `loop-elements`: the engine asks for a selector for iteration
      // N so the loop body can target `{{loopElementSelector}} ...`.
      const selector = String(op.value ?? '')
      const index = Math.max(0, Math.floor(Number(op.index ?? 0)))
      const matches = safeQuery(selector)
      if (!Number.isFinite(index) || index >= matches.length) {
        return notFound(
          `element_selector_at: "${selector}" has ${matches.length} match(es); index ${index} is out of range.`,
        )
      }
      const path = uniqueCssPath(matches[index] as Element)
      if (!path) {
        return fail(
          `element_selector_at: no unique CSS selector for match ${index} of "${selector}" (it may live in a shadow root).`,
        )
      }
      return { ...base(), ok: true, found: true, note: path, data: path }
    }

    if (op.action === 'read_form') {
      const results: Record<string, unknown> = {}
      const selector = op.value ? String(op.value) : 'input, select, textarea'
      const controls = safeQuery(selector)
      // The per-type value extraction mirrors `readControlValue` (used by the
      // single-target `get_value`); keep the two in sync.
      for (let i = 0; i < controls.length; i += 1) {
        const control = controls[i] as HTMLInputElement | HTMLTextAreaElement
        const name = control.getAttribute('name') || control.id || `field${i}`
        if (name in results) continue
        if (control instanceof HTMLTextAreaElement) {
          results[name] = control.value
        } else if (control instanceof HTMLSelectElement) {
          results[name] = control.multiple
            ? Array.from(control.selectedOptions).map((o) => o.value)
            : control.value
        } else {
          const type = (control.type || 'text').toLowerCase()
          if (type === 'checkbox') results[name] = control.checked
          else if (type === 'radio') {
            if (control.checked) results[name] = control.value
          } else results[name] = control.value
        }
      }
      return { ...base(), ok: true, found: true, note: '已读取表单', data: results }
    }

    if (op.action === 'form_fields') {
      // The whole-form read that starts a batched fill. Two deliberate
      // differences from a `snapshot`: it lists every visible control whether or
      // not the author used a `<form>` tag (div-based forms are the norm), and
      // it carries no body prose — the caller wants fields and refs, nothing else.
      const NON_FILLABLE = ['hidden', 'button', 'submit', 'reset', 'image']
      const OPTION_CAP = 30
      const VALUE_CAP = 120
      const fields: FormFieldEntry[] = []
      for (const control of querySelectorIn(openRoots(), 'input, select, textarea')) {
        const type =
          control instanceof HTMLInputElement ? (control.type || 'text').toLowerCase() : ''
        if (NON_FILLABLE.indexOf(type) !== -1) continue
        if (!isVisible(control)) continue
        const entry: FormFieldEntry = {
          ref: `e${fields.length + 1}`,
          label: accessibleName(control),
          tag: control.tagName.toLowerCase(),
          target: targetFor(control),
        }
        if (type) entry.type = type
        if ((control as HTMLInputElement).required) entry.required = true
        if (isDisabled(control)) entry.disabled = true
        // A password's content never leaves the page.
        if (type !== 'password' && type !== 'file') {
          const read = readControlValue(control)
          if (typeof read === 'boolean') entry.value = read
          else if (Array.isArray(read)) entry.value = read
          else if (typeof read === 'string' && read !== '')
            entry.value = read.length > VALUE_CAP ? `${read.slice(0, VALUE_CAP)}…` : read
        }
        const placeholder = collapse(control.getAttribute('placeholder') ?? '')
        if (placeholder && placeholder !== entry.label) entry.placeholder = placeholder
        if (control instanceof HTMLSelectElement) {
          const options: string[] = []
          for (let o = 0; o < control.options.length && o < OPTION_CAP; o += 1) {
            const option = control.options[o]
            if (option) options.push(collapse(option.textContent ?? '') || option.value)
          }
          if (control.options.length > OPTION_CAP)
            options.push(`…+${control.options.length - OPTION_CAP} more`)
          entry.options = options
          // Without this a `<select multiple>` looks exactly like a single
          // dropdown whose current value happens to be a list, and a batch
          // cannot tell one value from a set of them.
          if (control.multiple) entry.multiple = true
        }
        fields.push(entry)
      }
      if (fields.length === 0) return notFound('No visible form controls found in this frame.')
      return {
        ...base(),
        ok: true,
        found: true,
        note: `${fields.length} fillable fields`,
        data: { url: location.href, title: document.title, fields },
      }
    }

    if (op.action === 'fill_form') {
      // One batched form write: every field resolved and written in THIS
      // injection, so a ten-field form costs what one field used to. Verification
      // is a separate `verify_fields` op on purpose — the page settles after this
      // injection returns, and reading back synchronously would happily report
      // success for a React control that clears the value on its next render.
      const fields = op.fields ?? []
      if (fields.length === 0) return fail('fill_form needs at least one field.', false)
      const results: FormFillOutcome[] = []
      for (let i = 0; i < fields.length; i += 1) {
        const field = fields[i] as FormFillField | undefined
        if (!field) {
          results.push({ i, ok: false, found: false, error: 'Missing field descriptor.' })
          continue
        }
        const resolved = resolveBulkTarget(field.target)
        if ('error' in resolved) {
          results.push({ i, ok: false, found: false, error: resolved.error })
          continue
        }
        const element = resolved.element
        // Same refusal as `fill` / `select_option`: a disabled control is not
        // submitted by the browser, so writing it would report a field filled
        // that the page will never send.
        if (isDisabled(element)) {
          results.push({
            i,
            ok: false,
            found: true,
            error: `${describeElement(element)} is disabled.`,
          })
          continue
        }
        const editable = element.getAttribute('contenteditable')
        if (editable === '' || editable === 'true') {
          // Stateful rich editors are the one thing a batch cannot write: they
          // need `typeIntoEditable` plus the driver's CDP keystroke escalation,
          // and typing several of them would hold this injection open past the
          // driver's per-op timeout. Refuse loudly instead of half-filling.
          results.push({
            i,
            ok: false,
            found: true,
            error: `${describeElement(element)} is a rich-text editor; write it with the single-field fill tool.`,
          })
          continue
        }
        const kind = fieldKindOf(element)
        if (kind === 'other') {
          results.push({
            i,
            ok: false,
            found: true,
            error: `${describeElement(element)} is not a form control; write it with the single-field fill tool.`,
          })
          continue
        }
        const written = writeBulkField(element, kind, field.value)
        results.push({
          i,
          ok: written.ok,
          found: written.found,
          // Reported so the caller can file the field under the operator that
          // actually replays it (a select filled as text would not replay).
          kind: kind === 'password' ? 'text' : kind,
          ...(written.error ? { error: written.error } : {}),
        })
      }
      const writtenCount = results.filter((entry) => entry.ok).length
      return {
        ...base(),
        ok: writtenCount === results.length,
        found: results.some((entry) => entry.found),
        note: `${writtenCount}/${results.length} fields written`,
        data: { results },
      }
    }

    if (op.action === 'verify_fields') {
      // Read-back for a batched fill, compared IN PAGE: only the verdict comes
      // back, so a password value never enters the transcript and a `<select>`
      // can be matched by the label the caller passed rather than the value the
      // page stored.
      const checks = op.checks ?? []
      if (checks.length === 0) return fail('verify_fields needs at least one check.', false)
      const results: FieldVerdict[] = []
      for (let i = 0; i < checks.length; i += 1) {
        const check = checks[i] as FieldCheck | undefined
        if (!check) {
          results.push({ i, ok: false, found: false, error: 'Missing check descriptor.' })
          continue
        }
        const resolved = resolveBulkTarget(check.target)
        if ('error' in resolved) {
          results.push({ i, ok: false, found: false, error: resolved.error })
          continue
        }
        const element = resolved.element
        const kind = fieldKindOf(element)
        const secret = kind === 'password'
        const ok = fieldMatchesWanted(element, check.value)
        results.push({
          i,
          ok,
          found: true,
          kind: kind === 'password' ? 'text' : kind,
          ...(secret ? { secret: true } : {}),
          ...(ok
            ? {}
            : {
                error: 'The page does not hold the requested value.',
                expected: previewValue(check.value, secret),
                actual: previewValue(readControlValue(element) ?? '', secret),
              }),
        })
      }
      const passed = results.filter((entry) => entry.ok).length
      return {
        ...base(),
        ok: passed === results.length,
        found: true,
        note: `${passed}/${results.length} fields verified`,
        data: { results },
      }
    }

    if (op.action === 'create_element') {
      const html = String(op.value ?? '')
      // The block's own "CSS" and "JavaScript" fields: styles go into a
      // `<style>` element, and the script runs once per created element with
      // `this` bound to it — which is the only way that field is useful.
      if (op.css && op.css.trim() !== '') {
        const style = document.createElement('style')
        style.textContent = op.css
        document.head.appendChild(style)
      }
      const wrapper = document.createElement('div')
      wrapper.innerHTML = html
      const inserted = Array.prototype.slice.call(wrapper.children) as Element[]
      for (const child of inserted) document.body.appendChild(child)
      if (op.javascript && op.javascript.trim() !== '') {
        for (const child of inserted) {
          try {
            // eslint-disable-next-line no-new-func -- the block's contract is running author-written page JS
            new Function(op.javascript).call(child)
          } catch (error) {
            return {
              ...base(),
              ok: false,
              found: true,
              note: `create_element 脚本执行失败：${String(error)}`,
            }
          }
        }
      }
      return { ...base(), ok: true, found: true, note: `created ${inserted.length} element(s)` }
    }

    if (op.action === 'handle_dialog') {
      try {
        // Auto-accept confirm() and suppress beforeunload prompts so a workflow
        // that navigates or triggers dialogs keeps moving. Goes through
        // descriptors so pages that froze these globals can still be coerced.
        const set = (target: unknown, key: string, value: unknown): void => {
          try {
            Object.defineProperty(target, key, { value, configurable: true, writable: true })
          } catch {
            ;(target as Record<string, unknown>)[key] = value
          }
        }
        set(window, 'onbeforeunload', null)
        // The block's "accept" toggle and prompt text used to reach nobody: every
        // dialog was auto-accepted and every prompt() answered with null.
        set(window, 'confirm', () => op.accept !== false)
        if (typeof op.value === 'string' && op.value !== '') {
          const answer = op.value
          set(window, 'prompt', () => answer)
        }
      } catch {
        /* handlers may be non-configurable on some pages */
      }
      return { ...base(), ok: true, found: true, note: '对话框处理已启用' }
    }

    if (!op.target) return fail(`${op.action} needs a target element.`, false)

    // waitForSelector (Automa): recorded interaction blocks poll up to
    // `waitFor` ms for the element to appear before acting, so steps that
    // navigate first don't race post-load content. Re-enters runOp once the
    // element exists (waitFor zeroed to avoid polling again). The returned
    // Promise is awaited by chrome.scripting, like capture().
    const waitMs = typeof op.waitFor === 'number' && op.waitFor > 0 ? op.waitFor : 0
    if (waitMs) {
      const target = op.target
      const tried = [target.primary, ...(target.fallbacks ?? [])]
        .map((spec) => serializeSpec(spec))
        .join(', ')
      return (async () => {
        const deadline = Date.now() + waitMs
        let res = resolve(target)
        while ((!res || 'refusal' in res) && Date.now() < deadline) {
          // Not found yet — or found but still ambiguous (a settling page can
          // resolve its own ambiguity): keep polling, never guess. A `rank`
          // policy never reports ambiguity as a refusal, so it leaves this loop
          // with its degraded hit instead of spending the whole window: the
          // ladder already chose the best available candidate, and making every
          // drifted step wait out the timeout is a latency cost the run does
          // not pay for.
          await new Promise((r) => setTimeout(r, 120))
          res = resolve(target)
        }
        if (!res || 'refusal' in res) {
          const refusal = res && 'refusal' in res ? res.refusal : null
          const result = notFound(
            refusal?.error ?? `No element matched within ${waitMs}ms. Tried: ${tried}`,
          )
          return {
            ...result,
            found: refusal?.code === 'LOCATOR_AMBIGUOUS' ? true : result.found,
            ...(refusal
              ? {
                  code: refusal.code,
                  matchCount: refusal.matchCount,
                  candidates: refusal.candidates,
                }
              : {}),
          }
        }
        op.waitFor = 0
        return runOp(op)
      })() as unknown as OpResult
    }

    const resolution = resolve(op.target)
    if (!resolution || 'refusal' in resolution) {
      const tried = [op.target.primary, ...(op.target.fallbacks ?? [])]
        .map((spec) => serializeSpec(spec))
        .join(', ')
      const refusal = resolution && 'refusal' in resolution ? resolution.refusal : null
      // A strict refusal is NOT the legacy "not found": the element may be
      // right there — the IDENTITY is unclear. The structured code + match
      // count + scored candidates are the evidence the failure classifier and
      // the AI repair read; guessing would be the bug this prevents.
      // An AMBIGUOUS refusal is not "not found": the elements are THERE, the
      // identity is unclear — `found: true` + `ok: false` says exactly that.
      const result = notFound(refusal?.error ?? `No element matched. Tried: ${tried}`)
      return {
        ...result,
        found: refusal?.code === 'LOCATOR_AMBIGUOUS' ? true : result.found,
        ...(refusal
          ? { code: refusal.code, matchCount: refusal.matchCount, candidates: refusal.candidates }
          : {}),
      }
    }

    const element = resolution.element
    const withMeta = (result: OpResult): OpResult => ({
      ...result,
      matched: resolution.matched,
      usedSpec: resolution.usedSpec,
      usedFallback: resolution.usedFallback,
      ...(resolution.degrade ? { degrade: resolution.degrade } : {}),
    })

    if (op.action === 'wait_for') {
      const visible = isVisible(element)
      return withMeta({
        ...base(),
        ok: visible,
        found: true,
        ...(visible ? {} : { error: `${describeElement(element)} exists but is not visible.` }),
      })
    }

    if (op.action === 'scroll') {
      const spec = op.scroll ?? { mode: 'into_view' as const }
      const behavior: ScrollBehavior =
        spec.mode === 'into_view'
          ? 'auto'
          : spec.mode === 'incremental' || ('smooth' in spec && spec.smooth)
            ? 'smooth'
            : 'auto'
      try {
        if (spec.mode === 'into_view') scrollIntoView(element)
        else if (spec.mode === 'by' || spec.mode === 'incremental') {
          ;(element as HTMLElement).scrollBy?.({
            top: 'y' in spec ? (spec.y ?? 0) : 0,
            left: 'x' in spec ? (spec.x ?? 0) : 0,
            behavior,
          })
        } else if (spec.mode === 'to') {
          const box = element as HTMLElement
          box.scrollTo?.({
            left: (spec.x ?? 0) + (spec.xIncremental ? box.scrollLeft : 0),
            top: (spec.y ?? 0) + (spec.yIncremental ? box.scrollTop : 0),
            behavior,
          })
        } else if (spec.mode === 'top') (element as HTMLElement).scrollTo?.({ top: 0, behavior })
        else (element as HTMLElement).scrollTo?.({ top: element.scrollHeight, behavior })
      } catch {
        /* no scrolling */
      }
      return withMeta({ ...base(), ok: true, found: true })
    }

    // --- File upload / drop ------------------------------------------------
    //
    // dataUrl → Blob → File → DataTransfer → input.files → input/change
    // (spec §9). File descriptors arrive on op.files; the target element was
    // resolved by the normal resolver above.
    if (op.action === 'upload_files' || op.action === 'drop_files') {
      const payload = Array.isArray(op.files) ? op.files : []

      // Decode one data URL descriptor into a browser File. Synchronous base64
      // decode keeps the kernel's no-await rule.
      const makeFileObject = (descriptor: {
        name: string
        mimeType: string
        dataUrl: string
      }): File => {
        const comma = descriptor.dataUrl.indexOf(',')
        const header = descriptor.dataUrl.slice(0, comma)
        const body = descriptor.dataUrl.slice(comma + 1)
        const mimeMatch = /^data:([^;,]+)/.exec(header)
        const mimeType =
          descriptor.mimeType ||
          (mimeMatch ? (mimeMatch[1] as string) : '') ||
          'application/octet-stream'
        const binary = atob(body.replace(/\s+/g, ''))
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        return new File([bytes], descriptor.name, {
          type: mimeType,
          lastModified: Date.now(),
        })
      }

      let fileList: File[]
      try {
        fileList = payload.map(makeFileObject)
      } catch (error) {
        return withMeta(
          fail(
            `Failed to decode file data: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
      }

      const makeDataTransfer = (): DataTransfer => {
        const dataTransfer = new DataTransfer()
        for (const f of fileList) dataTransfer.items.add(f)
        return dataTransfer
      }

      // Inject files into a real file input: assign FileList then fire the
      // input/change sequence the framework listens to. React's onChange for
      // file inputs is a direct listener on the input (not value-tracked like
      // text fields), so a bubbling change reliably reaches it. Returns a
      // success result describing what landed, or null when this input cannot
      // take the payload (single-file mismatch).
      const injectIntoInput = (fileInput: HTMLInputElement, where: string): OpResult | null => {
        if (!fileInput.multiple && fileList.length > 1) return null
        const dataTransfer = makeDataTransfer()
        fileInput.files = dataTransfer.files
        // Some components read on `input` as well as `change`.
        fileInput.dispatchEvent(new Event('input', { bubbles: true }))
        fileInput.dispatchEvent(new Event('change', { bubbles: true }))
        return withMeta({
          ...base(),
          ok: true,
          found: true,
          note: `Injected ${fileInput.files.length} file(s) into ${where} input.`,
          data: summary(fileInput.files),
        })
      }

      // Locate the page's real file input for a visible upload trigger.
      //
      // Upload libraries render the input OUTSIDE the clickable area:
      //   rc-upload: <span class="rc-upload"><div class="…drag">{trigger}</div>
      //              <input type="file" class="rc-upload-input"></span>
      // so the input is a SIBLING of the visible trigger, not a descendant.
      // Search order: target subtree → ancestors' subtrees (the rc-upload
      // wrapper) → document-wide, preferring an input whose `accept` matches the
      // payload. Open shadow roots are included by queryAllElements.
      const findFileInputFor = (target: Element): HTMLInputElement | null => {
        const asFileInput = (el: Element | null | undefined): HTMLInputElement | null =>
          el instanceof HTMLInputElement && el.type === 'file' ? el : null

        const within = target.querySelector('input[type=file]')
        if (within instanceof HTMLInputElement) return within

        let ancestor: Element | null = target
        while (ancestor) {
          const found = ancestor.querySelector('input[type=file]')
          if (found instanceof HTMLInputElement) return found
          ancestor = ancestor.parentElement
        }

        const candidates = safeQuery('input[type=file]').filter(
          (el): el is HTMLInputElement => asFileInput(el) !== null,
        )
        if (candidates.length === 0) return null
        const isImage = fileList.every((f) => f.type.startsWith('image/'))
        const acceptsImages = (el: HTMLInputElement): boolean => {
          const accept = el.getAttribute('accept') ?? ''
          return accept === '' || accept.includes('image') || accept.includes('*/*')
        }
        const matching = candidates.find((el) => (isImage ? acceptsImages(el) : true))
        return matching ?? candidates[0] ?? null
      }

      const dispatchDrag = (target: Element, type: string, dataTransfer: DataTransfer): void => {
        target.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer,
          }),
        )
      }

      const summary = (files: File[] | FileList): unknown => ({
        count: files.length,
        files: Array.from(files).map((f) => ({
          name: f.name,
          type: f.type,
          size: f.size,
        })),
      })

      // Decide the strategy. A drop_files op always drops. upload_files with
      // fileTarget 'dropzone' drops too; 'auto' (default) injects when the
      // target is a file input, otherwise drops.
      const wantsDrop = op.action === 'drop_files' || op.fileTarget === 'dropzone'

      if (!wantsDrop && element instanceof HTMLInputElement) {
        if (element.type !== 'file') {
          return withMeta(fail('Upload target is an input but not input[type=file].'))
        }
        if (!element.multiple && fileList.length > 1) {
          return withMeta(
            fail(`Target does not support multiple files (${fileList.length} provided).`),
          )
        }
        const injected = injectIntoInput(element, 'target')
        if (injected) return injected
      }

      if (op.fileTarget === 'input') {
        return withMeta(fail('Upload target is not an input[type=file] element.'))
      }

      // Upload trigger / dropzone path. Prefer the page's real file input even
      // when it is a SIBLING of the visible trigger (rc-upload/antd), not a
      // descendant: setting files + change fires the component's real onChange.
      if (op.action === 'upload_files' && op.fileTarget !== 'dropzone') {
        const fileInput = findFileInputFor(element)
        if (fileInput) {
          const injected = injectIntoInput(fileInput, 'associated')
          if (injected) return injected
          return withMeta(
            fail(
              `Associated file input does not support multiple files (${fileList.length} provided).`,
            ),
          )
        }
      }

      const dataTransfer = makeDataTransfer()
      dispatchDrag(element, 'dragenter', dataTransfer)
      dispatchDrag(element, 'dragover', dataTransfer)
      dispatchDrag(element, 'drop', dataTransfer)
      return withMeta({
        ...base(),
        ok: true,
        found: true,
        note: `Dispatched dragenter/dragover/drop with ${fileList.length} file(s).`,
        data: summary(fileList),
      })
    }

    scrollIntoView(element)
    if (!isVisible(element)) {
      return withMeta(fail(`${describeElement(element)} exists but is not visible.`))
    }

    if (op.action === 'hover') {
      dispatchMouse(element, 'pointerover')
      dispatchMouse(element, 'mouseover')
      dispatchMouse(element, 'mousemove')
      return withMeta({ ...base(), ok: true, found: true })
    }

    if (op.action === 'click') {
      if (isDisabled(element)) return withMeta(fail(`${describeElement(element)} is disabled.`))
      const blocker = occludedBy(element)
      if (blocker)
        return withMeta(
          fail(
            `${describeElement(element)} is covered by ${describeElement(blocker)}; a click would not reach it.`,
          ),
        )
      const navigates = mayNavigate(element)
      dispatchMouse(element, 'pointerdown')
      dispatchMouse(element, 'mousedown')
      focusElement(element)
      dispatchMouse(element, 'pointerup')
      dispatchMouse(element, 'mouseup')
      ;(element as HTMLElement).click()
      return withMeta({ ...base(), ok: true, found: true, mayNavigate: navigates })
    }

    if (op.action === 'fill') {
      if (isDisabled(element)) return withMeta(fail(`${describeElement(element)} is disabled.`))
      const value = op.value === undefined || op.value === null ? '' : String(op.value)
      const editable = element.getAttribute('contenteditable')
      focusElement(element)
      if (editable === '' || editable === 'true') {
        // Stateful rich editors (DraftJS etc.) must be typed through, not
        // written into: see typeIntoEditable. Async; executeScript awaits it.
        return typeIntoEditable(element as HTMLElement, value, op.clear !== false).then(
          withMeta,
        ) as unknown as OpResult
      }
      return withMeta(writeTextControl(element, value, op.clear === false))
    }

    if (op.action === 'select_option') {
      if (!(element instanceof HTMLSelectElement))
        return withMeta(fail(`${describeElement(element)} is not a <select>.`))
      const wanted = Array.isArray(op.value) ? op.value.map(String) : [String(op.value ?? '')]
      // "Select an option by" also offers positions (first / last / custom), not
      // just the value, and nothing used to read that choice — every positional
      // mode fell through to the value match and failed on a blank value box.
      const byPosition =
        op.selectBy === 'first' || op.selectBy === 'last' || op.selectBy === 'index'
      if (byPosition) {
        const position =
          op.selectBy === 'last'
            ? element.options.length - 1
            : op.selectBy === 'first'
              ? 0
              : Math.trunc(op.index ?? 0)
        const at = element.options[position]
        if (!at || position < 0)
          return withMeta(
            fail(`No option at position ${position + 1}. Available: ${element.options.length}`),
          )
        return withMeta(applyChosenOptions(element, [at]))
      }
      return withMeta(chooseOptionByLabel(element, wanted))
    }

    if (op.action === 'set_checkbox') {
      // The SAME value rule a batch write uses, so a checkbox or radio means the
      // same thing whether it arrived alone or inside `fill_form`.
      const kind = fieldKindOf(element)
      if (kind !== 'checkbox' && kind !== 'radio')
        return withMeta(fail(`${describeElement(element)} is not a checkbox or radio.`))
      const wanted = checkableWanted(element, kind, op.value === undefined ? true : op.value)
      if ('error' in wanted) return withMeta(fail(wanted.error))
      return withMeta(writeCheckControl(element, wanted.checked))
    }

    if (op.action === 'get_attribute') {
      const attribute = String(op.attribute ?? '')
      if (!attribute) return withMeta(fail('get_attribute needs an attribute name.'))
      const value = element.getAttribute(attribute) ?? ''
      return withMeta({ ...base(), ok: true, found: true, note: value, data: value })
    }

    if (op.action === 'get_text') {
      // Text of whatever the target resolved to — role/text locators included.
      // Condition/goal checks need this: reading text through a CSS-only path
      // silently reported "not observable" for exactly the locators a recorded
      // run relies on.
      const html = element as HTMLElement
      const raw =
        typeof html.innerText === 'string' && html.innerText.length > 0
          ? html.innerText
          : (element.textContent ?? '')
      const text = raw.trim()
      return withMeta({ ...base(), ok: true, found: true, note: text, data: text })
    }

    if (op.action === 'set_attribute') {
      const attribute = String(op.attribute ?? '')
      if (!attribute) return withMeta(fail('set_attribute needs an attribute name.'))
      const value = String(op.value ?? '')
      if (value === '') element.removeAttribute(attribute)
      else element.setAttribute(attribute, value)
      return withMeta({ ...base(), ok: true, found: true, note: `set ${attribute}` })
    }

    if (op.action === 'get_value') {
      const read = readControlValue(element)
      if (read === null) {
        return withMeta(
          fail(
            `${describeElement(element)} has no value to read — get_value works on inputs, textareas, selects and contenteditable elements.`,
          ),
        )
      }
      return withMeta({ ...base(), ok: true, found: true, note: readPreview(read), data: read })
    }

    if (op.action === 'click_link') {
      const href = (element as HTMLAnchorElement).href
      const tag = element.tagName.toLowerCase()
      if (tag !== 'a' || !href)
        return withMeta(fail(`${describeElement(element)} is not a clickable link.`))
      const target = (element as HTMLAnchorElement).target
      return withMeta({
        ...base(),
        ok: true,
        found: true,
        mayNavigate: true,
        note: href,
        data: { href, target: target ?? '_self' },
      })
    }

    if (op.action === 'trigger_event') {
      const eventName = String(op.attribute ?? '')
      if (!eventName) return withMeta(fail('trigger_event needs an event name.'))
      let detail: unknown
      try {
        detail = JSON.parse(String(op.value ?? 'null'))
      } catch {
        detail = String(op.value ?? '')
      }
      const useBubbles = () => {
        const maybe = eventName.toLowerCase()
        return maybe.indexOf('mouse') === -1 && maybe.indexOf('click') === -1
      }
      element.dispatchEvent(new CustomEvent(eventName, { bubbles: useBubbles(), detail }))
      return withMeta({ ...base(), ok: true, found: true, note: `dispatched ${eventName}` })
    }

    if (op.action === 'press_key') {
      const combo = parseKeyCombo(String(op.value ?? ''))
      if (!combo.key) return withMeta(fail('press_key needs a key name.'))
      focusElement(element)
      // dispatchKey carries keyCode/which — DraftJS-style editors read `e.which`
      // (a bare `new KeyboardEvent({ key })` reports 0 and is ignored).
      dispatchKey(element, 'keydown', combo.key, combo.modifiers)
      dispatchKey(element, 'keypress', combo.key, combo.modifiers)
      dispatchKey(element, 'keyup', combo.key, combo.modifiers)
      let navigates = false
      if (combo.key === 'Enter') {
        const form = (element as HTMLInputElement).form
        if (form) {
          navigates = true
          if (typeof form.requestSubmit === 'function') form.requestSubmit()
          else form.submit()
        }
      }
      return withMeta({ ...base(), ok: true, found: true, mayNavigate: navigates })
    }

    return fail(`${op.action} is not something the kernel can do.`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ...base(), error: `In-page failure: ${message}` }
  }
}

/**
 * Evaluate user JavaScript in the page's MAIN world.
 *
 * This is injected via `chrome.scripting.executeScript({ world: 'MAIN' })`, so
 * it runs as an ordinary page script — with the page's real `window`/globals
 * (React DevTools hooks, jQuery, SDKs, etc.), which is what users writing
 * "JavaScript code" expect. Injecting the static wrapper itself is
 * extension-trusted and CSP-exempt; compiling the user's source inside it is
 * the one thing the page's CSP governs, so `new Function` here is governed by
 * the page (like DevTools console). On pages whose CSP forbids `unsafe-eval`
 * it throws and the driver reports a clear message.
 *
 * Must be self-contained (serialized source only, no closure) like `runOp`.
 *
 * Returns a JSON-structured-clone-safe value; never throws.
 */
export function runExecJs(input: {
  code: string
  argNames?: string[]
  args?: Record<string, unknown>
}): { ok: true; data?: unknown } | { ok: false; error: string } {
  try {
    const code = String(input.code ?? '')
    const args = input.args && typeof input.args === 'object' ? input.args : {}
    const argNames =
      Array.isArray(input.argNames) && input.argNames.length > 0
        ? input.argNames
        : Object.keys(args)
    const argValues = argNames.map((name) => args[name])

    // Clone the result into structured-clone-safe values: host objects (DOM
    // nodes, functions) cannot cross back to the worker.
    const cloneable = (value: unknown): unknown => {
      if (value === null || value === undefined) return value
      const t = typeof value
      if (t === 'string' || t === 'number' || t === 'boolean') return value
      if (t === 'function') return `[function ${(value as { name?: string }).name || 'anonymous'}]`
      if (Array.isArray(value)) return value.map(cloneable)
      if (t === 'object') {
        if (typeof (value as { nodeType?: unknown }).nodeType === 'number') {
          const el = value as Element
          return `[${el.nodeName?.toLowerCase?.() ?? 'node'}${el.id ? `#${el.id}` : ''}]`
        }
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          try {
            out[k] = cloneable(v)
          } catch {
            out[k] = `[unserializable ${typeof v}]`
          }
        }
        return out
      }
      return String(value)
    }

    // Prefer expression evaluation for expression-like sources (`1 + 2`,
    // `document.title`); run statement-bearing sources as a function body so
    // `return ...` works. Statement-only bodies (no return) yield undefined.
    const looksLikeStatements =
      /\b(return|const|let|var|if|for|while|function|await|switch|try|throw|=>)\b/.test(code)

    let result: unknown
    if (!looksLikeStatements) {
      try {
        const expr = new Function(...argNames, `"use strict"; return (${code});`)
        result = expr(...argValues)
      } catch {
        result = undefined
      }
    }
    if (result === undefined && (looksLikeStatements || code.trim() !== '')) {
      const body = new Function(...argNames, `"use strict";\n${code}`)
      result = body(...argValues)
    }
    return { ok: true, data: cloneable(result) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Run a workflow "JavaScript code" block in the page's MAIN world.
 *
 * This is the Automa-equivalent harness for `javascript-code`. Compared with
 * {@link runExecJs} (a one-shot expression/body eval), it:
 *   - is ASYNC: `await` and Promise-returning user code are supported;
 *   - exposes Automa-style helper functions (`automaNextBlock`,
 *     `automaSetVariable`, `automaRefData`, `automaResetTimeout`);
 *   - captures `console.log/info/warn/error` output so the run log shows it;
 *   - enforces a timeout (re-armed via `automaResetTimeout()`).
 *
 * Like {@link runExecJs} it must be self-contained (serialized source only).
 *
 * Returns a structured payload — never throws:
 *   { ok, data, variables, logs: [{level, args}], error? }
 */
export function runWorkflowJs(input: {
  code: string
  variables?: Record<string, unknown>
  timeout?: number
}): Promise<
  | {
      ok: true
      data?: unknown
      variables?: Record<string, unknown>
      logs: { level: string; message: string }[]
    }
  | { ok: false; error: string; logs: { level: string; message: string }[] }
> {
  return new Promise((resolvePromise) => {
    const logs: { level: string; message: string }[] = []
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    // Clone values crossing back to the worker (strip DOM nodes / functions).
    const cloneable = (value: unknown): unknown => {
      if (value === null || value === undefined) return value
      const t = typeof value
      if (t === 'string' || t === 'number' || t === 'boolean') return value
      if (t === 'function') return `[function ${(value as { name?: string }).name || 'anonymous'}]`
      if (Array.isArray(value)) return value.map(cloneable)
      if (t === 'object') {
        if (typeof (value as { nodeType?: unknown }).nodeType === 'number') {
          const el = value as Element
          return `[${el.nodeName?.toLowerCase?.() ?? 'node'}${el.id ? `#${el.id}` : ''}]`
        }
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          try {
            out[k] = cloneable(v)
          } catch {
            out[k] = `[unserializable ${typeof v}]`
          }
        }
        return out
      }
      return String(value)
    }

    const finish = (
      payload:
        | { ok: true; data?: unknown; variables?: Record<string, unknown> }
        | { ok: false; error: string },
    ) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        if (payload.ok) {
          resolvePromise({
            ok: true,
            data: cloneable(payload.data),
            variables: payload.variables
              ? (cloneable(payload.variables) as Record<string, unknown>)
              : undefined,
            logs,
          })
        } else {
          resolvePromise({ ok: false, error: payload.error, logs })
        }
      } catch {
        resolvePromise({ ok: false, error: 'Could not serialize result', logs })
      }
    }

    /**
     * Failure-envelope check for this serialized harness.
     *
     * It is declared inside the injected function on purpose: Chrome
     * serialises only this function's source, so a module-scope helper would
     * become a page-side ReferenceError after bundling.
     */
    const interpretEnvelope = (value: unknown): { ok: true } | { ok: false; reason: string } => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: true }
      }
      const envelope = value as {
        success?: unknown
        ok?: unknown
        message?: unknown
        error?: unknown
      }
      const fieldText = (field: unknown): string | null => {
        if (field === null || field === undefined || field === '') return null
        if (typeof field === 'string') return field
        if (typeof field === 'number' || typeof field === 'boolean') return String(field)
        if (field instanceof Error) return field.message
        try {
          return JSON.stringify(field)
        } catch {
          return String(field)
        }
      }
      const text = fieldText(envelope.message) ?? fieldText(envelope.error)
      if (envelope.success === false || envelope.ok === false) {
        return { ok: false, reason: text ?? 'script reported failure' }
      }
      const positive = envelope.success === true || envelope.ok === true
      if (
        !positive &&
        envelope.error !== undefined &&
        envelope.error !== null &&
        envelope.error !== ''
      ) {
        return { ok: false, reason: text ?? 'script reported an error' }
      }
      return { ok: true }
    }

    try {
      const code = String(input.code ?? '')
      // A working copy the helpers mutate; flushed back on completion.
      const variables: Record<string, unknown> = { ...(input.variables ?? {}) }
      const timeoutMs = Math.max(0, Number(input.timeout ?? 20000) || 0)

      // Capture console output for the duration of the block.
      const consoleLevels = ['log', 'info', 'warn', 'error', 'debug'] as const
      const originals: Record<string, (...a: unknown[]) => void> = {}
      const stringify = (args: unknown[]): string =>
        args
          .map((a) => {
            if (typeof a === 'string') return a
            try {
              return JSON.stringify(a)
            } catch {
              return String(a)
            }
          })
          .join(' ')
      for (const level of consoleLevels) {
        const orig = console[level]?.bind(console)
        originals[level] = orig ?? (() => {})
        console[level] = (...args: unknown[]) => {
          logs.push({ level: level === 'debug' ? 'log' : level, message: stringify(args) })
          try {
            orig?.(...args)
          } catch {
            /* original may be unavailable in isolated contexts */
          }
        }
      }
      const restoreConsole = () => {
        for (const level of consoleLevels) {
          try {
            ;(console as unknown as Record<string, unknown>)[level] = originals[level]
          } catch {
            /* ignore */
          }
        }
      }

      // --- Automa-style helpers ---------------------------------------------
      let nextData: unknown = undefined
      let nextCalled = false
      let returned = false

      const armTimeout = () => {
        if (timer) clearTimeout(timer)
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            restoreConsole()
            finish({ ok: false, error: `JavaScript 代码超时（${timeoutMs}ms）` })
          }, timeoutMs)
        }
      }

      const helpers = {
        automaNextBlock(data?: unknown) {
          nextCalled = true
          nextData = data === undefined ? undefined : data
        },
        automaSetVariable(name: string, value: unknown) {
          variables[String(name)] = value
        },
        automaRefData(keyword: string, path = '') {
          const root: Record<string, unknown> = {
            variables,
            table: variables['dataTable'] ?? [],
            loopData: { loopIndex: variables['loopIndex'], loopItem: variables['loopItem'] },
            prevBlockData: variables['lastResult'],
            globalData: variables['globalData'] ?? {},
            workflow: {},
          }
          let value: unknown = root[keyword as string]
          if (!path) return value
          for (const seg of String(path).split('.').filter(Boolean)) {
            if (value && typeof value === 'object') value = (value as Record<string, unknown>)[seg]
            else {
              value = undefined
              break
            }
          }
          return value
        },
        automaResetTimeout() {
          armTimeout()
        },
      }

      armTimeout()

      // A bare expression (`document.title`, `1 + 2`, `await f()` — no
      // statement keyword) is treated like the agent's run_javascript: wrap it
      // as an ASYNC function so a top-level `await` works, and its value is the
      // result without requiring `return`. Falls back to the plain body (a
      // `return`/automaNextBlock step) whenever the expression wrap does not
      // compile.
      const statementWord = /\b(return|const|let|var|if|for|while|function|switch|try|throw)\b/
      const looksLikeExpression = !statementWord.test(code)

      const buildFn = (wrap?: (src: string) => string) =>
        new Function(
          'automaNextBlock',
          'automaSetVariable',
          'automaRefData',
          'automaResetTimeout',
          'variables',
          wrap ? wrap(code) : `"use strict";\n${code}`,
        ) as (
          a: typeof helpers.automaNextBlock,
          b: typeof helpers.automaSetVariable,
          c: typeof helpers.automaRefData,
          d: typeof helpers.automaResetTimeout,
          v: Record<string, unknown>,
        ) => unknown

      // A statement body compiles as written — unless it uses a top-level
      // `await`, which `new Function` rejects at compile time. Wrapping the body
      // in an async IIFE keeps `return` working (it returns from the IIFE, whose
      // promise the harness awaits below) so the very common
      // `const r = await fetch(...)` script runs instead of dying before its
      // first line. The original error is what the author sees when the wrapped
      // shape does not compile either (a real syntax error).
      const awaitWord = /\bawait\b/
      const wrapStatements = (src: string): string =>
        `"use strict";\nreturn (async () => {\n${src}\n})();`

      const fn = looksLikeExpression
        ? (() => {
            // `new Function` COMPILES without calling, so a shape the
            // expression wrap rejects (e.g. an object literal `{...}`, a
            // labelled statement) throws here — fall back to the plain body.
            // Do NOT invoke it: that would run the user code twice.
            try {
              // An async arrow IIFE: `async () => (<expr>)` keeps a top-level
              // `await` valid and makes the expression value the body's result.
              // (Bare `async (<expr>)` would parse as coercion of an async fn,
              // not an arrow.)
              return buildFn((src) => `"use strict";\nreturn (async () => (\n${src}\n))();`)
            } catch {
              return buildFn()
            }
          })()
        : (() => {
            try {
              return buildFn()
            } catch (error) {
              if (!awaitWord.test(code)) throw error
              try {
                return buildFn(wrapStatements)
              } catch {
                throw error
              }
            }
          })()

      let ret: unknown
      try {
        ret = fn(
          helpers.automaNextBlock,
          helpers.automaSetVariable,
          helpers.automaRefData,
          helpers.automaResetTimeout,
          variables,
        )
      } catch (error) {
        restoreConsole()
        finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
        return
      }
      returned = true

      const settleWith = (data: unknown) => {
        restoreConsole()
        // A returned failure envelope ({ success:false } / { ok:false } /
        // { error }) is a real failure, not a success: only a thrown error used
        // to fail the node, so a script that did not reach its target reported
        // success and the workflow goal silently did not complete.
        const verdict = interpretEnvelope(data)
        if (!verdict.ok) {
          finish({ ok: false, error: verdict.reason })
          return
        }
        finish({ ok: true, data, variables })
      }

      Promise.resolve(ret)
        .then((awaited) => {
          if (settled) return
          // automaNextBlock(...) wins if it was called; otherwise use the
          // returned/awaited value.
          const data = nextCalled ? nextData : returned ? awaited : undefined
          settleWith(data)
        })
        .catch((error) => {
          if (settled) return
          restoreConsole()
          finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
        })
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  })
}
