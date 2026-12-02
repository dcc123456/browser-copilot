/**
 * The engine has to hand the run's VARIABLES to the readiness gates.
 *
 * A generated graph stores its readiness contract at generation time, with the
 * `{{token}}` still in it — the contract says "the value of `noteTitle` must be
 * in this control", and the fill that produces that value is resolved per run.
 * The unit-level gate resolves the template when it is given the variables; this
 * suite pins the wiring above it, because a gate that compares the literal text
 * `{{noteTitle}}` against the page fails a step that demonstrably worked, and
 * every test of the resolver alone stays green while that happens.
 */
import { describe, expect, it, vi } from 'vitest'
import { runWorkflow } from '../src/background/workflow-engine/engine'
import type { ReadinessProbe } from '../src/background/workflow-engine/readiness-engine'
import type { ReadinessRequirement } from '../src/lib/workflow/readiness'
import type { Workflow, WorkflowNode } from '../src/lib/workflow/types'

const TITLE = '手搓脚本太累 3步搞定浏览器自动化'

function fillWorkflow(readiness: Record<string, ReadinessRequirement[]>): Workflow {
  const node: WorkflowNode = {
    id: 'a',
    label: 'forms',
    position: { x: 0, y: 0 },
    data: {
      blockId: 'forms',
      selector: '#title',
      params: { action: 'fill', value: TITLE },
      // Readiness observation is a per-node opt-in (the "Readiness
      // observation" switch); these tests pin the gates' variable wiring, so
      // they opt in. The default-off contract has its own test below.
      readinessEnabled: true,
      __reliability: { readiness },
    },
  }
  return {
    id: 'wf',
    name: 'wf',
    createdAt: 0,
    updatedAt: 0,
    drawflow: { nodes: [node], edges: [] },
    settings: {
      saveLog: false,
      debugMode: false,
      notification: false,
      reuseLastState: false,
      reliabilityMode: 'generated-strict',
    },
  }
}

/** A probe that records every requirement it is asked about and always agrees. */
function recordingProbe(seen: ReadinessRequirement[]): ReadinessProbe {
  return async (requirement) => {
    seen.push(requirement)
    return { satisfied: true }
  }
}

