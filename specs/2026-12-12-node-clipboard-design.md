# 工作流算子剪贴板：跨编辑面板复制/粘贴节点

日期：2026-12-12
状态：实施中

## 背景

用户诉求：「工作流编辑面板里手动复制的工作流节点，能在另一个工作流编辑面板中粘贴」。

## 现状与证据

- 编辑面板是**独立的 chrome-extension 窗口**（`popup` 类型页面，见
  `src/workflow-editor/host-window.ts` 顶部说明与 `vite.config.ts` 的
  `workflow-editor` 入口）。每个面板各自持有一份 React 状态，窗口之间不共享内存。
- 节点悬停工具栏目前只有 **duplicate**（`App.tsx:810 duplicateNode`）：它在
  **同一张画布内**复制一个节点并偏移 40px，没有任何跨窗口的出口。
- 全仓搜索 `nodeClipboard|copyNodes|pasteNodes|internalClipboard` → 0 处命中：
  算子级复制/粘贴确实不存在，只有「复制工作流 JSON」和「剪贴板算子」。
- 结论：要做「在另一个面板粘贴」，必须有一个**跨窗口共享的载体**，纯内存实现做不到。

## 选型与证据

| 候选                                                   | 结论         | 理由                                                                                                                                                                                                                                               |
| ------------------------------------------------------ | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. `chrome.storage.local` 里的一个命名空间键           | **采用**     | 扩展页面（编辑器）天然可读写，权限 `storage` 已在 manifest（`dist/manifest.json` permissions 含 `storage`/`unlimitedStorage`）；不覆盖用户系统剪贴板里的文本；粘贴时才读，因此另一个窗口**之后**打开的面板也能粘；写入持久化，重启浏览器后仍可粘。 |
| B. 系统剪贴板（`navigator.clipboard.writeText(JSON)`） | 否决         | 会把一大段 JSON 盖进用户系统剪贴板，用户只是想复制一个算子；且 `clipboardWrite` 权限当前不在 manifest，需改权限。                                                                                                                                  |
| C. background 内存态 + 广播                            | 否决         | MV3 service worker 会被回收，跨窗口消息要新增命令类型与订阅链路，成本高于 A，收益（少一次存储读写）不值。                                                                                                                                          |
| D. `chrome.storage.session` + `onChanged` 实时推送     | 否决（本期） | 实时推送解决的是「A 窗口复制时 B 窗口立刻看到」，但用户的动作顺序天然是「先复制、后去 B 粘贴」，粘贴时读一次就够；且 session 存储浏览器重启即失。                                                                                                  |

跨端逻辑归属：算子剪贴板只服务编辑面板，不进 `src/lib/**`（那里是 chrome-free 红线区，
且 Runner 用不到）。存储读写放在 `src/workflow-editor/flow/node-clipboard.ts`。

## 设计

### 载体（payload）

payload 只存**工作流文件形态**的字段（`storedNodeOf` 的输出 + `workflowEdgeOf` 的输出），
不存 React Flow 的运行时字段（`measured`、`dragging`、`selected`）：

```ts
interface NodeClipboardPayload {
  version: 1
  at: number
  nodes: WorkflowNode[]
  edges: WorkflowEdge[] // 仅保留两端都在本次复制范围内的连线
}
const NODE_CLIPBOARD_KEY = 'workflow-editor:node-clipboard'
```

键名沿用 `src/lib/storage.ts` 的前缀式命名习惯（`conv:`、`task-progress:`、`turn:`）。

### 复制（copyNode）

1. 取参与复制的节点：悬停工具栏按钮传该节点 id；键盘 Ctrl/Cmd+C 无 id 时取当前**多选**集合。
2. 裁剪连线：只保留两端都在集合内的边（用 `workflowEdgeOf`），所以「选中一条链复制」粘出来仍是链。
3. 分组块的子算子在 `data.blocks` 里（不是画布节点），随节点数据整体深拷贝走。
4. 写入 `chrome.storage.local`，toast 告知复制了几个算子。

### 粘贴（pasteClipboard）

1. 从存储读 payload；缺失/损坏 → 提示剪贴板为空，不改动画布。
2. `pasteNodeClipboard(payload, newId)` 纯函数负责重新分配 id：节点用 `newId()`，
   连线的 `source/target` 映射到新 id（id 与 `custom` 渲染类型由 `newEdge` 统一签发）；
   连线的样式（label/animated/color）随 `PastedEdge.style` 带回 `edge.data`，与加载路径一致。
   块 id 是节点 handle 名的来源，payload 里若缺失则回退到存储的 label——留空会让粘出来的节点
   悄悄失去连线（`healEdgeHandles` 同源问题）。
