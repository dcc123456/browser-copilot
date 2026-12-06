# 条件算子显式变量操作数实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use test-driven-development and execute the tasks below in order. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Conditions 与 While loop 的左右条件操作数中支持显式变量，实现「变量 a 等于 是」及「变量 a 等于变量 b」。

**Architecture:** 扩展现有 `ConditionBuilder` 的操作数类型，并在共享 `condition-tree.ts` 中复用 `getByPath` 从当前变量袋读取原始值。现有比较器、条件树、路径路由、旧 `{{a}}` 写法和 Runner 执行链保持不变。

**Tech Stack:** TypeScript、React、Tailwind CSS、Vitest、Chrome MV3 workflow engine、Runner shared executors。

**设计依据:** `specs/2026-11-29-condition-variable-operands-design.md`。

**已知基线:** 当前 `main` 全量测试有 3 个无关 agent compaction 失败；lint 被既有 `dist-firefox/` 与 `tmp/` 产物解析错误阻断。它们不属于本功能，不修改或混入提交；若最终门禁仍红，不提交并如实报告。

---

### Task 1: 共享变量操作数求值

**Files:**

- Modify: `src/lib/workflow/condition-tree.ts`
- Test: `tests/condition-tree-paths.spec.ts`

- [ ] **Step 1: 写共享求值器失败测试**

在现有导入中加入 `type ConditionItem`，增加局部构造器：

```ts
function variable(name: string): ConditionItem {
  return { id: `variable-${name}`, category: 'value', type: 'variable', data: { name } }
}

function literal(value: unknown): ConditionItem {
  return { id: `literal-${String(value)}`, category: 'value', type: 'value', data: { value } }
}
```

新增测试，覆盖左右变量、中文、嵌套路径、原始类型及未定义变量：

```ts
it('compares variable a with the Chinese literal 是', async () => {
  const groups = [
    {
      conditions: [
        { id: 'left', category: 'value', type: 'variable', data: { name: 'a' } },
        { id: 'op', category: 'compare', type: 'eq' },
        { id: 'right', category: 'value', type: 'value', data: { value: '是' } },
      ],
    },
  ]
  expect(conditionGroupsMatch(groups, { vars: { a: '是' } })).resolves.toBe(true)
  expect(conditionGroupsMatch(groups, { vars: { a: '否' } })).resolves.toBe(false)
  expect(conditionGroupsMatch(groups, { vars: {} })).resolves.toBe(false)
})

it('compares variables on both sides without stringifying typed values', async () => {
  const groups = eqGroup([variable('a')], [variable('b')])
  await expect(conditionGroupsMatch(groups, { vars: { a: 3, b: 3 } })).resolves.toBe(true)
  await expect(conditionGroupsMatch(groups, { vars: { a: true, b: true } })).resolves.toBe(true)
  await expect(conditionGroupsMatch(groups, { vars: { a: 3, b: '3' } })).resolves.toBe(false)
})

it('resolves nested variable paths and literal-left comparisons', async () => {
  const nested = eqGroup([variable('user.name')], [literal('是')])
  await expect(conditionGroupsMatch(nested, { vars: { user: { name: '是' } } })).resolves.toBe(true)
  const literalLeft = eqGroup([literal('是')], [variable('a')])
  await expect(conditionGroupsMatch(literalLeft, { vars: { a: '是' } })).resolves.toBe(true)
})
```

- [ ] **Step 2: 运行测试并确认只因缺少 variable 分支而失败**

Run: `pnpm exec vitest run tests/condition-tree-paths.spec.ts`

Expected: 新 variable 用例 FAIL，现有用例保持 PASS；失败表现为变量行不成立，而不是测试语法错误。

- [ ] **Step 3: 实现最小共享求值分支**

在 `resolveValueItem` 的 `value` 分支前加入：

```ts
case 'variable':
  return getByPath(env.vars, String(data['name'] ?? '').trim())
```

