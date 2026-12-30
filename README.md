# dsh-auto-archive —— DSH 会话自动归档 & 对话缓存清理（清理已暂停）

> 给 DeepSeek Harness（桌面版 / Web）用的本地插件：闲置会话按天自动归档；**投影缓存删除因 Issue #1 已暂停**（保护会话列表标题）。
>
> 当前版本 **0.3.0**：适配 DSH **0.4.0-rc.2**，同时兼容 0.2.2-rc.5 / 0.3.x。

![settings panel](docs/settings-panel-verified.png)

## 它做什么

| 能力 | 默认 | 说明 |
| --- | --- | --- |
| 自动归档 | 会话闲置 **14 天** | 调用 DSH 官方归档（`workspaceRegistry.archiveSession`），归档后可在「已归档」里随时恢复 |
| 对话缓存清理 | **已暂停（不删除任何缓存）** | 字段 `cacheCleanup.unusedDays` 默认 **90 天**。当 `cacheCleanup.enabled=true`（包括旧安装遗留配置）时，符合条件的已归档会话只进入 `skipped`（`reason: 'cache-cleanup-paused'`），**不会**删除投影缓存记录/文件 |
| 巡检 | 每 **30 分钟** | 后台静默巡检（首巡 60 秒）；也可在设置页随时「立即预览 / 立即执行」 |
| 保护 | 置顶会话与工作树会话默认保护 | 另可配置保护名单（会话 id / 工作区 id 或路径片段） |
| 审计 | 最近 30 次运行 | 每次归档/跳过的明细可查，误归档可一键恢复；`cachePurged` 恒为空，候选记为 `skipped(cache-cleanup-paused)` |

## 安全边界（重要）

这个插件**不会删除**：

- 会话记录本身（`session.v4.jsonl.zstd` 等会话目录与日志）；
- 附件（`~/.dsh/attachments`）、spill 文件、你的工作区/项目文件；
- **投影缓存** `~/.dsh/storages/session_projcache/`（Issue #1 起已暂停整条记录删除，见下节）。

它实际会写的只有：

1. **归档状态**：把会话 id 加进/移出 DSH 的 `archivedSessionIds`（官方 API，可逆）；
2. **插件自己的数据**：`~/.dsh/auto-archive/{config.json,state.json}`（原子写）。

它**不会**为了恢复标题去读取全文 transcript、批量重建投影缓存或改写会话日志。

归档永远不会强制停止正在跑的任务：遇到活动会话一律跳过（不传 `stopActivity`）。

> DSH 0.2.2 起，「归档」本身可能删除创建过工作树的会话的干净检出目录（分支与提交保留）。插件默认不自动归档 `.agents/worktrees` 下的会话（`protect.worktrees`），要归档这类会话就关掉该保护。

## Issue #1：缓存清理为什么暂停

报告者：`zhoujinlong26`；环境：DeepSeek Harness `0.2.2-rc.5`、`dsh-auto-archive@0.1.0`。最初报告配置为 `cacheCleanup.enabled=true`、`unusedDays=14`、`checkIntervalMinutes=30`、`limits.maxOperationsPerRun=50`；2026-12-28 的后续评论在 commit `92c2adb`、**30 天清理阈值**下复测：一轮归档 9 条会话、删除 41 条投影缓存（41 条原始日志的 `session/title` 事件全部保留），未打开的会话在列表里显示 `Untitled` / `未命名`。

### 根因（源码确认 + 真实宿主复现）

