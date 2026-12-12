import type { Messages } from './i18n'
import { TOOL_GROUPS } from './tool-groups'
import { BLOCK_CATALOG } from './workflow/blocks/catalog'
import { operatorExecClass } from './workflow/operator-class'

/**
 * Human-readable metadata for each agent tool, shared by the tool definitions
 * in `background/agent.ts` and the Settings UI that lets users disable tools.
 *
 * Keeping it here (rather than in the agent module) means the side panel can
 * import labels/warnings without pulling in the whole background/Chrome stack.
 *
 * @module lib/tool-catalog
 */

export type ToolCategory = 'read' | 'act' | 'nav' | 'data' | 'ask'

type MessageKey = {
  [K in keyof Messages]: Messages[K] extends string ? K : never
}[keyof Messages]

export interface ToolMeta {
  name: string
  category: ToolCategory
  /** i18n key for a short label shown in the settings list. */
  labelKey: MessageKey
  /** i18n key for what breaks if this tool is disabled. */
  warningKey: MessageKey
}

/**
 * Tools the model can reach only through the local-agent bridge: workflow
 * generation/repair plus `reload_extension`. A panel turn and an unattended
 * `ai-agent` turn never advertise them, so the block editor leaves them out of
 * its capability list. Lives here (chrome-free) so the agent loop and the
 * editor share one definition.
 */
export const BRIDGE_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'save_workflow',
  'generate_workflow',
  'verify_workflow',
  'run_workflow',
  'repair_workflow',
  'reload_extension',
])

/**
 * Tools a workflow `ai-agent` node must never use. A run has no panel to
 * approve a side effect and no human to answer a question, and these calls
 * change state OUTSIDE the page being automated: closing/pinning tabs rewrites
 * the user's own browser layout, `save_local` writes files, the skill and
 * schedule tools mutate stores that outlive the run, `present_plan` waits for
 * an approval that cannot arrive, and `delegate_to_agent` fans out into
 * sub-agents (unattended turns never enable delegation). The block form omits
 * them from its picker and the executor adds them to every run's deny set, so
 * even a stale or hallucinated call is refused at dispatch.
 */
export const AI_AGENT_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  'tab_close',
  'pin_tab',
  'unpin_tab',
  'save_local',
  'create_skill',
  'list_scheduled_tasks',
  'create_scheduled_task',
  'present_plan',
  'delegate_to_agent',
])

/**
 * Every tool the agent can call. Order here drives the settings list order.
 * Disabling a tool removes its schema from the request and the agent simply
 * never sees it; warnings below describe the user-visible consequence.
 */
