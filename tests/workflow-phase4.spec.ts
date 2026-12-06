import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runWorkflow } from '../src/background/workflow-engine/engine'
import { EXECUTORS, type WorkflowExecCtx } from '../src/background/workflow-engine/executors'
import { streamCompletion } from '../src/lib/llm'
import { getSettings } from '../src/lib/storage'
import { getWorkflow } from '../src/lib/workflow/storage'
import type { Workflow, WorkflowEdge, WorkflowNode } from '../src/lib/workflow/types'
import { CODE_NODE_HELPERS } from '../src/lib/workflow/code-node-helpers'
import { CODE_NODE_HELPER_PROBES } from './code-node-helper-probes'

/**
 * Phase 4: non-browser executors plus the engine's `loop-data` /
 * `execute-workflow` special handling. Storage / llm are mocked so the ai-prompt
 * and execute-workflow blocks never touch chrome or a real model.
 */

vi.mock('../src/lib/workflow/storage', async (importActual) => {
  const actual = await importActual<typeof import('../src/lib/workflow/storage')>()
  return { ...actual, getWorkflow: vi.fn() }
})

vi.mock('../src/lib/llm', async (importActual) => {
  const actual = await importActual<typeof import('../src/lib/llm')>()
  return { ...actual, streamCompletion: vi.fn() }
})

vi.mock('../src/lib/storage', async (importActual) => {
  const actual = await importActual<typeof import('../src/lib/storage')>()
  return { ...actual, getSettings: vi.fn() }
})

/**
 * JS-expression blocks (javascript-code / condition / conditions / data-mapping
 * / while-loop) evaluate user code in the PAGE in the MV3 build (the service
 * worker CSP forbids `eval`/`new Function`). In tests there is no page, so the
 * driver's page evaluator is replaced with a local `new Function` — the same
 * semantics the engine falls back to when no evaluator is injected.
 */
vi.mock('../src/background/driver', async (importActual) => {
  const actual = await importActual<typeof import('../src/background/driver')>()
  return {
    ...actual,
    execJsOnActiveTab: vi.fn(async (code: string, args: Record<string, unknown> = {}) => {
      const names = Object.keys(args)

      const fn = new Function(...names, `"use strict";\n${code}`)
      try {
        return { ok: true as const, data: fn(...names.map((n) => args[n])) }
      } catch (error) {
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
      }
    }),
  }
})

/**
 * `export-data` and `save-local` really write a file now: into the download
 * directory configured in settings, falling back to a save picker. Neither
 * exists in Node, so the write is captured in memory — the assertions below are
 * about the exported text and where it landed, not about the File System Access
 * API. Without this stub the picker fallback would (correctly) report a failure
 * and fail the run.
 */
const { writtenFiles } = vi.hoisted(() => ({ writtenFiles: new Map<string, string>() }))

vi.mock('../src/lib/download-dir', async (importActual) => {
  const actual = await importActual<typeof import('../src/lib/download-dir')>()
  return {
    ...actual,
    getDownloadDir: vi.fn(async () => ({
      getFileHandle: async (name: string) => ({
        createWritable: async () => ({
          write: async (text: string) => void writtenFiles.set(name, text),
          close: async () => {},
        }),
      }),
    })),
  }
})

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

const node = (id: string, label: string, data: Record<string, unknown> = {}): WorkflowNode => ({
  id,
  label,
  position: { x: 0, y: 0 },
  data,
})

const edge = (source: string, target: string, handle?: string): WorkflowEdge => ({
  id: `${source}->${target}`,
  source,
  target,
  ...(handle ? { sourceHandle: handle } : {}),
})

function makeCtx() {
  const emit = vi.fn()
  const ctx: WorkflowExecCtx = {
    variables: {},
    refData: undefined,
    signal: new AbortController().signal,
    emit: emit as unknown as WorkflowExecCtx['emit'],
  }
  return { ctx, emit }
}

