import { describe, expect, it } from 'vitest'
import { advertiseTools, buildSystemPrompt, TOOLS } from '../src/background/agent'
import {
  ADVERTISABLE_OPERATOR_CATEGORIES,
  CORE_OPERATOR_TOOL_NAMES,
  OPERATOR_CATEGORY_TOOL_NAMES,
} from '../src/lib/workflow/operator-categories'
import { JAVASCRIPT_BLOCK_ID, operatorToolName } from '../src/lib/workflow/operator-tools'
import { BUILT_IN_SKILLS } from '../src/lib/builtin-skills'
import type { BlockCategory } from '../src/lib/workflow/blocks/types'

/**
 * Pins the size of the agent payload. Every turn re-sends the system prompt plus
 * the advertised tool schemas, so bloated descriptions are paid on every single
 * round of every conversation. When you add a tool or expand descriptions, raise
 * a budget deliberately — and prefer deleting duplicated prose over growing it.
 *
 * Workflow generation used to be the cheap case: four operators outright, the
 * rest handed out by CATEGORY. That dispatch is what made the mode lose runs —
 * a step whose operator sat in an undeclared category stalled the turn on a
 * use_operators detour or the activate-and-retry penalty — so the mode now
 * advertises EVERY operator category from round one (the model may still narrow
 * the surface consciously via `use_operators`). The price is accepted
 * deliberately: round 1 measures ~63k chars (~19k tokens), several times full
 * auto, and only in this mode.
 *
 * Raised 18_000 → 20_000 when `present_plan` (the plan skill's approval
 * hand-off, ~1.2k schema) joined the always-advertised core: plan-first needs
 * the tool reachable in round one, not after a load_tools round trip.
 *
 * LOWERED 20_000 → 12_600 when the specialised page tools moved into on-demand
 * groups (forms / flow / keys / vision / script — see TOOL_GROUPS): the core
 * surface is now the universal browse loop plus the read and interaction tools,
 * measured system=4_317 tools=8_091 total=12_408. This is the point of the
 * change — round one used to spend nearly half its tool budget on schemas most
 * conversations never touch. Raising this back toward 20k means the grouping
 * silently regressed; prefer a new group over a bigger menu.
 *
 * 12_600 → 12_700 when the semi-auto mode line started spelling out WHICH
 * actions ask first (pay / password / delete / send) instead of "every action
 * asks": measured total=12_661, +253 chars, and it buys the whole risk-based
 * gate its own prompt.
 * 12_700 → 14_250 for the batched form pair (`form_fields` + `fill_form`,
 * ~1.5k of schema). That is the point of the change: one 40-field form now
 * costs two rounds instead of forty, so the schemas pay for themselves in the
 * first form filled. Both are withheld in workflow generation (see
 * WORKFLOW_WITHHELD_TOOLS), where the per-field `wf_op_forms` operator records
 * the node a batch cannot.
 * Kept at 14_250 for the "3+ values" threshold (measured 14_210): the batch is
 * now the default above three fields, and `fill` lost its "preferred for ALL
 * text entry" claim, which is what made models queue up single fills.
 * Raised 14_250 → 14_300 for the mixed-form read (+59): `form_fields` now names
 * the `multiple` flag, and `fill_form` says what a value MEANS per kind —
 * without it a model mirrors a radio's own text into a checkbox and the page
 * reads that as "leave it unchecked".
 */