- **报告者观察**：定时清理删掉归档会话的投影缓存后，DSH 会话列表出现 `Untitled`；标题事件仍在会话日志里；手动重建缓存只暂时有效，下一轮清理又会删掉。
- **源码确认（DSH 0.2.2-rc.5 与 0.4.0-rc.2 发布包）**：
  - 冷会话列表在 0.2.2 读取 `sessionProjectionCache.cachedSnapshot()` / `cachedPredecessorTitle()`，在 0.4.0 改为 `sessionProjections.getProjectionsFromCache(header, summaryKeys())`（见 `dsh-api-session-controller` 的 `summarizeCold` / `projectionsFor`）；两代实现相同：缓存记录不存在时，列表**不会**为了显示标题回读 transcript。
  - 投影记录是整份 `{identity, rows}` checkpoint，同一文件里同时包含 `title`、`sessionListMetadata` 等 30 余个投影行。旧版 `purgeProjectionCache()` 用 `sessionProjectionCache.requireTable().delete(id)` 或降级 `rm <id>.json` 删除**整条记录**，因此标题和列表元数据一起消失。
  - `SessionProjectionCache` 没有公开的删除/裁剪/保留接口；`requireTable()` 在 0.2.2-rc.5 的类型声明中是 `private`，记录行结构属于内部实现（0.3.0-rc.4、0.4.0-rc.2 复核同样没有公开 prune 接口；0.4 的公开读面只有 `sessionProjections.getProjectionsFromCache()`）。所以无法用“经验证的接口”在保留列表字段的同时只清其它行。
- **真实宿主复现（DSH 0.2.2-rc.5，临时 `DSH_HOME` + scratch profile + 测试会话）**：
  - 冷启动后 `session/list` 返回 `projections.kind: "cached"`，标题为独特测试标题。
  - 用未修复插件执行一轮真实清理：`cachePurged` 含该会话，缓存 json 被删除；**同一进程立即再查列表**该会话已没有 `projections`/`title`；重启后仍缺失。
  - 清理前后 transcript SHA-256 完全一致（只删了投影缓存，没有动会话日志）。

### 修复方式：暂停删除，保护标题

- `lib/run.js` 的 `purgeProjectionCache()` 现在是暂停的 no-op，**表 API 与单文件回退两条路径都不再删除任何东西**；`runOnce` 不调用 `delete`、不 `rm` 投影缓存文件，也不扫描 transcript。
- 即使旧安装的 `config.json` 里已经持久化了 `cacheCleanup.enabled=true`（包括 `unusedDays=14`），加载后仍原样保留该配置值，但运行期**不会**删除；保护放在运行逻辑里，而不是只改新安装默认值。
- 新安装默认 `cacheCleanup.enabled=false`（清理已是暂停功能）。把开关设为 `false` 只是不再生成清理候选记录；设为 `true` 也不会恢复删除。
- 当 `cacheCleanup.enabled=true` 时，`eligibleCache` 候选在 dry-run 和真实 run 中都记录为 `skipped: {id, reason: 'cache-cleanup-paused'}`；它们**不占用** `limits.maxOperationsPerRun` 的归档预算，`cachePurged` 恒为空。
- API `GET /dsh-auto-archive/api/state` 包含 `cacheCleanupPaused: true`；设置页明确显示「缓存清理已暂停」、禁用相关开关/天数、把 `eligibleCache` 标为「清理候选（暂停）」，结果与历史区分「清理 0」和「暂停跳过（已保留）」。
- 自动归档、取消归档、保护规则、dry-run 预览归档候选、并发单飞等语义保持不变。
- **代价**：会话标题受到保护，但投影缓存**暂时不会被回收**；需要等宿主提供公开、稳定的“保留列表字段、裁剪其余行”接口（或 DSH 自己修复列表回退）后再评估恢复清理。

### DSH 0.4 适配（0.3.0）