describe('workflow phase 4 — data & control-flow blocks via runWorkflow', () => {
  beforeEach(() => {
    vi.mocked(getWorkflow).mockReset()
    vi.mocked(streamCompletion).mockReset()
    vi.mocked(getSettings).mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('set/get/insert/export run end-to-end sharing the variables object', async () => {
    let captured: Record<string, unknown> = {}
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('set', 'set-variable', { variableName: 'name', value: 'world' }),
        node('get', 'get-variable', { variableName: 'name' }),
        node('ins', 'insert-data', { data: '[{"a":1,"b":"x"},{"a":2,"b":"y,z"}]' }),
        node('exp', 'export-data', { format: 'csv' }),
        node('probe', 'probe'),
      ],
      [
        edge('t', 'set'),
        edge('set', 'get'),
        edge('get', 'ins'),
        edge('ins', 'exp'),
        edge('exp', 'probe'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        probe: async (_d, ctx) => {
          captured = { ...ctx.variables }
          return null
        },
      },
    })

    expect(result.outcome).toBe('ok')
    expect(captured['name']).toBe('world')
    expect(captured['lastValue']).toBe('world')
    expect(captured['dataTable']).toEqual([
      { a: 1, b: 'x' },
      { a: 2, b: 'y,z' },
    ])
    // csv: header from the first row's keys; comma-bearing cells are quoted.
    expect(captured['lastExport']).toBe('a,b\n1,x\n2,"y,z"')
    // The block's whole point is the file: an export that only filled a
    // variable used to look identical to one that never wrote anything.
    expect(writtenFiles.get('export.csv')).toBe('a,b\n1,x\n2,"y,z"')
    expect(captured['lastExportPath']).toBe('export.csv')
  })

  it('set-variable writes every row in order, later rows seeing earlier ones', async () => {
    let captured: Record<string, unknown> = {}
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('vars', 'set-variable', {
          variables: [
            { name: 'token', value: 'abc' },
            { name: 'authHeader', value: 'Bearer {{token}}' },
          ],
        }),
        node('p', 'probe'),
      ],
      [edge('t', 'vars'), edge('vars', 'p')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        probe: async (_d, ctx) => {
          captured = { ...ctx.variables }
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(captured['token']).toBe('abc')
    expect(captured['authHeader']).toBe('Bearer abc')
  })

  it('set-variable still runs the legacy single-variable shape', async () => {
    let captured: Record<string, unknown> = {}
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('vars', 'set-variable', { variableName: 'name', value: 'world' }),
        node('p', 'probe'),
      ],
      [edge('t', 'vars'), edge('vars', 'p')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        probe: async (_d, ctx) => {
          captured = { ...ctx.variables }
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(captured['name']).toBe('world')
  })

  it('javascript-code stores its return value in lastResult', async () => {
    let captured: unknown = null
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('js', 'javascript-code', { code: 'return 42' }),
        node('p', 'probe'),
      ],
      [edge('t', 'js'), edge('js', 'p')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        probe: async (_d, ctx) => {
          captured = ctx.variables['lastResult']
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(captured).toBe(42)
  })

  it('trigger blocks are pass-through no-ops that still route onward', async () => {
    let ran = false
    const wf = makeWorkflow([node('t', 'manual'), node('p', 'probe')], [edge('t', 'p')])
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        probe: async () => {
          ran = true
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(ran).toBe(true)
  })

  it('condition routes to the true edge when the expression is truthy', async () => {
    const calls: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('c', 'condition', { code: '1+1===2' }),
        node('b', 'b'),
        node('n', 'n'),
      ],
      [edge('t', 'c'), edge('c', 'b', 'true'), edge('c', 'n', 'false')],
    )
    await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        b: async () => {
          calls.push('b')
          return null
        },
        n: async () => {
          calls.push('n')
          return null
        },
      },
    })
    expect(calls).toEqual(['b'])
  })

  it('condition routes to the false edge when the expression is falsy', async () => {
    const calls: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('c', 'condition', { code: '1===2' }),
        node('b', 'b'),
        node('n', 'n'),
      ],
      [edge('t', 'c'), edge('c', 'b', 'true'), edge('c', 'n', 'false')],
    )
    await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        b: async () => {
          calls.push('b')
          return null
        },
        n: async () => {
          calls.push('n')
          return null
        },
      },
    })
    expect(calls).toEqual(['n'])
  })
})

