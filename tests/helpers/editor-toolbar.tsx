/**
 * Shared TopToolbar fixture: the bar needs ~20 props to render, and every spec
 * that asks about one button would otherwise re-declare the whole set (and drift
 * the moment the component gains a prop).
 *
 * @module tests/helpers/editor-toolbar
 */
import type { TranslateFn } from '../../src/workflow-editor/i18n'

/** Key passthrough, so DOM labels read as i18n key names unless a spec brings its own. */
export const passthroughT = (key: string) => key

export function toolbarProps(
  overrides: Record<string, unknown> = {},
  t: TranslateFn = passthroughT,
): Record<string, unknown> {
  return {
    paletteOpen: false,
    onTogglePalette: () => {},
    debugMode: false,
    onToggleDebug: () => {},
    testingMode: false,
    onToggleTesting: () => {},
    saving: false,
    dirty: false,
    running: false,
    recording: false,
    onSave: () => {},
    onRun: () => {},
    onStop: () => {},
    stoppingRun: false,
    onOpenLogs: () => {},
    onOpenGoal: () => {},
    onOpenDataTable: () => {},
    onOpenVersions: () => {},
    parameterCount: 0,
    onOpenParameters: () => {},
    onToggleRecording: () => {},
    selectedCount: 0,
    onPackSelection: () => {},
    onCopySelection: () => {},
    t,
    ...overrides,
  }
}