- DSH `0.4.0-rc.2` 移除了 `sessionProjectionCache.cachedSnapshot()`，插件改用公开零 I/O 读面 `ctx.sessionProjections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })`；同时保留旧版 `cachedSnapshot()` 与 `storages/session_projcache/sessions/<id>.json` 文件降级。
- DSH `0.4.0-rc.2` 的 Workspace 不再有 `path` 字段（storage domain v3：`defaultEnvironmentId` + `environments`）。插件改为读取 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 作为 `header.cwd` 缺失时的兜底；旧版 `workspace.path` 仍兼容。
- DSH 0.4 的 WebServer 路由默认要求认证；插件 API 只挂载在回环 WebServer 上并沿用平台默认认证（浏览器同源请求自动携带 Cookie），插件自身仍保留回环 Host 校验。
- `package.json` 的 `engines.dsh` 更新为 `>=0.2.2-rc.5 <0.5.0-0`；同一套真实宿主回归在 `0.2.2-rc.5`、`0.3.0-rc.5`、`0.4.0-rc.2` 上均通过 47 项断言。

### 已有 Untitled 会话能恢复吗？

**本补丁不恢复已有 Untitled 会话。** 已经丢失的投影缓存不会因为升级插件而回来；本补丁不批量重建缓存、不读全文 transcript、不改写会话日志。受影响的会话是否能在用户正常打开会话时由 DSH 自身的冷读路径重建缓存，取决于 DSH 的宿主行为，本插件不保证也不代为执行。本补丁只防止**新的**删除继续发生。

旧的 Untitled 会话的**标题恢复方案**与防止复发的修复分开处理，见 [docs/title-recovery.md](docs/title-recovery.md)：那是一份人工、可选、先备份的维护流程（仅在缓存文件缺失且 v4 日志仍有 `session/title` 事件时，回填最小 `title` + `sessionListMetadata` 投影记录），不属于插件运行时功能，也不会自动执行。

## 安装

安装到 DSH profile（desktop profile 由桌面应用管理，用 CLI 安装）：

```powershell
# 从 GitHub 安装
& "D:\programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add github:StanElka/dsh-auto-archive

# 或从本地 checkout 安装（本仓库根目录就是插件包）
& "D:\programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "file:D:/path/to/dsh-auto-archive"
```

安装后**完全退出 DSH 桌面应用再重开**（host 插件只在启动时装载）。打开设置面板的入口是**左下角头像 → 设置 → 自动归档**（设置弹层左栏会出现「自动归档」一项）。`file:` 依赖会被 pnpm **复制**进 profile 的 `node_modules`，改源码后需重新 `add` 或 `install`。

卸载：

```powershell
& "D:\programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove dsh-auto-archive
```

`package.json` 是标准 DSH bundle 包（`dsh.bundle.patch` + `dsh.client`），也可以打包成 tgz 走 `dsh plugin --profile <name> add <tgz>`。

## 配置

配置文件：`~/.dsh/auto-archive/config.json`（插件自动创建；设置页可改）。完整默认值：

```json
{
  "version": 1,
  "autoArchive": { "enabled": true, "idleDays": 14, "checkIntervalMinutes": 30 },
  "cacheCleanup": { "enabled": false, "unusedDays": 90 },
  "protect": { "pinnedSessions": true, "worktrees": true, "sessionIds": [], "workspaces": [] },
  "limits": { "maxOperationsPerRun": 50 },
  "dryRun": false
}
```

- `idleDays`：会话「最后使用时间」距今超过该天数 → 归档。最后使用时间取会话日志文件 mtime（兜底用创建时间）。
- `cacheCleanup.enabled`：保留用于兼容旧配置；新安装默认 `false`。**当前版本无论 true/false 都不会删除投影缓存**（true 只是把候选记为 `skipped(cache-cleanup-paused)`）。
- `cacheCleanup.unusedDays`：默认 **90 天**。仅用于判定 `eligibleCache` 候选；清理暂停期间不会据此删除。
- `protect.worktrees`：工作目录位于 `<workspace>/.agents/worktrees/` 下的会话默认不自动归档。DSH 0.2.2 起，归档一个创建过工作树的会话可能删除它干净的检出目录（分支保留）；关掉这个开关就恢复按闲置天数归档。
- `protect.workspaces`：workspace id 或 cwd 路径片段（大小写不敏感），命中则整工作区不归档。
- `dryRun: true`：所有自动化只预览不执行（设置页会明显提示）；预览归档候选，缓存候选只显示为暂停跳过。
- `limits.maxOperationsPerRun`：一轮巡检最多归档多少条，防止一次性大扫除；暂停的缓存候选不占预算。
- 运行记录/状态：`~/.dsh/auto-archive/state.json`（原子写，最多 30 条历史）。

