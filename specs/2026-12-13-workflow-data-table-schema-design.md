# 工作流数据表：可自建列清单（对齐 Automa）

## 问题

数据表面板只读、列名只能由写入算子的配置在扫描时推导；算子表单里"插入到哪一列"是纯
文本框（多处注释写明 "live columns aren't available in the editor"）。用户无法先建列、
再在下拉里选列插入。

## 选型与证据（§7.1）

一手来源：AutomaApp/automa `main` 分支源码（2026-12-13 实取）。

- `src/workflowEngine/WorkflowEngine.js` `init()`：
  `const workflowTable = this.workflow.table || this.workflow.dataColumns || []`，随后
  `columns.forEach(({ name, type, id }) => …)` 把每个 schema 列注册进
  `this.columns[columnId] = { index: 0, name, type }`，并建 `columnsId`（name→id 别名）。
  面板可增删的 `workflow.dataColumns` 就是运行时列清单的权威来源。
- `src/workflowEngine/WorkflowWorker.js`：默认列 `column: { index: 0, type: 'any',
name: settings?.defaultColumnName || 'column' }`——本仓库 `WorkflowSettings.defaultColumnName`
  字段已存在，口径一致。

候选方案与否决理由：

1. **Workflow 顶层 `dataColumns: string[]`（选定）**——与 Automa 同名同位；`asWorkflow`
   持久化白名单加一行守卫即可；旧记录无字段 = 空清单，天然向后兼容。
2. 画布上加"数据表结构节点"——需要新算子、执行器与图语义，Automa 没有这种节点；否决。
3. 仅从块配置扫描（现状）——无法表达"没有写入方也要先建"的列；否决。
4. 列对象带 id/name/type 别名映射（Automa 完整形态）——本仓库数据表键就是列名本身，
   引入 id 别名需要改全部写入执行器；收益不成比例，否决。`name === id` 是它的退化情形。

## 设计

- 类型：`Workflow.dataColumns?: string[]`（列名，按录入顺序）。
- 持久化：`asWorkflow` 白名单加 per-key 守卫（`Array.isArray` + 过滤空串 + 去重）；
  `carryStoredWorkflowFields` 的 spread 语义不变（编辑器保存必须携带该字段，否则丢列）。
- 编辑器：
  - `App.tsx` 持有 `dataColumns` 状态：加载时读入、`buildWorkflow` 写回、计入脏标记签名。
  - `DataTablePanel` 增加列管理区：输入 + Add、逐列删除；展示清单 = 手动列 ∪ 扫描列
    （`mergeColumnNames`）；手动列删除时若仍被块引用，给出引用计数提示但不阻止
    （扫描列会重新出现，这是事实而非缺陷）。
  - 新建 `blocks/shared/ColumnsContext`：Provider 挂在 `SlashMenuProvider` 同层，渲染一个
    隐藏 `<datalist>`；`useColumnList()` 返回其 id。各列名输入（`TableFields` /
    `SaveToTable` / `ExtraRowFields` / insert-data / delete-data）接上 `list`，成为
    可下拉可自填的 combobox。无 Provider 处渲染退化为原纯文本框。
- 运行时（双宿主镜像，§5.6）：共享纯函数 `seedDataColumnsIntoBag(bag, columns)` 放
  `src/lib/workflow/data-table.ts`：无 `dataTable` 时建一个全空行，已有行缺的列键补 `''`。
  接线点：扩展 `run-workflow.ts` 变量袋初始化处、Runner `run-service.ts` 同一位置。
  效果：手动建的列在循环数据/导出数据里立即可见，导出 CSV 不再缺列。
- i18n：面板 chrome 文案进 `EDITOR_STRINGS` en/zh 两段；表单标签沿用既有英→中字典惯例。

## 验收

- `tests/data-table-columns.spec.ts`：合并去重、种子行为（空袋 / 已有行 / 非数组袋不覆盖）。
- `pnpm typecheck && pnpm test && pnpm lint && pnpm format:check && pnpm build`。
- 真机：面板加列 → 保存 → get-text 表单"Select column"下拉出现该列 → 运行后导出 CSV 含该列。