// Raised 14_400 → 15_000 for `goal_complete` (spec R10): the explicit
// completion tool adds its schema to every agent turn (~450 chars) and it is
// not optional — without it a task can never be declared done. The schema was
// compacted first (summary dropped, one-line descriptions).
const MAX_ADVERTISED_PAYLOAD_CHARS = 15_000
/**
 * The full catalog (core + every on-demand group) must also stay bounded.
 * Raised 19_500 → 21_500 when the on-demand "delegate" group
 * (`delegate_to_agent`) was added, then → 24_500 when `create_scheduled_task`
 * joined the `ops` group (~2.3k schema), then → 25_500 when `present_plan`
 * (the plan skill's approval hand-off, ~1.2k schema) joined the core TOOLS,
 * then → 25_800 for `generate_workflow` (~230 chars), then → 26_800 for
 * `verify_workflow` (~760 chars), then → 27_000 for `reload_extension`
 * (~250 chars, the developer-only bridge call a self-test uses to pick up a
 * fresh build), then → 27_700 for `repair_workflow` (~700 chars: replay a saved
 * graph and hand a failing replay to the repair loop — the entry that makes
 * "fix it yourself if the replay fails" reachable without a human). Three of
 * them carry a `closeTabsAtEnd` argument (~95 chars each), the opt-in that lets
 * an unattended caller close the tabs its own re-runs opened — a human-driven
 * run leaves them on screen — hence → 28_000. `verify_workflow` and
 * `repair_workflow` then each gained a `commitCutoffOnly` argument (~230 chars
 * apiece: the opt-in that runs the steps PREPARING a commit while still refusing
 * the commit itself — without it a draft workflow's replay halts at step 4 of 12
 * in front of a cover upload whose intent merely names the 图文发布 page, so the
 * graph can never be certified), and an `inputs` argument (~210 chars apiece: the
 * map that supplies the values a PARAMETERISED workflow declares — a graph that
 * searches for `{{keyword}}` asks a human for it when Run is clicked, and an
 * unattended replay has nobody to ask, so without this entry it can only ever
 * fail `UNRESOLVED_INPUT`) → 29_100. `verify_workflow` and `repair_workflow` then
 * each gained an `allowDraftCommit` argument (~340 chars apiece: the opt-in that fires
 * the graph's OWN draft-save step — without it a 19-node draft workflow replays 17 of
 * 18 steps and the draft is still not written, so the goal can never be certified;
 * it is the one replay argument that writes into the user's account, which is why it
 * is spelled out instead of folded into commitCutoffOnly) → 29_800. All four are
 * bridge-only entries
 * (BRIDGE_ONLY_TOOLS): they are filtered out of every advertised surface, so
 * the round-1 budgets below are unchanged — this cap is the only place they
 * cost anything, and it is the catalog the local-agent bridge reads for
 * discovery.
 * The delegate schema stays OUT of the advertised budget above because the
 * group is only loaded via `load_tools({groups:['delegate']})`.
 * Scheduled-task chaining then grew both ops tools (~1.5k chars together):
 * `create_scheduled_task` gained `schedule.at` plus `variables` / `outputs` /
 * `followsTaskId` / `chainId`, and `list_scheduled_tasks` had to describe the
 * chain fields it now returns. Measured 31_284 → 31_400. Both ride in the `ops`
 * group, which is never advertised at round 1, so — as with the bridge-only
 * entries above — only this catalog cap pays for them.
 * `reload-tab` then became an operator (~255 chars): it gained an edit form for
 * its optional `url`, and the operator set is derived purely from `disableEdit`,
 * so an editable block is a block the model can call. Measured 31_029 → 31_284,
 * still inside this cap.
 * `create_scheduled_task` then learned cron (~200 chars: the kind enum entry,
 * the `expression` argument and its description). It rides the same `ops`
 * group, so again only this catalog cap moves. Measured 31_400 → 31_597.
 * Raised 31_600 → 32_100 for `read_selected_element` (~430: the read tool that
 * hands the model the element the user picked with the crosshair, plus a ready
 * `target`; measured 32_026).
 * Raised 32_100 → 32_300 when `load_tools` had to name the new page groups and
 * their members (~200 chars in the schema; group moves themselves cost nothing
 * — the same schemas, filed differently). Measured 32_229.
 * Raised 32_300 → 33_750 for the batched form pair (`form_fields` +
 * `fill_form`). Measured 33_709 after the "3+ values" threshold landed in the
 * `fill` / `form_fields` / `fill_form` descriptions.
 * Raised 33_750 → 33_800 when `select_option` and `set_checkbox` got the same
 * pointer (~29 chars each). Without it a mixed form — two text fields, a
 * dropdown, a checkbox — is four separate calls, which is the ≥3-field case the
 * threshold exists for. Both tools are in the on-demand `forms` group, so the
 * advertised round-1 payload does not move (measured 33_767).
 * Raised 33_800 → 33_850 for the same mixed-form read (+26; measured 33_826).
 * Raised 34_050 → 34_650 for the bridge-only save_workflow schema (measured
 * 34_629). It is not advertised to agent conversations, so this does not grow
 * any per-turn payload; the core-surface assertions above still pin that cost.
 * Raised 34_650 → 35_700 for the bridge-only explicitly-confirmed run_workflow
 * schema; like save_workflow it is not advertised inside agent turns.
 */