export const TOOL_META: ToolMeta[] = [
  {
    name: 'read_current_page',
    category: 'read',
    labelKey: 'toolReadPage',
    warningKey: 'toolReadPageWarn',
  },
  {
    name: 'snapshot_page',
    category: 'read',
    labelKey: 'toolSnapshot',
    warningKey: 'toolSnapshotWarn',
  },
  {
    name: 'form_fields',
    category: 'read',
    labelKey: 'toolFormFields',
    warningKey: 'toolFormFieldsWarn',
  },
  {
    name: 'read_selected_element',
    category: 'read',
    labelKey: 'toolReadPicked',
    warningKey: 'toolReadPickedWarn',
  },
  {
    name: 'list_tabs',
    category: 'nav',
    labelKey: 'toolListTabs',
    warningKey: 'toolListTabsWarn',
  },
  {
    name: 'list_network_requests',
    category: 'read',
    labelKey: 'toolNetworkRequests',
    warningKey: 'toolNetworkRequestsWarn',
  },
  {
    name: 'list_console_messages',
    category: 'read',
    labelKey: 'toolConsoleLog',
    warningKey: 'toolConsoleLogWarn',
  },
  { name: 'click', category: 'act', labelKey: 'toolClick', warningKey: 'toolClickWarn' },
  { name: 'fill', category: 'act', labelKey: 'toolFill', warningKey: 'toolFillWarn' },
  {
    name: 'fill_form',
    category: 'act',
    labelKey: 'toolFillForm',
    warningKey: 'toolFillFormWarn',
  },
  {
    name: 'select_option',
    category: 'act',
    labelKey: 'toolSelect',
    warningKey: 'toolSelectWarn',
  },
  {
    name: 'set_checkbox',
    category: 'act',
    labelKey: 'toolCheckbox',
    warningKey: 'toolCheckboxWarn',
  },
  { name: 'press_key', category: 'act', labelKey: 'toolPressKey', warningKey: 'toolPressKeyWarn' },
  { name: 'scroll', category: 'act', labelKey: 'toolScroll', warningKey: 'toolScrollWarn' },
  { name: 'wait_for', category: 'act', labelKey: 'toolWait', warningKey: 'toolWaitWarn' },
  {
    name: 'recognize_image',
    category: 'read',
    labelKey: 'toolRecognizeImage',
    warningKey: 'toolRecognizeImageWarn',
  },
  {
    name: 'screenshot',
    category: 'read',
    labelKey: 'toolScreenshot',
    warningKey: 'toolScreenshotWarn',
  },
  { name: 'open_url', category: 'nav', labelKey: 'toolOpenUrl', warningKey: 'toolOpenUrlWarn' },
  { name: 'tab_new', category: 'nav', labelKey: 'toolTabNew', warningKey: 'toolTabNewWarn' },
  {
    name: 'tab_switch',
    category: 'nav',
    labelKey: 'toolTabSwitch',
    warningKey: 'toolTabSwitchWarn',
  },
  {
    name: 'tab_close',
    category: 'nav',
    labelKey: 'toolTabClose',
    warningKey: 'toolTabCloseWarn',
  },
  {
    name: 'pin_tab',
    category: 'nav',
    labelKey: 'toolPinTab',
    warningKey: 'toolPinTabWarn',
  },
  {
    name: 'unpin_tab',
    category: 'nav',
    labelKey: 'toolUnpinTab',
    warningKey: 'toolUnpinTabWarn',
  },
  {
    name: 'run_javascript',
    category: 'act',
    labelKey: 'toolRunJs',
    warningKey: 'toolRunJsWarn',
  },
  {
    name: 'run_plan',
    category: 'act',
    labelKey: 'toolRunPlan',
    warningKey: 'toolRunPlanWarn',
  },
  {
    name: 'save_local',
    category: 'act',
    labelKey: 'toolSaveLocal',
    warningKey: 'toolSaveLocalWarn',
  },
  {
    name: 'get_my_profile',
    category: 'data',
    labelKey: 'toolProfile',
    warningKey: 'toolProfileWarn',
  },
  {
    name: 'list_secrets',
    category: 'data',
    labelKey: 'toolListSecrets',
    warningKey: 'toolListSecretsWarn',
  },
  { name: 'get_secret', category: 'data', labelKey: 'toolSecret', warningKey: 'toolSecretWarn' },
  { name: 'use_skill', category: 'data', labelKey: 'toolSkill', warningKey: 'toolSkillWarn' },
  {
    name: 'create_skill',
    category: 'data',
    labelKey: 'toolCreateSkill',
    warningKey: 'toolCreateSkillWarn',
  },
  {
    name: 'list_scheduled_tasks',
    category: 'data',
    labelKey: 'toolListTasks',
    warningKey: 'toolListTasksWarn',
  },
  {
    name: 'create_scheduled_task',
    category: 'data',
    labelKey: 'toolCreateTask',
    warningKey: 'toolCreateTaskWarn',
  },
  {
    name: 'load_tools',
    category: 'read',
    labelKey: 'toolLoadTools',
    warningKey: 'toolLoadToolsWarn',
  },
  {
    name: 'delegate_to_agent',
    category: 'data',
    labelKey: 'toolDelegate',
    warningKey: 'toolDelegateWarn',
  },
  {
    name: 'ask_user',
    category: 'ask',
    labelKey: 'toolAskUser',
    warningKey: 'toolAskUserWarn',
  },
  {
    name: 'present_plan',
    category: 'ask',
    labelKey: 'toolPresentPlan',
    warningKey: 'toolPresentPlanWarn',
  },
  {
    name: 'goal_complete',
    category: 'ask',
    labelKey: 'toolGoalComplete',
    warningKey: 'toolGoalCompleteWarn',
  },
  {
    name: 'compose_workflow',
    category: 'data',
    labelKey: 'toolOperator',
    warningKey: 'toolOperatorWarn',
  },
  {
    name: 'save_workflow',
    category: 'data',
    labelKey: 'toolOperator',
    warningKey: 'toolOperatorWarn',
  },
  {
    name: 'generate_workflow',
    category: 'data',
    labelKey: 'toolOperator',
    warningKey: 'toolOperatorWarn',
  },
  {
    name: 'verify_workflow',
    category: 'data',
    labelKey: 'toolOperator',
    warningKey: 'toolOperatorWarn',
  },
  {
    name: 'run_workflow',
    category: 'data',
    labelKey: 'toolOperator',
    warningKey: 'toolOperatorWarn',
  },
  {
    name: 'repair_workflow',
    category: 'data',
    labelKey: 'toolRepairWorkflow',
    warningKey: 'toolRepairWorkflowWarn',
  },
  {
    name: 'reload_extension',
    category: 'data',
    labelKey: 'toolReloadExtension',
    warningKey: 'toolReloadExtensionWarn',
  },
]

export const TOOL_META_BY_NAME = new Map(TOOL_META.map((meta) => [meta.name, meta]))

/**
 * The Settings list groups tools the way the agent LOADS them: the always-on
 * core first, then one bucket per on-demand group (`load_tools`), then the
 * workflow/developer entries. Grouping by loading — not by what a tool does —
 * keeps the list aligned with the decision the user makes here: a grouped tool
 * costs one load round the first time it is used, a core tool is on every
 * request.
 *
 * Order is the Settings display order (narrow capability buckets first, the
 * catch-all groups last). Group ids are the `TOOL_GROUPS` keys.
 */
