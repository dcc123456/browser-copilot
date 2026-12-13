import { afterEach, describe, expect, it, vi } from 'vitest'
import { runWorkflow } from '../src/background/workflow-engine/engine'
import {
  EMPTY_INTERP_KEY,
  interpolate,
  interpolateBlockParams,
  interpolateParams,
} from '../src/lib/workflow/interpolate'
import type { Workflow, WorkflowEdge, WorkflowNode } from '../src/lib/workflow/types'

/** Build a minimal Workflow from nodes + edges. */
function makeWorkflow(nodes: WorkflowNode[], edges: WorkflowEdge[]): Workflow {
  return {
    id: 'wf',
    name: 'wf',
    createdAt: 0,
    updatedAt: 0,
    drawflow: { nodes, edges },
    settings: {
      saveLog: false,
      debugMode: false,
      notification: false,
      reuseLastState: false,
    },
  }
}

const node = (id: string, label: string, data?: Record<string, unknown>): WorkflowNode => ({
  id,
  label,
  position: { x: 0, y: 0 },
  data: data ?? {},
})

const edge = (source: string, target: string, handle?: string): WorkflowEdge => ({
  id: `${source}->${target}`,
  source,
  target,
  ...(handle ? { sourceHandle: handle } : {}),
})

/** An executor that just records it ran and follows the default edge. */
function trace(label: string, order: string[]) {
  return async () => {
    order.push(label)
    return null
  }
}

