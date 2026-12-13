# 画布框选（Space）失效与退不出去

裁定来源：用户反馈「现在点击空格键 然后框选 框选了之后无法拖动 且无法退出框选模式」。

## 1. 实测证据（真实 Chromium + 真实编辑器，非文档转述）

复现载体：`tmp/wf-select-probe/`（vite 挂载真实的 `src/workflow-editor/App.tsx`，
`chrome-stub.js` 提供 `probe-wf` 四个节点；扩展页面本身不可被 Playwright 驱动，
这是 §收尾自检⑤ 允许的替代证据，结论一律标为 harness 观察）。

| 观察                                                                   | 手段          | 结果                                                                                                                                              |
| ---------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 可信 Shift 起手框选                                                    | probe18       | pane 进 `selection`，矩形增长，松手后拖一个节点 → 整组同步移动，模式自动退出                                                                      |
| 可信 Space                                                             | probe14/15/17 | pane 恒为 `draggable`；`defaultPrevented=false`（React Flow 匹配成功时必然 `preventDefault`）→ **选择态从未激活**                                 |
| 同一页合成 Space                                                       | probe19       | pane **能**进 `selection`（`prevented=true`）                                                                                                     |
| 裸 ReactFlow（去掉本项目代码，props 完全一致）                         | probe16       | 可信 Space **能**进 `selection`                                                                                                                   |
| `Event.prototype.composedPath` 见证器（不碰 addEventListener，无污染） | probe21       | 可信 Space 只有挂在 **document** 上的 React Flow handler 调用了 `isInputDOMNode`；挂在 **window** 上的 selection handler 一次都没进来看过这个事件 |
| 监听器普查（CDP `DOMDebugger.getEventListeners`）                      | probe20       | window 上 keydown/keyup 数量稳定（Space 前后 delta=0），React Flow 的 handler 确实注册着                                                          |
| 我们自己的 Space 追踪器                                                | probe15/17    | 可信 Space 会让 `data-pan-mode` 翻转 → window 级可信 keydown 是可达的                                                                             |

已排除的假设：

- **props identity churn**（`selectionKeyCode={['Space','Shift']}` 每次 render 新建数组，
  导致 `useKeyPress` 的 effect 反复注销/重注册监听）。把三个 key props 提升成模块常量后
  重测（probe22），可信 Space 依旧不激活选择态 → 假设不成立，改动已回退。
- **`isInputDOMNode` 吞键**：`composedPath()[0]` 为 `BODY`，`nodeType=1`、无 `contenteditable`、
  全页 `.nokey` 计数 0（probe19/21）→ 判定应为 false。且 Shift 与 Space 走同一个 target。
- **监听器丢失/异常中断**：probe20 的普查里监听器数量不随按键变化，页面无 `pageerror`。

结论：在**本项目运行环境**里，React Flow 内部的 key 匹配对「可信 Space」不可依赖——
它匹配 Shift、匹配合成 Space、在裸依赖树里也匹配可信 Space，唯独在这个页面里收不到
可信 Space。继续追第三方 hook 的内部时序没有产出（已投入 8 个探针），且任何依赖它
的方案都无法证明能修好。

## 2. 设计：把 Space 的选择态握在自己手里

不再请求 React Flow 去匹配 Space，而是用我们已验证可靠的可信 Space 状态（同一个
window keydown/keyup 通道，今天驱动 `data-pan-mode` 的就是它）去驱动 React Flow 的
**选择拖拽开关**：

```tsx
selectionKeyCode={['Shift']}                 // Automa 自己的 Shift 框选，实测可靠
selectionOnDrag={spaceSelect}                // 我们自己的可信 Space 状态
panOnDrag={spaceSelect ? [1, 2] : true}      // xyflow: _selectionOnDrag = selectionOnDrag && panOnDrag !== true
nodesDraggable={spaceSelect ? false : true}  // Space 期间从节点起手拖拽不得静默挪动节点
panActivationKeyCode={null}                  // Space 永远不代表平移
```

Space 状态机（`src/workflow-editor/use-space-select.ts`）修掉「退不出去」：

- `keydown`：`code==='Space'`、非 `repeat`、目标不是可编辑元素 → 置位。
- `keyup`：**无条件清零**（原实现要求目标非可编辑，于是「在 body 按下 Space → 焦点落入
  输入框 → 松手」这条路径永远不清零，选择态光标被永久锁住，正是用户说的退不出模式）。