// Raised 35_700 → 36_000 with the round-1 budget for `goal_complete`.
const MAX_CATALOG_CHARS = 36_000
/**
 * Round 1 of a workflow conversation: the core tool set, EVERY operator
 * category (the round-1 default — see the file header), `use_operators`, the
 * workflow-specific `load_tools`, AND the mounted `workflow-generator` skill in
 * the system prompt (see {@link workflowSystemPrompt}). Measures ~57.3k
 * (~17.4k tokens) — the accepted price of never losing a run to an undeclared
 * category. Kept separate from MAX_WORKFLOW_ALL_CATEGORIES_PAYLOAD_CHARS (the
 * numbers coincide today) so a future round-1 trim does not have to move the
 * explicit-declaration ceiling and vice versa. Raised 58_000 → 59_500 when
 * prepare_workflow_goal and find_workflow_operators (the generation goal gate
 * and discovery engine) joined the round-1 core. Raised 59_500 → 59_600 for the
 * guide's credential-scope rule (+43 chars: `get-secret` is only for values that
 * must stay secret — see specs/2026-10-16-get-secret-plain-input-design.md); it
 * replaced the duplicated chat-credential paragraph rather than adding a second
 * one, and the guide is mounted in every workflow payload. Raised 59_600 → 59_900
 * when `reload-tab` became an operator (~255 chars: the block gained an edit form
 * for its optional `url`, and the operator set is derived purely from `disableEdit`,
 * so an editable block is a block the model can call — see
 * specs/2026-10-19-reload-tab-url-design.md). Measured 59_855 → 59_835, after
 * shortening its catalog sentence to name the second mode ("or open a URL in it
 * instead") instead of restating the plain refresh. Raised 59_900 → 61_500 for
 * `parse-excel` (~1.6k: a full operator schema plus its guide section, itself
 * compacted by merging the upload-file/parse-excel prose — measured 61_445).
 * Raised 61_500 → 62_000 for the `file-path` source (~430: two `filePath`
 * schema entries, the widened sourceMode enums and their guide clauses;
 * descriptions were compacted first — measured 61_875).
 * Raised 62_000 → 62_300 when `set-variable` gained its multi-row `variables`
 * schema (~340: the required array-of-`{name,value}` schema plus the
 * `workflow-file` file-field descriptions; `loop-breakpoint` stays out of the
 * operator set even though it gained an edit form, and the new prose was
 * compacted first — measured 62_201). Raised 62_300 → 62_700 for
 * `read_selected_element` (measured 62_610): reads stay in workflow mode, and
 * a picked selector is exactly what the operator schemas take as input.
 * Raised 62_700 → 62_800 when the `ai-agent` block gained its `disabledTools`
 * deny list and skill allowlist (~66 chars in its derived operator schema,
 * measured 62_676 after the allowlist key replaced the interim deny key).
 * Keeping them in the catalog default data is what lets a generated workflow
 * prune its own node's capabilities, and `migrateNodeData` fills them for old
 * nodes. Raised 62_800 → 63_200 for the semi-auto approval rule in the shared
 * prompt (measured 63_046). Raised 63_200 → 63_700 for the corrected
 * data-mapping schema (measured 63_580): the old override advertised a dead
 * `mapping` expression while SCHEMA_OMIT hid dataSource / varSourceName /
 * sources, so the model could describe an edit the form never drew. The new
 * keys are the price of a contract that matches EditDataMapping and the
 * executor; nested descriptions were dropped and the guide row compacted
 * first. Kept at 63_700 for the `javascript-code` output contract (measured
 * 63_697): the guide's two script-output paragraphs were merged into one and
 * the `code` / `outputVariables` descriptions lost their restated helper
 * clauses, so the new contract rode on the existing budget. Kept at 63_750 for
 * the batched-form tools named in rule 13 of the shared prompt (+12 chars —
 * the tools themselves are withheld in this mode, measured 63_709).
 */
