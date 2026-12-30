# e2e：假宿主集成验证（dsh-auto-archive）

本目录提供一个**零外部依赖、可重复、不碰真实数据**的集成脚本，用真实的
`index.js`（`apply`）跑完整业务流程：

```powershell
cd <repo>
node e2e/fake-host-e2e.mjs
# 退出码 0 = 全绿；失败会打印具体断言与 stack
```

当前：**153 项断言全绿**（2026-12-30，Node 24.21.0 / Windows 11；其中第 10 节为 Issue #1 规模回归 77 项）。

## 为什么用假宿主而不是真 DSH 实例

真实 DSH 实例（`dsh web` / desktop）加载本地 `file:` 插件时，裸 specifier
`@deepseek-ai/*` 由启动器的 internal loader 解析（`--expose-internals`，
见 `docs/kernel-api.md` §1）。这一步在 CI/本地脚本里不可复现，而且真实例会写
`~/.dsh` 真实数据。因此：

- **真实实例路径**由 `issue1-real-host.mjs`（临时 DSH_HOME + scratch profile，自动跑完
  创建会话 → 归档 → 两轮清理 → 冷启动验证 → 清理临时目录）与 `docs/install.md` 的
  「方式 B：desktop 安装」覆盖；
- **本脚本**用假 `ctx`（只实现插件实际用到的服务 + `logger` + `effect`）+
  **真实 `node:http` 服务器** + **真实临时磁盘布局**验证插件的逻辑与 HTTP 契约；
- 假内核的每个差异都在下面「假内核与真实内核的差异」逐条列出，不假装等价。

## 覆盖场景

| # | 场景 | 关键断言 |
|---|------|----------|
| 1 | 路由注册 + `GET /api/state` | prefix 路由存在；counts `stored=9 / archived=3 / pinned=1 / eligibleArchive=3 / eligibleCache=2`；`pluginVersion=0.3.0`；config 从 `config.json` 读 |
| 2 | `GET /api/sessions` | 按 lastActivity 升序；字段齐全；标题来自 `cachedSnapshot`（旧版读面；0.4 路径由第 10 节的 `sessionProjections` 场景覆盖）；pinned / protect.sessionIds 标记 `protected`；90/10 天归档会话的 `eligibleCache` 区分正确 |
| 3 | `POST /api/run {dryRun:true}` | `mode='dry-run'`；预览归档候选；旧配置 `cacheCleanup.enabled=true` 的 E/F 记为 `skipped:'cache-cleanup-paused'`（`cachePurged` 为空）；**零副作用**：transcript 树、投影缓存树、`workspace.json` 哈希全不变，不写 `state.json` |
| 4 | 真跑第一轮（预算 3） | A、C 归档；活动会话 B → `skipped:'active'`；E/F → `skipped:'cache-cleanup-paused'`（不占预算）；表 API `delete` 从未调用；`workspace.json.archivedSessionIds` 追加；transcript / 投影缓存 / attachments 哈希不变；history=1 |
| 5 | 放宽预算后第二轮 | B 仍 active；E/F 仍只记 `cache-cleanup-paused`；`cachePurged` 为空；E/F/G/A 的 projcache json 全部保留，缓存标题仍可读；会话目录/日志仍在；history=2 |
| 6 | `POST /api/restore` | A 恢复；未知 id 为幂等 no-op（仍计入 `restored`，见 §4.2）；`workspace.json` 移除 A；archived 3+2-1=4 |
| 7 | 安全与错误处理 | 非回环 `Host` → 403（用 `node:http` 直发，`fetch` 会覆盖 Host）；未知路径 404；`GET /api/run` 405；坏 JSON 400；`?limit=2` 生效且 `total` 仍 9 |
| 8 | 并发单飞 | 两个并发 `POST /api/run` → 一个 200、一个 409 `{ok:false,error:'busy'}` |
| 9 | effect 清理 | 触发 `ctx.effect` 的 disposer 后 prefix 路由移除，再请求 404 |
| 10 | Issue #1 规模回归（自动调用 `issue1-regression.mjs`） | 临时 profile + 旧配置 `cacheCleanup.enabled=true, unusedDays=30`；41 条已归档（40 天）+ 9 条未归档（20 天）共 50 条；**DSH 0.4 表 API 路径**（`sessionProjections.getProjectionsFromCache` + Workspace environments，`requireTable().delete` 陷阱）与**旧版单文件回退路径**（无 `sessionProjectionCache` 服务、Workspace.path）各跑两轮 + 两次冷启动；每轮 `cachePurged=[]`、41 条 `cache-cleanup-paused`、第一轮归档 9 条；每次冷启动先模拟 DSH 冷会话列表（只读 projcache，缺失即 Untitled），50 条唯一标题全部保留；原始日志标题仍在；transcript/projcache 哈希不变；磁盘旧配置不被改写 |

## Issue #1 规模回归（`issue1-regression.mjs`）

```powershell
node e2e/issue1-regression.mjs
```

- 自包含、零外部依赖，只写 `os.tmpdir()/dsh-auto-archive-issue1-*`，结束时删除；
- 覆盖报告者 2026-12-28 评论的场景：commit `92c2adb`、30 天清理阈值、一轮上限 50、
  「归档 9 条 + 清理 41 条」；现在清理暂停，所以 41 条只记 `skipped(cache-cleanup-paused)`；
- 两个独立场景分别验证：① DSH 0.4 形状的**表 API 路径**（`sessionProjections.getProjectionsFromCache()` + `Workspace.defaultEnvironmentId`/`environments.mainDirectory()`，并保留 `requireTable().delete` 陷阱断言不删除）；② 旧实现的**单文件回退路径**（没有 `sessionProjectionCache` 服务时旧代码会删除 `<id>.json`，同时覆盖旧版 `Workspace.path` 与 `cachedSnapshot` 降级）；
- 也由 `node e2e/fake-host-e2e.mjs` 作为第 10 节自动调用（共享断言计数）。