3. 落点：**保持复制时的相对布局**，平移使整簇落在当前视口中央（见验收「同工作流内的体验」）。
   粘出来的节点处于选中态，可直接整簇拖动微调。
4. `pushHistory()` 先入栈，因此 Ctrl+Z 能撤销这次粘贴。

### 交互入口

- 悬停工具栏新增「复制算子」按钮（`ClipboardCopy` 图标），普通节点、分组节点、备注节点都有
  （`NoteNode` 的自带工具栏补同一颗）。
- 键盘：Ctrl/Cmd+C 复制当前选中（若页面存在原生文本选区或焦点在输入框，则**不拦截**，
  把按键交还给浏览器复制文本）；Ctrl/Cmd+V 粘贴。
- 顶部工具栏在**有选中**时补一颗「复制选中算子」按钮（`selectedCount >= 1`），和
  「打组」按钮同处：多选复制不能只靠用户知道快捷键。多选键位本身是空格，见
  `specs/2026-10-16-canvas-box-select-design.md` §5 的修订（空格描边 + 空格逐个加选，
  Shift 退役）。
- 复制按钮对未知算子（`UnknownBlockNode`）也可见：它的卡片本来就支持删除/复制，
  粘出来仍是 `UnknownBlockNode`，不会把 id 改写成 `unknown`。

### 边界

- 不复制 `parentId`/React Flow extent：本编辑器不用父子节点，分组的子算子在块数据里。
- 不做「粘贴到分组内部」：粘贴始终落到画布，用户可再手动成组。
- 不做撤销跨窗口：history 仍是每个面板各自一份。
- 不覆盖系统剪贴板。

## 验收标准（AC）

1. 面板 A 点某节点「复制算子」→ 面板 B Ctrl+V：B 出现同类型、同参数、同连线的节点簇，
   id 与 A 不同（不冲突）。
2. 多选两个相连节点复制 → 另一面板粘贴：连线保留且重新指向新 id。
3. 分组的子算子随分组一起粘出（数量与内容一致）。
4. 空剪贴板 / 存储损坏时粘贴：只提示，不改动画布、不抛错。
5. 粘贴后 Ctrl+Z 能整簇撤销；`pnpm typecheck && pnpm test && pnpm build` 绿。
6. 文案双语齐全（en + zh）。

## 遗留 / 未做

- 跨窗口「复制时即时通知」的 `storage.onChanged` 推送（本期不需要，见候选 D）。
- 粘贴位置可选（源坐标 vs 视口中央）设置项。

## 修订（2026-12-14）：算子上只留一个复制按钮

裁定来源：用户反馈「我希望算子上只有一个复制按钮 点击后默认在当前编辑面板粘贴一个
但是也可以使用 ctrl+v 去其他工作流编辑面板粘贴 多个算子的复制粘贴功能保持不变」，
并确认目标形态「一个按钮，既在当前面板粘贴一个，也可以在其他面板 ctrl+v」。

原先算子悬浮条上有两个都叫「复制」的按钮：`nodeDuplicate`（复制算子，只在本面板偏移 40px
生成副本）与 `nodeCopy`（复制算子到其他编辑面板，只写共享剪贴板）。中文标题几乎一样，
点哪个全凭猜——这就是"两个复制按钮"的问题本身。

- 合并成一个按钮（仍用 `nodeCopy` 与 `ClipboardCopy` 图标）：`copyNode(id, true)` 先写
  共享剪贴板，再在本面板按源坐标 +40/+40 落一份副本（`flowNodeCopy`：新 id、深拷贝参数、
  不改动当前选中），一条 toast 说明两件事（`nodeCopiedHere`）。
- 删除 `duplicateNode` / `onDuplicate` / `nodeDuplicate` / `nodeDuplicated`：合并后没有任何
  调用方（§5.4 删除被替换的实现），未知算子卡片的精简工具栏从"删除+复制副本"变成"删除+复制"。
- **多选链路不动**：Ctrl/Cmd+C、顶部工具栏「复制选中算子到其他编辑面板」仍是纯复制
  （`pasteHere` 默认 false），粘贴由 Ctrl/Cmd+V 完成——用户明确要求保持原样。
- 便签（NoteNode）与未知算子卡片的复制按钮走同一个 handler，因此同样获得"就地粘贴一份"。

### 验收（更新）

1. 算子上只有一个复制按钮（jsdom 断言同一标题只出现一次）。
2. 点它 → 本面板立刻在右下偏移处多出一个同参数算子，toast 说明"当前面板已粘贴一份，
   其他编辑面板也可 Ctrl+V"；另一窗口 Ctrl+V 仍能粘出。
3. 多选 → Ctrl+C / 顶部按钮 → 本面板**不**多出副本，另一窗口 Ctrl+V 带内部连线。
