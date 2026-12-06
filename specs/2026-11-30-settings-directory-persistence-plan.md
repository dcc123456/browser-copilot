# Settings Directory Persistence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist the complete plaintext `Settings` object in the selected storage directory without regressing upgrades, offline writes, directory switches, or reconnect behavior.

**Architecture:** Reclassify only `settings` as a content key in the existing file-backed store. Add a schema-11 authority migration and a locked outbox cleanup primitive; keep all public settings APIs unchanged. Reload existing settings consumers on the existing reconnect event.

**Tech Stack:** TypeScript, React, Chrome MV3 storage/File System Access APIs, Vitest, Testing Library.

---

### Task 1: Settings migration and content routing tests

**Files:**

- Modify: `tests/settings-legacy-adopt.spec.ts`
- Modify: `tests/fs-store.spec.ts`

- [ ] **Step 1: Replace legacy-adoption expectations with schema-11 authority tests**

Use the existing `PROVIDER`, fake directory, IndexedDB, and Chrome mocks. Add provider headers and a local-agent token so the fixture proves complete plaintext persistence:

```ts
const PROVIDER: ProviderProfile = {
  id: 'p1',
  presetId: '',
  label: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'sk-test',
  model: 'deepseek-chat',
  headers: { 'X-Test': 'plain-text' },
}
```

Each directory-upgrade test must seed `schemaVersion: 10`, call `ensureSchema()`, then inspect both `settings.json` and browser storage. Add this local reader and use it in the complete-object assertion:

```ts
async function readSettingsJson(handle: FakeDir): Promise<Record<string, unknown>> {
  const text = await new FsDirectory(handle as unknown as FileSystemDirectoryHandle).readText([
    'settings.json',
  ])
  return JSON.parse(text ?? '{}') as Record<string, unknown>
}

expect(await readSettingsJson(handle)).toMatchObject({
  providers: [PROVIDER],
  localAgentToken: 'local-token',
})
expect(chrome.store.has('settings')).toBe(false)
```

For a pristine browser value plus a real legacy file, assert the file provider remains unchanged and `fs-outbox.settings` is absent. For an unreachable directory plus real browser settings, assert the outbox contains the real provider and the browser value remains until `syncToFiles()` succeeds. For an unreachable directory plus pristine settings, assert neither a file nor a default outbox entry is created. Seed a pristine pending settings entry and assert migration removes it without touching a real file.

- [ ] **Step 2: Update routing tests without weakening other config-key coverage**

Replace the generic config fixture with `feishuConfig` in config-routing and legacy-config-adoption tests. Keep `settings` in the content round-trip and add a direct file-area assertion:

```ts
await area.set({ settings: { providers: [{ id: 'p1' }] } })
expect(dataDir(node).children.has('settings.json')).toBe(true)
expect(chrome.store.has('settings')).toBe(false)
```

Extend adoption coverage so an existing target `settings.json` wins on first directory selection, while departing settings win when switching directories. Extend the existing fake IndexedDB with `put` and `delete` operations rather than mocking storage internals.

- [ ] **Step 3: Run the tests and confirm the new expectations fail**

Run:

```bash
pnpm vitest run tests/settings-legacy-adopt.spec.ts tests/fs-store.spec.ts
```

Expected: FAIL because `settings` still routes to browser storage, schema remains 10, and locked pending-value cleanup does not exist.

### Task 2: Locked outbox cleanup and schema-11 migration

**Files:**

- Modify: `src/lib/fs-store.ts`
- Modify: `src/lib/storage.ts`
- Modify: `src/lib/fs-outbox.ts`

- [ ] **Step 1: Reclassify settings and add the narrow outbox cleanup primitive**

Remove `'settings'` from `CONFIG_KEYS`. Keep all other config keys and `adoptConfigKeys()` unchanged. Add this export to `fs-store.ts`, using existing imports and lock semantics:

```ts
export async function discardPendingValue(
  key: string,
  shouldDiscard: (value: unknown) => boolean,
): Promise<void> {
  await withKeyLock(OUTBOX_KEY, async () => {
    const outbox = await readOutboxMap()
    const pending = outbox[key]
    if (!pending || !shouldDiscard(pending.value)) return
    delete outbox[key]
    await chromeLocalArea.set({ [OUTBOX_KEY]: outbox })
  })
}
```

Remove the now-unused `adoptLegacyConfigValue()` export. Update comments in `fs-store.ts` and `fs-outbox.ts` so they no longer claim settings never use content fallback structures.

- [ ] **Step 2: Implement the one-time settings migration**

Set `SCHEMA_VERSION = 11`. Import `discardPendingValue`. Add a private helper in `storage.ts`; clearing an old reachable outbox entry before the authoritative file write keeps a failed migration retry from replaying stale data:

```ts
async function migrateSettingsForDirectory(directoryConfigured: boolean): Promise<boolean> {
  if (!directoryConfigured) return false
  const stored = await chrome.storage.local.get(KEY_SETTINGS)
  const browserSettings = stored[KEY_SETTINGS]
  const hasRealBrowserSettings =
    browserSettings !== undefined && !isPristineSettings(browserSettings)
  const grantedDirectory = await getGrantedFsDirectory()

  if (hasRealBrowserSettings) {
    if (grantedDirectory) await discardPendingValue(KEY_SETTINGS, () => true)
    await area.set({ [KEY_SETTINGS]: normalizeStoredSettings(browserSettings) })
  } else {
    await discardPendingValue(KEY_SETTINGS, isPristineSettings)
    await chrome.storage.local.remove(KEY_SETTINGS)
  }

  return !grantedDirectory && !hasRealBrowserSettings
}
```

Call it immediately after `directoryConfigured` is known and before `area.get()`:

```ts
const skipSettingsNormalization = await migrateSettingsForDirectory(directoryConfigured)
```

In the existing normalization loop, skip only that protected settings case:

```ts
if (unreadableGap || (key === KEY_SETTINGS && skipSettingsNormalization)) continue
```

Do not stamp schema 11 until migration and normalization have completed successfully.

- [ ] **Step 3: Simplify settings reads**

Remove `adoptLegacyConfigValue` from imports and make `getSettings()` only read and normalize the unified area:

```ts
export async function getSettings(): Promise<Settings> {
  const stored = await area.get(KEY_SETTINGS)
  return normalizeStoredSettings(stored[KEY_SETTINGS])
}
```

- [ ] **Step 4: Run focused storage tests**

Run:

```bash
pnpm vitest run tests/settings-legacy-adopt.spec.ts tests/fs-store.spec.ts tests/fs-reconnect.spec.ts
```

Expected: PASS, including no browser mirror while connected and no fabricated default outbox entries.

### Task 3: Reconnect UI regression and implementation

**Files:**

- Modify: `tests/settings-provider-models-ui.spec.tsx`
- Modify: `src/sidepanel/hooks/useSettings.ts`
- Modify: `src/sidepanel/App.tsx`

- [ ] **Step 1: Write the failing ModelsTab reconnect test**

Mount ModelsTab with the existing helpers and call `openProviderEditor()`. Wait for the initial model input, replace `currentSettings` with a different provider model, dispatch the existing event, and assert a second read and visible update:

```ts
expect(await screen.findByDisplayValue('deepseek-chat')).toBeTruthy()
window.dispatchEvent(new Event(STORAGE_RECONNECTED_EVENT))
expect(await screen.findByDisplayValue('deepseek-reasoner')).toBeTruthy()
```

Use an initial `deepseek-chat` value and a post-reconnect `deepseek-reasoner` value so the assertion distinguishes the reload from the initial render.

- [ ] **Step 2: Confirm the test fails before the UI change**

Run:

```bash
pnpm vitest run tests/settings-provider-models-ui.spec.tsx
```

