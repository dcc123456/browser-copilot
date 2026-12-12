# parse-excel / upload-file：多级表头与下载目录取文件

日期：2026-12-12
状态：设计中

## 背景

用户提出两件事：

1. 「解析表格」算子需要处理**多级表头**（工资条这类导出：前若干行共同构成一个表头，
   并且带合并单元格）。
2. 「解析表格」算子用**下载目录里的文件**时会出现「找不到文件」。

## 现状与证据

### 多级表头

- 表头处理只在 `buildTable` / `buildHeaders`（`src/lib/workflow/excel-parse.ts:687-731`）：
  `hasHeader` 时**固定取 `rawRows[0]`** 作为键，其余行全部当数据。
- 解析器**丢弃了 `<mergeCells>`**：`parseWorksheetRows`（`:395-426`）只在 `<sheetData>` 内取
  `<c>`，合并区域只有左上角有 `<c>`，其余列在数组里是 `undefined→null`。因此三级表头
  （A1:E1 合并为「基本信息」）解析出来是 `基本信息, column2, column3, column4, column5`。
- 结论：只加一个「表头行数」参数**不够**——没有合并信息，跨列分组名在该列的其余格上根本
  不存在。必须同时读 `<mergeCell ref>`。
- 解析层双端共用：`src/lib/workflow/excel-node.ts:34-42` 是唯一入口，扩展侧
  （`src/background/workflow-engine/executors.ts:2876`）与 Runner 侧
  （`server/src/executors.ts:1719`）都调 `parseSpreadsheetFile`，因此解析逻辑改一处两端同时
  生效，符合 AGENTS.md §5.6 的单一路径要求。

### file-path「找不到文件」

抛出点唯一：`src/background/workflow-engine/executors.ts:2610-2616`
（`UPLOAD_NO_MATCHING_FILE`），实际读取是 `readDownloadedFileAtPath`
（`src/lib/download-dir.ts:263-297`）。四处可致失败：

1. **可读根目录只有两个**：设置里配置的下载目录 + 扩展内部 OPFS
   `browser-copilot-downloads`（`getDownloadDir` / `getUnattendedDownloadDir`）。浏览器真实
   下载目录若未被配置成前者，扩展无权读取（File System Access 不给任意路径，
   `chrome.downloads` 也不给文件内容）。
2. **读侧用 `queryPermission` 预判权限**（`canReadDirectory`，`src/lib/download-dir.ts:136-143`
   用于 `:231` 与 `:289`）：返回 `denied` 就整个跳过配置目录。本仓库在**写侧**已经实测否决过
   这个做法——`src/background/workflow-engine/executors.ts:1684-1687` 的注释写明 service worker
   里 `queryPermission` 可能抛错或误报 `denied`，而句柄仍然可用。读侧没采用同一结论。
3. **只按精确相对路径解析**：`readDownloadedFileAtPath` 逐段 `getDirectoryHandle`，没有 Runner
   那套扁平名回退（`server/src/executors.ts:1623` 传 `flatBasenameFallback: true`，规则在
   `src/lib/workflow/download-file-path.ts:51-66`）。同一份 `filePath` 在两个宿主上成败不同。
4. **没有等待**：上一步点击触发的下载在节点执行时通常还没落盘。`handle-download` 正是为此加了
   `waitForDownload` + `timeout` + 250ms 轮询（`src/background/workflow-engine/executors.ts:3305-3318`），
   `file-path` 取文件没有等价等待。

- 现有错误信息不区分这四种成因，只说「was not found in the configured download folder or the
  internal downloads folder」，用户无法判断该去配置目录还是该改路径。

## 方案

### 1. 多级表头（通用，不绑定具体表格）

`SpreadsheetParseOptions` 增加三个字段，全部可选、默认值保持现有产出**逐字节不变**：

| 参数                 | 默认   | 含义                                                                                       |
| -------------------- | ------ | ------------------------------------------------------------------------------------------ |
| `headerRows`         | `1`    | 顶部共同构成表头的行数，1–10；大于实际行数时按实际行数收敛                                 |
| `headerKeyMode`      | `path` | `path`＝拼全部层级；`leaf`＝只取最具体一层，重名时逐级补父级；`nested`＝按层级输出嵌套对象 |
| `headerKeySeparator` | `/`    | `path` / `leaf` 模式的层级连接符（任意字符串，不锁枚举）                                   |

- **合并单元格**：新增 `parseMergeRanges`，读 `<mergeCells><mergeCell ref="A1:E1"/>`，把左上角
  值填充到区域内每个格子。仅在 `headerRows > 1` 时启用（表头区与数据区都填），
  `headerRows = 1` 时行为与今天完全一致——避免改动存量工作流的产出。
- **纵向留空**：表头区内某格为空时**继承上一行同列的值**，这样「只写一次父级、下面留空」
  （没有真合并的中文导出常见写法）也能得到完整层级。不做横向猜测继承。
- 层级序列里连续的重复值折叠（`收入项/收入项/基本工资` → `收入项/基本工资`），空层级跳过。
- `rawRows` 语义不变：仍是解析出的二维值（含表头行），多表头模式下带填充后的合并值。
- 类型：`ParsedSpreadsheet.rows` 从 `Record<string, SpreadsheetCell>[]` 放宽为
  `SpreadsheetRow[]`（`Record<string, SpreadsheetCell | SpreadsheetRow>`），以容纳 `nested`。
  两个宿主都只把 `rows` 当作变量值传递，不依赖具体值类型。
- CSV 没有合并信息，但同一套 `headerRows` / 模式 / 分隔符照常生效（纵向留空规则覆盖 CSV 导出）。

