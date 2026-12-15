# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.25] - 2026-12-15

### Added — Copy blocks across editor windows, and select with Space

The workflow editor now has its own block clipboard. `Ctrl/Cmd+C` or the
toolbar's copy-selection button copies the selection, and `Ctrl/Cmd+V` pastes
it — in the same or another workflow editor window — with fresh ids, the
connections that live inside the copied cluster, the cluster centred in the
receiving viewport and one undo away; the system clipboard stays untouched. A
block's copy button now both drops a duplicate beside its source here and
shares the block, replacing the two buttons that were both labelled Copy;
copying a multi-selection remains a pure copy. Hold **Space** to draw a
selection box (now also when the drag starts over a node or connector) or
click nodes to add or remove them; **Shift** no longer selects.
`Ctrl/Cmd+C` keeps the selected blocks even when a parameter field has focus,
unless text is actually highlighted, and hints when nothing is selected.

### Added — Data table columns can be defined and picked

The **Data table** tab has a **Table columns** area: add, rename (trimmed and
deduped) and remove columns, or adopt a name a block already writes. Block
forms that write to the table — insert-to-column, insert-data columns,
data-mapping source attributes, log-data columns, screenshot columns and
webhook response columns — offer those names as a pick-list while still
accepting a typed name. Delete data becomes a real dropdown once columns exist
(including **All columns**) and keeps a legacy name visible. Both hosts seed
the defined columns into the first `dataTable` row at run start, so loop-data,
the variables view and exports see them before any writer runs; saves, imports
and version snapshots carry the list. Column names only — Automa's column
types are not ported.

### Added — Parse Excel reads multi-row and merged headers

**Parse Excel** gains **Header rows** (1–10), **Key style** (full path per
level, innermost level only, or nested objects) and **Key separator**. Merged
header cells are expanded and blank cells inherit the level above, so a parent
written once or merged across columns still names every column it covers; keys
stay unique by gaining a parent level and then a numeric suffix. With the
default one-row header the output is unchanged. Both hosts share the parser;
the block form, operator schema, requirement checks, palette text and built-in
generator guide describe the new fields.

### Added — A per-block While loop cap

**While loop** now defaults to 50,000 iterations instead of 1,000, with a
**Max iterations** field on the block to override it (0 keeps the default).
Going past the cap fails the node with the effective limit in the error and
does not follow **end**.

### Changed — Run logs keep their text whole

Line-level caps are gone from both executors and the condition runtime: result
lines, OCR/form previews and failed-condition excerpts are no longer cut at
80/120/200 characters. Run-log text has its own 1 MB budget instead of sharing
the 8 KB variable-bag budget, so page bodies and error stacks are written and
read back whole; a single text past 1 MB is still marked capped. The 500-step
cap, debug-variable limits (32 KB / 200 names / newest 3 runs) and 1.5 MB key
budget are unchanged.

### Changed — Workflows run where their visible navigation takes them

The hidden target-site allowlist (`settings.pageContext`), the `WRONG_ORIGIN` /
`WRONG_PAGE` gate and the page-context reanchor repair are removed. Old
workflows carrying the key still load and drop it on the next save without a
schema bump. The same-origin hint and the unanchored-page warning remain.

### Fixed — Save to local writes files during generation, and the save card returns each turn

In workflow-generation mode **Save to local** now runs inline and writes the
file, so a later step can consume it and its output variable is real. With no
download folder configured, the panel shows a save card whose **Choose save
location…** button opens the system picker from that click, alongside **Save to
the extension downloads folder**; an ignored card falls back after 45 seconds.
A configured download folder wins silently, unattended runs write to the
extension folder without prompting, and the same card covers chat's
`save_local`, manual runs and node fixes. A save-as-workflow card dismissed
with **Skip** is offered again on the next generation turn; repeated done
events in one turn still prompt once.

### Fixed — Long legitimate loops no longer trip the dead-loop guard

The 2,000-step guard is counted per walk of a segment (each loop-body iteration
resets it) instead of across the whole run, so a loop over thousands of rows
with a multi-step body can finish. Real cycles — the main chain, a loop body,
or a loop block re-entered through its after port — still fail as "step limit
exceeded, suspected dead loop".

### Fixed — Download-folder file paths name why they missed

A file-path lookup that misses now names the cause and what was scanned
instead of "no matching file": no configured folder, a folder permission the
browser no longer honours, or a download still being written. The worker no
longer pre-checks `queryPermission` (it falsely reported denied for folders
that were readable), a unique same-named file inside the scanned roots is
used, several matches are listed rather than guessed, and an in-flight
download gets up to ten seconds (cancellable) before the failure. The Runner
waits and reports the same way.

### Fixed — Delegated sub-agent cards stay in their round

After a post-turn transcript refresh, panel-only `[agent]` tool cards are
re-inserted after the last restored parent tool entry (falling back to before
the last assistant segment when no parent tool entry survived) instead of
being appended under the final answer.

## [0.6.24] - 2026-12-06

### Added — Either side of a comparison can be a variable

A condition row used to compare a Value (optionally with `{{a}}` interpolation)
against another operand. Either side can now be a **Variable**: type the bare
name or path (`a`, `user.name`, `rows[0].value`) without `{{...}}`, and upstream
variable names appear as suggestions in the input. "Variable `a` equals `是`" and
"variable `a` equals variable `b`" both work, existing `{{a}}` operands keep
working, and a **While loop** re-reads its variable operands before every
iteration, so a body that changes them affects the next check. The operand is
resolved by the shared condition tree, so the extension engine and the Runner
behave the same.

### Added — Settings are saved into the storage folder

Picking a folder under **Settings → Storage location** now writes the complete
Settings object to `settings.json` in that folder: provider profiles, API keys,
custom request headers, the local-agent token and every other field. The folder
carries the whole configuration and can be moved to another machine. Browser
storage keeps only the extension's own configuration (schema version, Feishu
config, marketplace credentials and caches, panel positions) plus writes made
while the folder is unreachable, which are replayed on reconnect. The schema
moves to 11 and settles which copy is authoritative once: a browser copy holding
real settings is written over an older file, while a browser copy that is
missing or pristine never overwrites a real file. `settings.json` stores those
credentials in plaintext — anyone who can read the file can read them, and a
cloud-synced folder syncs them too.

### Changed — Interaction nodes are faster on multi-frame pages

Three latency fixes on the readiness path. The before-wait now asks for
present / visible / enabled in one injection instead of three; the driver skips
its own actionability sampling when the gate just confirmed a ready and
non-animating element; and a wait-armed op is injected into the frame that hosts
the target instead of into every frame. A strict interaction node on a page with
an ad iframe no longer waits out the whole budget in frames that never had the
element.

### Fixed — A loop over elements no longer reads zero from an iframe

`count_elements` answers `found: true` even for a zero count, so the driver's
cross-frame score ranked the top frame's 0 above an iframe's real matches; the
loop then read 0 and never ran its body. A count now ranks frames by the actual
number of matches, and the top frame still wins when every frame reports 0
because its error is the most meaningful one. `element_selector_at` already
preferred a frame that found something, so a count and its selectors now come
from the same frame.

### Fixed — Readiness probes reach stale kernels and closed shadow roots

Two regressions from the batched readiness probe turned "the element is on the
page" into "absent forever", making every strict step time out.
`readiness_probe` joined the kernel vocabulary without a version bump, so a
frame still holding the previous resident kernel answered it generically; the
kernel version is now 9 and a stale kernel is treated as absent and re-injected.
The closed-shadow branch dispatched `element_exists` / `count_elements` /
`actionability` over `chrome.debugger` but not `readiness_probe`, so a shadowed
target fell through to "action unsupported". Both now answer from the same probe.

## [0.6.23] - 2026-12-01

### Changed — Updates overwrite the install folder without a backup