不修改 `applyCompare`、`resolveLiteral` 或插值模块。

- [ ] **Step 4: 运行共享求值测试并确认通过**

Run: `pnpm exec vitest run tests/condition-tree-paths.spec.ts`

Expected: 文件内全部用例 PASS。

### Task 2: 编辑器左右变量操作数与建议

**Files:**

- Modify: `src/workflow-editor/blocks/batchC/ConditionBuilder.tsx`
- Test: `tests/conditions-path-form.spec.tsx`
- Test: `tests/var-slash-menu.spec.tsx`

- [ ] **Step 1: 写编辑器失败测试**

在 `conditions-path-form.spec.tsx` 中通过现有 `mount()` 打开条件表单，取得左右两个 `select[aria-label="Value type"]`，都切换为 `variable`：

```ts
const typeSelectors = document.querySelectorAll<HTMLSelectElement>(
  'select[aria-label="Value type"]',
)
await act(async () => {
  typeSelectors[0]!.value = 'variable'
  typeSelectors[0]!.dispatchEvent(new Event('change', { bubbles: true }))
})
const updatedSelectors = document.querySelectorAll<HTMLSelectElement>(
  'select[aria-label="Value type"]',
)
await act(async () => {
  updatedSelectors[1]!.value = 'variable'
  updatedSelectors[1]!.dispatchEvent(new Event('change', { bubbles: true }))
})
const names = document.querySelectorAll<HTMLInputElement>('input[placeholder="a"]')
await act(async () => {
  names[0]!.value = 'a'
  names[0]!.dispatchEvent(new Event('input', { bubbles: true }))
  names[1]!.value = 'b'
  names[1]!.dispatchEvent(new Event('input', { bubbles: true }))
})
```

用现有 `getDraft()` 断言：

```ts
const items = getDraft().paths[0].conditions[0].conditions
expect(items[0]).toMatchObject({ type: 'variable', data: { name: 'a' } })
expect(items[2]).toMatchObject({ type: 'variable', data: { name: 'b' } })
expect(document.querySelectorAll('datalist[id^="condition-variable-"]')).toHaveLength(2)
```

在 `var-slash-menu.spec.tsx` 的既有 `SlashMenuProvider` 测试环境中渲染 `ConditionBuilder`，断言变量 datalist 包含 `keyword`、`lastText`、`pageUrl`，且变量字段没有 `/` 菜单：

```ts
const options = Array.from(document.querySelectorAll('datalist option')).map((option) =>
  option.getAttribute('value'),
)
expect(options).toEqual(['keyword', 'lastText', 'pageUrl'])
```

- [ ] **Step 2: 运行编辑器测试并确认失败**

Run: `pnpm exec vitest run tests/conditions-path-form.spec.tsx tests/var-slash-menu.spec.tsx`

Expected: 新增 variable 类型、裸变量名和 datalist 断言 FAIL，既有用例不因此改变。

- [ ] **Step 3: 实现变量操作数 UI**

在 `ConditionBuilder.tsx` 中引入现有 hook：

```ts
import { useAvailableVariables } from '../shared/SlashVariableMenu'
```

在 `VALUE_TYPES` 增加：

```ts
{
  id: 'variable',
  name: 'Variable',
  category: 'value',
  data: { name: '' },
  comparable: true,
},
```

在 `INPUT_LABELS` 增加：

```ts
name: { placeholder: 'a' },
```

在 `ValueItemEditor` 内复用上游变量并生成稳定列表 id：

```ts
const availableVariables = useAvailableVariables()
const variableListId = `condition-variable-${item.id}`
```

给名称字段传入 `list`，并渲染建议：

