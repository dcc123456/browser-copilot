# 条件算子：显式变量操作数设计

## 1. 背景与目标

条件算子目前可以把普通值写成 `{{a}}`，再与常量 `是` 比较，但编辑器没有独立的“变量”操作数。用户必须理解模板语法，而且左右操作数的解析路径并不对称。

本次目标是在现有 **Conditions** 条件树和 **While loop** 条件中增加显式变量操作数：

- 变量 `a` 等于常量 `是` 时，条件成立。
- 左、右操作数都可以独立选择变量或普通值，因此也支持变量 `a` 等于变量 `b`。
- 保留现有 `{{a}}`、旧条件结构、组合条件及分支路由行为。

## 2. 方案选择与否决理由

### 采用：扩展现有条件树与共享求值器

在 `ConditionBuilder` 的通用操作数类型中加入 `variable`，在共享 `condition-tree.ts` 中从当前 `env.vars` 读取变量。两侧继续使用现有比较符和 AND/OR 条件树，不新增执行引擎或表达式语法。

### 否决：仅在 UI 中把变量转换成 `{{a}}`

该方案运行时代码最少，但保存结果仍是普通值，不是显式变量类型。变量对变量会依赖预插值和字面量的不同处理路径，也不能清晰保证数字、布尔值等原始类型。

### 否决：复用 goal 条件的 `variableEquals`

`variableEquals` 只属于节点目标/成功条件，只覆盖“变量等于预期值”。把它接入分支条件会形成第二套条件模型，无法自然覆盖现有比较符和变量对变量。

## 3. 数据契约

新增的操作数沿用 `ConditionItem`，不修改 workflow 顶层 schema：

```ts
{
  id: '<existing-row-item-id>',
  category: 'value',
  type: 'variable',
  data: { name: 'a' }
}
```

- `name` 保存裸变量名或路径，不保存 `{{...}}` 包装。
- 支持 `a`、`user.name`、`rows[0].value` 等现有变量路径形式。
- 普通文本仍使用 `type: 'value'`；裸文本不会被猜测为变量。
- 旧普通值 `{{a}}` 的解析保持不变，不要求迁移已有工作流。

## 4. 编辑器交互

修改 `src/workflow-editor/blocks/batchC/ConditionBuilder.tsx`：

- `VALUE_TYPES` 新增 `Variable`，初始数据为 `{ name: '' }`，并标记为可比较操作数。
- 左右两个 `ValueItemEditor` 共用该类型，因此两侧都支持变量，不增加单独的“变量条件行”。
- 变量名输入框使用现有 `TextInput`，占位提示为变量名示例。
- 复用 `SlashVariableMenu.tsx` 已导出的 `useAvailableVariables`，以原生 `datalist` 提供当前上游变量建议；用户既可从建议中选择，也可直接输入路径。
- `TextInput` 在传入 `list` 时已会停用 `/` 模板菜单，避免向裸变量名字段插入 `{{a}}`。

`Variable` 和 `Variable name` 已有中英文文案，不新增重复 i18n key。若实现中新增用户可见提示，必须同时补充英文与简体中文。

## 5. 运行期求值

修改 `src/lib/workflow/condition-tree.ts` 的 `resolveValueItem`：

- 对 `type === 'variable'`，读取 `data.name`，复用同文件现有 `getByPath` 从 `env.vars` 取值。
- 返回值不经过字符串插值，保留数字、布尔值、对象等原始类型。
- 右操作数继续经过 `resolveLiteral`；其非 `value` 类型本就会转入 `resolveValueItem`，因此变量右值与左值共用同一解析分支。
- 比较仍由现有 `applyCompare` 完成，所有现有比较符可直接用于变量操作数，不新增比较规则。
- 变量名为空、路径不存在时得到 `undefined`，继续沿用现有比较器的空值语义，不新增运行错误或另一套缺失值规则。
- While loop 每轮使用当时的 `env.vars` 重新求值，不缓存首轮变量值。

共享求值逻辑继续放在 chrome-free 的 `src/lib/**`，扩展与 Runner 不各自复制比较器。

## 6. 保持不变的行为

- 条件组内 AND、组间 OR，以及 Conditions 多路径“第一条命中即停”。
- 空路径跳过、无匹配走 `output-none`、已命中但未连线的路径不 fall through。
- 普通值中的 `{{a}}`、旧扁平 `{ name, compare, value }` 条件和旧比较符别名。
- goal/前置/后置条件的 `variableEquals` 与独立 JavaScript `condition` 块不在本次范围内。
- 不新增比较符，不改变现有相等、包含、数值、正则和真假值判断规则。
- 不顺带修复 Runner 既有多路径路由差异；本次只保证共享变量求值能力双侧一致。

## 7. 测试与验收

按测试先行补充以下回归：

1. 共享求值器：变量对常量、常量对变量、变量对变量、中文值 `是`、不成立分支、嵌套路径、数字/布尔值和未定义变量。
2. 编辑器：左右操作数均可切换到 Variable；变量名正确序列化；保存并重新打开后不丢失；变量建议来自现有 upstream 变量集合。
3. 真实引擎：变量条件命中对应 Conditions path，不匹配时走 fallback；While loop 在变量改变后重新判断。
4. Runner：通过现有共享条件执行链增加变量操作数用例，不新增 Runner 专用求值器。
5. 文档：同步更新 `docs/workflow/operators-conditions.md` 与 `operators-conditions.zh-CN.md`，给出变量对常量和变量对变量示例。
6. 门禁：`pnpm typecheck`、`pnpm test`、`pnpm lint`、`pnpm format:check`、`pnpm build`、`pnpm server:typecheck`、`pnpm server:test`。
7. 用户入口：加载实际扩展，在条件算子编辑弹窗中配置「变量 a 等于 是」并运行，观察命中路径；再配置变量对变量并观察结果。拿不到真实浏览器证据时必须标记 BLOCKED，不以单元测试代替。