The in-place updater no longer copies the files it is about to replace into a
`browser-copilot-backup-*` folder: it writes the release straight over the
install folder. Every file aborts as a whole when a write fails, the stable
entry points and `manifest.json` are written last, and large files go out in
1MiB slices instead of one huge buffer (the 0.6.22 OCR package failed writing
its 20MB language model in one call). A failed update therefore normally
leaves the old build loadable, and the failure dialog now shows the browser
error plus **Download again** (the current variant's package) and the manual
replacement hint.

### Fixed — A dismissed release no longer reads as "the latest version"

Dismissing an update with the banner's X hides it from the banner and from the
install dialog, but the settings card still offered **Update now** for it; the
click then opened the dialog with no target and said "You are on the latest
version." while the release existed. The card now uses the same
undismissed-and-newer check as the rest of the panel, shows "Version X was
dismissed." and a **Show again** action, and both flows are covered by UI
tests.

### Fixed — The conversation no longer shows a goal status strip

The chat tab painted a goal summary above the composer as soon as a task
started. The strip and everything that only served it — the `goal.state` panel
broadcast, its emitters and the panel-side goal commands — are gone. The goal
still drives task continuity, resume notes, cost and explicit completion.

## [0.6.22] - 2026-11-27

### Changed — Chat tasks run without a round budget

Chat tasks no longer carry a round budget: nothing pauses at "20 rounds used",
and the renew / adjust-budget card is gone. A long task keeps running until the
model produces a result or you press Stop. Unattended runs (scheduled tasks,
workflow AI-agent blocks, delegated specialists) keep their own hard round
limit and simply end when it is reached. Tasks paused under the old budget model
come back as active. Budget leftovers left on screen by an earlier
semi-automatic turn no longer paint the bar or gate a plain question, the
rounds input appears only after **Adjust budget**, and switching, starting or
deleting a conversation clears the old bar and pause card.

### Removed — The keyless default provider

New installs start with an empty provider list; every provider needs its own
key. Pollinations is gone as the keyless default, and a stored
`default-pollinations` configuration is dropped on read and in the v10 schema
migration. Providers that offer free quota keep their badge — free quota is not
the same as keyless.

### Fixed — In-place updates rejected the 0.6.20 and 0.6.21 packages

The 0.6.20 and 0.6.21 release zips were named after the release tag but carried
a `manifest.json` with version 0.6.19, so the updater's "package version must
equal the release version" check refused them as "not a valid extension
archive" and no in-place update could finish. The manifest version is now read
from `package.json` (it had been restated by hand), packaging fails loudly when
a built manifest's version or variant marker drifts, and a mismatch is reported
as "built from a different version, install it manually" instead of blaming the
archive.

### Fixed — A stalled turn can be stopped

Turn pre-flight (transcript read, conversation-index write, page read) had no
timeout and could not be cancelled, so an unresponsive data folder kept the
panel on "preparing" with a Stop button that reached nothing. Each step now
races a 20-second budget and the turn's signal, reports which step stalled, and
a pre-flight cancel ends the turn like any other cancellation.

### Fixed — Switching the storage folder

The folder picker now opens straight from the click instead of after an
IndexedDB handle read and permission query, which could swallow the transient
activation so the dialog never appeared; cancelling is no longer reported as a
failure and a browser without the API gets a localized message. A folder that
can no longer be read can be replaced with an explicit "skip the carry" button
instead of trapping the settings row, and a failed reconnect now says so.

### Added — Recovery card in settings

The settings page has a **Recovery** card whose **Reload extension** button
(behind a confirmation) restarts the extension — tasks stop, the panel closes,
stored data stays — so a stuck panel can reset itself. The download directory's
**Open Downloads folder** shortcut was removed; the locate picker already
reaches the configured folder.

## [0.6.21] - 2026-11-25

### Added — Workflow save versions you can switch back to

Every save that actually changes the graph now leaves a snapshot (up to 20 per
workflow), browsable from the **Versions** tab beside the data table. The list
marks the version the canvas equals as _current_ and refuses to delete it, and
it stores nothing inside the workflow JSON: one index key plus one key per
snapshot, de-duplicated by a content fingerprint that ignores saves with no
change, viewport pans/zooms, card positions, the revision counter and filing
metadata. Snapshots are taken from the exact form written to disk (migrated,
bulk data URLs shed), and a node whose data exceeds 256KB refuses the snapshot
with a visible note instead of silently doing nothing.

### Changed — Applying a version switches to it; it does not create a rollback line

Clicking **Apply** used to append a `rolled back from vN` history row and left
the canvas unsaved. Apply now switches the workflow to that version — content
written, applied row marked current — without adding a version; the list only
grows when edited content is saved again, and a save that just writes back the
applied content adds nothing. The rollback trace line is retired (legacy rows
are dropped when the index is read), and applying preserves filing, parameter
values, provenance, the revision sequence, card positions and viewport.

### Added — Test one operator without replaying the workflow

An operator node's hover toolbar has a **run this block only** button: it saves
the workflow, runs that one node and stops there, using the same interpolation,
retry, readiness, pre-flight and run-log path as a real replay. It is a partial
run, so it skips the goal gate, certification and the first-run health metric;
locator self-heal write-back is kept. Trigger, loop, sub-workflow, group and
loop-breakpoint nodes, and placeholder executors, do not show the button.

### Fixed — An unknown operator no longer vanishes from an older or newer workflow

A block this build does not recognise renders as a visible placeholder card
with working handles, and its original `blockId` and label survive save and
migration instead of being rewritten to `unknown` — an invisible node used to
drop every edge that pointed at it.

### Fixed — Auto-layout keeps branch pairs together and large graphs readable

Condition branches stay adjacent, fallback/retry edges no longer take part in
the beautify pass, large graphs pick a column count for a readable zoom before
shrinking, and the zoom actually applied is what the plan reports. Pure chains
may end with a short row; only graphs with branch groups force full rows.

### Fixed — Retry count and interval share one row

With retry enabled in a block's On error settings, Times and Interval render on
a single row (wrapping only on a narrow dialog) instead of two indented rows.

### Added — The editor's AI assistant edits any step, not just the selected one

Asking for a change used to require selecting the step first: the assistant
could only patch the node the user had picked, so a request like "insert a
dedupe step after step 10 and have the save step write the CSV" was answered
with "please select step 10". The assistant now reads the whole graph — node
ids, wiring, branches, loop bodies and error edges — and answers with a list of
operations that can insert after or before a named step, patch it in place,
move a step, or delete it and reconnect its neighbours. An answer can carry
several operations: they land together or not at all, one undo returns the graph
to its pre-answer state, and an unknown id rejects the whole answer rather than
guessing at the closest node.

### Added — Five whole-graph invariants guard every structural edit

A legal-looking edit can still leave the graph semantically broken, which is
what three separate regressions showed: a loop-scoped variable referenced
outside the loop, a producer deleted while downstream steps still read it, and
a move that carried the loop's exit edge away so nothing followed the loop.
Structural edits are now checked as invariants of the whole graph, in one place:
the entry step cannot be moved or deleted, a loop's breakpoint must stay inside
its body and keep an outgoing edge, no reference may be left without a
producer, and a move may not create a cycle. A move onto a node's own position
is treated as a no-op instead of producing a self-loop.

### Added — Variables that do not resolve are never submitted as literals

A `javascript-code` step was outside the page-action list, so the unresolved
variable guard never reached it: its text is a program, and a `{{loopItem}}`
outside the loop was sent to the site as literal braces, mixed in with five real
submissions. That node class now goes through the same guard and fails with a
readable reason, while genuinely empty values (an empty string, an array that
filtered down to nothing) still pass.

### Changed — Rejections explain what to do, not which code fired

A refused edit says "the entry step cannot be moved — there is nothing before
it to attach to" or "this change would leave a loop with no exit, so the steps
after the loop would never run", naming the reference or breakpoint involved.

### Changed — The graph digest says what each step can see

Each step in the digest now lists the variables reachable at its position
(upstream outputs, plus `loopItem`/`loopIndex` only inside a loop body), so a
prompt cannot place a loop-scoped reference where it does not exist.

### Added — Explicit task budgets: pause, report, renew, finish

A task now carries its budget explicitly (rounds, spent, status, change log).
At the limit the turn **pauses** and shows a card with the six-item report —
goal, completed steps with their evidence, what is still to do, the stop
reason, the cost, and the next actions — then waits for you: renew, change the
budget, or end the task and start a new one. Renewal extends the SAME task
(spent rounds, spent tokens and the no-progress counters are never reset), and
a renewal adds the budget you last set yourself. A task only becomes done when
the model declares it with locatable evidence (URL, element or text); finishing
quietly keeps it open, so the next message continues the same task instead of
quietly opening a new budget. Round limits stopped being a brake: they are a
measurement now, and the hidden ceiling (the old 20 x 10 batches) is gone.

### Added — Unattended tasks extend themselves only on progress

A scheduled task or AI-agent block with nobody watching renews at most **K**
times (default 1, `0` turns it off, range 0–10), only when the segment that
just ran made progress, and each renewal adds one initial budget, so K
renewals cap the total at the initial budget x (1 + K). Every automatic
renewal is recorded in the goal's change log with its segment number and the
evidence that the page really moved. With you in the chat this never happens:
the task pauses and waits.

### Changed — The element-picker crosshair is its own floating control

The crosshair no longer docks inside the minimized plugin window, so it can be
dragged whether or not that icon is on the page, keeps its own remembered
position, and the two controls never overlap: whichever one is dragged keeps
its drop point and the other steps aside by at least 8px. A press on the
crosshair never reaches the page (window-capture swallow, the same mechanism
the open picker already used) and the page's focus is restored after the picker
overlay mounts — a dropdown that closes on `blur`/`focusout` or on a page-level
`pointerdown` handler stays open while you pick inside it. The clipboard helper
no longer leaves focus in its hidden textarea, and in select-only mode one
popup can be kept open across several picks.

### Changed — Unpublishing merges its own pull request

A removal PR now merges right after it opens when the GitHub token can write to
the repository, exactly like a publish: the marketplace cache is dropped, the
card leaves the open list immediately, and no maintainer approval is needed. A
token without write access — every third-party delist — still leaves the PR for
review. `MARKETPLACE_AUTO_MERGE_PULLS = false` restores review for both paths.

### Fixed — A renewal no longer adds the wrong amount, and no field is lost on load

The renewal increment is the budget you last set explicitly, stored on the task
and used by both manual and automatic renewals, so a budget edited to 5 renews
to 10 and then 15 instead of jumping by the old default. The panel sends
commands only — never a number captured from a stale render — and the
whole-field round-trip test introduced here also caught three fields the loader
was silently dropping (`archivedAt`, the archived-goal list, and negative
`roundsAdded` entries written when a budget is lowered).

## [0.6.20] - 2026-11-21

### Added — The agent notices when it is going in circles

Every page action now samples a result signature (URL, interactive controls,
visible text) through a new kernel op (`progress_signature`, shipped on both
hosts) and folds it into a no-progress judge. Concurrent state that stays
unchanged for three successful actions in a row warns the model once; at six it
refuses **only the identical call** — a different tool or different arguments
still runs, because changing approach is the response we want. A page whose
state cannot be read (PDF, a CSP page that blocks injection, `chrome://`, a
restricted frame) is counted only while its URL also stays put: CDP actions can
succeed there, and treating silence as stagnation would stop legitimate tasks.
The signature deliberately excludes scroll position — scrolling without new
content is the classic endless loop — and password values never enter it.

### Added — A repeated irreversible action is refused before it runs

A submit / pay / publish / delete call that already executed with the same
arguments is blocked at dispatch, across turns: the fingerprint lives in the
conversation's durable task record. This is separate from the semi-auto
confirmation vocabulary, so everyday confirmations behave exactly as before.

### Added — A resumed task says what it already did

The conversation keeps a durable task record (goal, executed steps,
irreversible-action fingerprints) beside the transcript. A resumed task gets a
bounded note in its first request: goal, completed steps, the actions that must
never repeat — and its spend, read from the token ledger rather than a second
counter.

### Changed — Storage always keeps the original transcript

Page-read retirement, the emergency hard cap and compaction now build a
**request projection**; the persisted transcript is never rewritten. A retired
read stays legible after a reload, and a resumed task does not have to re-read
pages it already read. The emergency marker is its own `[context-truncated]`
text so it can be asserted separately from a page's own truncation.

### Changed — Compaction is an escape hatch, not an optimisation

Measured on both a short and a long window, compacting cost more than it saved
(cached-prefix re-billing: +8.1% equivalent cost over 16 rounds, +20.7% over 100),
so it now runs only when a request approaches the model window or the provider
rejects an over-length request. The "compress
context" button stays: that is a user decision.

### Fixed — Long tasks no longer inflate their own requests

Hard-capped page reads were skipped by retirement (their JSON was no longer
parseable) and came back wholesale after a compaction, growing a 100-round
request to ~91 KB. They are now retired by tool name. A compaction summary is
sticky for the rest of the turn instead of being discarded on the next round,
and the "context was summarized" notice is only shown when it actually was.

### Fixed — A compaction summary never impersonates the user

Stored summaries carry a `[[compaction-summary]]` marker in the data itself,
are filtered from both replay mappings and bounded to one (older ones are
reclaimed by the next compaction). Progress reminders use the same treatment
with `[[agent-note]]`.

### Known limitations

- **Explicit task budgets are not wired yet.** Goals have a durable budget
  model (`maxRounds`, renewal, unattended K, six-item report) and a lifecycle,
  but the loop does not yet pause at the budget and the panel has no goal bar /
  renew entry. Until that lands, long tasks still end the old way, and a goal
  never completes on its own — do not read this release as "unlimited tasks".
- Cache hit-rate numbers were measured with a scripted provider and a forced
  32K window; real-provider figures are still to be taken.

## [0.6.19] - 2026-11-12

### Added — The editor's AI assistant keeps a conversation per workflow

Every workflow's editor now has its own assistant thread instead of one shared
transcript, and deleting the workflow cleans the thread up. A turn that was
interrupted used to persist nothing — the transcript was written only in the
turn's `finally`, which never runs when the service worker is killed or the
extension reloads — so it now checkpoints after the first user message and
every 5 seconds. A footer switch also sends this workflow's newest finished run
log with the request, so a step that failed at run time no longer has to be
described by hand.

### Added — Run logs can be deleted, copied, and stay bounded

The editor's logs panel gained a per-row delete plus a batch bar (running rows
stay read-only because `finishRun()` would write them straight back), the whole
log copies as text, and the run inspector copies a single variable's value. The
variable viewer is readable, resettable and expandable, and the `/` variable
menu no longer renders under block dialogs. Debug runs stopped keeping a full
variable bag per block: bulk data URLs are shed, long strings and oversized
bags are truncated, a run caps at 500 steps, and finished runs older than the
newest three drop their variables.

### Added — Run becomes Stop while a run is live

While a run is in flight the editor's Run button is replaced by Stop in the same
place, so cancelling needs no other entry point; it returns to Run when the
record finishes.

### Added — Parameterized workflows ask once, or not at all

A workflow that declares its inputs in a `parameter-prompt` block pauses an
attended run and asks for those values in a dialog: fields pre-fill from the
run scope, secrets stay out of the page and the log, and the block's timeout
continues with the declared defaults. Unattended hosts (Runner, schedules,
triggers) keep silent resolution. The values can also be stored on the workflow
itself through one shared dialog in the panel row action and the editor
toolbar — saved values seed the next run and the prompt stops asking, which is
what lets scheduled and manual runs of a parameterized workflow finish
unattended. Blanks still prompt; secrets are never stored.

### Added — Script nodes declare the variables they produce

The operator guide taught `vars.xxx` / `refData`, which are not the script
harness: both hosts pass `variables`, `automaNextBlock`, `automaSetVariable`,
`automaRefData` and `automaResetTimeout` as parameters, so generated nodes
called phantom globals and produced `undefined`. The guide and the escape-hatch
`code` schema now name all five. Because `return`, a bare expression and
`automaNextBlock()` fill only `{{lastResult}}` while a later block reads a
_NAMED_ variable, a `javascript-code` step declares `outputVariables`: the
assistant backfills them from the body, the editor counts the step as a
variable producer, and the `/` menu offers the names instead of flagging the
reference as dangling. An injection failure reports the bridge's real error
instead of falling through to the MV3 eval's CSP message, and an unscoped run
falls back to another injectable tab when the focused window shows an internal
page.

### Fixed — Variables keep their type and generation findings stop blocking

`set-variable` rendered a whole-value reference with `String()`, so copying an
object wrote `[object Object]` and `{{copy.a1}}` could not read a field; a
single-token value now resolves to its raw type, and row-defined variables
count as producers. The webhook executor interpolates its JSON body with JSON
context instead of the engine's generic text pre-pass, so a token in value
position keeps its type and a token inside a string literal is escaped. The
`data-mapping` schema advertises the keys the form and executor actually read
(`dataSource` / `varSourceName` / `sources`) rather than the dead `mapping`
expression. Numbered operator ids read back to their operator, loosely shaped
assistant answers still land with named refusals, and a draft that fails the
producer gate offers **Save anyway** with the findings stored as
`saveWarnings`.

### Changed — Feishu panel, history retention, and two settings gone

