# 设置对象随存储目录持久化设计

日期：2026-11-30
状态：已批准

## 目标

选择存储目录后，把完整 `Settings` 对象保存到 `<所选目录>/browser-copilot/settings.json`。模型服务、当前模型、API Key、自定义请求头、语言、历史上限、本地 Agent token 及其余设置字段均完整明文保存；未选择目录时继续使用 `chrome.storage.local`。

## 方案

仅将 `settings` 从 `CONFIG_KEYS` 重新归类为内容键，复用 `fileStorageArea()`、`keyToPath()`、outbox、cache、目录切换和切回浏览器存储的现有机制。schema 升至 11，在升级边界处理浏览器设置与旧目录文件的权威冲突；升级后的正常读写不增加设置专属文件通道。

不采用以下方案：

- 保留配置键并在各存储入口增加 `settings` 特例：会让 get/set/remove、目录切换和重连出现相互冲突的语义。
- 新建独立设置存储：会形成第二套锁、回退与迁移基础设施。

## 边界

- 其他配置键继续留在浏览器存储。
- 目录句柄继续保存在 IndexedDB；`Settings` 不包含 `storageLocation`，不会递归保存路径。
- 设置读写和 provider 消息 API 不变。
- Runner 配置不在范围内。
- API Key、自定义 headers 和本地 Agent token 明文落盘；能读取文件的人即可读取这些凭据，云同步目录的后续同步由用户所选目录决定。

## v11 迁移

`ensureSchema()` 在通用规范化和 `syncToFiles()` 之前读取原始浏览器设置，并通过 `isPristineSettings()` 区分真实设置与缺失/纯默认设置。

| 场景                                  | 行为                                                                                                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 未配置目录                            | 保持浏览器存储行为。                                                                                                                                        |
| 目录可访问，浏览器为真实设置          | 浏览器真实设置按现有读取规则优先，覆盖旧文件；清除旧 settings outbox 项；文件写成功后移除浏览器副本。为保证失败重试安全，旧 outbox 项在权威文件写入前清理。 |
| 目录可访问，浏览器为缺失/纯默认设置   | 保留真实文件，清理纯默认 outbox 项与浏览器默认副本；文件也不存在时保持缺失，首次真实保存再创建。                                                            |
| 目录不可访问，浏览器为真实设置        | 真实设置写入现有 outbox，浏览器副本保留到重放成功。                                                                                                         |
| 目录不可访问，浏览器为缺失/纯默认设置 | 不创建文件或默认 outbox 项；清理纯默认待写项与浏览器默认副本，保留真实 outbox/cache。                                                                       |

目录不可访问且浏览器无真实设置时，通用规范化跳过 `settings`，避免默认值或 cache 被写成待落盘值。outbox 清理由 `fs-store.ts` 的窄接口完成，并复用 `withKeyLock(OUTBOX_KEY)`。迁移或规范化失败时不提升 schema，下次启动重试。

## 常规同步语义

- 可访问目录为设置主副本；断连读取顺序保持 outbox → cache → 旧浏览器副本。
- 设置保存继续使用 `withKeyLock('settings')` 内的读、合并、规范化与 active provider 修复。
- 首次选择目录沿用现有整个对象合并：目标已有文件时文件优先，否则迁移浏览器设置。
- 切换目录时 departing folder 的设置优先于 adopted folder。
- 切回浏览器存储时，将文件与较新的 outbox 值折回浏览器，原目录文件保留。
- 重连后模型设置页重新执行 `settings.get`，App 同步重读语言设置；无 outbox 的文件恢复也能刷新界面。

## 修改边界

- `src/lib/fs-store.ts`：分类、outbox 条件清理、移除不再使用的旧设置收养导出。
- `src/lib/storage.ts`：schema 11、一次性迁移、简化 `getSettings()`。
- `src/sidepanel/hooks/useSettings.ts`、`src/sidepanel/App.tsx`：重连刷新。
- 现有设置、文件存储和模型 UI 测试：先写回归测试，再实现。
- `README.md`、`README.zh-CN.md`：文件位置、完整明文凭据风险及浏览器回退结构说明。
- `src/lib/fs-outbox.ts` 中“settings 永不进入回退结构”的过时注释同步修正。

## 验收

聚焦测试后运行 `pnpm typecheck`、`pnpm test`、`pnpm lint`、`pnpm format:check`、`pnpm build`。真实扩展入口必须验证保存 provider、文件内容、重载恢复、断连 outbox、重连刷新和切回浏览器；无法取得证据的项目标 BLOCKED。不得用单测替代真实入口验收。