Expected: the new reconnect case FAILS because the hook only listens for store-change notifications.

- [ ] **Step 3: Reload settings on the existing reconnect event**

In `useSettings.ts`, import `STORAGE_RECONNECTED_EVENT` and add a cleaned-up listener that calls the existing `load()`:

```ts
useEffect(() => {
  const reload = (): void => void load()
  window.addEventListener(STORAGE_RECONNECTED_EVENT, reload)
  return () => window.removeEventListener(STORAGE_RECONNECTED_EVENT, reload)
}, [load])
```

In `App.tsx`, reuse one `reloadLocale()` callback for mount and the same event. It calls `getSettings()` and applies `setLocaleSetting(settings.locale)`; clean up the listener on unmount.

- [ ] **Step 4: Run the UI and reconnect tests**

Run:

```bash
pnpm vitest run tests/settings-provider-models-ui.spec.tsx tests/fs-reconnect.spec.ts
```

Expected: PASS.

### Task 4: Bilingual documentation

**Files:**

- Modify: `README.md`
- Modify: `README.zh-CN.md`

- [ ] **Step 1: Document the settings file and plaintext credentials**

Add `browser-copilot/settings.json` to both storage sections. State in matching English and Chinese text that it contains the complete settings object, provider API keys, custom headers, and local-agent token in plaintext. Mention that anyone who can read the file can read those credentials and that a cloud-synchronized selected directory may synchronize them.

- [ ] **Step 2: Correct the browser-storage wording**

Replace the absolute claim that nothing is written to browser storage after choosing a directory. Explain that settings/content use files as their primary copy, while other extension config and the disconnected outbox/cache still use browser storage. Keep both README sections structurally aligned.

### Task 5: Automated gates and real extension acceptance

**Files:**

- Temporary evidence only: `tmp/`

- [ ] **Step 1: Run all focused tests together**

```bash
pnpm vitest run tests/settings-legacy-adopt.spec.ts tests/fs-store.spec.ts tests/settings-provider-models-ui.spec.tsx tests/fs-reconnect.spec.ts
```

Expected: PASS.

- [ ] **Step 2: Run every required extension gate**

```bash
pnpm typecheck
pnpm test
pnpm lint
pnpm format:check
pnpm build
```

Expected: PASS. Existing unrelated failures must be reported verbatim and must not be fixed by changing unrelated agent modules or generated artifacts. A red required gate blocks commit.

- [ ] **Step 3: Verify through the real side panel**

Load the built unpacked extension. Using a temporary directory and fictitious credentials, choose the directory in Settings, save and activate a provider with an API key and custom header in Model settings, and inspect `browser-copilot/settings.json`. Verify the full object is present and no normal browser settings mirror remains while connected. Change a model and one ordinary setting, reload the extension, re-grant access, and verify both restore from the file.

Exercise schema-10 upgrade authority, permission loss/outbox replay, reconnect UI refresh, locale refresh, and switching back to browser storage. Save scripts/reports only under `tmp/`. Mark any browser-visible item BLOCKED if real evidence cannot be obtained.

### Task 6: Memory and delivery

**Files:**

- Modify: `memory/2026-11-30.md`
- Modify: `memory/index.md`

- [ ] **Step 1: Inspect the final diff and stage only this feature**

Run `git status` and `git diff --check`. Exclude condition-variable workflow files, `pnpm-lock.yaml`, `.prettierignore.local`, and all `tmp/` evidence.

- [ ] **Step 2: Append the required memory entry**

Use subject `feat(storage): persist settings in the selected directory`. Record user-visible behavior, actual gate/browser evidence, and unresolved items; update only today’s `memory/index.md` row.

- [ ] **Step 3: Commit and push only if every required gate is green**

```bash
git commit -m "feat(storage): persist settings in the selected directory"
git push origin main
```

Report the commit hash, user-visible behavior, and copyable manual test steps. If a gate or real-browser acceptance is blocked, do not claim completion or push a commit that violates repository rules.