- `window blur` / `contextmenu` 清零，与 React Flow 自身的 `resetHandler` 同构。

顺带删除 `data-pan-mode` 属性与 `editor.css` 里的 `cursor: grab/grabbing` 规则：现在
`selection` / `draggable` / `dragging` 三个类由真实选择态驱动，React Flow 自带对应光标，
不需要第二套来源（§5.4 删除被替换的实现、§5.6 不并列两套）。

## 3. 已知取舍（写清楚，不当作已完成）

React Flow 的 `Pane.onPointerDownCapture` 判定是
`isSelectionActive = (selectionOnDrag && eventTargetIsContainer) || selectionKeyPressed`，
所以在 `selectionOnDrag` 路线下，**Space + 拖拽只能从空白画布起手**；从节点上起手不画框
（Space 期间 `nodesDraggable=false`，所以也不会误挪节点）。这与 Automa 的框选习惯一致
（框选本来就是从空白处描边），但和 §1 之前注释里承诺的「从任意处起手」不同。

## 4. 验收

- `tests/space-select.spec.ts`（jsdom）锁住状态机：body 上按下 Space 置位；焦点在
  INPUT/TEXTAREA/contenteditable 时不置位；**keyup 落在输入框内也要清零**；window blur
  清零。这是「退不出去」的直接回归测试。
- `tests/acceptance-canvas-selection.spec.tsx`：编辑器的 props 组合（Shift 仍登记为选择键、
  Space 期间 `panOnDrag` 不含左键、`nodesDraggable` 关闭）。
- 真实浏览器（tmp harness）：probe 走完整用户故事——Space 起手描边 → 选中 n2/n3/n4 →
  松手 → 拖一个节点整组移动 → 光标/模式退出。命令与输出留在 `tmp/wf-select-probe/`。

## 5. 修订（2026-12-12）：空格承担完整多选，Shift 退役

裁定来源：用户反馈「现在按住空格多选复制 无法粘贴到其他工作流中 我希望是空格多选 不是shift」，
并要求把该键位作为默认习惯（记忆条目：交互默认多选范式为空格）。

### 实测证据（真实 Chromium + 已构建的 dist/，`tmp/click-select-probe.mjs`）

改动前，逐个点击节点后的选中集合（`*` 表示该次点击之后的 `.react-flow__node.selected`）：

| 按住键 | 点 n1 → 点 n2 → 点 n3 的选中变化  | 结论                       |
| ------ | --------------------------------- | -------------------------- |
| 无     | `[n1]` → `[n2]` → `[n3]`          | 普通点选＝替换（预期）     |
| Shift  | `[n1]` → `[n2]` → `[n3]`          | **Shift 从来不能加选**     |
| Meta   | `[n1]` → `[n1,n2]` → `[n1,n2,n3]` | React Flow 原生加选键有效  |
| Space  | `[n1]` → `[n2]` → `[n3]`          | **空格只有框选，没有加选** |

也就是说：§2 只解决了「空格描边」，**没解决「空格逐个加选」**——按住空格连点时，
每次点击都在替换上一次，用户以为自己在多选，实际只剩一个算子。这与 §1 的结论一致：
React Flow 的 `useKeyPress(multiSelectionKeyCode)` 同样看不见可信 Space，
`store.multiSelectionActive` 因此不会为真（`addSelectedNodes` 走替换分支）。

同时确认：`selectionKeyCode="Shift"` 是仓库单方面登记的键位，用户从未要求过它。

### 改动

- `selectionKeyCode={null}`：Shift 不再框选（框选只有 Space 一条路）。
  仍走 §2 的机制——`_selectionOnDrag = selectionOnDrag && panOnDrag !== true`，
  与 `selectionKeyPressed` 是**或**关系，所以关掉选择键不影响空格描边。
- 新增 `useSpaceMultiSelect(spaceHeld)`（`src/workflow-editor/use-space-select.ts`）：
  把同一个可信 Space 状态镜像进 `store.multiSelectionActive`，让加选/减选语义
  （`addSelectedNodes` / `handleNodeClick` 的 `node.selected && multiSelectionActive` 分支）
  原样为空格工作，而不是再造一套选择逻辑（§5.6）。
  - 只回收**自己置上**的位（`forced` ref），Meta/Control 自己按出来的位不碰；
  - Space 期间每次变化都重新断言，因为中途按下 Ctrl/Cmd（空格 + Ctrl+C）会在 keyup 时把
    该位清掉，否则下一次空格加选会悄悄退回替换。