## 真实 DSH 临时 profile 回归（`issue1-real-host.mjs`）

```powershell
# 任选 0.2.2-rc.5 / 0.3.0-rc.5 / 0.4.0-rc.2；最新版适配以 0.4.0-rc.2 为主
npm install --prefix "$env:TEMP\dsh-regression-040" @deepseek-ai/dsh@0.4.0-rc.2
$env:DSH_CLI = "$env:TEMP\dsh-regression-040\node_modules\@deepseek-ai\dsh\lib\bin.js"
node e2e/issue1-real-host.mjs
```

- 全新临时 `DSH_HOME` + `--from-default-profile web` 的 scratch profile `issue1`，
  通过官方 `dsh plugin --profile issue1 add file:<repo>` 安装本地插件（仓库根目录即插件包）；
- 临时 patch 把 `session-persistence-jsonl` 设为 `compression: none`，使测试能把会话
  `createdAt`/事件时间回拨到 40 天前（41 条已归档）与 20 天前（9 条未归档），
  并同步 `session_projcache` 的 identity；不改真实用户数据；
- 用真实 DSH RPC `session/create`、`session/rename`、`workspace/archiveSession` 造数据；
  旧配置 `cacheCleanup.enabled=true, unusedDays=30, autoArchive.idleDays=14, maxOperationsPerRun=50`；
- 两轮 + 三次冷启动；每次冷启动先调 `session/list`（不打开任何会话）断言 50 条
  `projections.kind="cached"` 且标题正确；第一轮归档 9 条、`cachePurged=[]`、41 条
  `cache-cleanup-paused`；transcript/projcache 哈希全程不变；磁盘旧配置保持原样；
- 同时调插件 `GET /dsh-auto-archive/api/sessions` 校验 50 条标题；DSH 0.4 的 WebServer
  路由默认要求认证，脚本用 `/connect?token=...` 换来的 Cookie 访问插件 API；
- 另在临时 profile 数据上调用一次无表 API 时的 `purgeProjectionCache()` 回退入口，
  验证返回 `paused` 且 projcache 文件不删；完整两轮回退流程见 `issue1-regression.mjs`；
- 默认结束时删除临时目录；失败时保留并打印路径；`--keep` 可强制保留。需要 Node 24+ 与
  可用的 Python 无关，无浏览器依赖。
- 已实测通过：DSH `0.2.2-rc.5`、`0.3.0-rc.5`、`0.4.0-rc.2` 各 **47 项断言通过**。

## 安全保证

- 全部数据在 `os.tmpdir()/dsh-auto-archive-e2e-*`，`finally` 中 `rm -rf`；
- 只监听 `127.0.0.1:0`（OS 随机端口），不联网；
- 不读取、不写入真实 `~/.dsh`、`desktop` profile 或任何用户数据；
- 不启动 DSH 进程，不安装插件，不改全局配置。

## 假内核与真实内核的差异（重要）

| 假实现 | 真实内核 | 影响 |
|--------|----------|------|
| `workspaceRegistry` 用内存状态 + 每次写近似 `workspace.json` | `dsh-workspace` 的 domain v2/v3 存储、`enqueueOperation` 串行、`ctx.waterfall` 活动检查 | 归档顺序/幂等/活动抛错语义已按源码对齐；0.4 的 environments 形状由第 10 节与单测覆盖；持久化格式细节不覆盖 |
| `archiveSession` 对 active 抛 `name='WorkspaceActiveSessionError'`（带 `activity`） | 同左（`WorkspaceActiveSessionError`，经 `workspace/session-activity` waterfall 收集） | 插件只按 `name`/`code`/`message` 识别，已覆盖 |
| `cachedSnapshot(meta, keys)`（旧版）或 `getProjectionsFromCache(header, keys, options)`（0.4）同步读取测试 projcache 文件里的 `record.rows`（不校验 lifecycle identity） | 真实实现零 I/O 从内存表按 lifecycle identity 校验并经 `sessionData` 解码/`view`；不匹配或缺失返回 `undefined` | 插件按「`sessionProjections.getProjectionsFromCache` → 旧 `cachedSnapshot` → projcache json → id」逐级兜底；identity 失效路径未覆盖。`requireTable().delete` 会真实删除临时文件并记录到 `kernel.cacheDeleted`，用于断言清理暂停后从未调用 |
| `sessionPersistence.list()` 只返回 materialized 快照 | 可能返回 pending 条目（无 `formatStatus/sizeBytes`） | 插件只读 `header`/`sizeBytes?`；pending 分支未覆盖 |
| 定时器 no-op | `scheduler` 真实 `setInterval` + 首巡 60s | 调度触发、重排、dispose 停表未覆盖（dispose 停表在 [9] 间接覆盖） |
| 会话日志只按文件名 + mtime 识别 | `session.v4.jsonl.zstd` 多帧 zstd；`sessionPersistence.stat()` 读 header | 插件不解析日志内容（契约允许），只依赖路径+mtime+projcache |

## 与真实实例验证的衔接

1. 先跑本脚本（快速回归，改代码后必跑）；
2. 再用 `docs/install.md` 方式 A 在临时 `DSH_HOME` + scratch profile 装插件，
   `--dump-config` 确认条目存在，`GET /dsh-auto-archive/api/state` 确认 API 生效；
3. desktop 真实安装由 Lead 按 `docs/install.md` 方式 B 执行并验证 transcript 哈希不变。
