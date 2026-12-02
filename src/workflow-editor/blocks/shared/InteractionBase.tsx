/**
 * InteractionBase — React port of Automa's EditInteractionBase.
 *
 * The shared skeleton for every element-interaction block (click, forms,
 * get-text, hover, ...): a description field, a find-by dropdown (CSS/XPath),
 * the selector textarea with pick/verify actions, and a "selector options"
 * fold-out (multiple, mark element, wait-for-selector + timeout). Block forms
 * render extra fields above/below via `children` and `header` slots.
 *
 * @module workflow-editor/blocks/shared/InteractionBase
 */

import type { ReactNode } from 'react'
import { Checkbox, Expand, Field, NumberInput, TextArea } from './Field'
import SelectorField from './SelectorField'
import type { Patch } from './Field'

export interface InteractionBaseProps {
  data: Record<string, unknown>
  onChange: Patch
  /** Extra fields rendered between description and the selector row. */
  header?: ReactNode
  /** Extra fields rendered after the selector options. */
  children?: ReactNode
  hideSelector?: boolean
  hideMultiple?: boolean
  hideMarkEl?: boolean
  hideDescription?: boolean
  /**
   * Offer the "Readiness observation" switch (data.readinessEnabled, default
   * off). Only blocks whose step the readiness gate can actually observe —
   * click / hover / forms — pass this; read-only blocks (get-text, download)
   * have no observation to switch on and must not show it.
   */
  showReadiness?: boolean
  /**
   * The selector means EVERY match (loop blocks) even though the generic
   * `multiple` option is hidden: the picker must keep the broad selector
   * instead of pinning one match.
   */
  pickAllMatches?: boolean
}

export function str(data: Record<string, unknown>, key: string): string {
  const v = data[key]
  return typeof v === 'string' ? v : ''
}
export function bool(data: Record<string, unknown>, key: string): boolean {
  return data[key] === true
}
export function num(data: Record<string, unknown>, key: string, fallback = 0): number {
  const v = data[key]
  return typeof v === 'number' ? v : fallback
}

/** One spec of a conversation locator, as human-readable text. */
function describeSpec(spec: unknown): string {
  if (!spec || typeof spec !== 'object') return ''
  const s = spec as { how?: unknown; value?: unknown; role?: unknown; tag?: unknown; nth?: unknown }
  if (typeof s.how !== 'string' || !s.how || typeof s.value !== 'string') return ''
  const tag = typeof s.tag === 'string' && s.tag.trim() ? `${s.tag.trim()} ` : ''
  const nth = typeof s.nth === 'number' && s.nth > 0 ? ` [#${s.nth + 1}]` : ''
  if (s.how === 'role') {
    const role = typeof s.role === 'string' && s.role.trim() ? s.role.trim() : 'element'
    return `${tag}role=${role} "${s.value}"${nth}`
  }
  if (s.how === 'text') return `${tag}text "${s.value}"${nth}`
  return `${tag}${s.how}=${s.value}${nth}`
}

/**
 * Human summary of the node's conversation locator (`data.target`, written by
 * the chat→workflow generator for role/text targets a CSS selector cannot
 * express). Empty when the node has none — the plain selector shows instead.
 * Exported for forms that render a selector row outside this skeleton (the
 * ocr block's element source).
 */
export function targetSummary(data: Record<string, unknown>): string {
  const target = data['target'] as { primary?: unknown; fallbacks?: unknown } | undefined
  const primary = describeSpec(target?.primary)
  if (!primary) return ''
  const fallbacks = Array.isArray(target?.fallbacks) ? target.fallbacks : []
  const extra = fallbacks.map(describeSpec).filter(Boolean)
  return extra.length > 0 ? `${primary} ｜ fallback: ${extra.join(', ')}` : primary
}

export default function InteractionBase({
  data,
  onChange,
  header,
  children,
  hideSelector,
  hideMultiple,
  hideMarkEl,
  hideDescription,
  showReadiness = false,
  pickAllMatches = false,
}: InteractionBaseProps) {
  const findBy = str(data, 'findBy') || 'cssSelector'
  const selector = str(data, 'selector')

  return (
    <div className="wf-form">
      {!hideDescription && (
        <Field>
          <TextArea
            value={str(data, 'description')}
            placeholder="Description"
            onChange={(v) => onChange({ description: v })}
          />
        </Field>
      )}

      {header}

      {!hideSelector && (
        <>
          <SelectorField
            data={data}
            selector={selector}
            onSelector={(sel) => onChange({ selector: sel })}
            findBy={findBy}
            onFindBy={(v) => onChange({ findBy: v })}
            multiple={bool(data, 'multiple') || pickAllMatches}
          />

          <Expand title="Selector options">
            <div className="wf-selector-options">
              <div className="wf-selector-options-row">
                {!hideMultiple && (
                  <Checkbox
                    checked={bool(data, 'multiple')}
                    onChange={(v) => onChange({ multiple: v })}
                    label="Select multiple elements"
                    title="Apply the block to every matched element"
                  />
                )}
                {!hideMarkEl && findBy === 'cssSelector' && (
                  <Checkbox
                    checked={bool(data, 'markEl')}
                    onChange={(v) => onChange({ markEl: v })}
                    label="Mark the element on execution"
                  />
                )}
              </div>
              <Checkbox
                checked={bool(data, 'waitForSelector')}
                onChange={(v) => onChange({ waitForSelector: v })}
                label="Wait for selector"
              />
              {bool(data, 'waitForSelector') && (
                <Field label="Timeout (ms)">
                  <NumberInput
                    value={num(data, 'waitSelectorTimeout', 5000)}
                    min={0}
                    fallback={5000}
                    onChange={(n) => onChange({ waitSelectorTimeout: n })}
                  />
                </Field>
              )}
              {showReadiness && (
                <Checkbox
                  checked={bool(data, 'readinessEnabled')}
                  onChange={(v) => onChange({ readinessEnabled: v })}
                  label="Readiness observation"
                  title="Poll the element before and after this step (extra page probes — slower, but catches not-ready elements and values that never committed)"
                />
              )}
            </div>
          </Expand>
        </>
      )}

      {children}
    </div>
  )
}