## HTTP API（本机回环限定）

前缀 `/dsh-auto-archive`，设置页与脚本共用：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/dsh-auto-archive/api/state` | 配置、上次/下次运行、计数；含 `cacheCleanupPaused: true` |
| GET | `/dsh-auto-archive/api/sessions?limit=200` | 会话清单（最后使用天数、可归档/清理候选；`eligibleCache` 仅表示候选条件，不代表会删除） |
| GET | `/dsh-auto-archive/api/history` | 最近 30 次运行明细 |
| POST | `/dsh-auto-archive/api/config` | 部分配置深合并保存（旧 `cacheCleanup.enabled=true` 可载入，但仍受暂停保护） |
| POST | `/dsh-auto-archive/api/run` | `{"dryRun":true}` 预览 / `{"dryRun":false}` 执行；`cachePurged` 为空，清理候选在 `skipped` |
| POST | `/dsh-auto-archive/api/restore` | `{"sessionIds":["..."]}` 恢复归档 |

非回环 Host 一律 403。DSH 0.4 起 WebServer 路由默认要求认证（浏览器同源请求自动带 Cookie；脚本/测试用 `/connect` 换取 Cookie）。

## 开发

```powershell
# 单元/客户端测试（Node 24 不接受裸目录参数，必须用 glob）
node --test "test/*.test.mjs" "test-client/*.test.mjs"

# 假宿主集成验证（独立临时 DSH_HOME + 真实 node:http，不碰真实数据；
# 第 10 节自动运行 Issue #1 规模回归）
node e2e/fake-host-e2e.mjs

# Issue #1 规模回归（9 条归档 + 41 条缓存候选、30 天阈值、两轮 + 冷启动；
# DSH 0.4 表 API 形状与旧版单文件回退两条路径）
node e2e/issue1-regression.mjs