### 2. file-path 取文件（四条一起加固）

`readDownloadedFileAtPath` 改为一次调用返回**查找结果 + 诊断**，执行器只在失败分支用诊断拼错误：

```ts
export interface DownloadPathLookup {
  file: DownloadedPathFile | null
  scanned: string[] // 实际扫过的根（含未配置的事实）
  skipped: string[] // 跳过原因
  nearMatches: string[] // 同 basename 的其他相对路径（>1 时供用户点명）
  waitedMs: number
}
```

- **① 去预判**：删掉 `canReadDirectory` 在两个调用点的门槛，直接尝试解析；抛错时按错误名归类
  （`NotAllowedError` → 权限，`NotFoundError` → 路径不存在）。写侧早已按这个结论实现，读侧对齐。
- **② 扁平名回退**：精确路径未命中时，在两个根内递归扫描（复用
  `listDownloadedFileCandidates({ recursive: true })`，不新建扫描实现），**唯一** basename 命中即
  返回；多个命中则不猜，把候选列进 `nearMatches`。与 Runner 的 `flatBasenameFallback` 同口径。
- **③ 等待落盘**：首次未命中且轮询期间还有可读根时，按 250ms 轮询最多 10s（口径抄
  `handle-download`），尊重 `ctx.signal`。两个根都不可用（未配置且无内部目录）时**不空等**，立即
  返回诊断。
- **④ 诊断型错误**：`UPLOAD_NO_MATCHING_FILE` 的消息按诊断分支点名成因——未配置下载目录时直接
  说「设置里没有配置下载目录，浏览器自身的下载目录读不到」并给出出路（去设置里指向该目录 /
  改用 workflow-file / 编辑器里浏览选一次）；有 `nearMatches` 时列出可选路径。
- 无新增 block 参数：等待与回退都是默认行为，手动选路径仍是显式覆盖。

## 否决的替代方案

- **只加 `headerRows`，不读 `<mergeCells>`**：跨列分组名在其余列上是 `null`，拼出来的键仍然是
  `基本信息/column2/...`，问题没解决。
- **把表头固定成「第 1、2、3 行」或为工资条写特例**：用户要明确反对绑定单一表格格式；行数与
  取法都是参数。
- **键格式写死一种**：同上，改成 `headerKeyMode` 三选 + 自由分隔符。
- **为等待新增 `waitForFile` / `timeout` 两个参数**：与 `handle-download` 的参数重复，且默认值就是
  正确行为；按 AGENTS.md §5.5 不加。
- **让 `parse-excel` 也支持 `latest-download` 模式**：那是另一种取文件语义（自动挑最新），
  本次只修「用户已经指明路径却读不到」。需要时单独提。
- **读侧继续 `queryPermission` 预判，只在 denied 时提示用户重连**：实测结论已经证明该 API 在
  service worker 里不可信（写侧注释），预判只会把可用目录误杀。

## 安全边界

- 路径规则不变：`normalizeDownloadFilePath` 仍然拒绝绝对路径、盘符、`..`、Windows 非法字符；
  回退匹配只在**已授权的两个根内部**进行，不扩大到任何用户没授权过的目录。
- `headerRows` 上限 10，避免把大段数据误标成表头；分隔符只做长度与换行剔除，不参与路径解析。
- `nested` 模式产出的对象键来自表格内容，仅作为变量值存在工作流内存里，不进入文件系统。

## 测试

- `tests/helpers/xlsx-fixture.ts`：`sheetXml(rows, mergeCells?)` 支持输出 `<mergeCells>` 段。
- `tests/excel-parse.spec.ts`：
  - 三级表头 + 合并区域 → 默认 `path` 得到 `收入项/固定工资/基本工资` 形式的键；
  - `headerRows` 超过实际行数时收敛、`headerKeyMode: 'leaf'` 重名逐级补父级、
    `'nested'` 产出嵌套对象、自定义分隔符；
  - 纵向留空（无 `<mergeCell>`）也能补齐层级；
  - `headerRows` 省略时**逐字节等于**现有产出（回归保护）。
- `tests/download-dir.spec.ts`：句柄的 `queryPermission` 报 `denied` 但 `getFileHandle` 可用时仍能
  读到文件；basename 唯一回退命中、多命中不猜；两个根都不可用时不等待。
- `tests/file-path-source.spec.ts`：未配置目录时错误文案点名「未配置」、有 nearMatches 时列出候选。
- `server/test/parse-excel.test.ts`、`server/test/file-path-source.test.ts`：Runner 镜像同步。
- 门禁：`pnpm typecheck && pnpm test && pnpm build`。

## 手工验证

1. 把仓库里那份三级表头工资条 `.xlsx`（25 列、前 3 行表头）放进设置里配置的下载目录。
2. 工作流编辑器 → 解析表格 → 来源「指定文件路径」→ 浏览选该文件；表头行数填 `3`。
   预期：运行日志显示 `Parsed 100 row(s)`，对象数组第一行的键形如 `收入项/固定工资/基本工资`。
3. 键取法切到「仅最末层」，重跑 → 预期键变为 `基本工资`，与另一列同名时才带父级前缀。
4. 键取法切到「嵌套对象」，重跑 → 预期 `{{lastExcelRows.0.收入项.固定工资}}` 这类结构。
5. 故意把路径改成不存在的子目录（如 `nope/sales.xlsx`）但文件名真实存在 → 预期不再报「找不到」，
   而是按扁平名回退成功读取。
6. 在设置里清空下载目录、并让工作流先点下载再解析 → 预期错误信息明确写出「未配置下载目录，
   浏览器下载目录读不到」与三条出路，而不是笼统的 not found。