describe('readiness gates see the run variables', () => {
  const executor = { forms: async () => null }

  it('resolves a stored {{token}} in the post-action gate', async () => {
    const seen: ReadinessRequirement[] = []
    const result = await runWorkflow(
      fillWorkflow({ after: [{ state: 'value-committed', value: '{{noteTitle}}' }] }),
      {
        executors: executor,
        variables: { noteTitle: TITLE },
        readinessProbe: recordingProbe(seen),
      },
    )
    expect(result.outcome).toBe('ok')
    expect(seen.map((requirement) => requirement.value)).toEqual([TITLE])
  })

  it('resolves it in the pre-action gate too', async () => {
    const seen: ReadinessRequirement[] = []
    const result = await runWorkflow(
      fillWorkflow({ before: [{ state: 'value-committed', value: '{{noteTitle}}' }] }),
      {
        executors: executor,
        variables: { noteTitle: TITLE },
        readinessProbe: recordingProbe(seen),
      },
    )
    expect(result.outcome).toBe('ok')
    expect(seen.map((requirement) => requirement.value)).toEqual([TITLE])
  })

  it('confirms actionability onto the executor ctx only for a fully-ready round', async () => {
    // The driver-skip verdict is threaded per attempt: a before-wait that ends
    // on `fullyReady` observations sets the ctx flag; one that ends satisfied
    // but NOT fully ready (occluded / animating) must leave it false so the
    // driver's pre-action sampling stays to wait those out.
    const confirmed: (boolean | undefined)[] = []
    const executor = {
      forms: async (
        _params: Record<string, unknown>,
        ctx: { actionabilityConfirmed?: boolean },
      ) => {
        confirmed.push(ctx.actionabilityConfirmed)
        return null
      },
    }
    const readyProbe: ReadinessProbe = async () => ({ satisfied: true, fullyReady: true })
    await runWorkflow(fillWorkflow({ before: [{ state: 'visible' }] }), {
      executors: executor,
      variables: {},
      readinessProbe: readyProbe,
    })
    expect(confirmed).toEqual([true])

    confirmed.length = 0
    const occludedProbe: ReadinessProbe = async () => ({ satisfied: true, fullyReady: false })
    await runWorkflow(fillWorkflow({ before: [{ state: 'visible' }] }), {
      executors: executor,
      variables: {},
      readinessProbe: occludedProbe,
    })
    expect(confirmed).toEqual([false])
  })

  it('skips the readiness gates entirely unless the node opted in', async () => {
    // The observation switch is default-off: a generated-strict node that does
    // not carry `readinessEnabled: true` must not spend a single probe, even
    // though its stored `__reliability` contract still describes one.
    const seen: ReadinessRequirement[] = []
    const opted = fillWorkflow({ before: [{ state: 'visible' }] })
    const node = opted.drawflow.nodes[0]
    if (node) delete (node.data as Record<string, unknown>).readinessEnabled
    const result = await runWorkflow(opted, {
      executors: { forms: async () => null },
      variables: { noteTitle: TITLE },
      readinessProbe: recordingProbe(seen),
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([])
  })

  it('never lets a token the run never produced reach the page', async () => {
    // The readiness resolver leaves an unknown `{{missing}}` as written — and
    // the engine's unresolved-input guard then stops the step. That is the right
    // order: a gate comparing the page against a literal template would report a
    // broken data flow as "the control did not commit its value", sending the
    // repair loop after the wrong thing.
    const seen: ReadinessRequirement[] = []
    const result = await runWorkflow(
      fillWorkflow({ after: [{ state: 'value-committed', value: '{{missing}}' }] }),
      {
        executors: executor,
        variables: { other: TITLE },
        readinessProbe: recordingProbe(seen),
      },
    )
    expect(result.outcome).toBe('failed')
    expect(result.error).toContain('UNRESOLVED_INPUT')
    expect(seen).toEqual([])
  })

  it('stops a javascript-code step whose code still holds an unresolved token', async () => {
    // A JS step's text is a PROGRAM: an unresolved token is not a locator hole,
    // it is a string the script will send. The reproduced failure sent the
    // literal "{loopItem}" as a comment id.
    const ran = vi.fn(async () => null)
    const node: WorkflowNode = {
      id: 'js',
      label: 'javascript-code',
      position: { x: 0, y: 0 },
      data: { blockId: 'javascript-code', code: "const note = '{{loopItem}}'\nsend(note)" },
    }
    const workflow: Workflow = {
      id: 'wf',
      name: 'wf',
      createdAt: 0,
      updatedAt: 0,
      drawflow: { nodes: [node], edges: [] },
      settings: {
        saveLog: false,
        debugMode: false,
        notification: false,
        reuseLastState: false,
        reliabilityMode: 'compat',
      },
    }
    const result = await runWorkflow(workflow, {
      executors: { 'javascript-code': ran },
      variables: {},
    })
    expect(result.outcome).toBe('failed')
    expect(result.error).toContain('UNRESOLVED_INPUT')
    expect(result.error).toContain('loopItem')
    // The script never ran: the braces never reached a page.
    expect(ran).not.toHaveBeenCalled()
  })

  it('still runs the step when the variable exists but is empty', async () => {
    // "legal empty" ('' / []) is not "unresolved" — refusing it would kill steps
    // that legitimately clear a field.
    const ran = vi.fn(async () => null)
    const node: WorkflowNode = {
      id: 'js',
      label: 'javascript-code',
      position: { x: 0, y: 0 },
      data: { blockId: 'javascript-code', code: "automaSetVariable('x', '{{maybe}}')" },
    }
    const workflow: Workflow = {
      id: 'wf',
      name: 'wf',
      createdAt: 0,
      updatedAt: 0,
      drawflow: { nodes: [node], edges: [] },
      settings: {
        saveLog: false,
        debugMode: false,
        notification: false,
        reuseLastState: false,
        reliabilityMode: 'compat',
      },
    }
    const result = await runWorkflow(workflow, {
      executors: { 'javascript-code': ran },
      variables: { maybe: '' },
    })
    expect(result.outcome).toBe('ok')
    expect(ran).toHaveBeenCalledTimes(1)
  })

  it('re-anchors a stale generation-time expectation on the edited value', async () => {
    // Generation baked the model's placeholder into the stored contract; the
    // user later edited the field. The after-gate must verify what the step
    // actually writes, not the snapshot — that mismatch failed a working fill
    // with `READINESS_TIMEOUT(value-committed)`.
    const EMAIL = '1414633563@qq.com'
    const workflow = fillWorkflow({ after: [{ state: 'value-committed', value: '你好' }] })
    workflow.drawflow.nodes[0]!.data = {
      ...workflow.drawflow.nodes[0]!.data,
      action: 'fill',
      value: EMAIL,
    }
    const seen: ReadinessRequirement[] = []
    const result = await runWorkflow(workflow, {
      executors: executor,
      readinessProbe: recordingProbe(seen),
    })
    expect(result.outcome).toBe('ok')
    expect(seen.map((requirement) => requirement.value)).toEqual([EMAIL])
  })
})