describe('workflow phase 4 — loop-data', () => {
  beforeEach(() => {
    vi.mocked(getWorkflow).mockReset()
  })
  afterEach(() => vi.clearAllMocks())

  it('runs its body once per item, exposing loopIndex / loopItem', async () => {
    const seen: Array<{ index: unknown; item: unknown }> = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-data', { data: '[10,20,30]' }),
        node('body', 'body'),
        node('exit', 'exit'),
      ],
      [edge('t', 'loop'), edge('loop', 'body'), edge('body', 'exit')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push({ index: ctx.variables['loopIndex'], item: ctx.variables['loopItem'] })
          return null
        },
        exit: async () => null,
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([
      { index: 0, item: 10 },
      { index: 1, item: 20 },
      { index: 2, item: 30 },
    ])
  })

  it('runs its body once per item and leaves through the loop-breakpoint', async () => {
    const seen: unknown[] = []
    const calls: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-data', { data: '[10,20,30]' }),
        node('body', 'body'),
        node('bp', 'loop-breakpoint'),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'body', 'loop-data-output-1'),
        edge('body', 'bp'),
        edge('bp', 'after'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['loopItem'])
          return null
        },
        after: async () => {
          calls.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([10, 20, 30])
    // The after-loop path is the breakpoint's own output, followed ONCE.
    expect(calls).toEqual(['after'])
  })

  it('stops the loop at a clearLoop breakpoint and follows its output', async () => {
    const seen: unknown[] = []
    const calls: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-data', { data: '[1,2,3]' }),
        node('body', 'body'),
        node('bp', 'loop-breakpoint', { clearLoop: true }),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'body', 'loop-data-output-1'),
        edge('body', 'bp'),
        edge('bp', 'after'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['loopItem'])
          return null
        },
        after: async () => {
          calls.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([1])
    expect(calls).toEqual(['after'])
  })

  it('an empty source still leaves through the breakpoint', async () => {
    const calls: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-data', { data: '[]' }),
        node('body', 'body'),
        node('bp', 'loop-breakpoint'),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'body', 'loop-data-output-1'),
        edge('body', 'bp'),
        edge('bp', 'after'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async () => {
          calls.push('body')
          return null
        },
        after: async () => {
          calls.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(calls).toEqual(['after'])
  })

  it('still honours a legacy output-2 after-loop edge', async () => {
    const seen: unknown[] = []
    const calls: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-data', { data: '[1,2]' }),
        node('body', 'body'),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'body', 'loop-data-output-1'),
        edge('loop', 'after', 'loop-data-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['loopItem'])
          return null
        },
        after: async () => {
          calls.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([1, 2])
    expect(calls).toEqual(['after'])
  })

  it('numbers mode walks from → to in both directions', async () => {
    const runNumbers = async (fromNumber: number, toNumber: number): Promise<unknown[]> => {
      const seen: unknown[] = []
      const wf = makeWorkflow(
        [
          node('t', 'manual'),
          node('loop', 'loop-data', { loopThrough: 'numbers', fromNumber, toNumber }),
          node('body', 'body'),
        ],
        [edge('t', 'loop'), edge('loop', 'body')],
      )
      await runWorkflow(wf, {
        executors: {
          ...EXECUTORS,
          body: async (_d, ctx) => {
            seen.push(ctx.variables['loopItem'])
            return null
          },
        },
      })
      return seen
    }
    expect(await runNumbers(1, 3)).toEqual([1, 2, 3])
    expect(await runNumbers(3, 1)).toEqual([3, 2, 1])
  })

  it('variable mode accepts arrays, JSON text, strings and numbers (Automa coercions)', async () => {
    const runVariable = async (value: unknown): Promise<unknown[]> => {
      const seen: unknown[] = []
      const wf = makeWorkflow(
        [
          node('t', 'manual'),
          node('loop', 'loop-data', { loopThrough: 'variable', variableName: 'source' }),
          node('body', 'body'),
        ],
        [edge('t', 'loop'), edge('loop', 'body')],
      )
      const result = await runWorkflow(wf, {
        variables: { source: value },
        executors: {
          ...EXECUTORS,
          body: async (_d, ctx) => {
            seen.push(ctx.variables['loopItem'])
            return null
          },
        },
      })
      expect(result.outcome).toBe('ok')
      return seen
    }
    expect(await runVariable(['a', 'b'])).toEqual(['a', 'b'])
    expect(await runVariable('["x","y"]')).toEqual(['x', 'y'])
    expect(await runVariable('abc')).toEqual(['a', 'b', 'c'])
    expect(await runVariable(3)).toEqual([1, 2, 3])
  })

  it('variable mode fails on a value with no items instead of reporting success', async () => {
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-data', { loopThrough: 'variable', variableName: 'source' }),
        node('body', 'body'),
      ],
      [edge('t', 'loop'), edge('loop', 'body')],
    )
    const result = await runWorkflow(wf, {
      variables: { source: { nope: true } },
      executors: { ...EXECUTORS, body: async () => null },
    })
    expect(result.outcome).toBe('failed')
    expect(result.error).toContain('不是可循环的数组、字符串或数字')
  })

  it('applies reverse, startIndex and maxLoop in that order', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-data', {
          data: '[1,2,3,4,5]',
          reverseLoop: true,
          startIndex: 1,
          maxLoop: 2,
        }),
        node('body', 'body'),
      ],
      [edge('t', 'loop'), edge('loop', 'body')],
    )
    await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push({ index: ctx.variables['loopIndex'], item: ctx.variables['loopItem'] })
          return null
        },
      },
    })
    // reversed [5,4,3,2,1] → skip 1 → [4,3,2,1] → take 2.
    expect(seen).toEqual([
      { index: 1, item: 4 },
      { index: 2, item: 3 },
    ])
  })

  it('resumeLastWorkflow replays the unfinished item and clears on completion', async () => {
    const progress = new Map<string, number>()
    const loopProgress = {
      get: (key: string) => progress.get(key),
      set: (key: string, index: number) => void progress.set(key, index),
      clear: (key: string) => void progress.delete(key),
    }
    const loopNode = (): WorkflowNode =>
      node('loop', 'loop-data', {
        loopThrough: 'custom-data',
        loopId: 'rows',
        loopData: '[1,2,3,4]',
        resumeLastWorkflow: true,
      })
    const run = async (failOn: unknown): Promise<{ outcome: string; seen: unknown[] }> => {
      const seen: unknown[] = []
      const wf = makeWorkflow(
        [node('t', 'manual'), loopNode(), node('body', 'body')],
        [edge('t', 'loop'), edge('loop', 'body')],
      )
      const result = await runWorkflow(wf, {
        variables: {},
        loopProgress,
        executors: {
          ...EXECUTORS,
          body: async (_d, ctx) => {
            if (ctx.variables['loopItem'] === failOn) throw new Error('boom')
            seen.push(ctx.variables['loopItem'])
            return null
          },
        },
      })
      return { outcome: result.outcome, seen }
    }

    const first = await run(2)
    expect(first.outcome).toBe('failed')
    // Index 1 (the item that failed) is the saved resume point.
    expect(progress.get('wf:rows')).toBe(1)
    const afterFailure = await run(undefined)
    expect(afterFailure.seen).toEqual([2, 3, 4])
    expect(progress.size).toBe(0)
  })

  it('elements mode iterates the live count and publishes absolute-index selectors', async () => {
    const seen: Array<{ index: unknown; selector: unknown }> = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-data', {
          loopThrough: 'elements',
          elementSelector: '//li',
          startIndex: 1,
          maxLoop: 2,
        }),
        node('body', 'body'),
      ],
      [edge('t', 'loop'), edge('loop', 'body')],
    )
    const result = await runWorkflow(wf, {
      loopElementCounter: async () => 4,
      loopElementSelector: async (_selector, index) => `li:nth-of-type(${index + 1})`,
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push({
            index: ctx.variables['loopIndex'],
            selector: ctx.variables['loopElementSelector'],
          })
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([
      { index: 1, selector: 'li:nth-of-type(2)' },
      { index: 2, selector: 'li:nth-of-type(3)' },
    ])
  })

  it('repeat-task with repeatFor 0 runs zero times', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow(
      [node('t', 'manual'), node('loop', 'repeat-task', { repeatFor: '0' }), node('body', 'body')],
      [edge('t', 'loop'), edge('loop', 'body')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['loopIndex'])
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([])
  })

  it('repeat-task runs its body a fixed number of times', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'repeat-task', { count: 3 }),
        node('body', 'body'),
        node('exit', 'exit'),
      ],
      [edge('t', 'loop'), edge('loop', 'body'), edge('body', 'exit')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['loopIndex'])
          return null
        },
        exit: async () => null,
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([0, 1, 2])
  })

  it('while-loop runs while its condition holds and terminates when it flips false', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'while-loop', { code: 'vars.counter < 3' }),
        node('body', 'body'),
        node('exit', 'exit'),
      ],
      [edge('t', 'loop'), edge('loop', 'body'), edge('body', 'exit')],
    )
    const result = await runWorkflow(wf, {
      variables: { counter: 0 },
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['loopIndex'])
          ctx.variables['counter'] = Number(ctx.variables['counter']) + 1
          return null
        },
        exit: async () => null,
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([0, 1, 2])
  })

  it('while-loop re-evaluates variable operands after every body run', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'while-loop', {
          conditions: [
            {
              id: 'group',
              conditions: [
                {
                  id: 'row',
                  items: [
                    {
                      id: 'left',
                      category: 'value',
                      type: 'variable',
                      data: { name: 'counter' },
                    },
                    { id: 'operator', category: 'compare', type: 'lt' },
                    {
                      id: 'right',
                      category: 'value',
                      type: 'variable',
                      data: { name: 'limit' },
                    },
                  ],
                },
              ],
            },
          ],
        }),
        node('body', 'body'),
        node('exit', 'exit'),
      ],
      [edge('t', 'loop'), edge('loop', 'body'), edge('body', 'exit')],
    )
    const result = await runWorkflow(wf, {
      variables: { counter: 0, limit: 3 },
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['counter'])
          ctx.variables['counter'] = Number(ctx.variables['counter']) + 1
          return null
        },
        exit: async () => null,
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([0, 1, 2])
  })

  it('loop-elements iterates the count from the loopElementCounter hook', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-elements', { cssSelector: '.item' }),
        node('body', 'body'),
        node('exit', 'exit'),
      ],
      [edge('t', 'loop'), edge('loop', 'body'), edge('body', 'exit')],
    )
    const result = await runWorkflow(wf, {
      loopElementCounter: async (selector) => {
        expect(selector).toBe('.item')
        return 3
      },
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['loopIndex'])
          return null
        },
        exit: async () => null,
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual([0, 1, 2])
  })

  it('publishes the current element as loopElementSelector each iteration', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-elements', { selector: '.item' }),
        node('body', 'body'),
        node('exit', 'exit'),
      ],
      [edge('t', 'loop'), edge('loop', 'body'), edge('body', 'exit')],
    )
    const result = await runWorkflow(wf, {
      loopElementCounter: async () => 3,
      loopElementSelector: async (selector, index) => {
        expect(selector).toBe('.item')
        return `#item-${index}`
      },
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['loopElementSelector'])
          return null
        },
        exit: async () => null,
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['#item-0', '#item-1', '#item-2'])
  })

  it('resolves {{loopElementSelector}} in a body node\u2019s selector', async () => {
    // The whole point of the token: a folded loop body written as
    // `{{loopElementSelector}} .price` must reach its executor resolved, or
    // every iteration would act on the same hard-coded element.
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-elements', { selector: '.item' }),
        node('body', 'body', { selector: '{{loopElementSelector}} > .price' }),
        node('exit', 'exit'),
      ],
      [edge('t', 'loop'), edge('loop', 'body'), edge('body', 'exit')],
    )
    const result = await runWorkflow(wf, {
      loopElementCounter: async () => 2,
      loopElementSelector: async (_selector, index) => `#item-${index}`,
      executors: {
        ...EXECUTORS,
        body: async (data) => {
          seen.push(String(data['selector']))
          return null
        },
        exit: async () => null,
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['#item-0 > .price', '#item-1 > .price'])
  })

  it('reports a failed element resolution instead of silently reusing iteration 0', async () => {
    const seen: unknown[] = []
    const errors: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'loop-elements', { selector: '.item' }),
        node('body', 'body'),
        node('exit', 'exit'),
      ],
      [edge('t', 'loop'), edge('loop', 'body'), edge('body', 'exit')],
    )
    const result = await runWorkflow(wf, {
      loopElementCounter: async () => 2,
      loopElementSelector: async () => null,
      onStep: (kind, _nodeId, text) => {
        if (kind === 'error') errors.push(text)
      },
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push(ctx.variables['loopElementSelector'])
          return null
        },
        exit: async () => null,
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['', ''])
    expect(errors.some((text) => text.includes('唯一选择器'))).toBe(true)
  })

  it('interpolates tokens in a node\u2019s parameters', async () => {
    const seen: unknown[] = []
    const wf = makeWorkflow(
      [node('t', 'manual'), node('a', 'body', { selector: '#row-{{loopIndex}}' })],
      [edge('t', 'a')],
    )
    const result = await runWorkflow(wf, {
      variables: { loopIndex: 2 },
      executors: {
        ...EXECUTORS,
        body: async (data) => {
          seen.push(data['selector'])
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['#row-2'])
  })
})

describe('workflow phase 4 — execute-workflow', () => {
  beforeEach(() => {
    vi.mocked(getWorkflow).mockReset()
  })
  afterEach(() => vi.clearAllMocks())

  it('runs a referenced sub-workflow then continues on the default edge', async () => {
    const sub = makeWorkflow([node('s', 'sub-body')], [])
    vi.mocked(getWorkflow).mockResolvedValue(sub)

    const order: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('ex', 'execute-workflow', { workflowId: 'sub-1' }),
        node('after', 'after-node'),
      ],
      [edge('t', 'ex'), edge('ex', 'after')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        'sub-body': async () => {
          order.push('sub-body')
          return null
        },
        'after-node': async () => {
          order.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(order).toEqual(['sub-body', 'after'])
  })

  it('guards a→a self-loops via parentWorkflowIds', async () => {
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('ex', 'execute-workflow', { workflowId: 'wf-self' }),
        node('after', 'after'),
      ],
      [edge('t', 'ex'), edge('ex', 'after')],
    )
    const steps: string[] = []
    const result = await runWorkflow(wf, {
      parentWorkflowIds: new Set(['wf-self']),
      onStep: (_k, _id, text) => steps.push(text),
      executors: { ...EXECUTORS, after: async () => null },
    })
    expect(result.outcome).toBe('failed')
    expect(result.error).toContain('自循环')
    expect(vi.mocked(getWorkflow)).not.toHaveBeenCalled()
    expect(steps.some((s) => s.includes('自循环'))).toBe(true)
  })

  it('contains a sub-workflow loop-breakpoint: it cannot break a parent loop', async () => {
    // Child: a loop-breakpoint with no enclosing loop — contained by the
    // child's own benign top-level handling, so the child run stays 'ok'.
    const sub = makeWorkflow(
      [node('s', 'manual'), node('bp', 'loop-breakpoint'), node('s-after', 's-after')],
      [edge('s', 'bp'), edge('bp', 's-after')],
    )
    vi.mocked(getWorkflow).mockResolvedValue(sub)

    const order: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'repeat-task', { count: 2 }),
        node('ex', 'execute-workflow', { workflowId: 'child-1' }),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'ex', 'repeat-task-output-1'),
        edge('ex', 'loop'),
        edge('loop', 'after', 'repeat-task-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        's-after': async () => {
          order.push('s-after')
          return null
        },
        after: async () => {
          order.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    // The child's breakpoint stopped only the child's chain (its own s-after
    // never ran, across both parent iterations); the parent loop then ran to
    // exhaustion and reached its own end branch exactly once.
    expect(order).toEqual(['after'])
  })
})