The Feishu integration section is regrouped into two cards with an in-panel
status notice, a masked App Secret with a reveal checkbox, and button labels
that match what is in flight. Settings gained per-section retention caps
(conversations, workflow runs, task runs, operation history — default 50,
1–500) and deleting history now shows a loading state. The **AI 修复** entry was
removed from workflow cards — it decided on its own instead of driving the
repair ladder; the engine behind generation validation, the failure center, MCP
and AI debug is untouched. The two default-off run-time switches (start with AI
takeover, auto-repair after a failed run) were deleted along with their budget
helper, and the takeover model picker in Settings → Models stays, because the
takeover paths still read it.

## [0.6.18] - 2026-11-05

### Fixed — Missed click targets no longer pay a dormant 5-second wait

A click node saved with "wait for element" off still carries the catalog's
`waitSelectorTimeout: 5000`. Every run force-arms the wait, and it reused that
dormant value, so a click whose selector did not match polled for 5 seconds;
the actionability pre-check then stacked another 1.2 seconds (a real recorded
run measured 6440 ms before failing).

The forced wait now writes the 2-second runtime default, the wait persisted at
save time matches it, and the pre-check returns at once when the probe reports
a missing target while the kernel is already polling it. A node that explicitly
enabled the wait keeps its own timeout. Clicks whose element is already present
are unaffected; a page that needs 3–5 seconds to render now needs the wait
enabled on that node (or a higher workflow `defaultWaitMs`).

## [0.6.17] - 2026-11-02

### Added — Free model providers, enabled by default

Pollinations is now the default provider on a fresh install (keyless, no setup),
and Settings → Models groups free API providers: Gemini, Groq, Cerebras,
SambaNova, Chutes, Hugging Face, ModelScope, Together, Novita, Nebius,
Fireworks, OpenRouter `:free`, GitHub Models and Zhipu GLM-4-Flash. The new
providers were checked for an OpenAI-compatible `/chat/completions` endpoint;
the four reachable ones returned OpenAI-shaped JSON errors, while the other two
are documented as compatible. Pollinations and the free-tier presets are pure
HTTP calls — no web-chat tab or browser window is involved.

### Added — Free labels in the composer model picker

Free models now carry a **Free** tag in the composer's model picker and on the
provider cards. Mixed catalogs only tag their free family (OpenRouter `:free`,
Together `-Free`, Zhipu `glm-4-flash`), so a paid model never carries the badge.
The **Free to try** group holds only directly usable, keyless providers
(Pollinations); quota-based providers stay in **All providers**.

### Fixed — Applying a listing reads `meta.json` again

A marketplace card comes from a catalog snapshot that can be hours old, while
its workflow file was already fetched fresh. A listing republished with
credentials or new bundled workflows could therefore be applied with the old
meta: `get-secret` steps kept the publisher's private credential ids and the
credentials themselves were never imported. Apply and update now re-read
`meta.json` and plan from the same revision as the body, so the credentials and
bundles always match the installed graph.

## [0.6.16] - 2026-11-01

### Added — Semi-auto asks only before risky actions

Semi-auto used to ask before every page-changing action, which turned reading
and scrolling into a click-through chore. It now asks only for actions the
classifier considers risky: paying or committing an order, typing a password or
verification code (and filling a saved credential), deleting or resetting,
sending or publishing, running page JavaScript, and creating a skill or
scheduled task. Reading the page, taking a screenshot, scrolling, waiting,
navigation and tab bookkeeping run immediately, and so does a click or fill
whose target has a recognisable accessible name. An element the assistant
cannot identify is treated as risky and asks rather than guessing; a bare CSS
selector that matches a payment/delete/send word also asks. A `run_plan` whose
any step is risky asks once for the whole plan. The semi-auto hint, the system
prompt and the affected tool descriptions say so.

### Added — Read-only mode withholds every write tool

A read-only turn no longer receives any write tool schema, so the model cannot
click, type, navigate, fill, scroll, run a script, create a skill or a scheduled
task — and the prompt is smaller. Filling a saved credential (`get_secret`) is
now classified as an action, closing the hole that let read-only use it.
`load_tools` in read-only offers only groups that contain something readable
(tabs, data, skills, ops, delegate) instead of groups it could never load.
Page reads never ask for approval in any mode; the old "attached page" waiver is
gone.

### Added — Specialised page tools load by group

Full auto used to re-send 18 tool schemas (~15.7k characters) on every round,
although most conversations only use the browse loop. Form controls, scrolling,
keys, vision and scripts now ride on-demand groups through `load_tools`, cutting
round one from 19,863 to about 12,400 characters. A stray call still works:
dispatch auto-loads the group and asks the model to retry immediately, and
`run_plan` drives grouped tools directly. Read-only and workflow generation keep
the image reads advertised, and a stray native action in workflow mode is
refused before it can load a group that mode never offers.

### Added — Stop a running workflow or task from its card

While a workflow or a scheduled task is running, its card shows **Running** and
swaps **Run now** for **Terminate**, which cancels every live run of that item;
the History activity board uses the same live snapshot. The button stays
clickable for as long as the run is in flight.

### Added — Locate folders and inspect the installation in Settings

The download-folder setting gained a **Locate** action that opens the native
folder dialog anchored at the configured folder, plus an entry that opens the
browser's default Downloads folder. A new installation card shows the version,
install type, extension ID and a link to the extension's `chrome://extensions`
card; an unpacked install can open its source folder from there.

### Added — Send feedback from Settings

Settings ends with a feedback entry: write a report, keep the diagnostics box
checked to attach the extension version, build, browser and UI language, and
create a public issue in the project repository. Creating the issue uses the
same classic GitHub token the marketplace stores; without one the dialog
connects it in place, and a rejected token is cleared so the next attempt
starts from a clean connect.

### Added — Belong to several teams at once

Team sharing is no longer a single repository. Settings can connect any number
of private repositories, each with its own classic token — teams often live
under different GitHub accounts, so a token belongs to one connection. The
marketplace's Team view reads every connected repository and merges the
results, adding a source filter (all teams, or one repository) once more than
one is connected; each card keeps its own repository, so applying, updating
and unpublishing go back where the workflow came from. A repository that fails
to load only drops its own cards and is named in a banner. Publishing lists
the public marketplace plus every connected repository as targets, reopens on
the repository the workflow was last published to, and keeps drafts separate
per repository. A connection made before this version keeps working and is
migrated on the next change.

### Changed — Tool switches are grouped by loading group

Settings → Tools used to be one flat list of forty switches. It now renders one
section per loading group, in load order, so it answers "what loads when"
rather than just "what exists"; the group definition moved to the chrome-free
library so the worker and the settings sections share one source.

### Changed — Notices, menus and the workflow condition editor

Every top-of-panel notice can be dismissed through one shared banner. The
add-workflow menu opens on click instead of hover. The while-loop condition
builder now matches Automa: a full-width accent trigger, an AND rail, an OR
divider, and side-by-side value inputs; the conditions block's Add path is an
accent action above a plain path list. Log-data workflows are picked from a
shared dropdown instead of pasting an id, truncated history and token names are
exposed on hover, and the token board shows workflow names instead of ids.

### Fixed — Republishing a workflow no longer fails as a conflict

Updating a listing reused the GitHub Contents API call without the existing
blob's `sha`, which GitHub rejects with 422, surfaced as "conflicting changes".
An overwrite now echoes each file's `sha` and deletes files the listing no
longer produces, so a same-author republish is a normal update PR. The apply
button also reads "Update" when an installed workflow has a newer listing.

### Fixed — Operator nodes show the operator name

A generated node titled itself with the internal operator id; it now shows the
operator's display name.

### Docs — READMEs catch up with 0.6.6–0.6.16

Both READMEs now cover the workflow marketplace (public and team sources,
publishing, applying, updates), the Settings page element picker and
`read_selected_element`, in-panel feedback issues, the fifth chat mode
(workflow generate), workflow groups, the canvas assistant and data table, the
AI-agent block's skills/tools switches, several trigger methods and cron on
scheduled tasks, composer `/` commands, `@` attachments and the model picker,
the batch-based action-step limit, on-demand tool groups, the risk-based
semi-auto approval, the read-only tool cut, and the new Settings folder and
installation entries. They also gain the Firefox `.xpi` install path, the
`-firefox` build commands, and the server runner section in the English
edition. The release rule now requires both READMEs to be updated for every tag.

## [0.6.15] - 2026-10-28

### Added — Give each AI-agent block its own skills and tools

An AI-agent node's form now has a "Skills & tools" fold-out. Every tool is on
unless switched off; every skill is off unless switched on — new nodes start
with all skills off, nodes saved before this release keep every skill on, and
generated nodes start empty. Anything switched off is removed from the model
request (a disabled tool's schema, a disabled skill's catalogue line), which
lowers token cost, and a switched-off skill cannot be summoned with `use_skill`
either. Nine state-changing tools — closing, pinning and unpinning tabs,
saving content to a file, creating or updating a skill, listing and creating
scheduled tasks, presenting a plan and delegating to a sub-agent — are no
longer offered to an AI-agent block at all: they are hidden in the form and
refused at dispatch in every run. The node prompt now also states that only a
tool-free reply counts as the answer.

### Added — Let a local agent read the element you picked

Picking an element now also records it for the assistant: every copy-mode click
reports the CSS selector, tag, visible text and capped HTML to the worker, and
the new `read_selected_element` tool (MCP: `read_selected_element`) returns that
record with a ready `target` for `click` / `fill`. A pick made on a different URL
comes back flagged `stale` instead of being mistaken for the current page. The
tool is listed in Settings under the assistant's tools, so it can be switched
off like any other read tool.

### Changed — The picker no longer shows a card

The crosshair's copy mode is now card-less: only the dim overlay and the element
highlight remain, and one click copies the element and closes. Settings → page
element picker also gained a "select without copying" switch: with it on, the
first click only selects and records the element, the highlight stays on the
choice, and a second click or Escape dismisses — so the user can mark an element
and then ask the local agent to read it. Hidden-card mode applies to the
crosshair, not to the workflow editor's element picker, which still needs its
card.

### Changed — Chat turns keep running past one round budget

A panel chat turn treats the configured max action steps as one batch: when it
spends the batch it reports progress and starts another, up to ten batches, so
a long task reaches a result instead of ending halfway. Each checkpoint re-arms
context compaction and the over-length retry; the tools-off wrap-up stays only
as the safety valve at the absolute ceiling. Unattended runs and sub-agents keep
their single hard cap. Step counts are no longer narrated in the transcript: a
turn that does hit the ceiling ends with a count-free localized reason.

### Fixed — Repeated unchangeable tool failures end the streak, not the turn

When a tool keeps failing for a reason repeating cannot change — a page policy,
a permission — it is refused for the rest of the turn after three identical
failures, while retryable errors stay retryable. A panel turn that exhausts its
round budget now gets one tools-off completion that summarises progress,
blockers and the next step, and that answer is persisted instead of the panel
going quiet. The DevTools fallback reports why it failed instead of a bare
null, and the page-forbids-JS error says that repeating the call cannot work.

### Fixed — Image reads work in read-only agent turns

A read-only AI-agent block aimed at an image or captcha could not see it: image
recognition and screenshots were treated as actions, so both the advertised
tools and dispatch withheld them and the turn burned its budget on text-only
page snapshots before ending without an answer. Observation tools are now
exempt from the read-only gates, and the block's guidance points at
recognising the image directly.

### Fixed — The two page buttons move as one

Dragging the crosshair now moves the plugin icon with it, not only the other way
round. A crosshair left behind by a script from an earlier extension version is
dropped when the window mounts instead of sitting in the corner while the icon
moves. Drags also no longer anchor on the hover-scaled button box, which had
made the window jump slightly at the start of a drag.

## [0.6.14] - 2026-10-27

### Added — Pick a page element and copy it into the chat

Settings has a page-element picker: switch it on and a crosshair button appears
on every page, in the bottom-right corner. Clicking it puts the page into pick
mode — hover highlights the element under the pointer, click locks it, and the
confirm action writes the payload to the clipboard so it can be pasted straight
into the chat. What gets copied is chosen right under the toggle: the CSS
selector only, the visible text only, or the element's HTML with tags and text
(descendants included), which stays the default. The locked element's selector
and the payload size are shown on the card, with a warning above 100,000
characters; the copy itself is still performed rather than silently dropped. A
copy failure keeps the card open with a retry hint.

### Changed — Key settings cards move to the top

Download folder, local agent access and team sharing are now the first cards
in Settings, so the setup that needs credentials or paths comes before
appearance and behaviour options.

### Changed — The two page buttons share one floating window

