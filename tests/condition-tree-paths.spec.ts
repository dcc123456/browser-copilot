import { describe, expect, it } from 'vitest'
import {
  conditionGroupsMatch,
  matchConditionPath,
  type ConditionAndRow,
  type ConditionGroup,
  type ConditionItem,
  type ConditionPath,
} from '../src/lib/workflow/condition-tree'

/** A single OR group holding one AND row that compares two literal values. */
function eqGroup(left: string, right: string): ConditionGroup {
  const row: ConditionAndRow = {
    id: `row-${left}-${right}`,
    items: [
      { id: 'l', category: 'value', type: 'value', data: { value: left } },
      { id: 'c', category: 'compare', type: 'eq' },
      { id: 'r', category: 'value', type: 'value', data: { value: right } },
    ],
  }
  return { id: `grp-${left}-${right}`, conditions: [row] }
}

function path(id: string, conditions: ConditionGroup[]): ConditionPath {
  return { id, name: `path ${id}`, conditions }
}

function variable(name: string): ConditionItem {
  return { id: `variable-${name}`, category: 'value', type: 'variable', data: { name } }
}

function literal(value: unknown): ConditionItem {
  return { id: 'literal', category: 'value', type: 'value', data: { value } }
}

function operandGroup(left: ConditionItem, right: ConditionItem): ConditionGroup {
  return {
    conditions: [
      {
        items: [left, { id: 'compare', category: 'compare', type: 'eq' }, right],
      },
    ],
  }
}

const env = { vars: {} }

describe('matchConditionPath · ordered branch resolution', () => {
  it('returns the first path whose condition tree holds', async () => {
    const paths = [path('p1', [eqGroup('a', 'a')]), path('p2', [eqGroup('b', 'b')])]
    await expect(matchConditionPath(paths, env)).resolves.toMatchObject({ id: 'p1' })
  })

  it('skips paths that do not hold and takes the next match', async () => {
    const paths = [path('p1', [eqGroup('a', 'zzz')]), path('p2', [eqGroup('b', 'b')])]
    await expect(matchConditionPath(paths, env)).resolves.toMatchObject({ id: 'p2' })
  })

  it('never lets an unconfigured (empty) path swallow the run', async () => {
    const paths = [path('empty', []), path('p2', [eqGroup('b', 'b')])]
    await expect(matchConditionPath(paths, env)).resolves.toMatchObject({ id: 'p2' })
  })

  it('returns null when no path holds (caller takes the fallback)', async () => {
    const paths = [path('p1', [eqGroup('a', 'zzz')]), path('p2', [])]
    await expect(matchConditionPath(paths, env)).resolves.toBeNull()
  })

  it('ignores entries without a usable stable id', async () => {
    const paths = [
      { name: 'no id', conditions: [eqGroup('a', 'a')] },
      path('good', [eqGroup('b', 'b')]),
    ]
    await expect(matchConditionPath(paths, env)).resolves.toMatchObject({ id: 'good' })
  })

  it('returns null for a non-array input', async () => {
    await expect(matchConditionPath(undefined, env)).resolves.toBeNull()
  })
})

describe('variable operands', () => {
  it('compares variable a with the Chinese literal 是', async () => {
    const groups = [operandGroup(variable('a'), literal('是'))]
    await expect(conditionGroupsMatch(groups, { vars: { a: '是' } })).resolves.toBe(true)
    await expect(conditionGroupsMatch(groups, { vars: { a: '否' } })).resolves.toBe(false)
    await expect(conditionGroupsMatch(groups, { vars: {} })).resolves.toBe(false)
  })

  it('compares variables on both sides with existing typed comparison rules', async () => {
    const groups = [operandGroup(variable('a'), variable('b'))]
    await expect(conditionGroupsMatch(groups, { vars: { a: 3, b: '3' } })).resolves.toBe(true)
    await expect(conditionGroupsMatch(groups, { vars: { a: true, b: true } })).resolves.toBe(true)
    await expect(conditionGroupsMatch(groups, { vars: { a: true, b: false } })).resolves.toBe(false)
  })

  it('resolves nested variable paths and literal-left comparisons', async () => {
    const nested = [operandGroup(variable('user.name'), literal('是'))]
    await expect(conditionGroupsMatch(nested, { vars: { user: { name: '是' } } })).resolves.toBe(
      true,
    )
    const literalLeft = [operandGroup(literal('是'), variable('a'))]
    await expect(conditionGroupsMatch(literalLeft, { vars: { a: '是' } })).resolves.toBe(true)
  })

  it('keeps template variables in ordinary values working', async () => {
    const groups = [operandGroup(literal('{{a}}'), literal('是'))]
    await expect(conditionGroupsMatch(groups, { vars: { a: '是' } })).resolves.toBe(true)
  })
})