describe('workflow phase 4 — integration executors', () => {
  beforeEach(() => {
    vi.mocked(getSettings).mockReset()
    vi.mocked(streamCompletion).mockReset()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('delay resolves after a short wait and emits a status (time key; legacy ms kept)', async () => {
    const { ctx, emit } = makeCtx()
    await EXECUTORS['delay']!({ time: 5 }, ctx)
    expect(emit).toHaveBeenCalledWith('status', expect.stringContaining('延时'))
    // Legacy graphs stored the duration under `ms`.
    const legacy = makeCtx()
    await EXECUTORS['delay']!({ ms: 5 }, legacy.ctx)
    expect(legacy.emit).toHaveBeenCalledWith('status', expect.stringContaining('延时'))
  })

  it('webhook posts the parsed body and emits result', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => 'accepted',
    }))
    vi.stubGlobal('fetch', fetchMock)
    const { ctx, emit } = makeCtx()
    await EXECUTORS['webhook']!({ url: 'https://example.com/hook', body: '{"x":1}' }, ctx)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://example.com/hook')
    expect(JSON.parse(init.body as string)).toEqual({ x: 1 })
    expect(emit).toHaveBeenCalledWith('result', 'POST 200 accepted')
  })

  it('notification creates a chrome notification and emits result', async () => {
    const create = vi.fn(async () => 'notif-id')
    vi.stubGlobal('chrome', { notifications: { create } })
    const { ctx, emit } = makeCtx()
    await EXECUTORS['notification']!({ title: 'Hi', message: 'There' }, ctx)

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: 'Hi', message: 'There' }))
    expect(emit).toHaveBeenCalledWith('result', '已通知')
  })

  it('ai-prompt calls the configured provider and stores lastAIResponse', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      providers: [
        {
          id: 'p1',
          label: 'p1',
          presetId: 'custom',
          baseUrl: 'https://x',
          apiKey: 'key',
          model: 'm',
        },
      ],
      activeProviderId: 'p1',
    } as unknown as Awaited<ReturnType<typeof getSettings>>)
    vi.mocked(streamCompletion).mockResolvedValue({
      content: 'hello ai',
      toolCalls: [],
      reasoning: '',
      finishReason: 'stop',
      usage: null,
    } as Awaited<ReturnType<typeof streamCompletion>>)

    const { ctx, emit } = makeCtx()
    await EXECUTORS['ai-prompt']!({ prompt: 'hi' }, ctx)

    expect(ctx.variables['lastAIResponse']).toBe('hello ai')
    expect(emit).toHaveBeenCalledWith('result', 'hello ai')
  })

  it('ai-prompt fails the block (throws) when no provider is configured', async () => {
    vi.mocked(getSettings).mockResolvedValue({
      providers: [],
      activeProviderId: '',
    } as unknown as Awaited<ReturnType<typeof getSettings>>)

    const { ctx, emit } = makeCtx()
    // Throwing (not emit-and-continue) keeps downstream blocks from running
    // on an empty/stale lastAIResponse — the "didn't wait for the AI" bug.
    await expect(EXECUTORS['ai-prompt']!({ prompt: 'hi' }, ctx)).rejects.toThrow(
      'AI 块: 未配置模型给 provider',
    )
    expect(emit).not.toHaveBeenCalled()
  })
})

