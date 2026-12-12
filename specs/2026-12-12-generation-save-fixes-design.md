# Workflow generation: save card re-prompt and a real save-location flow

Date: 2026-12-12 · Area: sidepanel save card, generation-mode save-local, save picker · Branch: main

## Problem (both reports from the user, 2026-12-12)

1. **「工作流生成模式下 第一次跳过了工作流保存 后续就再也不会弹出工作流保存弹窗了」**
   In workflow-generation mode, skipping the save card once silenced it for the rest of the
   conversation.
2. **「工作流生成模式下 无法使用save-location节点来真实保存文件 导致工作流无法执行」**
   In generation mode the `save-local` operator never wrote a file: `operatorExecClass()` classifies
   it `record-only` (`src/lib/workflow/operator-class.ts`), so the tool reports "recorded without
   writing to disk — the replay performs it". A generation turn that needs the file (or whose next
   step consumes it) therefore cannot really do the task; the user only gets a node.

## Confirmed root causes

### 1. The save-prompt gate outlived its turn

`src/sidepanel/ChatTab.tsx`: `promptedRef` keeps the last prompted action-node count **per
conversation**. `maybePromptSaveWorkflow` returns early when the new draft has
`steps <= promptedRef[convId]`, and nothing cleared that entry on Skip / Save / popup close. The
draft is rebuilt from an empty draft on the next turn, so the same task yields the same step count
and the card was silently gated away forever. The popup guard `modalOpenedForRef` was already reset
at turn start, so it was not the swallow.

Fix: the count is a **per-turn** dedupe only (a repeated `done` for one turn must not materialize a
second card). Clear it in `startTurn` and `regenerateAfterValidation` for workflow-mode turns.

### 2. `save-local` cannot write during generation, and the attended picker can never open

Two independent defects:

- `save-local` is in `SIDE_EFFECT_BLOCK_IDS`, so generation records it without running it. That
  classification was written for "drafting must not fire side effects", but the mode really operates
  the page, and a file step the user asked for is part of the task. Recording it means the value
  path/output variable is never proven and a downstream step that consumes the file cannot run.
- The only attended write path was `App.tsx`'s `download:save-picker` listener calling
  `showSaveFilePicker` **inside a `chrome.runtime.onMessage` handler**. That API requires transient
  user activation and throws `SecurityError` when it is not called from a user interaction
  ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/Window/showSaveFilePicker), "Transient
  user activation is required"). No message handler has it, so the picker never opened; the 4s
  timeout then fell back to the extension's internal OPFS directory, i.e. the file was not where
  the user could find it.

## Decisions

### D1 — `save-local` executes during generation

Remove `save-local` from `SIDE_EFFECT_BLOCK_IDS` / `RECORD_ONLY_REASONS`. It is an operator the user
asks for by name; running it is what "工作流生成模式真实操作页面" already promises. Everything else
that stays record-only (webhook, notification, export-data, nested agent runs, …) keeps its reason.

Side effects of this decision, accepted:

- A generation turn may write a real file. That is the requested behaviour.
- The configured download folder still wins silently (`writeToConfiguredDir`), so users who set one
  see no change besides the step really running.
- With no configured folder the attended path asks (D2) instead of silently writing to OPFS.
- `export-data` stays record-only: this report is about the single-value save step, and widening the
  write surface further is a separate topic.

### D2 — the side panel answers a save request with a clickable card

Add `SaveLocationCard` (modeled on `UserFilePickerCard`): the background sends
`download:save-picker`; the panel renders a card with

- **「选择保存位置…」** — opens `showSaveFilePicker` synchronously in the click handler (real user
  activation), writes the bytes in the panel (the handle only exists there), replies `{ ok: true }`;
- **「保存到扩展下载目录」** — replies `{ fallback: true }`, letting the caller write the internal
  OPFS directory immediately (no waiting);
- a 45s auto-fallback so an ignored card never stalls a run, plus a 60s background timeout.

Non-interactive requests (no human present) are answered `{ ok: false, canceled: false }`
immediately — no card, no timeout to wait out. The background then writes the internal directory as
today. This keeps unattended runs (bridge / scheduler / trial replay) non-blocking.

Whether a human is present travels explicitly instead of being guessed:

- `WorkflowExecCtx.interactive?: boolean`; the engine sets it from the run's `promptToken` (only
  panel/editor-launched runs carry one) and forwards it to sub-workflows.
- The generation bridge (`background/operator-tool-run`, `node-fix-engine`) is attended by
  definition → `interactive: true`.
- The chat agent's `save_local` tool is attended → `interactive: true`.
- `askSaveViaSidePanel(name, payload, { interactive, timeoutMs })` gains the option and a `fallback`
  reply flag. Defaults preserve today's behaviour for every caller that does not pass it.

## Evidence

- `tests/chat-save-dialog-reprompt.spec.tsx`: reproduces bug 1 before the fix (no card/popup on the
  second turn) and pins Skip→new turn, Save→new turn, and same-turn dedupe after it.
- `tests/save-location-card.spec.tsx` (new): card renders for an interactive request, choose →
  picker + write + `{ok:true}`, extension-folder → `{fallback:true}`, non-interactive → immediate
  refusal, 45s auto-fallback.
- `tests/operator-exec-bridge.spec.ts` / `tests/operator-tool-exec.spec.ts`: `save-local` moves from
  the record-only list to the executed list.
- `tests/save-local-executor.spec.ts`: interactive context forwards `{interactive:true}` and the
  `fallback` reply writes the internal dir.
- `tests/skills.spec.ts`: the generator's instruction-headroom guard stays at 60 chars — the guide
  was tightened instead of lowering it (the save-local row/note grew by the new order).
- `resolveTransferMode` / `SaveMode` in `lib/download-dir` are deleted: the chat `save_local` path
  was their only production caller (through an unreachable branch), so keeping them would leave dead
  API behind.
- Gates: `pnpm typecheck`, `pnpm test` (555 files / 6236 tests), `pnpm build`, `pnpm format:check`,
  changed-file `eslint`, `pnpm bench:debug` (6/9 = baseline 0.6667), `pnpm verify:injected`.
- **Real-browser verification** (unpacked `dist/` in Playwright-driven Chromium, `tmp/` scripts):
  - the real side panel renders the card for an interactive `download:save-picker` request;
  - 「保存到扩展下载目录」 answers `{ok:false, canceled:false, fallback:true}` over the message
    channel and the card disappears;
  - a non-interactive request is answered immediately and renders no card;
  - a real saved workflow (`set-variable → save-local`) run with no `promptToken` executes the
    operator and writes `browser-copilot-downloads/smoke-save-local.txt` with the produced content;
  - the same workflow run WITH a `promptToken` shows the card mid-run, and answering
    「保存到扩展下载目录」 lets the run finish and write `smoke-attended.txt`.
- **BLOCKED**: the OS save dialog itself is a native window Playwright cannot operate, so the
  「选择保存位置…」 → `showSaveFilePicker` → write-to-picked-file branch is verified only
  structurally (the call is the first statement inside the click handler). Manual check: workflow
  mode → ask the agent to save something with no download folder configured → the card appears →
  click 「选择保存位置…」 → the OS dialog opens → save to the Desktop → the file is there and the
  step reports the saved path. The agent-driven generation turn itself also needs a live model and is
  outside this harness.