### 验收（更新）

- `tests/space-select.spec.ts`：新增 `useSpaceMultiSelect` 三条——按下置位/松手清零、
  被 React Flow 清掉后重新断言、非空格置的位不回收。
- 真实浏览器（`tmp/space-multiselect-probe.mjs`）：Shift 描边不再选中；Space 描边照旧；
  Space 连点 n1/n2/n3 递增选中；松手后普通点选恢复替换；空格多选 → Ctrl+C → 另一窗口 Ctrl+V
  仍带连线；顶部工具栏在有选中时给出「复制选中算子」按钮。

## 6. 修订（2026-12-13）：框选可从节点上起手，Ctrl+C 不再被焦点吃掉

裁定来源：用户复测后说「之前没有框选，只有多选和复制两个按钮」「点复制按钮，粘贴就能生效。
但是 ctrl+c 就没有反应」「我希望是空格框选 然后 ctrl+c 复制 ctrl+v 粘贴」。
按钮可用而键盘不可用，说明复制逻辑没问题，断点在**按键的守卫**与**描边的起手点**。

### 6.1 框选只能从 pane 起手（实测）

`Pane.onPointerDownCapture` 的条件是 `selectionOnDrag && eventTargetIsContainer`，
而 `eventTargetIsContainer` 要求 `event.target` 就是 `.react-flow__pane`。xyflow 基础样式把
节点/连线/选择框层重新开成 `pointer-events: all`，所以按住空格从**节点或连线上方**起手时
target 是节点，描边根本不启动（选中 `[]`、剪贴板 `null`、无任何提示）。
`tmp/box-copy-vr.mjs` 对 `dist/` 的五个变体：空白起手 ✅、节点上起手 ❌、点过节点后 ✅、
面板搜索框聚焦后 ✅、目标窗口聚焦节点后粘贴 ✅——只有「起手压在节点上」这一条断。

修法（不另造选择系统）：Space 期间给画布容器加 `wf-canvas-wrap--space-box`，
CSS 让节点层、连线层、遗留的多选框对指针透明 → target 变回 pane → 描边从任意处都能起。
副作用是节点自身的 click 也不再生效，所以点选一半改由 `useSpaceNodePick` 完成：
它在 capture 阶段（早于 React Flow 读 `userSelectionRect` 的 bubble 处理）把这次静止按下
判为点选，用 store 自带的 `addSelectedNodes` / `unselectNodesAndEdges` 加选或减选——
加选语义依旧来自 §5 的 `multiSelectionActive` 镜像，不是第二套选择状态。
同时把 `paneClickDistance` 在 Space 期间设成同一个阈值（4px），让「点选」与「描边」
的分界和 React Flow 自己的判定一致（默认 1px，手抖都会被当成描边）。

### 6.2 Ctrl+C 的让位条件收窄

原分支无条件把 Ctrl+C 让给「焦点在输入框」和「页面存在原生文本选区」。用户的工作流很密，
先点进参数框（或 CodeMirror）再按住空格描边时：Space 被当成打字 → 根本没有框选；
Ctrl+C 又被让给字段 → 静默无反应；而工具栏按钮不受焦点影响 → 能复制。这正是三条反馈。

现在 `browserOwnsCopyKey` 只在**用户真的选中了文字**时把键交还浏览器：聚焦字段自身有选区，
或画布之外存在文本选区。光标的caret、画布里描边顺带刷出的文本选区都不再算，
复制前 `removeAllRanges()` 清掉它。没有任何算子被选中时给 toast 提示该怎么做，
不再静默返回（`nodeCopyNothingSelected`，en/zh 两语）。

### 6.3 验收（更新）

- `tests/space-select.spec.ts`：`useSpaceNodePick` 六条——静止点选加选、已选中的再按取消、
  超过阈值改由描边接管、空白处与非可选节点不动选中、静止按下清掉 `userSelectionRect`
  以躲开 pane 的选中重置、未按空格时不挂监听。
- 人工（扩展真实 Chrome）见 `memory/2026-12-13.md`：节点上起手描边 → Ctrl+C →
  另一窗口 Ctrl+V；焦点留在参数框时 Ctrl+C 仍复制算子；选中文字时 Ctrl+C 仍复制文字。