describe('workflow loops — after-loop "end" branch', () => {
  const CASES: Array<{
    blockId: string
    data: Record<string, unknown>
    vars?: Record<string, unknown>
  }> = [
    { blockId: 'loop-data', data: { data: '[1,2]' } },
    { blockId: 'repeat-task', data: { count: 2 } },
    { blockId: 'while-loop', data: { code: 'vars.n < 2' }, vars: { n: 0 } },
    { blockId: 'loop-elements', data: { count: 2 } },
  ]

  it.each(CASES)(
    '$blockId runs the end branch once after iterations finish',
    async ({ blockId, data, vars }) => {
      const seen: string[] = []
      const wf = makeWorkflow(
        [
          node('t', 'manual'),
          node('loop', blockId, data),
          node('body', 'body'),
          node('after', 'after'),
        ],
        [
          edge('t', 'loop'),
          edge('loop', 'body', `${blockId}-output-1`),
          edge('body', 'loop'),
          edge('loop', 'after', `${blockId}-output-2`),
        ],
      )
      const result = await runWorkflow(wf, {
        variables: { ...(vars ?? {}) },
        executors: {
          ...EXECUTORS,
          body: async (_d, ctx) => {
            seen.push('body')
            if (blockId === 'while-loop') {
              ctx.variables['n'] = Number(ctx.variables['n'] ?? 0) + 1
            }
            return null
          },
          after: async () => {
            seen.push('after')
            return null
          },
        },
      })
      expect(result.outcome).toBe('ok')
      expect(seen).toEqual(['body', 'body', 'after'])
    },
  )

  it('while-loop with an immediately-false condition goes straight to the end branch', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'while-loop', { code: 'false' }),
        node('body', 'body'),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'body', 'while-loop-output-1'),
        edge('body', 'loop'),
        edge('loop', 'after', 'while-loop-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async () => {
          seen.push('body')
          return null
        },
        after: async () => {
          seen.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['after'])
  })

  it('resolves body/end by handle semantics even when the end edge was connected first', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'repeat-task', { count: 2 }),
        node('body', 'body'),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'after', 'repeat-task-output-2'),
        edge('loop', 'body', 'repeat-task-output-1'),
        edge('body', 'loop'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async () => {
          seen.push('body')
          return null
        },
        after: async () => {
          seen.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['body', 'body', 'after'])
  })
})