const SETTINGS_GROUP_ORDER = [
  'tabs',
  'data',
  'skills',
  'ops',
  'forms',
  'flow',
  'keys',
  'vision',
  'script',
  'delegate',
] as const

type SettingsGroupId = (typeof SETTINGS_GROUP_ORDER)[number]

const SETTINGS_GROUP_LABEL_KEYS: Record<SettingsGroupId, MessageKey> = {
  tabs: 'settingsToolGroupTabs',
  data: 'settingsToolGroupData',
  skills: 'settingsToolGroupSkills',
  ops: 'settingsToolGroupOps',
  forms: 'settingsToolGroupForms',
  flow: 'settingsToolGroupFlow',
  keys: 'settingsToolGroupKeys',
  vision: 'settingsToolGroupVision',
  script: 'settingsToolGroupScript',
  delegate: 'settingsToolGroupDelegate',
}

/**
 * Entries that are not ordinary page capabilities: `compose_workflow` (workflow
 * generation only) plus the bridge-only tools. Kept in one bucket so the list
 * does not imply a panel turn ever offers them.
 */
const WORKFLOW_SECTION_TOOLS: ReadonlySet<string> = new Set([
  'compose_workflow',
  ...BRIDGE_ONLY_TOOLS,
])

export interface ToolSection {
  id: SettingsGroupId | 'core' | 'workflow'
  labelKey: MessageKey
  tools: ToolMeta[]
}

const SETTINGS_GROUP_OF_TOOL = new Map<string, SettingsGroupId>()
for (const group of SETTINGS_GROUP_ORDER) {
  for (const name of TOOL_GROUPS[group] ?? []) SETTINGS_GROUP_OF_TOOL.set(name, group)
}

/**
 * Every {@link TOOL_META} entry belongs to exactly one section (a unit test
 * pins that): losing one here would make it un-disableable in Settings.
 */
const GROUP_SECTIONS: ToolSection[] = SETTINGS_GROUP_ORDER.map((group): ToolSection => ({
  id: group,
  labelKey: SETTINGS_GROUP_LABEL_KEYS[group],
  tools: TOOL_META.filter((meta) => SETTINGS_GROUP_OF_TOOL.get(meta.name) === group),
}))

const CORE_SECTION: ToolSection = {
  id: 'core',
  labelKey: 'settingsToolGroupCore',
  tools: TOOL_META.filter(
    (meta) => !SETTINGS_GROUP_OF_TOOL.has(meta.name) && !WORKFLOW_SECTION_TOOLS.has(meta.name),
  ),
}

const WORKFLOW_SECTION: ToolSection = {
  id: 'workflow',
  labelKey: 'settingsToolGroupWorkflow',
  tools: TOOL_META.filter((meta) => WORKFLOW_SECTION_TOOLS.has(meta.name)),
}

export const TOOL_SECTIONS: ToolSection[] = [
  CORE_SECTION,
  ...GROUP_SECTIONS,
  WORKFLOW_SECTION,
].filter((section) => section.tools.length > 0)

/**
 * Operator tool metadata, derived from `BLOCK_CATALOG` so the settings panel
 * can list, label and let the user disable workflow-operator tools exactly
 * like the existing 31 tools. The label/warning i18n keys reuse the catalog
 * entry name (the catalog already has English display names); settings UI
 * resolves them via the block name until full per-tool translations land.
 *
 * The bucket comes from {@link operatorExecClass}, NOT from the block's palette
 * category, because the two disagree in both directions: `proxy` /
 * `browser-event` are catalogued under `browser` but only ever RECORD a node,
 * while `conditions` / `clipboard` / `delay` are catalogued under `conditions` /
 * `general` but genuinely run. Keying the "acts on your page" warning off the
 * palette category therefore warned about tools that do nothing and stayed
 * silent about tools that act. `save-local` used to be in the record-only
 * bucket too; it now really writes (see `lib/workflow/operator-class`).
 */
export const OPERATOR_META: ToolMeta[] = BLOCK_CATALOG.filter(
  (entry) => !entry.cloud && !entry.disableEdit,
).map((entry) => ({
  name: 'wf_op_' + entry.id,
  category: operatorExecClass(entry.id) === 'execute' ? 'act' : 'read',
  labelKey: 'toolOperator',
  warningKey: 'toolOperatorWarn',
}))

/**
 * Single merged map. Consumers (settings panel, agent sub-agent filter)
 * check membership here without caring whether the tool is a regular tool
 * or a workflow operator.
 */
export const TOOL_META_BY_NAME_MERGED: ReadonlyMap<string, ToolMeta> = new Map([
  ...TOOL_META_BY_NAME,
  ...OPERATOR_META.map((meta) => [meta.name, meta] as const),
])