// Raised 63_750 → 64_400 with the round-1 budget for `goal_complete` (the
// completion tool rides the core surface in workflow generation too).
// Raised 64_400 → 64_700 for the `parse-excel` multi-level-header params
// (headerRows / headerKeyMode / headerKeySeparator, ~+450 chars; the wording was
// compacted to ~+264 first, measured 64_664).
const MAX_WORKFLOW_ROUND1_CHARS = 64_700
/**
 * The real per-round ceiling: one declared category on top of round 1. The
 * largest (`interaction`, 13 schemas) measures ~37.6k; the smallest (`general`)
 * ~33.5k. Raised 25_100 → 34_000 together with the round-1 budget (the mounted
 * operator guide), after the mode paragraph's duplicated prose was deleted.
 * Raised 34_000 → 35_500 together with the round-1 budget (required args).
 * Raised 35_500 → 37_000 when the generation goal and discovery tools joined.
 * Raised 37_000 → 37_100 with the round-1 budget (the guide's credential-scope rule).
 * Raised 37_100 → 37_650 with the round-1 budget (`parse-excel` — measured 37_566).
 * Raised 37_650 → 37_900 with the round-1 budget (`file-path` — measured 37_808).
 * Kept at 37_900 for the `set-variable` schema (the largest category,
 * `interaction`, moved 37_808 → 37_875 because `upload-file` is in it).
 * Raised 37_900 → 38_400 with the round-1 budget (`read_selected_element` —
 * measured 38_304). Raised 38_400 → 38_500 with the round-1 budget (rule 14 of
 * the shared system prompt now names the new loadable groups — measured 38_421).
 * Raised 38_500 → 38_750 with the round-1 budget (the semi-auto approval rule —
 * measured 38_674). Raised 38_750 → 38_850 with the round-1 budget (the
 * `javascript-code` output contract — measured 38_819 in the largest category,
 * `interaction`, after the guide paragraphs and the two schema descriptions
 * were merged).
 */
// Raised 38_850 → 39_800 with the round-1 budget for `goal_complete`.
const MAX_WORKFLOW_CATEGORY_PAYLOAD_CHARS = 39_800
/**
 * The ceiling for the worst case the model can actually reach: every category
 * declared at once, which is the same set as `operators_author` (~42.9k of tool
 * schemas). It is an escape hatch, not a steady state, but it must not run away
 * either. Raised 46_700 → 56_000 together with the round-1 budget (the mounted
 * operator guide). Raised 56_000 → 58_000 together with the round-1 budget
 * (required args). Raised 58_000 → 59_500 when the generation goal and
 * discovery tools joined. Raised 59_500 → 59_600 with the round-1 budget (the
 * guide's credential-scope rule). Raised 59_600 → 59_900 with the round-1 budget
 * (`reload-tab` becoming an operator — see MAX_WORKFLOW_ROUND1_CHARS). Raised
 * 59_900 → 61_500 with the round-1 budget (`parse-excel` — measured 61_445).
 * Raised 61_500 → 62_000 with the round-1 budget (`file-path` — measured 61_875).
 * Raised 62_000 → 62_300 with the round-1 budget (`set-variable` — measured 62_201).
 * Raised 62_300 → 62_700 with the round-1 budget (`read_selected_element` —
 * measured 62_610).
 * Raised 62_700 → 62_800 with the round-1 budget (the `ai-agent` capability
 * keys — measured 62_676). Raised 62_800 → 63_200 with the round-1 budget (the
 * semi-auto approval rule — measured 63_046). Raised 63_200 → 63_700 with the
 * round-1 budget (the corrected data-mapping schema — measured 63_580). Moved
 * to 63_750 with the round-1 budget (rule 13 names the batched-form tools —
 * measured 63_709).
 */