describe('workflow loops — end branch edge cases', () => {
  it('loop with an end edge but no body edge goes straight to the end branch', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [node('t', 'manual'), node('loop', 'repeat-task', { count: 2 }), node('after', 'after')],
      [edge('t', 'loop'), edge('loop', 'after', 'repeat-task-output-2')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        after: async () => {
          seen.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['after'])
  })

  it('ignores an unlabeled edge as body when an end edge exists', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'repeat-task', { count: 2 }),
        node('body', 'body'),
        node('after', 'after'),
      ],
      [edge('t', 'loop'), edge('loop', 'body'), edge('loop', 'after', 'repeat-task-output-2')],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async () => {
          seen.push('body')
          return null
        },
        after: async () => {
          seen.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['after'])
  })

  it('does not follow the end branch when an iteration fails the run', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'repeat-task', { count: 3 }),
        node('body', 'body'),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'body', 'repeat-task-output-1'),
        edge('body', 'loop'),
        edge('loop', 'after', 'repeat-task-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async (_d, ctx) => {
          seen.push('body')
          if (seen.length > Number(ctx.variables['failAfter'] ?? 1)) throw new Error('boom')
          return null
        },
        after: async () => {
          seen.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('failed')
    expect(result.error).toContain('boom')
    expect(seen).toEqual(['body', 'body'])
  })

  it('reads the editor-shaped repeatFor when count is absent', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'repeat-task', { repeatFor: '2' }),
        node('body', 'body'),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'body', 'repeat-task-output-1'),
        edge('body', 'loop'),
        edge('loop', 'after', 'repeat-task-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async () => {
          seen.push('body')
          return null
        },
        after: async () => {
          seen.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['body', 'body', 'after'])
  })

  it('understands imported loop/end handle suffixes produced by migration', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'repeat-task', { count: 2 }),
        node('body', 'body'),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'body', 'repeat-task-loop'),
        edge('body', 'loop'),
        edge('loop', 'after', 'repeat-task-end'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        body: async () => {
          seen.push('body')
          return null
        },
        after: async () => {
          seen.push('after')
          return null
        },
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['body', 'body', 'after'])
  })
})