# 真实 DSH 临时 profile 回归（需 0.2.2-rc.5 / 0.3.0-rc.5 / 0.4.0-rc.2 CLI；见 e2e/README.md）
$env:DSH_CLI = "$env:TEMP\dsh-regression-040\node_modules\@deepseek-ai\dsh\lib\bin.js"
node e2e/issue1-real-host.mjs
```

> 真实浏览器验证：`node tools/gui-probe.mjs <带 token 的地址>` 会用 Edge headless + CDP
> 打开页面、打开「设置 → 自动归档」，把设置面板文案 dump 出来（只读，不点执行/保存）。

代码结构（仓库根目录即插件包）：

```
index.js            # host 入口（inject: webServer/sessionPersistence/sessions/workspaceRegistry/sessionProjectionCache；可选读取 sessionProjections）
lib/config.js       # 配置 schema/加载/原子写
lib/state.js        # 运行状态与历史
lib/sessions.js     # 会话枚举、最后使用时间、标题解析、工作区主目录、分类
lib/run.js          # 归档 + 暂停的缓存清理（dry-run 零副作用）
lib/api.js          # HTTP API + 回环防护
lib/scheduler.js    # 定时巡检 + 单飞
client.js           # 设置页（手写 ModuleLoader bundle，无构建）
cordis.patch.yml    # profile 补丁层
test/ test-client/  # node --test
e2e/                # fake-host integration + Issue #1 规模/真实宿主回归
docs/title-recovery.md # 已变成 Untitled 的旧会话：单独的人工恢复方案（不属于防止复发的运行时修复）
docs/kernel-api.md  # 内核 API 参考（含 2026-12-30 DSH 0.4.0-rc.2 复核说明）
docs/install.md     # 安装/回滚细节
```

约束：ESM、无构建、无第三方依赖、Node ≥24.9、DSH `>=0.2.2-rc.5 <0.5.0-0`（`engines.dsh`，已实测 0.2.2-rc.5 / 0.3.0-rc.5 / 0.4.0-rc.2）；host 半边只通过 `ctx` 服务与 DSH 交互。

## 已知限制

- **缓存清理已暂停**：不删除任何投影缓存；`cacheCleanup` 只保留配置兼容与候选提示。这是 Issue #1 的保守修复，代价是缓存暂时不被回收。
- `eligibleCache` 仅按「已归档 + 非置顶 + 闲置 ≥ unusedDays」判定并展示为清理候选；它不意味着会执行删除。
- 已有 Untitled 会话不会被补丁自动修复；单独的人工恢复方案见 [docs/title-recovery.md](docs/title-recovery.md)。
- 归档依赖 DSH 官方 API 的活动检查；若某会话被其它插件判定为活动，会跳过而不会强杀。
- 插件只在 host 启动时装载：改代码后需重启 DSH 桌面应用（或重新 `add` 本地包让 pnpm 复制新文件）。

## 已验证范围（本机实测）

- **2026-11-25**：DSH Desktop / 内核 `0.2.2-rc.5` 上的原功能适配与验证（自动归档、恢复、设置页等；当时缓存清理仍在执行，见 Issue #1）。
- **2026-12-19 Issue #1 修复**：真实 DSH `0.2.2-rc.5` 上未修复插件复现了「清理后同一进程列表即丢失 title/projections」；修复后的真实宿主冷启动/清理/重启复测；transcript 哈希全程不变。
- **2026-12-30 回归补齐 + DSH 0.4.0-rc.2 适配（0.3.0）**：
  - 单元/客户端测试：`node --test "test/*.test.mjs" "test-client/*.test.mjs"` → **161/161 通过**（含 DSH 0.4 `sessionProjections` 与 Workspace environments 适配用例，以及表 API / 单文件回退两条路径的 9/41 + 两轮 + 冷重启用例）。
  - 假宿主 e2e：`node e2e/fake-host-e2e.mjs` → **153 项断言通过**（第 10 节为 Issue #1 规模回归：DSH 0.4 表 API 形状 + 旧版单文件回退）；单独 `node e2e/issue1-regression.mjs` → **77 项断言通过**。
  - 真实 DSH 临时 profile 回归：`node e2e/issue1-real-host.mjs` → 在 **DSH 0.4.0-rc.2、0.3.0-rc.5、0.2.2-rc.5** 上各 **47 项断言通过**：临时 `DSH_HOME` + scratch profile `issue1`；旧配置 `cacheCleanup.enabled=true, unusedDays=30, maxOperationsPerRun=50`；41 条已归档（40 天前）+ 9 条未归档（20 天前），真实 `session/create`/`rename`/`archiveSession`；连续两轮 + 三次冷启动均先调 `session/list` 且不打开会话，50 条标题全部为 `projections.kind="cached"`；第 1 轮归档 9 条、`cachePurged=[]`、41 条 `cache-cleanup-paused`；插件 `/api/sessions` 50 条标题一致；transcript/projcache 哈希全程不变；另验证无表 API 回退入口不删除 projcache。
  - 真实浏览器（Edge headless + CDP，DSH 0.4.0-rc.2 临时 profile）：设置左侧导航出现「自动归档」，面板正常渲染（插件版本 0.3.0、缓存清理暂停文案、状态卡/配置/会话/历史），无控制台错误。
- 所有测试数据都在 `os.tmpdir()` 的临时 `DSH_HOME` / scratch profile 中，不修改真实用户 `~/.dsh` 数据。