// Raised 63_750 → 64_400 with the round-1 budget for `goal_complete`.
// Raised 64_400 → 64_700 with the round-1 budget (`parse-excel` header params).
const MAX_WORKFLOW_ALL_CATEGORIES_PAYLOAD_CHARS = 64_700
/**
 * Absolute worst case: every category plus both escape hatches loaded. Stays
 * loaded for the rest of the conversation, so this is a per-round cost, not a
 * one-off. Raised 48_000 → 57_500 together with the round-1 budget (the
 * mounted operator guide). Raised 57_500 → 59_500 together with the round-1
 * budget (required args). Raised 59_500 → 60_800 when the generation goal and
 * discovery tools joined. Raised 60_800 → 61_000 with the round-1 budget
 * (`reload-tab` becoming an operator — see MAX_WORKFLOW_ROUND1_CHARS). Raised
 * 61_000 → 62_550 with the round-1 budget (`parse-excel` — measured 62_492).
 * Raised 62_550 → 63_000 with the round-1 budget (`file-path` — measured 62_922).
 * Raised 63_000 → 63_300 with the round-1 budget (`set-variable` — measured 63_248).
 * Raised 63_300 → 63_700 with the round-1 budget (`read_selected_element` —
 * measured 63_657).
 * Raised 63_700 → 63_800 with the round-1 budget (the `ai-agent` capability
 * keys — measured 63_723). Raised 63_800 → 63_900 with the round-1 budget
 * (the new groups named in system-prompt rule 14 — measured 63_840). Raised
 * 63_900 → 64_200 with the round-1 budget (the semi-auto approval rule —
 * measured 64_093). Raised 64_200 → 64_700 for the javascript-code `code`
 * description (~573: the five helpers are PARAMETERS — `automaNextBlock`,
 * `automaSetVariable`, `automaRefData`, `automaResetTimeout`, `variables` — and
 * no `vars`/`refData` global exists; measured 64_666). The escape schema is the
 * only place the model reads the contract while writing the body, so this is
 * where the correction has to live; the always-loaded guide line was fixed
 * within its own budget headroom. Raised 64_700 → 65_300 for the corrected
 * data-mapping schema (measured 65_254 — the same operator contract as the
 * round-1 budget; nested descriptions were dropped first). Raised 65_300 →
 * 65_800 for the `javascript-code` output contract (measured 65_774): the
 * escape schema is where the model reads the automaSetVariable /
 * outputVariables rule while writing the body, so the merged `code` tail and
 * the new `outputVariables` entry have no cheaper home.
 */
// Raised 65_800 → 66_600 with the round-1 budget for `goal_complete`
// (measured 66_267 with both escape hatches loaded). Raised 66_600 → 66_800 with
// the round-1 budget (`parse-excel` header params — measured 66_741).
const MAX_WORKFLOW_FULL_PAYLOAD_CHARS = 66_800
/**
 * The guardrails that matter, expressed as ratios against full auto. Round 1
 * now deliberately carries EVERY operator schema, so workflow runs several
 * times full auto's tool surface — the accepted price of not losing runs to
 * undeclared categories (see the file header).
 *
 * The ratios are RELATIVE, so they moved when the DENOMINATOR shrank: full auto
 * dropped from ~15.7k to ~8.1k of tool schemas when the specialised page tools
 * became on-demand groups, without a single byte being added to workflow mode.
 * Measured 5.848 tools / 5.061 total after that change (they were 3.075 / 3.201
 * before it). The ABSOLUTE caps above are the real guard now; these ratios only
 * catch workflow-mode growth that the absolute caps would let through, and any
 * future cut to the full-auto denominator has to re-base them deliberately.
 */
const MAX_WORKFLOW_TOOLS_RATIO = 5.95
const MAX_WORKFLOW_OVER_FULL_AUTO_RATIO = 5.15

/**
 * Workflow-generation turns mount the built-in `workflow-generator` skill into
 * the system prompt (see `modeSkill` in background/agent), so every workflow
 * measurement below passes it — the numbers must reflect what production sends,
 * not the bare prompt. Kept here once so the skill body and the budgets can
 * never drift apart silently.
 */
const WORKFLOW_MODE_SKILL = BUILT_IN_SKILLS.find(
  (skill) => skill.id === 'builtin-workflow-generator',
)
if (!WORKFLOW_MODE_SKILL) throw new Error('builtin-workflow-generator skill is missing')

const workflowSystemPrompt = (): string =>
  buildSystemPrompt({ mode: 'workflow', modeSkill: WORKFLOW_MODE_SKILL })

const workflowRound1 = () => advertiseTools({ mode: 'workflow' })
const workflowNames = (options: Parameters<typeof advertiseTools>[0]) =>
  advertiseTools(options).map((tool) => tool.function.name)

