import { useCallback, useEffect, useMemo, useState } from 'react'
import { Minimize2 } from 'lucide-react'
import { effectiveLocale, messagesFor, type Messages } from '../lib/i18n'
import { sendCommand } from '../lib/messages'
import { syncToFiles } from '../lib/fs-store'
import { autoReconnectStorage, STORAGE_RECONNECTED_EVENT } from '../lib/fs-reconnect'
import type { Agent, Skill } from '../lib/types'
import AgentsTab from './AgentsTab'
import ChatTab from './ChatTab'
import DataTab from './DataTab'
import HistoryTab from './HistoryTab'
import { I18nProvider } from './i18n'
import MarketplaceTab from './MarketplaceTab'
import ModelsTab from './ModelsTab'
import SettingsTab from './SettingsTab'
import SkillsTab from './SkillsTab'
import TasksTab from './TasksTab'
import TokensTab from './TokensTab'
import WorkflowsTab from './WorkflowsTab'
import WindowPicker from './WindowPicker'
import UserFilePickerCardHost from './UserFilePickerCard'
import UpdateCenter from './update/UpdateCenter'
import { ConfirmHost } from '../ui/confirm'
import { ToastHost } from '../ui/toast'
import RunInputHost from '../ui/RunInputHost'
import type { RunInputDialogLabels } from '../ui/RunInputDialog'

type TabId =
  | 'chat'
  | 'skills'
  | 'agents'
  | 'tasks'
  | 'workflows'
  | 'history'
  | 'marketplace'
  | 'tokens'
  | 'data'
  | 'models'
  | 'settings'

/** Always shown in the top bar. */
const PINNED_TABS: TabId[] = ['chat', 'workflows', 'history', 'tasks']
/** Collected under the fixed "More" dropdown. Agents sits right after skills. */
const MORE_TABS: TabId[] = [
  'skills',
  'agents',
  'marketplace',
  'tokens',
  'data',
  'models',
  'settings',
]

const TAB_LABEL: Record<TabId, keyof Messages> = {
  chat: 'tabChat',
  skills: 'tabSkills',
  agents: 'tabAgents',
  tasks: 'tabTasks',
  workflows: 'tabWorkflows',
  history: 'tabHistory',
  marketplace: 'tabMarketplace',
  tokens: 'tabTokens',
  data: 'tabData',
  models: 'tabModels',
  settings: 'tabSettings',
}