```tsx
;<TextInput
  value={String(item.data?.[key] ?? '')}
  onChange={(value) => setData(key, value)}
  placeholder={bt(meta.placeholder)}
  list={item.type === 'variable' ? variableListId : undefined}
/>
{
  item.type === 'variable' && (
    <datalist id={variableListId}>
      {availableVariables.map((variable) => (
        <option key={variable.name} value={variable.name} />
      ))}
    </datalist>
  )
}
```

不新增可见文案、CSS 文件、内联静态样式或第二套变量建议逻辑。

- [ ] **Step 4: 运行编辑器测试并确认通过**

Run: `pnpm exec vitest run tests/conditions-path-form.spec.tsx tests/var-slash-menu.spec.tsx`

Expected: 两个测试文件全部 PASS；保存回读、旧条件迁移和 `/` 菜单既有行为不变。

### Task 3: 真实引擎与 Runner 回归

**Files:**

- Test: `tests/conditions-path-routing.spec.ts`
- Test: `tests/workflow-phase4.spec.ts`
- Test: `server/test/executors.test.ts`

- [ ] **Step 1: 添加 Conditions path 路由用例**

在 `conditions-path-routing.spec.ts` 的 `workflow()` 中为 path 构造变量操作数：

```ts
conditions: [
  {
    id: 'g-yes',
    conditions: [
      { id: 'left', category: 'value', type: 'variable', data: { name: 'a' } },
      { id: 'op', category: 'compare', type: 'eq' },
      { id: 'right', category: 'value', type: 'value', data: { value: '是' } },
    ],
  },
],
```

运行两组变量 `{ a: '是' }` 与 `{ a: '否' }`，分别断言只有 `yes` 与 `no` 被标记完成。再添加一组右侧为 `{ type: 'variable', data: { name: 'b' } }` 的用例，验证 `{ a: '是', b: '是' }` 命中。

- [ ] **Step 2: 添加 While loop 每轮重算用例**

在 `workflow-phase4.spec.ts` 复用现有 while-loop 测试结构，将条件改为：

```ts
{
  conditions: [
    {
      conditions: [
        { id: 'left', category: 'value', type: 'variable', data: { name: 'counter' } },
        { id: 'op', category: 'compare', type: 'lt' },
        { id: 'right', category: 'value', type: 'value', data: { value: '3' } },
      ],
    },
  ],
}
```

body 每轮执行 `ctx.variables['counter'] = Number(ctx.variables['counter']) + 1`，断言 `seen` 为 `[0, 1, 2]`，证明第二轮以后读取的是更新后的变量。

- [ ] **Step 3: 添加 Runner 共享执行链用例**

在 `server/test/executors.test.ts` 使用现有 `createExecutors` / `makeCtx`：

```ts
const next = await registry['conditions']!(
  {
    conditions: [
      {
        conditions: [
          { id: 'left', category: 'value', type: 'variable', data: { name: 'a' } },
          { id: 'op', category: 'compare', type: 'eq' },
          { id: 'right', category: 'value', type: 'value', data: { value: '是' } },
        ],
      },
    ],
  },
  makeCtx({ a: '是' }),
)
expect(next).toBe('node-yes')
```

按现有测试设置 `ctx.outputs['true'] = 'node-yes'` 与 `ctx.outputs['false'] = 'node-no'`，再断言 `{ a: '否' }` 走 `node-no`。不修改 `server/src/executors.ts`。

- [ ] **Step 4: 运行真实引擎与 Runner 回归**

Run: `pnpm exec vitest run tests/conditions-path-routing.spec.ts tests/workflow-phase4.spec.ts`

Run: `pnpm exec vitest run server/test/executors.test.ts --config server/vitest.config.ts`

Expected: 相关测试全部 PASS。若 server 命令与 package script 配置不一致，使用 `pnpm server:test -- executors.test.ts` 的实际 script 参数形式，不新建配置。

### Task 4: 双语文档

**Files:**

- Modify: `docs/workflow/operators-conditions.md`
- Modify: `docs/workflow/operators-conditions.zh-CN.md`