describe('workflow engine', () => {
  afterEach(() => vi.restoreAllMocks())

  it('runs a linear a → b → c chain and reports completed node ids', async () => {
    const order: string[] = []
    const wf = makeWorkflow(
      [node('a', 'step-a'), node('b', 'step-b'), node('c', 'step-c')],
      [edge('a', 'b'), edge('b', 'c')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        'step-a': trace('a', order),
        'step-b': trace('b', order),
        'step-c': trace('c', order),
      },
    })
    expect(order).toEqual(['a', 'b', 'c'])
    expect(result.outcome).toBe('ok')
    expect(result.completedNodeIds).toEqual(['a', 'b', 'c'])
  })

  it('threads the panel-window scope onto every block ctx (and omits it when absent)', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow([node('a', 'step-a'), node('b', 'step-b')], [edge('a', 'b')])
    const executors = {
      'step-a': async (_data: Record<string, unknown>, ctx: { scope?: unknown }) => {
        seen.push(ctx.scope)
        return null
      },
      'step-b': async (_data: Record<string, unknown>, ctx: { scope?: unknown }) => {
        seen.push(ctx.scope)
        return null
      },
    }
    await runWorkflow(wf, { executors, scope: { windowId: 7 } })
    expect(seen).toEqual([{ windowId: 7 }, { windowId: 7 }])

    seen.length = 0
    await runWorkflow(wf, { executors })
    expect(seen).toEqual([undefined, undefined])
  })

  it('carries a re-pointed window onto the blocks that follow', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow([node('a', 'step-a'), node('b', 'step-b')], [edge('a', 'b')])
    const executors = {
      'step-a': async (_data: Record<string, unknown>, ctx: { scope?: unknown }) => {
        // What `new-window` does: hand the opened window back to the engine.
        ;(ctx as { setScope?: (s: { windowId: number }) => void }).setScope?.({ windowId: 42 })
        seen.push(ctx.scope)
        return null
      },
      'step-b': async (_data: Record<string, unknown>, ctx: { scope?: unknown }) => {
        seen.push(ctx.scope)
        return null
      },
    }
    await runWorkflow(wf, { executors, scope: { windowId: 7 } })
    expect(seen).toEqual([{ windowId: 7 }, { windowId: 42 }])
  })

  /**
   * The `new-tab` reuse mode rests on one thing only the engine can give it: a
   * box that survives from one block to the next. The ctx is rebuilt per block,
   * so a fresh box each time would leave the second `new-tab` finding nothing to
   * reuse — quietly opening a second tab, which is the exact bug the field exists
   * to fix. Identity here is the whole contract.
   */
  it('shares one tab-memory box across the blocks of a run', async () => {
    type TabMemory = { prevNewTabId?: number }
    const boxes: Array<TabMemory | undefined> = []
    const wf = makeWorkflow([node('a', 'step-a'), node('b', 'step-b')], [edge('a', 'b')])
    const executors = {
      'step-a': async (_data: Record<string, unknown>, ctx: { tabMemory?: TabMemory }) => {
        boxes.push(ctx.tabMemory)
        // What `new-tab` does with it: record the tab this block landed on.
        if (ctx.tabMemory) ctx.tabMemory.prevNewTabId = 11
        return null
      },
      'step-b': async (_data: Record<string, unknown>, ctx: { tabMemory?: TabMemory }) => {
        boxes.push(ctx.tabMemory)
        return null
      },
    }

    await runWorkflow(wf, { executors })

    expect(boxes[0], 'the engine must hand every block a tab memory box').toBeDefined()
    expect(boxes[1]).toBe(boxes[0])
    expect(boxes[1]?.prevNewTabId).toBe(11)
  })

  it('routes through a branch executor to the edge it returns', async () => {
    const order: string[] = []
    // picks outputs['true'] when flag is set, else outputs['false']
    const wf = makeWorkflow(
      [node('start', 'start'), node('cond', 'condition'), node('yes', 'yay'), node('no', 'nay')],
      [edge('start', 'cond'), edge('cond', 'yes', 'true'), edge('cond', 'no', 'false')],
    )
    const result = await runWorkflow(wf, {
      variables: { flag: true },
      executors: {
        start: trace('start', order),
        condition: async (_data, ctx) => {
          order.push('cond')
          return (ctx.variables['flag'] ? ctx.outputs!['true'] : ctx.outputs!['false']) ?? null
        },
        yay: trace('yes', order),
        nay: trace('no', order),
      },
    })
    expect(order).toEqual(['start', 'cond', 'yes'])
    expect(result.completedNodeIds).toEqual(['start', 'cond', 'yes'])
    expect(result.outcome).toBe('ok')
  })

  it('cancels via an aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    const wf = makeWorkflow([node('a', 'step-a')], [])
    const result = await runWorkflow(wf, {
      signal: controller.signal,
      executors: { 'step-a': trace('a', []) },
    })
    expect(result.outcome).toBe('cancelled')
    expect(result.completedNodeIds).toEqual([])
  })

  it('treats an executor throwing AbortError as cancelled', async () => {
    const controller = new AbortController()
    const wf = makeWorkflow([node('a', 'boom')], [])
    const result = await runWorkflow(wf, {
      // signal not yet aborted; the executor itself throws AbortError.
      signal: controller.signal,
      executors: {
        boom: async () => {
          controller.abort()
          throw new DOMException('Aborted', 'AbortError')
        },
      },
    })
    expect(result.outcome).toBe('cancelled')
    expect(result.completedNodeIds).toEqual([])
  })

  it('a missing executor marks the run as failed', async () => {
    const wf = makeWorkflow([node('a', 'not-registered')], [])
    const steps: string[] = []
    const result = await runWorkflow(wf, {
      onStep: (_k, _id, text) => steps.push(text),
    })
    expect(result.outcome).toBe('failed')
    expect(result.completedNodeIds).toEqual([])
    expect(steps.some((s) => s.includes('没有找到块执行器'))).toBe(true)
  })

  it('dispatches by data.blockId and reads params from data.values (editor shape)', async () => {
    // Reproduces the saved-graph shape where `label` is the localized display
    // name (e.g. "手动运行") and user params live under data.values. The engine
    // must resolve the executor via blockId and hand the executor the values bag.
    const seen: Array<{ id: string; url?: unknown }> = []
    const wf = makeWorkflow(
      [
        {
          id: 'trigger',
          label: '手动运行',
          position: { x: 0, y: 0 },
          data: { blockId: 'manual', values: {} },
        },
        {
          id: 'open',
          label: 'open-url',
          position: { x: 0, y: 0 },
          data: {
            blockId: 'open-url',
            values: { url: 'https://github.com/pulls/review-requested' },
          },
        },
      ],
      [edge('trigger', 'open')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        manual: async () => null,
        'open-url': async (data) => {
          seen.push({ id: 'open-url', url: data['url'] })
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(result.completedNodeIds).toEqual(['trigger', 'open'])
    expect(seen).toEqual([{ id: 'open-url', url: 'https://github.com/pulls/review-requested' }])
  })

  it('re-runs an earlier node when a branch loops back, then continues', async () => {
    // retry → exists(element-exists) → done; on "not exists" the branch loops
    // back to `retry`, which flips the condition until the element appears.
    const order: string[] = []
    const wf = makeWorkflow(
      [node('retry', 'retry-step'), node('exists', 'element-exists'), node('done', 'finish')],
      [
        edge('retry', 'exists'),
        edge('exists', 'done', 'exists-output-1'),
        edge('exists', 'retry', 'exists-output-2'),
      ],
    )
    let attempts = 0
    const result = await runWorkflow(wf, {
      executors: {
        'retry-step': async () => {
          attempts += 1
          order.push('retry')
          return null
        },
        'element-exists': async (_data, ctx) => {
          const found = attempts >= 3
          order.push(found ? 'exists' : 'not-exists')
          return (found ? ctx.outputs!['exists'] : ctx.outputs!['notExists']) ?? null
        },
        finish: trace('done', order),
      },
    })
    expect(order).toEqual(['retry', 'not-exists', 'retry', 'not-exists', 'retry', 'exists', 'done'])
    expect(result.outcome).toBe('ok')
  })

  it('runs the shared downstream node from either side of a merge', async () => {
    // The sign-in split: already registered → login, otherwise register first,
    // then both paths converge on one node. Two edges into `session` must not
    // cost it its run on either branch.
    const run = async (registered: boolean): Promise<string[]> => {
      const order: string[] = []
      const wf = makeWorkflow(
        [
          node('gate', 'element-exists'),
          node('signin', 'login-form'),
          node('join', 'register-form'),
          node('session', 'after-login'),
        ],
        [
          edge('gate', 'signin', 'element-exists-output-1'),
          edge('gate', 'join', 'element-exists-output-2'),
          edge('signin', 'session'),
          edge('join', 'session'),
        ],
      )
      const result = await runWorkflow(wf, {
        executors: {
          'element-exists': async (_data, ctx) => {
            order.push('gate')
            return (registered ? ctx.outputs!['exists'] : ctx.outputs!['notExists']) ?? null
          },
          'login-form': trace('signin', order),
          'register-form': trace('join', order),
          'after-login': trace('session', order),
        },
      })
      expect(result.outcome).toBe('ok')
      return order
    }
    expect(await run(true)).toEqual(['gate', 'signin', 'session'])
    expect(await run(false)).toEqual(['gate', 'join', 'session'])
  })

  it('guards against dead loops once MAX_SEGMENT_STEPS is exceeded', async () => {
    const order: string[] = []
    const wf = makeWorkflow(
      [node('a', 'walk'), node('b', 'walk')],
      [edge('a', 'b'), edge('b', 'a')],
    )
    const steps: string[] = []
    const result = await runWorkflow(wf, {
      onStep: (_k, _id, text) => steps.push(text),
      executors: { walk: trace('x', order) },
    })
    expect(result.outcome).toBe('failed')
    expect(result.completedNodeIds.length).toBeGreaterThan(1000)
    expect(steps.some((s) => s.includes('死循环'))).toBe(true)
  })

  it('does not trip the dead-loop guard on a large legitimate loop', async () => {
    // 1200 items x (loop node + 2 body nodes) far exceeds the old per-run
    // MAX_STEPS budget; the per-walk guard must let it finish.
    const items = Array.from({ length: 1200 }, (_, i) => i)
    let bodyCalls = 0
    const wf = makeWorkflow(
      [
        node('loop', 'loop-data', { data: JSON.stringify(items) }),
        node('b1', 'b1'),
        node('b2', 'b2'),
        node('exit', 'exit'),
      ],
      [edge('loop', 'b1'), edge('b1', 'b2'), edge('b2', 'exit')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        b1: async () => {
          bodyCalls += 1
          return null
        },
        b2: trace('b2', []),
        exit: trace('exit', []),
      },
    })
    expect(result.outcome).toBe('ok')
    expect(bodyCalls).toBe(1200)
  })

  it('still catches a cycle that re-enters a loop block', async () => {
    const order: string[] = []
    const wf = makeWorkflow(
      [node('loop', 'repeat-task', { count: 1 }), node('b', 'walk'), node('after', 'walk')],
      [edge('loop', 'b', 'output-1'), edge('loop', 'after', 'output-2'), edge('after', 'loop')],
    )
    const steps: string[] = []
    const result = await runWorkflow(wf, {
      onStep: (_k, _id, text) => steps.push(text),
      executors: { walk: trace('x', order) },
    })
    expect(result.outcome).toBe('failed')
    expect(steps.some((s) => s.includes('死循环'))).toBe(true)
  })

  it('lets a while-loop run past the old 1000-iteration default cap', async () => {
    let bodyCalls = 0
    const wf = makeWorkflow(
      [node('loop', 'while-loop', { code: 'vars.i < 1500' }), node('body', 'body')],
      [edge('loop', 'body', 'output-1')],
    )
    const result = await runWorkflow(wf, {
      variables: { i: 0 },
      executors: {
        body: async (_d, ctx) => {
          bodyCalls += 1
          ctx.variables['i'] = Number(ctx.variables['i']) + 1
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(bodyCalls).toBe(1500)
  })

  it('honours a while-loop maxLoop iteration cap', async () => {
    let bodyCalls = 0
    const wf = makeWorkflow(
      [node('loop', 'while-loop', { code: 'true', maxLoop: 5 }), node('body', 'body')],
      [edge('loop', 'body', 'output-1')],
    )
    const steps: string[] = []
    const result = await runWorkflow(wf, {
      onStep: (_k, _id, text) => steps.push(text),
      executors: {
        body: async () => {
          bodyCalls += 1
          return null
        },
      },
    })
    expect(result.outcome).toBe('failed')
    expect(steps.some((s) => s.includes('上限 5') && s.includes('死循环'))).toBe(true)
    expect(bodyCalls).toBe(6)
  })
})

describe('interpolate', () => {
  it('resolves plain and nested variable tokens', () => {
    expect(interpolate('hi {{name}}', { name: 'ralf' })).toBe('hi ralf')
    expect(interpolate('{{user.email}}', { user: { email: 'a@b.c' } })).toBe('a@b.c')
  })

  it('resolves the special refData key (and its nested keys)', () => {
    expect(interpolate('row {{refData}}', {}, { id: 7 })).toBe('row [object Object]')
    expect(interpolate('row {{refData.id}}', {}, { id: 7 })).toBe('row 7')
  })

  it('preserves unmatched placeholders unchanged', () => {
    expect(interpolate('{{missing}} and {{a.b}}', { a: {} })).toBe('{{missing}} and {{a.b}}')
  })

  it('stringifies function values', () => {
    const fn = () => 42
    expect(interpolate('{{fn}}', { fn })).toContain('=> 42')
  })
})

describe('interpolateParams', () => {
  it('resolves top-level string params', () => {
    expect(interpolateParams({ selector: '#{{id}}', value: '{{pw}}' }, { id: 7, pw: 'x' })).toEqual(
      {
        selector: '#7',
        value: 'x',
      },
    )
  })

  it('walks nested objects and arrays', () => {
    // A `conditions` row's `right: '{{loopIndex}}'` is exactly as legitimate a
    // place for a token as a top-level selector, and restricting this to the
    // top level made it type the literal `{{loopIndex}}` into the page.
    expect(
      interpolateParams({ conditions: [{ left: '#a', right: '{{loopIndex}}' }] }, { loopIndex: 3 }),
    ).toEqual({ conditions: [{ left: '#a', right: '3' }] })
  })

  it('leaves non-string values alone', () => {
    expect(interpolateParams({ count: 5, flag: true, none: null }, {})).toEqual({
      count: 5,
      flag: true,
      none: null,
    })
  })

  it('returns the SAME object when nothing changed', () => {
    // The engine calls this for every node of every run; allocating a copy on
    // the common path would be pure waste.
    const data = { selector: '#a', value: 'plain' }
    expect(interpolateParams(data, {})).toBe(data)
  })

  it('flags params whose reference resolved to empty', () => {
    // `forms` uses this to refuse to CLEAR a field, which is otherwise
    // indistinguishable from a deliberate "" once interpolation has run.
    const out = interpolateParams({ selector: '#pw', value: '{{pw}}' }, { pw: '' })
    expect(out[EMPTY_INTERP_KEY]).toEqual(['value'])
  })

  it('does not flag a param whose token never resolved', () => {
    // An unresolved token stays in the text, so the value is not empty and
    // nothing was lost — the block will simply fail on the literal.
    const out = interpolateParams({ value: '{{missing}}' }, {})
    expect(out[EMPTY_INTERP_KEY]).toBeUndefined()
  })

  it('does not flag a deliberately empty value', () => {
    const out = interpolateParams({ value: '' }, {})
    expect(out[EMPTY_INTERP_KEY]).toBeUndefined()
  })
})

describe('interpolateBlockParams', () => {
  it('keeps set-variable value slots raw for the executor to resolve', () => {
    // The pre-pass runs before the executor, so rendering a whole `{{ref}}` to
    // text here destroyed the object the executor was about to copy.
    const out = interpolateBlockParams(
      'set-variable',
      {
        variables: [
          { name: 'copy', value: '{{article}}' },
          { name: 'greeting', value: 'Hi {{who}}' },
        ],
      },
      { article: { a1: 1 }, who: 'Ada' },
    )
    expect(out).toEqual({
      variables: [
        { name: 'copy', value: '{{article}}' },
        { name: 'greeting', value: 'Hi {{who}}' },
      ],
    })
  })

  it('still interpolates set-variable row names and the other params', () => {
    const out = interpolateBlockParams(
      'set-variable',
      {
        variables: [{ name: '{{prefix}}Done', value: '{{article}}' }],
        description: 'Set {{who}}',
      },
      { prefix: 'is', article: { a: 1 }, who: 'Ada' },
    )
    expect(out).toEqual({
      variables: [{ name: 'isDone', value: '{{article}}' }],
      description: 'Set Ada',
    })
  })

  it('keeps the legacy single value slot raw too', () => {
    expect(
      interpolateBlockParams(
        'set-variable',
        { variableName: 'copy', value: '{{article}}' },
        { article: { a: 1 } },
      ),
    ).toEqual({ variableName: 'copy', value: '{{article}}' })
  })

  it('leaves other blocks on the plain text pass', () => {
    expect(
      interpolateBlockParams('forms', { selector: '#pw', value: '{{pw}}' }, { pw: 's3cret' }),
    ).toEqual({ selector: '#pw', value: 's3cret' })
  })

  it('hands the webhook body over authored so its executor can encode it as JSON', () => {
    // Rendering an object token as text produced `[object Object]` inside the
    // JSON document; rendering a string ignored JSON quoting. Everything else
    // on the node stays on the plain text pass.
    const out = interpolateBlockParams(
      'webhook',
      {
        url: 'https://api.test/{{path}}',
        body: '{"user": {{user}}, "note": "{{note}}"}',
      },
      { path: 'v1', user: { name: 'Ada' }, note: 'hi' },
    )
    expect(out).toEqual({
      url: 'https://api.test/v1',
      body: '{"user": {{user}}, "note": "{{note}}"}',
    })
  })
})

describe('workflow engine value slots', () => {
  it('hands set-variable raw slots so an object copy can stay typed', async () => {
    const seen: Record<string, unknown>[] = []
    const setNode: WorkflowNode = {
      id: 'set',
      label: 'set-variable',
      position: { x: 0, y: 0 },
      data: { variables: [{ name: 'copy', value: '{{article}}' }] },
    }
    await runWorkflow(makeWorkflow([setNode], []), {
      variables: { article: { title: 'T' } },
      executors: {
        'set-variable': async (data) => {
          seen.push(data)
          return null
        },
      },
    })
    expect(seen[0]).toEqual({ variables: [{ name: 'copy', value: '{{article}}' }] })
  })
})