describe('first-turn agent payload size (full auto)', () => {
  it('stays under the advertised-payload budget', () => {
    const system = buildSystemPrompt({ mode: 'full' })
    const tools = JSON.stringify(advertiseTools({ mode: 'full' }))

    console.log(
      `[payload-size] advertised: system=${system.length} tools=${tools.length} ` +
        `total=${system.length + tools.length} chars (~${Math.round((system.length + tools.length) / 3.3)} tokens @ ~3.3 chars/token)`,
    )
    expect(system.length + tools.length).toBeLessThanOrEqual(MAX_ADVERTISED_PAYLOAD_CHARS)
  })

  it('keeps the full tool catalog bounded', () => {
    const catalog = JSON.stringify(TOOLS).length

    console.log(`[payload-size] full catalog (all groups): ${catalog} chars`)
    expect(catalog).toBeLessThanOrEqual(MAX_CATALOG_CHARS)
  })
})

describe('first-turn agent payload size (workflow generate)', () => {
  it('advertises every operator category before anything is declared', () => {
    const names = workflowNames({ mode: 'workflow' })
    const operators = names.filter((name) => name.startsWith('wf_op_'))
    const expected = ADVERTISABLE_OPERATOR_CATEGORIES.flatMap(
      (category) => OPERATOR_CATEGORY_TOOL_NAMES[category],
    )
    expect([...operators].sort()).toEqual([...expected].sort())
    // The core four ride along in the workflow core set.
    for (const name of CORE_OPERATOR_TOOL_NAMES) expect(names).toContain(name)
    // The native action tools are gone for good: they record nothing, so using
    // one produces an empty draft and the mode has no workflow to offer.
    for (const name of ['click', 'fill', 'open_url', 'press_key']) {
      expect(names).not.toContain(name)
    }
  })

  it('stays under the round-1 budget', () => {
    const system = workflowSystemPrompt()
    const tools = JSON.stringify(workflowRound1())
    const total = system.length + tools.length

    console.log(
      `[payload-size] workflow round 1: categories=${ADVERTISABLE_OPERATOR_CATEGORIES.length} ` +
        `system=${system.length} tools=${tools.length} total=${total} chars ` +
        `(~${Math.round(total / 3.3)} tokens)`,
    )
    expect(total).toBeLessThanOrEqual(MAX_WORKFLOW_ROUND1_CHARS)
  })

  it('stays under the budget with any single category declared', () => {
    for (const category of ADVERTISABLE_OPERATOR_CATEGORIES) {
      const system = workflowSystemPrompt()
      const tools = JSON.stringify(
        advertiseTools({ mode: 'workflow', activeOperatorCategories: new Set([category]) }),
      )
      const total = system.length + tools.length
      console.log(
        `[payload-size] workflow + ${category}: n=${OPERATOR_CATEGORY_TOOL_NAMES[category].length} ` +
          `tools=${tools.length} total=${total}`,
      )
      expect(total).toBeLessThanOrEqual(MAX_WORKFLOW_CATEGORY_PAYLOAD_CHARS)
    }
  })

  it('stays bounded with every category declared at once', () => {
    const system = workflowSystemPrompt()
    const tools = JSON.stringify(
      advertiseTools({
        mode: 'workflow',
        activeOperatorCategories: new Set(ADVERTISABLE_OPERATOR_CATEGORIES),
      }),
    )
    const total = system.length + tools.length

    console.log(`[payload-size] workflow + ALL categories: tools=${tools.length} total=${total}`)
    expect(total).toBeLessThanOrEqual(MAX_WORKFLOW_ALL_CATEGORIES_PAYLOAD_CHARS)
  })

  it('stays bounded once both escape hatches are loaded', () => {
    const system = workflowSystemPrompt()
    const tools = JSON.stringify(
      advertiseTools({
        mode: 'workflow',
        activeOperatorCategories: new Set(ADVERTISABLE_OPERATOR_CATEGORIES),
        loadedGroups: new Set(['operators_author', 'operators_escape']),
      }),
    )
    const total = system.length + tools.length

    console.log(`[payload-size] workflow + everything: tools=${tools.length} total=${total}`)
    expect(total).toBeLessThanOrEqual(MAX_WORKFLOW_FULL_PAYLOAD_CHARS)
  })

  it('round-1 default equals the every-category surface', () => {
    // The round-1 default IS the deliberate design: nothing hidden. If these
    // two surfaces ever diverge, either a category lost its default visibility
    // or an explicit declaration stopped being exact.
    const round1 = [...workflowNames({ mode: 'workflow' })].sort()
    const declaredAll = [
      ...advertiseTools({
        mode: 'workflow',
        activeOperatorCategories: new Set(ADVERTISABLE_OPERATOR_CATEGORIES),
      }).map((tool) => tool.function.name),
    ].sort()
    expect(round1).toEqual(declaredAll)
  })

  /**
   * The cost of the default is accepted, but it must stay BOUNDED and known:
   * workflow round 1 carries every operator schema while full auto now carries
   * only the core browse loop. The ceilings below pin that tradeoff; a change
   * that pushes past them needs a deliberate budget decision, same as the
   * absolute budgets above.
   */
  it('round-1 tool surface stays within the accepted multiple of full auto', () => {
    const fullTools = JSON.stringify(advertiseTools({ mode: 'full' })).length
    const workflowTools = JSON.stringify(workflowRound1()).length
    const ratio = workflowTools / fullTools

    console.log(
      `[payload-size] workflow/full round-1 tool-schema ratio: ${ratio.toFixed(3)} ` +
        `(workflow=${workflowTools} full=${fullTools})`,
    )
    expect(ratio).toBeLessThanOrEqual(MAX_WORKFLOW_TOOLS_RATIO)
  })

  it('round-1 total payload stays within the accepted multiple of full auto', () => {
    const full =
      buildSystemPrompt({ mode: 'full' }).length +
      JSON.stringify(advertiseTools({ mode: 'full' })).length
    const workflow = workflowSystemPrompt().length + JSON.stringify(workflowRound1()).length

    console.log(
      `[payload-size] workflow/full round-1 total ratio: ${(workflow / full).toFixed(3)} ` +
        `(workflow=${workflow} full=${full})`,
    )
    expect(workflow / full).toBeLessThanOrEqual(MAX_WORKFLOW_OVER_FULL_AUTO_RATIO)
  })

  it('never advertises a duplicate tool name', () => {
    // The core four are also members of `op_interaction`, so a naive union
    // repeats them — and a provider rejects a tool list with duplicate names.
    const sets: BlockCategory[][] = [
      [],
      ['interaction'],
      ['data'],
      [...ADVERTISABLE_OPERATOR_CATEGORIES],
    ]
    for (const categories of sets) {
      const names = workflowNames({
        mode: 'workflow',
        activeOperatorCategories: new Set(categories),
      })
      expect(new Set(names).size).toBe(names.length)
    }
  })

  it('keeps the JavaScript escape hatch out until it is explicitly loaded', () => {
    const escapeTool = operatorToolName(JAVASCRIPT_BLOCK_ID)
    const categories = new Set(ADVERTISABLE_OPERATOR_CATEGORIES)

    expect(workflowNames({ mode: 'workflow' })).not.toContain(escapeTool)
    // Declaring every category must not smuggle it in.
    expect(workflowNames({ mode: 'workflow', activeOperatorCategories: categories })).not.toContain(
      escapeTool,
    )
    expect(
      workflowNames({ mode: 'workflow', loadedGroups: new Set(['operators_author']) }),
    ).not.toContain(escapeTool)
    expect(
      workflowNames({ mode: 'workflow', loadedGroups: new Set(['operators_escape']) }),
    ).toContain(escapeTool)
  })

  it('keeps every category reachable, so nothing is silently unreachable', () => {
    for (const category of ADVERTISABLE_OPERATOR_CATEGORIES) {
      const names = workflowNames({
        mode: 'workflow',
        activeOperatorCategories: new Set([category]),
      })
      for (const name of OPERATOR_CATEGORY_TOOL_NAMES[category]) expect(names).toContain(name)
      // …and declaring one category does not drag in another.
      for (const other of ADVERTISABLE_OPERATOR_CATEGORIES) {
        if (other === category) continue
        const foreign = OPERATOR_CATEGORY_TOOL_NAMES[other].filter(
          (name) => !CORE_OPERATOR_TOOL_NAMES.includes(name),
        )
        for (const name of foreign) expect(names).not.toContain(name)
      }
    }
  })
})