export default function App() {
  const [active, setActive] = useState<TabId>('chat')
  // `null` until settings load, so the first paint uses the browser language
  // instead of flashing English at a Chinese user.
  const [localeSetting, setLocaleSetting] = useState<string | null>(null)

  /**
   * Skills are owned here, not by SkillsTab.
   *
   * Chat needs the list to populate its skill picker, and SkillsTab edits it.
   * Holding it at the shared parent means creating a skill shows up in Chat
   * immediately, without either tab reaching into the other.
   */
  const [skills, setSkills] = useState<Skill[]>([])
  const [activeSkillId, setActiveSkillId] = useState<string | null>(null)
  const [agents, setAgents] = useState<Agent[]>([])

  const refreshSkills = useCallback(async () => {
    try {
      const result = await sendCommand({ type: 'skills.list' })
      if (result.type === 'skills.list') setSkills(result.skills ?? [])
    } catch {
      // Non-fatal: the Skills tab shows its own error when the user opens it.
    }
  }, [])

  const refreshAgents = useCallback(async () => {
    try {
      const result = await sendCommand({ type: 'agents.list' })
      if (result.type === 'agents.list') setAgents(result.agents ?? [])
    } catch {
      // Non-fatal: the Agents tab shows its own error when the user opens it.
    }
  }, [])

  const refreshLocale = useCallback(async (): Promise<void> => {
    try {
      const result = await sendCommand({ type: 'settings.get' })
      if (result.type === 'settings') setLocaleSetting(result.settings.locale ?? 'auto')
    } catch {
      setLocaleSetting('auto')
    }
  }, [])

  useEffect(() => {
    void refreshLocale()
    void refreshSkills()
    void refreshAgents()
    // Best-effort drain of the storage outbox: writes the service worker
    // parked while the directory handle was unavailable (e.g. right after a
    // restart, before the panel re-granted access) are pushed into the folder
    // here. Idempotent and safe to run on every open.
    void syncToFiles().catch(() => {})
  }, [refreshLocale, refreshSkills, refreshAgents])

  // A reconnected folder may hold a different `locale` than the fallback copy
  // shown while it was unreachable; re-read so the whole panel switches with it.
  useEffect(() => {
    const reload = (): void => void refreshLocale()
    window.addEventListener(STORAGE_RECONNECTED_EVENT, reload)
    return () => window.removeEventListener(STORAGE_RECONNECTED_EVENT, reload)
  }, [refreshLocale])

  // An extension update drops the storage folder's granted permission (Chrome
  // re-granting requires a user gesture, which the worker can never provide —
  // see lib/fs-reconnect). `syncToFiles` above already fails silently in that
  // state; this retries on the panel's first interaction so the folder
  // reconnects itself instead of waiting for the manual button in Settings.
  useEffect(() => autoReconnectStorage(), [])

  // Storage (re)connection success — automatic (above) or via the manual
  // button in Settings — re-reads the shared skill/agent lists. On the open
  // sequence the first read runs while the handle is still 'prompt' and comes
  // back from the cache/empty fallbacks; without this the skills loaded after
  // the reconnect only appeared after a full panel restart.
  useEffect(() => {
    const listener = (): void => {
      void refreshSkills()
      void refreshAgents()
    }
    window.addEventListener(STORAGE_RECONNECTED_EVENT, listener)
    return () => window.removeEventListener(STORAGE_RECONNECTED_EVENT, listener)
  }, [refreshSkills, refreshAgents])

  // Skills can change from outside this panel's commands — most visibly the
  // agent's `create_skill` tool inside a chat turn. The worker broadcasts
  // `skills.changed`, and without this listener a freshly created skill would
  // only appear after the panel was closed and reopened: missing from the
  // Skills tab, uneditable there, and absent from the composer's slash menu.
  // Agents have the same refresh contract (`agents.changed`).
  useEffect(() => {
    const listener = (message: unknown): void => {
      const type = (message as { type?: string } | undefined)?.type
      if (type === 'skills.changed') void refreshSkills()
      if (type === 'agents.changed') void refreshAgents()
    }
    chrome.runtime.onMessage.addListener(listener)
    return () => chrome.runtime.onMessage.removeListener(listener)
  }, [refreshSkills, refreshAgents])

  const locale = effectiveLocale((localeSetting ?? 'auto') as 'auto', navigator.language)
  const i18n = useMemo(() => ({ locale, t: messagesFor(locale) }), [locale])
  // Copy for a `parameter-prompt` dialog the panel launched mid-run.
  const runInputLabels = useMemo<RunInputDialogLabels>(() => {
    const t = i18n.t
    return {
      title: t.runInputTitle,
      workflow: (name) => t.runInputWorkflow({ name }),
      submit: t.runInputSubmit,
      stop: t.runInputStop,
      requiredMark: t.runInputRequiredMark,
      requiredField: (name) => t.runInputRequiredField({ name }),
      invalidJson: t.runInputInvalidJson,
      secretHint: t.runInputSecretHint,
      timeoutHint: (seconds) => t.runInputTimeoutHint({ seconds }),
    }
  }, [i18n])

  // A deleted skill must not stay selected in Chat, or the turn would reference
  // instructions that no longer exist.
  useEffect(() => {
    if (activeSkillId && !skills.some((skill) => skill.id === activeSkillId)) {
      setActiveSkillId(null)
    }
  }, [skills, activeSkillId])

  // --- "More" dropdown menu ------------------------------------------------
  const [moreOpen, setMoreOpen] = useState(false)

  // Close the "More" menu when clicking outside.
  useEffect(() => {
    if (!moreOpen) return
    const onDown = (): void => setMoreOpen(false)
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [moreOpen])

  // History tab dispatches `bc:open-conversation` when the user clicks
  // "continue chat" on a past conversation. Switch to the Chat tab and let
  // ChatTab's own listener do the resume.
  useEffect(() => {
    const handler = (): void => setActive('chat')
    window.addEventListener('bc:open-conversation', handler)
    return () => window.removeEventListener('bc:open-conversation', handler)
  }, [])

  // The tokens board deep-links into the Tasks and Workflows tabs the same way:
  // App only flips the active tab, the target tab listens for the id and
  // highlights the row (HistoryTab's `bc:open-history` is the sibling).
  useEffect(() => {
    const openTask = (): void => setActive('tasks')
    const openWorkflow = (): void => setActive('workflows')
    window.addEventListener('bc:open-task', openTask)
    window.addEventListener('bc:open-workflow', openWorkflow)
    return () => {
      window.removeEventListener('bc:open-task', openTask)
      window.removeEventListener('bc:open-workflow', openWorkflow)
    }
  }, [])

  /**
   * Minimize: collapse this panel into a floating page button.
   *
   * The worker marks the window minimized FIRST (unattended runs stay scoped
   * to it; the page shows the floating button), then this panel closes
   * itself. MV3 has no `sidePanel.close()`; `window.close()` from inside the
   * panel page is the supported way to dismiss it. If the close is ignored
   * by some build, the panel simply stays open over an already-minimized
   * window — harmless, the next manual close restores consistency.
   */
  const minimizePanel = useCallback(async (): Promise<void> => {
    try {
      const win = await chrome.windows.getCurrent()
      if (typeof win?.id !== 'number') return
      await sendCommand({ type: 'panel.minimize', windowId: win.id })
      window.close()
    } catch (error) {
      console.error('[Browser Copilot] could not minimize the panel', error)
    }
  }, [])

  // Other tabs (e.g. the Workflows tab's failed-run banner) dispatch
  // `bc:open-history` to deep-link into the History tab. HistoryTab itself
  // listens for the detail payload (section + run id to expand); App only
  // needs to flip the active tab.
  useEffect(() => {
    const handler = (): void => setActive('history')
    window.addEventListener('bc:open-history', handler)
    return () => window.removeEventListener('bc:open-history', handler)
  }, [])

  // Worker asks the side panel to invoke the native "save as" picker. Only the
  // panel can do this because it needs a user gesture; the worker then gets
  // `{ ok }` / `{ ok:false, canceled }` back via sendResponse.
  useEffect(() => {
    const type = 'download:save-picker'
    const handler = (
      message: {
        type?: string
        payload?: { suggestedName?: string; text?: string; base64?: string }
      },
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ): boolean | undefined => {
      if (message?.type !== type) return
      const payload = message.payload
      void (async () => {
        // A picked location is not a saved file. The handle the picker returns
        // exists only in this document, so the write has to happen here — the
        // worker cannot reach it. (It used to discard the handle and answer
        // `{ ok: true }` anyway, so every manual save reported success while
        // writing nothing at all.)
        let handle: FileSystemFileHandle
        try {
          handle = await window.showSaveFilePicker({
            suggestedName: payload?.suggestedName ?? 'file.txt',
          })
        } catch (error) {
          const canceled = error instanceof DOMException && error.name === 'AbortError'
          sendResponse({ ok: false, canceled })
          return
        }
        try {
          const writable = await handle.createWritable()
          try {
            if (typeof payload?.base64 === 'string') {
              const binary = atob(payload.base64)
              const bytes = new Uint8Array(binary.length)
              for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
              await writable.write(bytes)
            } else {
              await writable.write(payload?.text ?? '')
            }
          } finally {
            await writable.close()
          }
          sendResponse({ ok: true })
        } catch {
          // Not a cancel: the user picked a location and the write itself
          // failed, so the caller must report a failure rather than a save.
          sendResponse({ ok: false, canceled: false })
        }
      })()
      return true
    }
    chrome.runtime.onMessage.addListener(handler)
    return () => chrome.runtime.onMessage.removeListener(handler)
  }, [])

  return (
    <I18nProvider value={i18n}>
      <nav className="tabs">
        {PINNED_TABS.map((id) => (
          <button
            key={id}
            className="tab"
            data-active={active === id}
            onClick={() => setActive(id)}
            type="button"
          >
            {i18n.t[TAB_LABEL[id]] as string}
          </button>
        ))}
        <div className="tab-more-wrap">
          <button
            className="tab tab-more"
            data-active={MORE_TABS.includes(active)}
            onClick={(e) => {
              e.stopPropagation()
              setMoreOpen((v) => !v)
            }}
            type="button"
          >
            {i18n.t.tabMore}
            <span className="tab-more-caret">▾</span>
          </button>
          {moreOpen && (
            <div className="tab-more-menu" onMouseDown={(e) => e.stopPropagation()}>
              {MORE_TABS.map((id) => (
                <button
                  key={id}
                  className="tab-more-item"
                  data-active={active === id}
                  onClick={() => {
                    setActive(id)
                    setMoreOpen(false)
                  }}
                  type="button"
                >
                  {i18n.t[TAB_LABEL[id]] as string}
                </button>
              ))}
            </div>
          )}
        </div>
        <button
          className="tab tab-minimize"
          title={i18n.t.panelMinimize}
          aria-label={i18n.t.panelMinimize}
          onClick={() => void minimizePanel()}
          type="button"
        >
          <Minimize2 size={14} aria-hidden="true" />
        </button>
      </nav>
      {/* Releases / reload prompt; sits between the tab bar and the active tab
          so an available update is visible from every panel. */}
      <UpdateCenter />
      {/*
        Every tab stays mounted: the chat holds a live port and streaming
        transcript that must survive the user editing a skill mid-answer.
      */}
      <div style={{ display: active === 'chat' ? 'contents' : 'none' }}>
        <ChatTab
          active={active === 'chat'}
          skills={skills}
          activeSkillId={activeSkillId}
          onSelectSkill={setActiveSkillId}
        />
      </div>
      <div style={{ display: active === 'skills' ? 'contents' : 'none' }}>
        <SkillsTab
          skills={skills}
          activeSkillId={activeSkillId}
          onChanged={refreshSkills}
          onStopUsing={() => setActiveSkillId(null)}
        />
      </div>
      <div style={{ display: active === 'agents' ? 'contents' : 'none' }}>
        <AgentsTab agents={agents} skills={skills} onChanged={refreshAgents} />
      </div>
      <div style={{ display: active === 'tasks' ? 'contents' : 'none' }}>
        <TasksTab />
      </div>
      <div style={{ display: active === 'workflows' ? 'contents' : 'none' }}>
        <WorkflowsTab />
      </div>
      <div style={{ display: active === 'history' ? 'contents' : 'none' }}>
        <HistoryTab />
      </div>
      <div style={{ display: active === 'marketplace' ? 'contents' : 'none' }}>
        <MarketplaceTab active={active === 'marketplace'} />
      </div>
      <div style={{ display: active === 'tokens' ? 'contents' : 'none' }}>
        <TokensTab />
      </div>
      <div style={{ display: active === 'data' ? 'contents' : 'none' }}>
        <DataTab />
      </div>
      <div style={{ display: active === 'models' ? 'contents' : 'none' }}>
        <ModelsTab />
      </div>
      <div style={{ display: active === 'settings' ? 'contents' : 'none' }}>
        <SettingsTab onLocaleChange={setLocaleSetting} />
      </div>
      {/* Shared custom confirm/alert dialog host (replaces window.confirm). */}
      <ConfirmHost />
      {/* Shared toast host — without it `toast()` calls in this panel are no-ops. */}
      <ToastHost />
      {/* Multi-window picker for "ask" unattended runs (see background/window-policy). */}
      <WindowPicker />
      {/* Workflow upload-file blocks in user-select mode ask here for files. */}
      <UserFilePickerCardHost />
      {/* `parameter-prompt` dialog for a workflow this panel started. */}
      <RunInputHost labels={runInputLabels} />
    </I18nProvider>
  )
}