The minimized plugin's restore button defaults to the bottom-right corner, and
the picker crosshair docks into that same window directly above it. Dragging the
plugin icon moves the whole window and keeps the 8 px gap, flipping it below
only when the button touches the top edge. A position the user dragged before is
still restored per window, and opening the picker no longer shifts the icon.

### Fixed — A minimized panel could lose its restore button

Enabling the picker injects its launcher into tabs that were open before the
extension (re)loaded. Every content script of the extension hears every tab
message, so the broadcast for the floating button looked delivered even when
only the picker script was present, and the restore button was never injected —
the page showed just the crosshair. Both scripts now answer their own control
messages with a receipt; a missing receipt reinjects the named script, in both
directions.

### Fixed — A reloaded extension left a dead floating button behind

Reloading the extension orphans the content scripts already on a page: their
host stays in the DOM, but `chrome.runtime` is invalidated, so clicking the
restore icon does nothing — and a freshly injected script skipped mounting
because the window id already existed. Both scripts now recognise that they are
the newest instance and replace a host they did not create, so the icon reopens
the panel again and the crosshair rejoins the same window.

### Fixed — Republishing an update immediately reused a branch

Submitting the same workflow twice within one minute produced the same
`submit/<slug>-YYYYMMDDHHmm` branch, so the second run failed with a 409/422
and surfaced the generic "conflicting change" error. Branch names are now
stamped to the second, and the conflict message explains the recovery steps
(wait a minute; merge or close an already-open pull request for that
workflow).

## [0.6.13] - 2026-10-27

### Added — Type `/` in the composer to run commands and skills

The composer is command-driven: typing `/` opens the same picker that summons
skills, and it now also carries `/compact`, which compresses the context on
demand — the toolbar button that used to do this is gone, so the action lives
where the conversation is typed. Picking a skill (say `/trans`) removes the
typed command from the draft, shows the skill as a tag on the input field's
first line (the field keeps its full width — only the first line starts after
the tag — and grows with the draft instead of scrolling under it), and
applies it to that one message: the send carries the skill, the transcript keeps
the `/trans` tag on the turn, and the next message starts unpinned. In chat mode
the pinned skill's instructions now actually reach the model instead of being
dropped from the short identity prompt. Typing `@` opens the file picker (the
character itself never enters the draft), replacing the paperclip button, and
the placeholder names both gestures. The model picker opens its list above the
control now, so it no longer covers the model it is about to change, and a new
chat is started with a plus icon. The picker's highlighted row is a soft tint
with an accent rule instead of a saturated band, the focused field draws a
single blue frame rather than a frame inside a frame, and the action row (mode,
model, new chat, send) stays on one line at the panel's narrowest.

### Added — Pick the chat model from the composer

The chat composer now carries a model picker next to the send button: every
model of every provider configured in the Models tab, grouped by provider.
Choosing one makes it the active model — the same setting the Models tab edits —
so the next reply is generated by that model, without a trip to Settings. A
failed save moves the picker back and says so instead of leaving the composer
claiming a model the agent is not using. "New chat" and "Send" are icon buttons
now, with their labels kept as accessible names.

### Added — Share workflows inside a private team repository

The marketplace has a second source: a private GitHub repository whose
collaborators are the team. Connect it in Settings → Team sharing with a
classic token that has the `repo` scope. Reads go through the authenticated
contents API, so only people GitHub allows into that repository can see the
listings, and the marketplace tab switches between the public marketplace and
the team source. Applying a team workflow imports its bundles and credentials
the same way as a public one. Publishing to the team opens a pull request
against the repository itself and merges it when the token can push; read-only
members leave the PR for a maintainer. Publish drafts are kept per target, so
credential values typed for one repository never reappear in the other.

### Changed — Update backups delete themselves after the reload

An in-place update backs up the files it replaces inside the install folder.
That backup is now recorded when the update is written and deleted
automatically the next time the panel opens on the new version — opening the
panel proves the reload worked. A backup is kept while the old version is still
running, and while the folder permission is not granted, so the rollback copy is
never lost before it is safe to remove.

### Changed — Deleting a group takes its workflows with it

Removing a workflow group used to leave its workflows behind, resurfacing them
in the ungrouped list. The delete now removes them too, and its confirmation
names the group and counts the workflows that go with it, so the cascade is
visible before anything is removed.

### Fixed — The MiniMax international endpoint is recognised

The MiniMax preset offers `api.minimax.io`, but the vendor lookup only knew the
`.minimaxi.com`, `.minimax.cn` and `.minimax.chat` hosts, so that endpoint read as
an unknown vendor: every thinking level was offered, and "off" became the
generic `reasoning_effort: "none"`, which MiniMax answers with a 400 on M3.1.
The host is mapped now, pinned by a test built on live API answers.

### Fixed — A reply that stops half-way is finished, not silently dropped

Two ways an answer ended mid-sentence with no explanation. The common one is the
provider's own output-token cap: the stream closes cleanly, so the client treated
half an answer as a finished one. Chat now asks the model to continue from the
last character it wrote — up to three times per reply, without spending the
reconnect budget — and says so in the status line; if the cap is reached anyway,
the panel says the reply may be incomplete instead of pretending it ended. The
other was a proxy that drops the connection without closing it: the request hung
forever. A chat request now aborts after 120 seconds of total silence and
reconnects, the same window the assistant already used — a reply that keeps
streaming is never cut, however long it runs.

### Changed — Context compaction follows the model's real window

The compaction trigger used to be 80% of an assumed 256K context window, which
has nothing to do with the model actually configured: a 32K or 128K model never
reached it, so the conversation kept growing until the provider rejected the
request. A conversation now remembers the limit its own provider stated in that
rejection and compacts at 90% of _that_ window from the next turn on, before the
request can fail again. Fixing this also exposed a second bug: the request was
assembled before the size check that compacts it, so that one compaction pass
summarized the transcript and then sent it anyway — the summary now reaches the
outgoing request.

### Added — `/compact` compresses the context on demand

Typing `/compact` in the composer runs exactly the compaction the automatic
trigger does — the older rounds' answers and tool results fold into one summary,
while everything you typed stays verbatim — so a long thread can be slimmed down
before the window fills instead of waiting for the threshold or starting a new
conversation. A toast reports how many messages were replaced, and says so when
there is nothing to compress yet or a reply is still running; the reply being
streamed is never rewritten. The command only appears once the conversation has
something to compress.

_To be released._

## [0.6.12] - 2026-10-26

### Fixed — An imported credential shows up without a reload

Applying a listing that carries credentials writes them in the background, but
the Data tab and an already-open `get-secret` form had read the vault once when
they mounted, so the new entries and field names stayed invisible until the
panel was reloaded. Both now listen for vault changes and refresh in place.

### Added — Credentials travel with a published workflow

Publishing a workflow that uses stored credentials now lists the referenced
credential and field names in the publish dialog and commits them with the
listing. Password-style fields start empty and every other field starts at the
local value; both can be edited, and a filled password raises the existing
"publish anyway" warning. Applying such a listing imports the credentials into
the local vault before any workflow is saved, rewrites the `get-secret` steps in
the parent and its bundled sub-workflows to the imported ids, so the workflow
runs without picking a credential again. Re-applying keeps values the user has
already typed and only adds missing fields.

### Added — A bundled workflow arrives as its own group

Applying a marketplace workflow that calls other workflows now creates a group
named after the parent and files the parent plus every bundled sub-workflow
into it, so the call graph shows up together in the workflows list. An
existing group with that name is reused, and re-applying an update leaves the
workflow wherever the user put it.

### Added — Publish drafts survive closing the dialog

Closing the publish dialog halfway through now saves the form — title,
description, category, tags, video link, screenshots and attachments — as a
draft for that workflow. Opening the same workflow's publish dialog restores
it, and the draft wins over the copy previously published on GitHub. A
successful publish, the "Discard draft" link, or 30 days of inactivity clears
it; at most 8 drafts are kept.

### Changed — Publishing merges its own pull request

A publish now merges the pull request right after opening it when the GitHub
token may write to the marketplace repository, which today means the
maintainer's own releases: the workflow is live immediately and the marketplace
cache is dropped so the card shows up on the next visit. Third-party
publishers keep an open PR for review, exactly as before. Setting
`MARKETPLACE_AUTO_MERGE_PULLS` to `false` restores review for everyone.

### Changed — Marketplace card actions are icons

The marketplace card now carries the GitHub link as an icon beside the workflow
name, and shows like and comments as icon buttons with their counts side by
side in the action row. The like control left the discussion panel, which is
now comments only, and the owner action is labelled 下架 (delist).

### Added — Model settings live in their own tab

Providers, the image model and the AI-takeover model moved out of the general
Settings tab into a dedicated **Model settings** entry in the More menu; both
tabs share one settings store. The add-provider menu puts the custom endpoint
last, and fetched models became a checkbox list so several can be added at
once.

### Added — A scheduled task can carry several trigger methods

Task editing now holds a list of trigger methods instead of one schedule, and
each entry arms its own alarm — one added method is one more scheduled run. The
top-level schedule stays the mirror of the first entry, so existing records need
no migration, and the list shows one chip per method. Five-field **cron**
expressions join the presets, so cadences like "the 1st of every month" or "every
two hours" no longer need a fake weekly list; they are evaluated in local time
through the same parser the Runner already uses, invalid text keeps the editor
from saving, and a pattern that can never occur stays unarmed with a hint. The
`create_scheduled_task` agent tool gained `kind: "cron"`.

### Added — Create a workflow inside a group

Every group header carries a plus action that opens the editor with that group
already targeted, and the first save files the new workflow into it — a later
move from the panel still wins. Empty groups now stay visible so they can
receive their first workflow.

### Added — Editor save state, record-to-canvas and a data table

The Save button is marked while the graph differs from what is on disk, keyed off
a content fingerprint so React Flow's measurement renders never dirty a fresh
workflow. Recording now appends its steps to the open canvas after the terminal
node instead of persisting a second workflow, and a bottom-centre undo / redo /
auto-layout bar joins them; auto-layout keeps clear of the left palette and the
zoom controls moved beside the minimap. A new **Data table** tab explains the
run-scoped variable and lists every writer, reader and written column with
jump-to-node links, and the sidebar header shows a copyable workflow id.

### Changed — The trigger block edits exactly one trigger

The "Workflow triggers" list modal is gone: any change writes a single launch
config, matching what the scheduler can actually arm. A graph imported with
several triggers keeps its primary spec and says so.

### Changed — Webhook header and body panels

The webhook block mirrors Automa's HTTP request editor: a segmented tab strip, a
seven-column grid for header rows with an icon remove control and a full-width
add button, and an inset body preview that opens the body editor in a modal.
Switching to GET/HEAD now falls back to the headers tab instead of leaving an
empty body panel behind.

### Changed — Chat actions sit under every round