describe('workflow loops — loop-breakpoint', () => {
  /** Single loop + body `a` → breakpoint → end branch `after`. */
  const singleLoopGraph = (bpData: Record<string, unknown> = {}) =>
    makeWorkflow(
      [
        node('t', 'manual'),
        node('loop', 'repeat-task', { count: 5 }),
        node('a', 'a'),
        node('bp', 'loop-breakpoint', bpData),
        node('after', 'after'),
      ],
      [
        edge('t', 'loop'),
        edge('loop', 'a', 'repeat-task-output-1'),
        edge('a', 'bp'),
        edge('loop', 'after', 'repeat-task-output-2'),
      ],
    )

  const pushTo = (seen: string[], label: string) => async () => {
    seen.push(label)
    return null
  }

  it('skips the rest of the current iteration by default (Automa)', async () => {
    const seen: string[] = []
    const result = await runWorkflow(singleLoopGraph(), {
      executors: {
        ...EXECUTORS,
        a: pushTo(seen, 'a'),
        after: pushTo(seen, 'after'),
      },
    })
    expect(result.outcome).toBe('ok')
    // The breakpoint sits before the body's tail, so every repetition restarts
    // at `a`; only "Stop loop" may leave the loop.
    expect(seen).toEqual(['a', 'a', 'a', 'a', 'a', 'after'])
  })

  it('leaves the loop when Stop loop (clearLoop) is checked', async () => {
    const seen: string[] = []
    const result = await runWorkflow(singleLoopGraph({ clearLoop: true }), {
      executors: {
        ...EXECUTORS,
        a: pushTo(seen, 'a'),
        after: pushTo(seen, 'after'),
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['a', 'after'])
  })

  it('is not swallowed by its own onError retry policy', async () => {
    const seen: string[] = []
    const steps: string[] = []
    const result = await runWorkflow(
      singleLoopGraph({
        clearLoop: true,
        onError: { enable: true, toDo: 'retry', retryTimes: 3, retryInterval: 0 },
      }),
      {
        onStep: (_k, _id, text) => steps.push(text),
        executors: {
          ...EXECUTORS,
          a: pushTo(seen, 'a'),
          after: pushTo(seen, 'after'),
        },
      },
    )
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['a', 'after'])
    expect(steps.some((s) => s.includes('Retrying'))).toBe(false)
  })

  it('a bare breakpoint only affects the innermost loop; the outer loop continues', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('outer', 'repeat-task', { count: 2 }),
        node('inner', 'repeat-task', { count: 2 }),
        node('a', 'a'),
        node('bp', 'loop-breakpoint'),
        node('b', 'b'),
        node('after', 'after'),
      ],
      [
        edge('t', 'outer'),
        edge('outer', 'inner', 'repeat-task-output-1'),
        edge('inner', 'a', 'repeat-task-output-1'),
        edge('a', 'bp'),
        edge('inner', 'b', 'repeat-task-output-2'),
        edge('b', 'outer'),
        edge('outer', 'after', 'repeat-task-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        a: pushTo(seen, 'a'),
        b: pushTo(seen, 'b'),
        after: pushTo(seen, 'after'),
      },
    })
    expect(result.outcome).toBe('ok')
    // Each inner iteration restarts at `a`; only the inner end branch (`b`)
    // runs after the inner loop settles, once per outer iteration.
    expect(seen).toEqual(['a', 'a', 'b', 'a', 'a', 'b', 'after'])
  })

  it('skips the outer iteration when the breakpoint carries a matching loopId', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('outer', 'repeat-task', { count: 2 }),
        node('inner', 'repeat-task', { count: 2 }),
        node('a', 'a'),
        node('bp', 'loop-breakpoint', { loopId: 'outer' }),
        node('b', 'b'),
        node('after', 'after'),
      ],
      [
        edge('t', 'outer'),
        edge('outer', 'inner', 'repeat-task-output-1'),
        edge('inner', 'a', 'repeat-task-output-1'),
        edge('a', 'bp'),
        edge('inner', 'b', 'repeat-task-output-2'),
        edge('b', 'outer'),
        edge('outer', 'after', 'repeat-task-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        a: pushTo(seen, 'a'),
        b: pushTo(seen, 'b'),
        after: pushTo(seen, 'after'),
      },
    })
    expect(result.outcome).toBe('ok')
    // The sentinel unwinds the inner run, then skips the rest of the matching
    // outer iteration — the inner end branch never runs.
    expect(seen).toEqual(['a', 'a', 'after'])
  })

  it('matches a data.loopId on the loop node when breaking outward', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('outer', 'repeat-task', { count: 2, loopId: 'login' }),
        node('inner', 'repeat-task', { count: 2 }),
        node('a', 'a'),
        node('bp', 'loop-breakpoint', { loopId: 'login' }),
        node('b', 'b'),
        node('after', 'after'),
      ],
      [
        edge('t', 'outer'),
        edge('outer', 'inner', 'repeat-task-output-1'),
        edge('inner', 'a', 'repeat-task-output-1'),
        edge('a', 'bp'),
        edge('inner', 'b', 'repeat-task-output-2'),
        edge('b', 'outer'),
        edge('outer', 'after', 'repeat-task-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        a: pushTo(seen, 'a'),
        b: pushTo(seen, 'b'),
        after: pushTo(seen, 'after'),
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['a', 'a', 'after'])
  })

  it('Stop loop with a matching outer loopId leaves the loop at once', async () => {
    const seen: string[] = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('outer', 'repeat-task', { count: 2 }),
        node('inner', 'repeat-task', { count: 2 }),
        node('a', 'a'),
        node('bp', 'loop-breakpoint', { loopId: 'outer', clearLoop: true }),
        node('b', 'b'),
        node('after', 'after'),
      ],
      [
        edge('t', 'outer'),
        edge('outer', 'inner', 'repeat-task-output-1'),
        edge('inner', 'a', 'repeat-task-output-1'),
        edge('a', 'bp'),
        edge('inner', 'b', 'repeat-task-output-2'),
        edge('b', 'outer'),
        edge('outer', 'after', 'repeat-task-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      executors: {
        ...EXECUTORS,
        a: pushTo(seen, 'a'),
        b: pushTo(seen, 'b'),
        after: pushTo(seen, 'after'),
      },
    })
    expect(result.outcome).toBe('ok')
    expect(seen).toEqual(['a', 'after'])
  })

  it('a loopId matching nothing unwinds benignly: the chain stops, run ends ok', async () => {
    const seen: string[] = []
    const steps: Array<{ kind: string; text: string }> = []
    const wf = makeWorkflow(
      [
        node('t', 'manual'),
        node('outer', 'repeat-task', { count: 2 }),
        node('inner', 'repeat-task', { count: 2 }),
        node('a', 'a'),
        node('bp', 'loop-breakpoint', { loopId: 'nope' }),
        node('b', 'b'),
        node('after', 'after'),
      ],
      [
        edge('t', 'outer'),
        edge('outer', 'inner', 'repeat-task-output-1'),
        edge('inner', 'a', 'repeat-task-output-1'),
        edge('a', 'bp'),
        edge('inner', 'b', 'repeat-task-output-2'),
        edge('b', 'outer'),
        edge('outer', 'after', 'repeat-task-output-2'),
      ],
    )
    const result = await runWorkflow(wf, {
      onStep: (kind, _id, text) => steps.push({ kind, text }),
      executors: {
        ...EXECUTORS,
        a: pushTo(seen, 'a'),
        b: pushTo(seen, 'b'),
        after: pushTo(seen, 'after'),
      },
    })
    expect(result.outcome).toBe('ok')
    expect(result.error).toBeUndefined()
    // The body ran once inside the first iteration; the unmatched sentinel
    // then unwound past BOTH loops, so `b` (inner end) and `after` (outer
    // end) never run — the chain stops where the breakpoint fired.
    expect(seen).toEqual(['a'])
    expect(steps.some((s) => s.kind === 'info' && s.text.includes('不在循环内'))).toBe(true)
  })

  it('outside any loop it is benign: run ends ok with an info note', async () => {
    const seen: string[] = []
    const steps: Array<{ kind: string; text: string }> = []
    const wf = makeWorkflow(
      [node('t', 'manual'), node('bp', 'loop-breakpoint'), node('after', 'after')],
      [edge('t', 'bp'), edge('bp', 'after')],
    )
    const result = await runWorkflow(wf, {
      onStep: (kind, _id, text) => steps.push({ kind, text }),
      executors: {
        ...EXECUTORS,
        after: pushTo(seen, 'after'),
      },
    })
    expect(result.outcome).toBe('ok')
    expect(result.error).toBeUndefined()
    expect(seen).toEqual([])
    expect(steps.some((s) => s.kind === 'info' && s.text.includes('不在循环内'))).toBe(true)
  })
})

describe('javascript-code helper contract — local fallback', () => {
  it('has a probe for every advertised helper', () => {
    expect(Object.keys(CODE_NODE_HELPER_PROBES).sort()).toEqual(
      CODE_NODE_HELPERS.map((helper) => helper.name).sort(),
    )
  })

  for (const [name, probe] of Object.entries(CODE_NODE_HELPER_PROBES)) {
    it(`defines and runs ${name}`, async () => {
      const { ctx } = makeCtx()
      Object.assign(ctx.variables, probe.variables)
      await EXECUTORS['javascript-code']!({ code: probe.code }, ctx)
      expect(ctx.variables['lastResult']).toEqual(probe.expectedResult)
      if (probe.expectedVariables) {
        expect(ctx.variables).toMatchObject(probe.expectedVariables)
      }
    })
  }
})
