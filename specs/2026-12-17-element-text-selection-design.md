# 元素选择器：文本消歧 + Include innerText

日期：2026-12-17 · 状态：已实现

## 需求

1. 工作流元素选择器切换到「文本」find-by 时，一个页面上存在多个相同文本的元素
   无法选中目标那一个——拾取后节点只记录文本本身，回放时命中列表里第一个可见元素，
   可能点错行。要求：文本模式也能「选择某个元素下的某个文本」，即从重复文本中
   指定要哪一条。
2. CSS find-by 的卡片设置（Selector settings）需要一个 `Include innerText` 勾选，
   让生成的 CSS 选择器带文案限定，用可见文案而不是纯结构来选元素。

## 现状

- 拾取卡片 `src/inpage/element-picker/index.ts`：CSS/XPath 模式有 match stepper
  （`matchGroup` + `stepMatch` + `pinnedSelectorFor`），把一个多匹配选择器钉到用户
  真正指的那个元素；**文本模式显式跳过钉选**（refresh() 注释 "Text has no
  positional form"），字段只存文本，重复时仅提示 `Matches N elements`。
- 提交链：picker → `picker:result{selector,findBy}` → `element-pick.ts` →
  `ElSelectorActions` → 节点 `data.selector/findBy` → 两端执行器 `targetFrom`
  （`src/background/workflow-engine/executors.ts` 与 `server/src/executors.ts`）。
  server 版 `targetFrom` 缺 `findBy:'text'` 分支（与扩展版漂移，顺带修复）。
- 内核 `how:'text'` spec 已支持 `nth`（`resolve()` 里 `all[spec.nth]`），且
  `specsFor` 生成 text spec 时就在用 `withIndex`——文本消歧在引擎侧零新机制。

## 选型与证据

### 需求 1：文本模式钉选

- **方案 A（采纳）：提交 `matchIndex`，落成 text spec 的 `nth`。**
  拾取卡片复用现有 match stepper：文本模式多匹配时 `matchGroup` 照常建立，
  步进只换 `locked` 元素与 `matchIndex`，字段仍显示文本。提交时
  `picker:result` 带 `matchIndex`，`targetFrom` 生成
  `{ how:'text', value, nth }`。内核 `resolve()` 对 nth 的行为是
  `all[nth]`（已有机检路径，`kernel-resolve-exact.spec.ts` 覆盖同族逻辑），
  且 picker 的 `matchesByText` 与内核 text 策略本来就是逐字镜像
  （tightest + exact→includes 兜底），索引口径一致。
- 方案 B（否决）：把文本钉选转写成 CSS `:nth-of-type` 混合选择器——文本模式下
  用户要的就是「按文案定位」，转 CSS 违背 dialect 语义，且重复行的 CSS 钉选
  本来就不如 text+nth 稳定。
- 方案 C（否决）：XPath `text()[contains(.,"…")]/parent::*[2]`——把索引耦合进
  表达式，verify/重放解释成本高。

### 需求 2：Include innerText → `:has-text("…")` 后缀

- 候选 1（否决）：`:contains("…")`（Automa 私有伪类）。需要自定义 CSS parser 才能
  在 `querySelectorAll` 里用；Playwright 不认。
- 候选 2（采纳）：Playwright 的 `:has-text("…")`。一手来源：
  https://playwright.dev/docs/other-locators#css-matching-by-text ——
  `:has-text()` 是 Playwright CSS 引擎支持的文本算子，匹配**自身文本包含
  needle 的元素（大小写不敏感，含后代文本）**。选择器形态
  `base:has-text("…")` 中后缀必须落在整个选择器末尾（base 自身可含普通
  复合选择器）。浏览器原生 `querySelectorAll` 会抛错，所以内核/拾取器/各探针
  需要各自实现尾部拆分 + 文本过滤——这正是内核 text 策略已有的能力，约 10 行。
  实测（本机 `server/node_modules/playwright`，`pnpm server:typecheck` 通过，
  kernel 为两宿主共用序列化源）：runner 侧元素操作全部经
  `frame.evaluate(runOp, op)` 走同一份 `src/inpage/kernel.ts`（§5.6 镜像契约），
  因此内核实现一次即两宿主同时生效；`server/src/executors.ts:1729` 的
  `page.locator(selector)` 为 Playwright 原生解析，也认 `:has-text`。
- 语义锁定（三处逐字一致：picker `matchesOf`、kernel `queryAll(css)`+`safeQuery`、
  `get-text` 注入）：base 命中的元素中，`innerText`（无则 textContent）
  collapse 后 lower-case `includes(needle)` 者保留。**不做 tightest 过滤**——
  Playwright 的 `:has-text` 本身就匹配祖先，这是用户勾选时预期的行为。
- 文本截断 80 字符 + `"`/`\` 转义（与内核 `specsFor` 的 text spec 80 上限一致）。
- 读取路径已覆盖：`get-text`（`readTextsInPage` 注入函数 + server 侧
  `readTextsJs` 模板串）、`read-page` 的 HTML 模式（`readHtmlInPage` + server
  模板串）、`ai-agent` 的 `readElementTextInPage`——三处都加了尾部拆分 +
  文本过滤（`querySelectorAll` 抛错时按未命中兜底）。
- 已知不覆盖（记录为遗留，不改）：`element-capture`（take-screenshot 元素定位）、
  `workflow-triggers` element-change 监听、`collapse-probe` 仍用裸
  `querySelectorAll`，含 `:has-text` 的选择器在这些路径按「未命中」处理；
  runner 的 `page.locator(selector)` 原生认 `:has-text`，不受影响。
- KERNEL_VERSION 9→10：旧常驻内核不认识 `:has-text` 后缀，
  `querySelectorAll` 抛错后 `count_elements`/动作全部报 0 命中，trampoline 需按
  版本失配重注入。

## 数据形状

节点 data 新增可选 `matchIndex: number`（仅 `findBy:'text'` 时有意义，0 基，
来自拾取器步进）。手动改 `selector` 或切 `findBy` 时 InteractionBase 清空它。