Copy and download moved out of the reply bubble into an action row **below** each
finished round (the user's own messages included), revealed on hover or keyboard
focus like desktop agent clients, with the download picker opening upward. Earlier
replies are exportable again instead of only the newest one.

### Fixed — Reasoning tokens always read zero

OpenAI and DeepSeek bill reasoning inside the completion and report it under
`completion_tokens_details.reasoning_tokens`, which the usage parser never read,
so the chat token bar always showed zero. It now prefers the completion-side
field and keeps the old one as a fallback for other gateways.

### Fixed — New group and batch move are distinguishable

Both used a bare plus beside "new workflow" in the workflows header; new group
now shows a folder with a plus and batch move a folder with an arrow.

### Docs — How to update an install without losing data

Both READMEs now describe the two upgrade paths: the in-place updater that ships
from 0.6.8, and the one-time manual file swap older installs still need, with the
reason an in-place swap keeps the extension id (and so its stored data) while
loading the new zip from another folder does not.

## [0.6.11] - 2026-10-26

### Fixed — The marketplace says why a refresh failed, and asks GitHub less often

A failed marketplace refresh used to fall back to the cached cards under a
generic "could not reach GitHub" message, so a shared anonymous rate limit
looked like a network outage. The stale banner now names the real cause, and
for a rate limit it shows the reset time. The catalog freshness window moved
from 30 minutes to 2 hours (`MARKETPLACE_CACHE_TTL_MS`) because the updater and
the marketplace spend the same 60-request/hour budget; manual refresh still
bypasses the window.

### Fixed — Update checks no longer drain the GitHub API quota

The updater and the workflow marketplace share the anonymous 60-request/hour
budget, so normal use could leave the next release check rate-limited and
stuck. A routine check now follows GitHub's public `/releases/latest`
redirect, which settles on the newest tag page without spending API quota, and
asks the API only once a newer tag actually exists — for the asset digest and
notes. A blocked or unreadable probe falls back to the old API path. A failed
check still retries at GitHub's reset time or with 15-minute-to-6-hour
backoff, a successful check clears it, and opening the panel or settings
re-checks a state older than the 12-hour window so a missed alarm heals by
itself.

## [0.6.10] - 2026-10-26

### Added — A workflow marketplace with no new server

Workflows are now shared through the public GitHub repository that already
backs the project. Publishing starts from the workflow card: category, tags,
cover, video and up to three attachments of 200 KB each are written to
`workflows/<slug>/` through a fork and a pull request, and the maintainer
merges it by hand. 工作流广场 lists every published workflow with its author,
category, tags and engagement; search, category filters and sorting narrow the
list, and likes and comments ride the merged PR's reactions and thread. Applying
a card asks for a trust confirmation first, installs a local copy with its
triggers disabled (never auto-run), and reuses that copy on a later apply
instead of stacking duplicates. Installed workflows show an update reminder when
the publisher moved ahead — a newer version, or a changed content hash at the
same version, so a listing that was removed and re-added under an old number
still reaches its users; a published version below the installed one is never
offered. Updating replaces the steps, trigger and settings while keeping the
local id, folder and creation time. Authors can re-edit a published workflow
(title, description, category, tags, video, images and attachments prefill) and
unpublish it through a deletion PR. A workflow that calls other workflows
bundles them into the same publication, and applying the bundle rewrites those
calls to deterministic local copies. Categories gained more built-ins and
publisher-defined entries. The marketplace card renders author, category and
tags as three distinct chips (neutral, filled accent, bordered `#`).

### Fixed — Storage reliability and lost folders

Switching the storage folder now carries the departing folder's data first:
collections merge per record, transcripts and checkpoints travel whole, skills
and agents land per entity file unless the adopted folder holds a newer copy,
and config never moves. A permission still pending is re-granted in the same
click, and a switch that cannot be completed is refused with a reconnect hint
instead of dropping the only copy. Directory changes are announced to every
context and the background's cached handle is dropped, so writes stop landing in
the old folder. A permission downgraded to `prompt` by an extension update is
re-tried when the panel becomes visible or the window regains focus. Editing a
workflow that is already open focuses its editor window instead of opening a
second copy, and a newly created workflow records its editor URL as soon as the
graph loads.

### Fixed — Marketplace reads

A raw-host response is cached for five minutes, 404s included, so the refresh
right after a merge could miss the new listing; metadata reads now bypass that
cache with a unique query while the API reads stay the same. A tree that lists
workflows but yields no readable metadata is treated as a failed read instead of
caching an empty catalog, an empty repository reads as an empty catalog, and a
failed GitHub connection reports its real cause.

## [0.6.9] - 2026-10-24

### Added — Automa-aligned control flow and operators

While loops, Repeat Task and Loop Elements join the loop family. Loop Data and
Loop Elements now expose a single output: the after-loop path belongs to the
loop breakpoint, and stored `output-2` graphs are migrated to the linear shape on
load and save while legacy edges still run as a fallback. Webhook, multi-trigger
workflows and breakpoint debugging arrive together — a `$breakpoint` node pauses
only in Testing mode, and the pause point, variable snapshot, resume and stop all
ride the existing debug bar. Set Variable writes several variables in one node,
and the trigger and webhook helpers are shared by the extension and the Runner.
The editor sidebar narrows to workflow identity and block search, the palette and
logs modal widen, `upload-file` picks its source in a dropdown, block fields can
be edited in a popup, and the operator-guide vocabulary is updated.

### Added — An editor assistant that shows its thinking and writes every operator

Model output streams back with reasoning and answer on separate channels and
stays behind a "Model output" disclosure; thinking effort is sent with the
request and a level the model cannot express is named in the editor. The
assistant may write all 60 writable operators (triggers, proxy and browser
events excluded), and the generation prompt grows from 7.5k to 13k characters
instead of 34k. Hand-picked elements are now editable attachments in step order:
they can be edited or deleted, carry their locator strategy and selector, and
fill empty slots at send time; unused picks are kept for the next message. An
edit that changes no parameter is refused as `no-change` (no undo entry, no
success toast, no certification reset), while a landed edit lists every changed
key old → new with secret values masked. A new-chat button clears the transcript
and bumps a generation counter so an in-flight reply cannot land in it, and the
composer has a drag/arrow height grip (52–240 px). A user edit clears the AI
provenance badge, which answers whether the assistant placed the step.

### Added — Goals, variable access and file paths

A Goal tab edits `settings.goalSpec` summary and success conditions visually,
preserves terminal-state rows, requires a complete row before saving, confirms
deletion and disables L3 certification, and marks the workflow unverified on any
change. Variable references resolve array and object access — `{{rows[0].name}}`,
`{{obj["key"]}}` — through a root variable plus accessors, and the save-time
scanner, provenance tracking, repair strategy and task chaining share that
resolution. `upload-file` and `parse-excel` paths accept `{{variables}}` through
a `{}` menu, and latest-download scans authorised download roots recursively so a
newest file in a subfolder is still found. `parse-excel` detects content first,
so a delimited text export named `.xlsx` parses instead of failing on a truncated
ZIP container; OLE `.xls` magic is still rejected explicitly, unreadable files
report the real cause, and repeated BOMs are stripped.

### Added — A bilingual operator reference

A bilingual reference covers all 63 operators with category pages and stable
anchors, guarded by a coverage check that every palette operator is documented
exactly once; the landing page navigation, footer and section link to it. Block
info icons in the property panel and on palette cards now point at the operator
manual, opening the `-zh` pages from the Chinese locale, and the five custom
operators link there too. The JavaScript code block's helper chips explain each
function's purpose and timing; the audit found `automaFetch` implemented in no
harness and `automaNextBlock`'s `insert` argument unused, so they were removed or
corrected, and a contract test verifies every helper against the page harness,
the local fallback and the Runner.

### Fixed — Close-tab targeted the focused tab

The close-tab operator now closes the tab the run is driving rather than
whatever the browser has focused, no longer reports success when there is nothing
to close, and follows the surviving tab only inside the run's own window instead
of carrying the run into another window. Stored readiness expectations now follow
a value the user later edits, so fill-type blocks stop reporting
`READINESS_TIMEOUT(value-committed)`. Debug mode and ordinary runs share one
behaviour contract, and an idle-timeout failure no longer masquerades as "Cannot
reach the base URL".

## [0.6.8] - 2026-10-22

### Added — In-place self-update from GitHub Releases

Unpacked Chrome installs can update themselves without a server. The panel checks
GitHub's `/releases/latest` every 12 hours and on install/startup, verifies the
package's SHA-256 digest, downloads and extracts the ZIP with path and size
validation, then overwrites the folder the extension was originally loaded from.
That folder is requested once and reused on later updates. Before anything is
replaced, every affected file is copied into a timestamped
`browser-copilot-backup-<version>-<time>` folder inside the install directory —
the old root manifest is stored as `manifest.json.bak`, so the backup cannot be
loaded as a second extension — and `manifest.json` itself is written last, so a
failed write leaves the running version intact. A banner offers the update; the
dialog confirms and ends with a reload action, and the new version takes effect
after `chrome.runtime.reload()`. Firefox and store installs get a release-page
link instead. No remote code is fetched into the running extension: the new
package only runs after Chrome reloads it.

### Added — Multi-model provider profiles and thinking effort

A provider profile now stores every model the user added plus the one in use, and
can send a thinking-effort parameter when the vendor supports it. Presets only
suggest a model, so a prefilled value no longer filters fetched suggestions down
to one entry. The vendor table resolves levels per model family: Qwen3.8 takes
`reasoning_effort` and refuses a token budget in the same request, older Qwen3
keeps the token budget across its documented range, MiniMax accepts a level only
on M3.1-Flash (which always thinks), M3 can be turned off but takes no depth, and
the M2 series always thinks and receives no control at all. Levels a model cannot
express are disabled in the editor, and a rejected request is restated in the
panel's language.

### Added — Workflow groups and batch import/export

The Workflows tab gains collapsible group sections backed by the existing
`folderId`, so grouping only rewrites membership and does not bump revisions or
`updatedAt`. Groups can be renamed, deleted (orphaned members fall back to
ungrouped), and exported as an envelope that carries its member workflows and can
be imported again. Checkbox selection drives batch export of checked workflows,
and the Data tab uses the same selection model for secrets and profiles with a
`browser-copilot-data` envelope. Imports always create new records with fresh ids
and never overwrite local entries.

### Added — Canvas groups, structural undo, and page-grounded AI edits

- A `blocks-group` group block lands on the canvas; its children live in the
  group's own data rather than in the drawflow graph, and the engine, integrity
  checks, run validation, operator classification and edge plumbing all account
  for that. Groups fold by clicking their name, reorder by dragging the header,
  and every card has its own move-to-group menu. Editing a workflow now merges
  the save over the stored record, so its group, plan, table, `createdAt` and
  revision line survive.
- `Ctrl+Z` walks the canvas's structural history back: connections, deletions,
  palette drops, drags (one entry per gesture), auto layout and every landing the
  assistant produced. There is no redo. The handler leaves the key to the field
  whenever focus is in a text input or CodeMirror.
- The floating assistant grounds its answer in a live page snapshot, accepts
  locators the user picked on the page (they outrank the DOM read), can chain
  operators in front of the selected step, and gained edit/replace actions for a
  selected node. When a required parameter cannot be derived from the DOM, the
  automatic retry rides with a screenshot — inline when the vision model is
  answering, otherwise as a description.

### Added — Element picker pins the Nth match and picks by text

A broad selector that matched several repeated rows used to be committed as-is,
so executors silently acted on the first visible match. When the picker finds
more than one match and the consuming block is not an all-matches consumer, the
committed selector is now pinned to the aimed element: the plain selector when it
is unique, otherwise a forced `:nth-of-type` path, then an absolute `:nth-child`
path (XPath wrapped as `(expr)[n]`). A match stepper switches matches and Enter
commits the pinned selector; loop blocks and `multiple` consumers opt out. Text
mode fills the selector with the element's visible text and counts matches with
the kernel's tightest-holder strategy, and verify mode outlines every match
before replying. The picker now swallows `pointerdown`, `mousedown` and `click`
at the window capture phase and can submit on hover plus Enter, so an overlay
that closes on any click no longer defeats it.

### Added — Latest-download uploads, Excel parsing, and specified-path sources

- **`upload-file`** can take the newest matching file from the configured or
  internal download folders (extension) or from the run's recorded downloads
  (Runner), with an optional manual fallback.
- **`parse-excel`** turns `.xlsx`/`.csv` into object rows plus the raw 2-D array,
  through a dependency-free parser shared by both hosts.
- Both operators can target one concrete file stored as a download-relative path
  and picked through a recursive editor list. The extension resolves nested OPFS
  paths; the Runner falls back to the recorded flat file name because headless
  downloads do not preserve directories.

### Added — Failure evidence and goal certification for generation

A failed operator call now carries an evidence bundle: the failure classified
through the shared code table, the kernel's message kept bounded, locator
resolution, candidate counts, and the safe re-run boundary. That boundary is the
last step that committed nothing — re-entering before a submit or publish would
commit it twice — and it is derived from the draft's own nodes. The generation
prompt states both rules: a committed step is never re-run, and a failure caused
by an earlier step is named rather than repeated. The pre-save trial also records
what the goal check actually found (level, unmet rows, reason) and carries it
across a save/load round trip; the save card distinguishes a broken graph from a
graph that ran and left the goal unmet, while a trial that stopped before the
last step still proves nothing and stays silent.

### Changed — One switch for capability toggles

The task panel's per-task enable, the Feishu bot and per-tool toggles, the
editor's boolean block fields, and the Runner console's schedule and trigger
controls now render through one hand-written switch (`role="switch"` with
`aria-checked`) instead of a checkbox. Multi-select and preference checkboxes
remain checkboxes.

### Changed — Saving a workflow no longer offers an AI review

The optional AI review on the chat save-as-workflow card is gone; saving always
persists the captured steps directly. The history review dialog is untouched.

### Fixed — A dropped stream resumes; the ungrouped section collapses

Chat streaming now allows ten fixed-interval reconnects and treats one full
request as the retry unit: a reply that already emitted text resumes from that
point instead of restarting, a stream ending with neither `[DONE]` nor a
`finish_reason` is recognised as the same transient break, and an in-stream error
frame is no longer swallowed. A tool call that was already announced is never
resumed, because half-formed arguments cannot be safely continued. Summary blocks
echoed by full-auto mode are filtered out of the visible reply.

The chevron on the Workflows tab's ungrouped bucket did nothing because the
toggle handler returned early without a group id; it now has its own
collapse-state key and folds without disturbing the groups above it.

## [0.6.7] - 2026-10-19

### Added — An AI assistant on the workflow canvas

The canvas offered two ways to grow a workflow: drag an operator from the palette,
or generate the whole flow from the side panel — and nothing for "add the next
step and fill in its parameters". A round AI button on the canvas now opens a chat
dock that sends the transcript plus a digest of the current graph, and lands the
operators the model picks straight onto the canvas: spliced after the selected
step, or after the end of the main line, chained in the proposed order. A landed
batch is one click from removal, and every AI-authored node keeps a violet
provenance ring and badge so it stays distinguishable from what you wired yourself.
It neither trials a run nor stores a transcript — execution and page evidence stay
with Run / AI Fix.

### Added — Repair reflects on why a round failed

A repair round that ran and still failed used to start the next attempt with
nothing to show for it: the ladder advanced a strategy while dropping everything
the failed candidate had learned, and its prompt carried no page evidence at all,
so the model re-guessed selectors it had already guessed wrong. Reflection is now
a separate model call whose evidence is a live inspection of the page **as it
stands after the failed replay** — the failure scene itself. A reflection may
propose a different strategy, but only as a proposal: the same safety, budget and
dead-end rules the ladder obeys apply to it, so it can reroute the ladder without
becoming a way past the policy gate. An unavailable or mangled reflection degrades
to nothing and the loop behaves exactly as before.

### Added — Two tab-driving blocks do what their labels promise

- **`reload-tab` takes a URL**: filled in, it replaces the tab's address and loads
  that; empty, it keeps reloading the page where it is. The field shares its
  implementation with `open-url`, so the scheme guard and the "one navigation,
  never goto plus reload" rule stay one behaviour.
- **`new-tab` can reuse a tab it opened earlier**: the "update previously opened
  tab" checkbox existed with its label but no executor read it, which is why it was
  left out of the model schema. Each `new-tab` now records the tab it landed on
  and a later one that asks to reuse goes back there instead of stacking another.
  A tab closed since then falls back to creating one.

### Fixed — A native dialog no longer hangs the run forever

A page's native `alert`/`confirm`/`prompt` parks the renderer's JS thread, so a
workflow step whose click handler alerted never settled and the run hung with no
error at all. The CDP monitor now answers `javascriptDialogOpening` (accepting
alert/confirm/prompt, dismissing beforeunload), and every injected operation is
backstopped by a 30-second injection timeout for tabs without a debugger.

### Fixed — A doubled URL scheme after variable interpolation

A `new-tab` URL assembled as protocol dropdown + `{{variable}}` interpolated to
`http://http://host//path` whenever the variable held a full URL, and the browser
parsed that as host `http` with an empty port. The doubled scheme is now collapsed
before navigation, so full-URL and host-only variables both work.

### Changed — Data-tab profiles and credentials edit in dialogs

The inline editor cards pushed the list around while you typed. Create and edit
now happen in the shared FormDialog — the same split as the skill and task
editors — with required-field gating on the save button and save failures
reported inside the dialog where the backdrop cannot hide them.

### Chore

`@pnpm/exe` is no longer offered among the managed package managers.

## [0.6.6] - 2026-10-16

### Added — One get-secret node, several credentials

A node could name exactly one credential, which made a workflow with two APIs cost
two nodes. It now holds a list: pick a credential, and its variable name defaults
to that credential's key and stays editable. Rows stay reachable even when nothing
is stored yet — the add button used to disappear behind an empty state, so the
panel looked dead. A blank row never reaches the graph, and only the reference
(`label · fieldKey`) is ever persisted: values are fetched at run time from
`BC_SECRET_*` in the Runner, and the extension keeps no copy. Guidance now also
tells the model when a plain input block is the better answer to a sensitive value.

### Added — Branch paths in conditions

Conditions can name each branch and the paths a value takes through the tree, so a
`switch`-style graph no longer hides which path ran. A new `elementValue` kind
compares against the text an element actually holds, with a picker on the operator
panel. Older shapes migrate on read; the stored format keeps working.

### Added — Live progress, prompts instead of logs, and duplication

- **Live thinking in chat**: the panel streams the model's reasoning, labels each
  tool call with a plain-language intent, and ticks an elapsed clock per step.
- **AI fix from a prompt alone**: the node-fix dialog no longer requires a log to
  paste — type the goal and it runs. Both repair dialogs then show the same
  detailed fix log as it streams, from one shared event stream.
- **Goal contract in view**: every operator panel can expand the explanation of
  what per-step verification and AI fix actually run on, without expanding the
  section by accident.
- **Workflow duplication**: the Workflows tab copies a saved workflow under a
  fresh id and an auto-generated `"(copy)"` name. The copy starts with no revision
  history — it has earned none — and its trigger is rescheduled in the same step.

### Added — `/` in string fields

Every operator parameter that takes a string opens a variable menu when you type
`/`. Suggestions are scoped to what the node can read at run time (upstream names,
loop context, reader aliases); picking a credential reuses a reachable get-secret
producer or splices a new node upstream, and never writes a secret value anywhere.

### Fixed — Canvas box-select and the empty add button

Holding Space on the canvas now rubber-band selects and, on release, hands the
canvas back to dragging: React Flow never sees a trusted Space keydown in this app,
so the gesture runs off the editor's own key state. And "Add credential" stopped
being a no-op for an operator with no credential stored — that button did not exist.

### Fixed — Attributing an ai-agent block's turn

A workflow's `ai-agent` block bills its turn to a per-node nonce id, so the Tokens
board could neither name nor open that spend. The run's attribution is now threaded
into the nested turn; vision calls and context compaction inside the block ride
along.

## [0.6.5] - 2026-10-15

### Added — Where the tokens go

Model spend was invisible: nothing told you what a chat turn, a generated
workflow, or a nightly task cost. Every provider response is now read for usage
(`prompt_tokens` and `input_tokens` shapes alike, including cached-input counts)
and folded into a ledger that keeps a capped array of detail records for sub-day
buckets plus uncapped per-day rollups for long windows.

- **Tokens tab** under **More**: range chips (today / 7 days / 30 days / since
  first use), a smooth trend line or tables, one headline figure for the window,
  then a breakdown **by feature** — chat, workflow generation, workflow run, AI
  debugging, automatic repair, scheduled tasks, context compaction, vision,
  external API — and **by conversation, task or workflow**. Rows past the
  retention cap fold into an explicit "Other" instead of quietly vanishing. The
  panel is ~400px wide, so each row shows its share of the window as a gauge
  under its name rather than a sixth column.
- Aggregation happens in the service worker (`tokens.stats`), so the panel never
  receives every raw record to add up, and **Clear usage** empties both shapes
  behind a confirmation. Records flush per request rather than batched: an MV3
  worker can be evicted between any two events, and silently losing the spend of
  a turn that already cost the user money is the one failure this board must not
  have.
- **The Runner keeps its own ledger** — same observer hook, same pure
  aggregation functions, so a token counted headless and a token counted in the
  extension are counted identically — in `<dataDir>/token-usage.json`, exposed
  read-only as `GET /api/tokens/stats?range=today|7d|30d|all` (see
  `docs/server.md`). Headless spend stays out of the extension's panel by design.
- Context compaction gets its own consumer row rather than hiding inside "chat":
  it is a real cost the user pays to keep a long turn running.

### Added — One-shot and chained scheduled tasks

- **Run once at a date and time** (`{ kind: 'once', at }`). The alarm disarms
  itself immediately after firing, so "publish at the golden hour" no longer has
  to be faked as a daily task. Times are local; Chrome's 1-minute alarm floor
  means a moment less than a minute away fires about a minute late.
- **Task chains**: a task declares the `outputs` it hands off and which task it
  `followsTaskId`, then references `{{upstream.<key>}}` in its prompt or
  workflow variables. References resolve at the child's own **run** time against
  the parent's last successful output, so a follow-up can be created before its
  input exists (write the comment task while the note is still a draft).
  `chainId` only groups rows in the UI; it carries no engine behavior.
- **Run outputs are persisted** (`TaskRunLog.outputs`) as the cross-task
  handoff. `{{upstream.summary}}` is deliberately capped at 512 characters —
  bulk content belongs in a file artifact or a re-read of the page, because an
  oversized handoff is what used to lose whole run logs.

### Changed — Turn progress survives a closed panel

Minimizing or closing the side panel disconnects its port while the worker keeps
the turn running. The reopened panel sat on a frozen snapshot until the round
ended — and a confirm / ask-user / plan raised while it was away had no listener
left, so the turn hung on a card the user never saw.

- A turn writes to a per-conversation **channel** whose sink is whichever port is
  currently watching, swapped when a panel resumes the conversation; the
  interactive request resolvers live on the channel too.
- Display events emitted since the last transcript change are buffered and
  replayed on reattach, and the reattach notice is a transient phase line rather
  than a permanent entry that split the reply in two.
- **Stop** now names a conversation: a panel can be watching turns from several,
  and Stop must only ever mean the one on screen.

### Changed — The task list is live, and editing is a dialog

- Tasks created from the chat appear immediately. Every tab stays mounted (the
  chat holds a live port and streaming transcript that must survive editing a
  skill mid-answer), so the list used to load exactly once per panel document;
  it now subscribes to storage changes on its own key. The write path already
  notifies, so there is no new broadcast message type and no polling timer, and
  the last-run badge refreshes the same way.
- **Edit** opens a dialog on the shared form-dialog shell instead of pushing an
  inline editor above the list, matching the skill and agent editors.
- Each skill row exports that one skill as JSON that Import reads back
  unchanged; the redundant _Use in chat_ button is gone — pinning a skill happens
  in the chat composer.

### Fixed

- **A malformed skill or agent YAML entry could take down the worker.** A list
  item that is not `key: value` (a bare `- plain text`) made the parser re-read
  the same line forever and grow the array until the isolate ran out of heap —
  and every skills and agents read funnels through it. An unmappable item is now
  skipped, and each item advances at least one line.
- **A stopped full-auto turn used to poison the whole conversation.** Stop
  mid-tool-round persists an assistant `tool_calls` turn with missing results,
  a shape providers reject outright — and because the broken turn stays
  stored, every later message failed with the same 500. The pairing is repaired
  where request bodies are built (`toApiMessages`), so it holds for every host
  (extension, Runner, unattended, delegation) and an already-poisoned
  transcript heals on the next send.
- **Transcript trimming no longer deletes user messages.** The byte budget
  dropped whole turns from the oldest end regardless of role, so the earliest
  things the user typed quietly disappeared. User turns are now the
  transcript's spine: rounds (a `tool_calls` turn and its results) travel
  together, every user turn is kept, and a spine over budget is persisted over
  budget rather than trimmed further.
- **The native-first JS gate reads real evidence.** A step worded as a click
  whose native operator demonstrably ran and failed may use the JavaScript
  escape hatch; without a recorded failure the refusal stands, and it now
  states its own unlock condition.
- **Editor and block fixes**: box-select begins over a node instead of panning
  the canvas (Space pans); the `new-window` block actually re-points the run —
  and its active tab — at the window it opened, instead of reporting success
  while later steps kept driving the launching window.

### Added — Firefox 128+ support (a third install package)

The extension now builds for Firefox from the same sources. `pnpm build:firefox`
assembles `dist-firefox/`, and `pnpm package` ships it as
`browser-copilot-<version>-firefox.xpi` next to the two Chrome builds — the
extension-package form Firefox's install flows expect. The floor is Firefox
128: the user-JavaScript rung needs `scripting.executeScript({ world: 'MAIN' })`,
which landed there.

- **Event page, not service worker.** Firefox MV3 runs `background.scripts`
  with `type: module`; content scripts are classic scripts, so each one is
  bundled as a self-contained IIFE instead of an ES module.
- **No polyfill: `chrome` is aliased to `browser` at compile time** (esbuild
  `define`), because Firefox's `chrome.*` is callback-only while `browser.*`
  returns the promises this codebase already awaits. No call site changed,
  and `typeof chrome` guards read true on both browsers.
- **No `sidePanel`**: the toolbar click opens the Firefox **sidebar**
  (`sidebar_action`), and the in-page floating button's expand action does the
  same. **No `debugger` API**: AI takeover is Chrome-only. **No offscreen
  documents**: local OCR cannot run, so the Firefox package is OCR-free by
  construction, like the lite Chrome build.
- Small deltas: clipboard reads on the event page fall back to
  `navigator.clipboard` / `execCommand`, and `moz-extension://` pages are
  refused by the page reader alongside the other privileged schemes.
- **One shared manifest source**: `scripts/manifest-shared.ts` feeds both the
  Chrome and Firefox assemblers, and a lockstep test
  (`tests/firefox-manifest.spec.ts`) fails if the two drift.
- `web-ext lint` reports 0 errors; the remaining warnings name exactly the
  knowingly-unsupported APIs above. Design, build steps and the verification
  record live in `specs/2026-10-15-firefox-support-design.md` / `-plan.md`.

### Added — Mid-turn supplements

Typing while the model acts is no longer Stop-then-continue — a path that
silently lost the save-as-workflow card and left question cards pending on dead
request ids. A turn now owns a **supplement queue**: a note sent while it runs
is drained at the next round boundary (every tool call already paired with its
result) and recorded as a real `role:'user'` turn. A turn that reaches its
final answer with notes still queued keeps working inside the same task
instead of finishing; notes it never read come back to the composer flagged
rather than dropped. Question cards no longer stack (only the oldest confirm /
ask_user / plan is rendered), Stop announces the interactions it dismissed so
no card outlives its turn, and the generation popup gains a STOPPED state.

### Added — A window of its own for conflicting scheduled runs

Two alarms firing in the same minute both resolved to the newest plugin window
and its one automation tab, so the runs took turns acting on the same page. A
run now **leases a window before it works**: the shared plugin window when
free, otherwise a cascade-positioned unfocused window of its own, closed when
the run settles — and a FIFO queue with a nine-minute budget when every slot
is taken, failing loudly instead of silently skipping. `maxConcurrentRunWindows`
(1..6, default 3) is a Settings number, the Tasks board badges which window
each run drove, and window leases survive a worker eviction so orphaned
windows get reclaimed.

### Added — Generation recalls certified workflows as seeds

Generation now ranks saved, certified workflows by site match, intent overlap
and lexical coverage, and offers the top two to the model at the one seam
every generation path passes before its first page action
(`prepare_workflow_goal`) — advice, not automation: nothing appends a node,
and the model still has to execute every step it reuses. A failing recall
degrades to unseeded generation.

### Added — Feishu delivery for the notification block

The workflow notification block gains a send-to-Feishu checkbox that rides the
same webhook configuration scheduled tasks already use, on both hosts. A
missing webhook or a delivery error is surfaced as an error line in the run
log, never thrown — the desktop notification has already gone out, so the step
still counts as done.

## [0.6.4] - 2026-10-09

### Added — First-run success for generated workflows

Generated workflows used to fail their first manual run almost every time. The
root causes were replay-environment gaps the generation session never sees, and
they are now closed on both sides (see
`specs/2026-09-19-first-run-success-design.md`):

- **Read blocks wait for the element to render.** `get-text` / `attribute-value`
  / `read-page` were single-shot: one `querySelectorAll`, and an empty result
  failed the step. A replay runs back-to-back, so a read right after a
  click-triggered navigation raced the page's own rendering. They now poll
  (120 ms interval, 5 s default window, per-node `waitSelectorTimeout`, explicit
  `waitForSelector: false` opts out); only empty results are retried.
- **Element resolution prefers an exact match.** The in-page kernel's `resolve`
  took the first candidate spec that matched ANY element — a positional CSS
  path that drifted into matching several elements clicked the wrong one in
  silence. A spec matching exactly ONE element now wins over an earlier
  multi-match, with the legacy first-visible behavior kept as the fallback.
- **Recorded selectors are verified against the live page.** Each operator call
  probes its CSS candidates in one injection and records the one matching
  exactly one element (stamped `selectorVerified`); a locator with no live CSS
  match records NO selector, so replay leans on the role/text rich locator
  instead of a misleading positional path. Saving from the generation card also
  hardens the whole graph in one batched pass — editor/import saves are never
  rewritten.
- **Element waits are persisted on the graph at save time** (`lib/workflow/
runnability`), idempotent and structure-preserving, so server/scheduler
  runners and the editor see the same waits the run path force-enables.
- **Missing page anchor is reported instead of failing silently.** A generated
  graph whose first element action has no `new-tab` before it can only replay
  on the page it was generated on; the run gate warns about it and the run log
  gains an origin-mismatch hint when the active tab is a different site.
  `settings.provenance` / `settings.generationOriginUrl` carry the provenance.
- **Opt-in verify run from the save card.** A new checkbox ("Verify run after
  save", default off — the run is real and costs a model call) hands the saved
  workflow to the existing AI-debug loop: real replay, AI repair of failed
  nodes, takeover-free re-verify, with the verdict landing back in the chat.

### Fixed — Provider configuration loss after the storage split

- **`ensureSchema` no longer fabricates defaults over an unreadable
  directory.** When a storage directory is configured but its handle is
  unavailable (extension reload / browser restart), absent config keys are
  left absent instead of being replaced with defaults, and missing
  collections are no longer seeded as empty arrays (a seeded `[]` reaching
  the directory via the outbox replay would clobber the real records on
  file). Browser mode keeps the seed-everything fresh-install behavior.
- **`getSettings` adopts the legacy file when the stored value carries no
  user data**: versions before the split migrated `settings` (the provider
  profiles) into the directory; if a bootstrap already wrote fabricated
  defaults into browser storage, the read path now recognizes the pristine
  default and restores the real settings from `settings.json` — writing the
  adopted value back so the repair sticks.
- Regression-tested in `tests/settings-legacy-adopt.spec.ts`.

### Fixed — Storage directory data loss

- **Config/data split**: with a storage directory configured, user content
  (chats, conversations, history, workflows, drafts, skills, agents,
  profiles, passwords, tasks, checkpoints) is written ONLY to that
  directory; extension configuration (`settings`, provider profiles,
  Feishu config, schema version) stays in browser storage permanently.
- **Outbox instead of a staging mirror**: writes made while the directory
  handle is unavailable (e.g. right after a browser restart, before the
  panel re-grants access) park in a durable outbox instead of being
  misdirected into `chrome.storage.local`. Reads overlay pending entries
  (and deletion tombstones), so a read-modify-write always starts from the
  full latest state — the missing property that let a stale browser copy
  overwrite whole workflow lists. Once access is restored the outbox
  drains into the directory automatically, per-entry guarded so an entry
  older than the file cannot regress it.
- **Read cache**: the last value that reached a file is served while the
  directory is unreachable, so the panel no longer renders empty lists
  that look like data loss. Size-capped (5 MB, conversations evicted
  first); cleared when file mode ends.
- **Per-key write locks** for every read-modify-write collection
  (workflows, settings/providers, skills, agents, conversations,
  profiles, passwords, history, drafts) — shared implementation in
  `lib/key-lock.ts`. Concurrent saves in the service worker no longer
  drop one another's entries.
- **Single writer**: the history tab now saves generated workflows through
  a worker command instead of writing the collection directly from the
  panel, removing the last cross-context race; a source-scan test keeps
  UI contexts from re-importing content-write functions.
- **Safe legacy migration**: pre-upgrade browser copies are merged into
  the files per record (newest `updatedAt` wins) instead of overwriting
  them; legacy config files are adopted back into browser storage on
  first read.
- Settings → storage shows how many changes are waiting to be written to
  the folder.

### Added — One pipeline from generation to repair to verification

The AI path used to be several disconnected surfaces (generate, debug, repair,
recover) with their own vocabulary. It is now one engine and one flow, mapped in
`docs/workflow-ai-architecture-audit.md` and specified across `specs/2026-09-*`
and `specs/2026-10-*`:

- **Workflow IR** (`lib/workflow/ir.ts`) and a trace compiler, so a graph can be
  analysed, rewritten and re-verified without string-parsing editor JSON.
- **A single failure taxonomy**: deterministic classification plus a stable
  failure signature, which is what makes retries, budgets and repair strategies
  comparable across runs.
- **Unified repair engine**: repair candidate contract / parser / apply,
  revisioned repair commits (a fix becomes a revision, not an in-place
  overwrite), a bounded strategy ladder (`lib/workflow/repair-policy.ts`), a
  dynamic repair budget, and goal-aware three-layer verification
  (`lib/workflow/repair-verification.ts`) that asks whether the GOAL landed
  rather than whether each call returned.
- **Autonomous orchestration**: a background repair orchestrator behind a runtime
  adapter, a recovery protocol with phases / resume envelopes, auto-trigger on run
  failure, and a workflow health summary.
- **One entry point in the UI**: the single-entry AI repair flow absorbed the
  secondary recovery dialogs; per-node AI fix can be applied or reverted; the
  proposal shows a diff and a risk preview.
- **Benchmarks as gates**: `pnpm bench:reliability`, `bench:workflow-generation`,
  `bench:workflow-repair`, `bench:debug` against a committed baseline, plus
  acceptance suites for generation, recovery, goals and file upload.

### Changed — A missing parameter no longer blocks the run

Clicking Run used to refuse the whole graph with a toast that vanished in
seconds: one under-filled node and twenty steps executed nothing, and the run log
had no entry for the attempt at all.

- `validateWorkflowForRun` now returns node-attributable findings
  (`WorkflowRunIssue`: severity / nodeId / blockId / nodeName / param / message);
  the `errors` / `warnings` string lists are derived projections of it.
- Findings are written into the run log — one line per graph-level problem, one
  line per blocked node — and the engine stops _before_ the blocked node without
  touching the page, so every step that can work still runs and a step with no
  locator cannot be mis-reported as "element not found" by a readiness poll.
- The editor red-flags the same nodes while you type (one shared rule function),
  and each blocked log row carries a Locate action that closes the panels,
  selects the node and centres it.
- Design, rejected options and the browser-verification steps that are still
  pending: `specs/2026-10-06-run-preflight-log-design.md`.

### Changed — Every operator was real-tested one by one

All 67 operators (63 catalog + 4 custom) were driven in a real browser against a
purpose-built fixture site through the Runner, with evidence shaped so that only
the feature under test could produce it: **148 cases, 142 PASS / 3 FAIL /
3 BLOCKED**, covering 62 operators (5 recorded untestable — cloud-only or needing
real Google credentials). Per-block verdicts, root causes and environment limits:
`specs/2026-10-06-operator-realtest-design.md`. Four questions the port cannot
answer (trusted key events on contenteditable, `await` statement bodies, iframe
scope, variable reads) were re-checked against the loaded extension.

Two user-visible defects came out of it:

- **Advertised options that were never read** now take effect.
- **Exclusive branch gates fell through to the unwired port.** With only the
  "exists" port wired, an absent element still ran that branch, because routing
  fell back to the first outgoing edge. `conditions` and `element-exists` now
  stop when the port the verdict took has no wiring
  (`tests/branch-fallthrough.spec.ts`).

### Added — Files, user input and goal inspection

- **`upload-file` block + file artifacts + a user file picker card**: a run can
  ask for a file at execution time instead of baking one in, and the block names
  the variable it fills rather than carrying the file.
- **Page-side workflow JS expressions and file upload** in the injected kernel;
  injected function bodies are now statically checked to be self-contained
  (`pnpm verify:injected`).
- **Node goal contracts, a goal inspector and a certification modal**, plus
  generation metrics and a recorded scored-locator chain per node — the chain
  that produced a match is now rotated into the node instead of discarded.
- **`ask_user` tool** with structured suggestions, dynamic agent tool groups, and
  loop-back edges in the editor graph.

### Fixed — Goal certification reads the page, not the plan

A long run of real-browser rounds (see `specs/`) turned "the steps ran" into
"the goal is provably true":

- The goal gate now reads the **pre-run** snapshot, so page furniture like a
  `草稿箱(100)` counter can no longer certify a goal by coincidence.
- Only goal rows the run actually made true are certified; a presence row is
  aimed at the words the page really shows, and a step's promise is graded on the
  page that step stood on.
- Replay observes the page and **degrades with evidence** instead of failing
  silently; `pnpm selftest` prints the words the steps really recorded when a goal
  fails.
- Misreads fixed: a popup dismissal is no longer read as a login, and a composer
  mode name is no longer read as a publish act.

### Fixed — Further user-visible repairs

- A `javascript` block now fails when the script returns a failure envelope
  instead of reporting success.
- A generated workflow keeps its identity through save; a draft save stays behind
  the opt-in that names it.
- An unattended replay always gets a directory it can write to.
- Operator parameters aligned across catalog, edit forms, guide and executors;
  operator failures are visible instead of swallowed, and files land where the
  settings say.
- Recovery-phase labels localized in the failure center; the save-card collapse
  button uses the minimize glyph.

### Changed — CI and repository hygiene

- **CI installs pnpm through corepack** instead of `pnpm/action-setup`, and the
  whole tracked tree was brought to the repo's Prettier config; `pnpm lint` /
  `pnpm format:check` are now blocking-green on `main`.
- `AGENTS.md` gained enforcement tags (`[机检]` / `[验收]` / `[纪律]`), reuse rules
  and an evidence-based closing checklist.

## [0.6.3] - 2026-09-16

### Added — Built-in agents & delegation

- **Agent type distinct from Skill**: agents are active, delegatable
  execution units with their own `AGENT.md` persistence, import/export
  and background handlers; skills stay passive injected instructions.
  Six built-in agents ship (one supervisor + search / writing / ops /
  workflow / analysis specialists).
- **`delegate_to_agent` tool** in an on-demand group: runs an isolated
  sub-agent loop (own namespaced conversation id and history, whitelisted
  tools, ≤1200-char summary + artifact references) under the parent's
  confirm / scope. Three hard gates: small-task refusal costing no LLM
  call, ≤4 delegations per turn, ≤1 retry per (agent, task). Delegation
  is opt-in for panel turns; unattended runs stay single-agent.
- **Agents tab** in the side panel, mirroring the skills pattern:
  create / edit name, delegation hint, role, domain, tool whitelist,
  linked skills, delegation flag, round cap and instructions;
  drag-and-drop import and JSON export; built-ins are read-only with a
  "duplicate as mine" action.
- **Built-in agents are editable**: edits keep the `id` and the
  built-in marker under a real `updatedAt`, and the seeder matches by
  `id` first so a renamed built-in survives an upgrade. New
  `agents.reset` command and **Restore default** button write the
  shipped version back (`updatedAt: 0`).
- **Multi-window agent isolation (MCP)**: local bridge now binds
  `agentName → windowId` (N:N, schema v6) plus a per-worker
  `agentId → windowId` map for renames. An unassigned connection is
  refused with an actionable bilingual error once any binding exists;
  `ping` / `tools.list` stay open. `pin_tab` and the resolved-tab
  cache are scoped per window. New worker commands
  `agent.windows.list` and `agent.bindings.set`.
- **Built-in agent i18n**: display name, hint and instructions follow
  the user locale; user-edited built-ins show their custom content.

### Added — Workflow secrets

- **Secrets are no longer embedded in workflows**: when a workflow is
  generated from chat history, `get_secret` actions now emit a
  `get-secret` block that fetches the credential at runtime and stores
  it in a variable, with a downstream `forms` block that references the
  variable. Credential updates are picked up on the next run for free
  and the value is never written into the workflow body.
- **`get-secret` block becomes a dropdown**: catalog data, edit form
  and executor carry a `(credential · field)` pair loaded via
  `listPasswords()` (encoded as `credential="<id>::<field>"`). Older
  workflows with separate `secretId` + `fieldName` keep working through
  a backward-compat fallback. Static imports in the executor fix the
  `window is not defined` crash the MV3 service worker hit on
  `await import()`.
- **`BLOCK_FORM_STRINGS`** gains Credential label, "Loading
  credentials / no credentials" copy and a tip about runtime
  resolution.

### Added — Workflow editor UX

- **Pan / box select**: left-drag pans the canvas; holding Space
  switches to rubber-band selection. Cursor updates via
  `[data-pan-mode]`.
- **Unsaved-changes guard**: `beforeunload` surfaces a native confirm
  when closing the popup mid-edit.
- **Plain-language node descriptions**: generated JavaScript nodes are
  titled by their effects (click, fill, React-compatible value set,
  navigation, storage, network, event dispatch, scroll, …) instead of
  by the first line of code, with specificity-ordered phrases and a
  per-node cap so long batch scripts stay readable. Existing leading
  comments still win.

### Added — SEO & landing page

- **SEO meta** added to all extension HTML pages (description, favicon
  links, unified `lang`); manifest gains `short_name` / `author` /
  `homepage_url`; `package.json` gains repository, bugs, author and
  keywords.
- **Bilingual landing page** (`website/`) with full SEO meta, Open
  Graph, Twitter Card and JSON-LD structured data, auto-deployed by
  `.github/workflows/pages.yml`.
- **Shields.io badges** added to both READMEs.

### Added — Documentation

- **MCP multi-window agent assignment**: setup section explaining how
  to bind each connected agent to its own browser window, the
  isolation semantics, scoped `pin_tab`, refusal of unassigned
  connections, `BROWSER_COPILOT_AGENT_NAME` disambiguation, and the
  `agentId` / `agentName` identity fields in the WS protocol table.

### Fixed

- **Workflow-kind scheduled tasks no longer "look unstarted"**: `executeWorkflow`
  now accepts `reuseRun` so a task-runner-opened run is the one its
  steps land on. Per-storage-key write serialisation in `task-store`
  prevents `recordFinishedRun` / `addRun` / `saveTask` from losing
  each other. The opening line is per-kind (no more "Starting agent
  task…" on a workflow task), and the run `source` is read from the
  tracked value so both halves of one run stay in the same history
  section.
- **`pnpm dev` / `pnpm build` / `pnpm package` restored**: the
  previous scripts/vite.mjs wrapper was never committed; pointing the
  scripts back at `vite` directly is the working state.

## [0.6.2] - 2026-09-13

### Added — AI debugging reliability

- **Offline success-rate benchmark** (`tests/bench/`, `pnpm bench:debug`):
  8 deterministic scenarios driving the real `runDebugSession` with all
  dependencies injected — no browser, no model, no network, safe in CI. Strict
  metric: `verified = takeover-free pass AND goal achieved`.
- **Session telemetry**: `debugSessionStats` + `workflows.debugStats` + panel
  display (success rate, p50/p90 duration, failure phase and reason breakdown).
- **Global retry budget + escape hatch**: a takeover is now capped across the
  whole session, not just per node; exceeding it ends the episode with a reason
  instead of burning model calls.
- **Server tab pinning**: the takeover drives the same tab the run logged.
- **Structured validation results**: debug failures carry `failureReason` +
  `suggestedAction`.
- **Perf/network semantic summary**: console + network buffers are compressed
  into one "page health" line fed back with tool results.
- **Observer preflight** (opt-in, `BC_OBSERVER_PREFLIGHT=1`): a read-only check
  before the first takeover attempt that skips the agent entirely on a
  captcha/login wall.
- **Checkpoints + failure memory**: shared `checkpoints.ts` /
  `failure-memory.ts` modules; retries are primed with structured memory of
  earlier failures of the same node.
- **Per-step checkpoints, persisted**: the engine now reports a checkpoint for
  every settled node (ok / failed / cancelled), written by the extension to
  `checkpoints/<runId>.json` (file area when a data directory is configured,
  else `chrome.storage.local`) and by the server runner to
  `<dataDir>/checkpoints/checkpoint-<runId>.json`. Oldest runs are pruned
  automatically (20 kept by default).
- **Idempotent per-node retries**: attempt 2+ now starts from the variables the
  node saw BEFORE attempt 1, instead of inheriting the half-written state a
  failed attempt left behind (a form already partly filled, a counter already
  bumped) — the same non-idempotency trap, one level down.
- **Session correlation (M4)**: one `sessionId` is stamped onto every run a
  debug session spawns (takeover pass, fix-verify, rewrite-verify) and onto its
  pending-fix records, so runs, checkpoints and takeover stats can be joined.
- **Resume from checkpoint (M4)**: `resumePointOf` derives where an interrupted
  run picks up — the node after the last step that settled cleanly, carrying
  that step's variables. `executeWorkflow({ resumeFrom: runId })` and the new
  `workflows.resume` command use it, reading the in-memory store first and
  falling back to the persisted copy so a restart does not lose the point.
  This is the recovery path for non-idempotent flows: re-driving a login that
  already happened can only fail, so the retry skips what already landed.
- **Resume reaches the panel (M4)**: a workflow whose last run failed now shows a
  **Resume** action next to Run. The panel asks the new `workflows.resumePoint`
  command whether a clean checkpoint exists and only offers the action when it
  does, so it can never advertise a resume that would silently re-run
  everything. The run behind the point is resolved through the persisted index
  when the worker session no longer remembers it — an MV3 worker is evicted once
  a run settles, which is exactly when the user goes looking for Resume.
- **Configurable budgets**: `BC_TAKEOVER_MAX_ATTEMPTS`,
  `BC_TAKEOVER_TOOL_ROUNDS`, `BC_TAKEOVER_AUTORUN_BUDGET`.

### Fixed — AI debugging

- **Non-idempotent workflows no longer retry forever** (login / submit-order /
  send-message / register / pay). Previously a workflow that had ALREADY
  succeeded was judged "not achieved", retried — and because its preconditions
  were gone (there is no login page once you are logged in) every retry failed
  identically, looping until the rounds ran out and then re-looping through the
  replay phase. Three guards now make that impossible:
  - the goal judge returns `alreadySatisfied` when the goal's END STATE already
    holds, and a failed run is judged with that framing (`runFailed`);
  - the session consults the terminal-state check before EVERY retry, before
    the replay escalation and before the rewrite-verify verdict, and reports
    success immediately when the goal already holds;
  - a repeated-dead-end breaker (`REPEAT_FAILURE_LIMIT`) stops the session when
    the same failure signature keeps coming back, telling the user to reset the
    page state instead of looping.
  - The replay prompt also instructs the agent to recognise an already-done
    goal instead of hunting for a form that no longer exists.
  - New benchmark scenario `S9-non-idempotent` pins the behaviour: it ends as
    `✅ 终态已满足` after a single takeover phase, with no replay and no retry.

### Added — Runner hardening

- Timing-safe (`crypto.timingSafeEqual`) Bearer-token auth; **removed the
  `?token=` query-string fallback**; the runner now refuses to boot without a
  token unless `BC_ALLOW_UNAUTHENTICATED=1`.
- CORS allow-list (`BC_CORS_ORIGIN`) and per-IP rate limiting
  (`BC_RATE_LIMIT_MAX` / `BC_RATE_LIMIT_WINDOW`).
- zod request validation for `POST /api/runs`, `POST /api/hooks/:id` and
  `PUT /api/config` (structured `400` + field details).
- Structured `pino` logging throughout (replacing `console.*`), request
  id propagation, and a unified error sink (`server/src/observability.ts`).
- `server/config.json` written with `0600` permissions.

### Added — Engineering

- CI workflow (typecheck, test, lint, format, build, benchmark, server gates),
  Dependabot, `CODEOWNERS`, ESLint flat config, Prettier, coverage baseline.

### Changed

- Automatic runs (`takeoverOnRun`) are now limited to a **single** takeover
  episode (cost ceiling).
- `workflows.takeoverApply` accepts an optional `verify` flag to run a
  takeover-free verification pass after applying a fix (default off).
- Server takeover can apply the agent's `paramsPatch` to an in-memory copy and
  write an audit artifact when `BC_TAKEOVER_APPLY_PATCH=1` (default off).

### Added — Side panel

- **Thinking and tool calls separated in the transcript**: model reasoning
  (`think` blocks) renders in its own collapsed style and tool calls no longer
  appear in the middle of an assistant reply, so one turn no longer reads as
  split paragraphs. Model-only envelopes (active-skill directive, page-selection
  block) are hidden from the user's own bubble through a `displayContent` field
  that is stripped before provider requests.

### Fixed

- Interaction blocks now wait on **every** run (not only debug first rounds).
- Transient LLM failures (429/5xx/network) are retried with backoff, never
  after a stream body has been consumed.
- Snapshot element cap respects the requested `maxElements` (ceiling 250).
- Verdict parsing no longer treats a truncated payload as success.
- **Conversation answer download**: `downloadBlob` relied on an
  `<a download>.click()` plus revoking the blob URL at `setTimeout(0)`, which
  races the browser's async download start and silently drops the file from the
  side panel ("clicking download does nothing"). It now routes through
  `chrome.downloads.download` and revokes the URL only once the transfer is
  accepted, keeping the anchor path as a non-extension fallback.
- **Workflow trigger edits now stick**: the trigger block is denormalized into
  the workflow's top-level `trigger` on editor save (`triggerFromNodes`), so the
  list chip and background listeners reflect the edited launch type. The list
  chip reads the effective trigger kind and six more trigger labels
  (interval / date / weekly / startup / shortcut / element-change) are localized.
  Workflow Import moved into a hover/focus bubble attached to the **New** button.
- Copy/download actions on assistant bubbles stay hidden while a chat answer is
  still streaming and appear only after the turn completes.

[Unreleased]: https://github.com/dcc123456/browser-copilot/compare/v0.6.2...HEAD
[0.6.2]: https://github.com/dcc123456/browser-copilot/compare/v0.6.1...v0.6.2