- [ ] **Step 1: 更新英文示例**

在 `{{a}} == '是'` 示例前增加：

```md
Select **Variable** for the left operand and enter `a`, choose **Equals**, then
select **Value** for the right operand and enter `是`. To compare two variables,
select **Variable** on both sides, for example `a` and `b`.
```

- [ ] **Step 2: 更新中文示例**

加入与英文一一对应的内容：

```md
左侧操作数选择 **变量 / Variable** 并填写 `a`，比较符选择 **等于 / Equals**，
右侧选择 **值 / Value** 并填写 `是`。比较两个变量时，左右两侧都选择
**变量 / Variable**，例如 `a` 与 `b`。
```

两份文档同时说明变量名保存为裸路径，旧 `{{a}}` 写法继续有效。

### Task 5: 验收、记忆与一次功能提交

**Files:**

- Modify: `memory/2026-11-29.md`
- Modify: `memory/index.md`
- Include: 上述源码、测试、文档以及本功能的 design/plan 文档

- [ ] **Step 1: 运行目标测试与静态检查**

Run: `pnpm exec vitest run tests/condition-tree-paths.spec.ts tests/conditions-path-form.spec.tsx tests/var-slash-menu.spec.tsx tests/conditions-path-routing.spec.ts tests/workflow-phase4.spec.ts`

Run: `pnpm typecheck && pnpm build`

Run: `pnpm server:typecheck && pnpm server:test`

Expected: 本功能相关测试、typecheck、build 与 Runner 检查 PASS。

- [ ] **Step 2: 运行全量门禁并区分基线问题**

Run: `pnpm test`

Run: `pnpm lint`

Run: `pnpm format:check`

Expected: 全绿后才允许提交。若仍只出现已记录的 agent compaction 失败或 `dist-firefox/tmp` lint 基线问题，明确标注 BLOCKED，不提交，也不通过修改无关代码制造“绿灯”。

- [ ] **Step 3: 从真实用户入口验收**

构建并加载 unpacked 扩展，打开工作流编辑器：

1. 添加 Set Variable，设置 `a = 是`。
2. 添加 Conditions，左侧选择 Variable 并输入 `a`，操作符选择 Equals，右侧选择 Value 并输入 `是`。
3. 连接成立与不成立路径并运行，预期 `a = 是` 时只走成立路径，改成 `否` 后只走不成立路径。
4. 将右侧改为 Variable `b`，分别设置 `b = 是` / `否`，预期分别走成立 / 不成立路径。
5. 保存并重新打开，预期两个变量名和比较符完整回显。

若无法加载扩展或操作浏览器，记录 BLOCKED 与具体原因，不以单元测试代替真实入口证据。

- [ ] **Step 4: 追加 memory 并提交推送**

仅当上述强制门禁全绿后，按提交时间日期在 `memory/2026-11-29.md` 末尾新增五项条目，更新 `memory/index.md` 今日行，不改历史条目。提交 subject 使用：

```bash
git add specs/2026-11-29-condition-variable-operands-design.md specs/2026-11-29-condition-variable-operands-plan.md src/lib/workflow/condition-tree.ts src/workflow-editor/blocks/batchC/ConditionBuilder.tsx tests/condition-tree-paths.spec.ts tests/conditions-path-form.spec.tsx tests/var-slash-menu.spec.tsx tests/conditions-path-routing.spec.ts tests/workflow-phase4.spec.ts server/test/executors.test.ts docs/workflow/operators-conditions.md docs/workflow/operators-conditions.zh-CN.md memory/2026-11-29.md memory/index.md
git commit -m "feat(workflow): add variable operands to condition builders"
git push origin main
```

不添加 `.prettierignore.local`、临时脚本、截图或 `tmp/` 产物。最终回复必须给出 commit hash（若门禁允许提交）、用户可见变化和人工测试步骤；浏览器证据缺失时明确写 BLOCKED。
