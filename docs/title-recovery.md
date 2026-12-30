# 已变成 Untitled 的旧会话：标题恢复方案（单独处理）

> 状态：**人工、可选、先备份的维护方案**，不属于 `dsh-auto-archive` 的运行时修复，也不会由插件自动执行。
>
> 防止复发的修复（暂停删除投影缓存）见 [README](../README.md#issue-1缓存清理为什么暂停)；本文只处理**已经丢失**投影缓存、列表已显示 `Untitled` / `未命名` 的旧会话。两者分开验收，互不替代。

## 为什么分开处理

- **防止复发**：插件不再删除整条投影缓存（表 API 与单文件回退两条路径都暂停）；旧安装磁盘上的 `cacheCleanup.enabled=true` 也不会绕过保护。见 `lib/run.js` 与 README 的 [Issue #1 说明](../README.md#issue-1缓存清理为什么暂停)。
- **已有标题丢失**：这是已经发生的派生数据缺失，升级插件不会把丢失的缓存变回来。若在插件运行时自动扫描 transcript、重建缓存，会引入写 DSH `storages/`、读取全文日志、依赖未公开缓存 schema 等风险，也违背当前“插件不写/不删 DSH 数据”的安全边界。因此恢复方案单独放在本文，由用户/维护者显式执行。

## 事实依据

- Issue #1 后续评论（2026-12-28，DSH `0.2.2-rc.5`、插件 commit `92c2adb`）：一轮清理删除 41 条归档会话的投影缓存，41 条原始 v4 日志仍保留 `session/title` 事件；报告者从 v4 日志回填最小的 `title` + `sessionListMetadata` 投影缓存条目后，会话列表恢复标题。
- DSH `0.2.2-rc.5` 的冷列表 `summarizeCold` 只从投影缓存（`sessionProjectionCache.cachedSnapshot()`）取标题；缓存记录缺失时不会为了显示标题回读 transcript，列表显示 `Untitled`。
- DSH `0.4.0-rc.2` 的 `summarizeCold` 改从 `sessionProjections.getProjectionsFromCache(header, summaryKeys())` 取标题，但仍是**只读缓存、不回读 transcript**；缓存记录缺失时同样显示 `Untitled`。所以本恢复方案对 0.4 仍适用，且 0.4 同样没有公开的缓存裁剪/回填 API。
- 本插件**不会**自动回填缓存，也不改写会话日志；恢复动作需要完全退出 DSH 后由维护者执行。

## 需要恢复哪些会话

同时满足以下条件的会话才考虑处理：

1. 会话列表显示 `Untitled` / `未命名`（或 `session/list` 里对应条目缺少 `projections.values.title`）；
2. `<DSH_HOME>/storages/session_projcache/sessions/<id>.json` **不存在**；
3. `<DSH_HOME>/sessions/*/<encodeSegment(id)>/session.v4.jsonl[.zstd]` 存在，且日志内能读到 `session/title` 事件（`data.title` 非空）。

不满足的不要动：缓存文件仍在的不要覆盖；日志没有 `session/title` 事件的无法从标题事件恢复，先人工检查；header 损坏/无法解析的跳过。

## 恢复步骤（先备份，仅补缺失记录）

### 0. 停止 DSH 并备份

- 完全退出 DSH（桌面版包括托盘，确保宿主进程已退出），避免投影缓存 domain 在内存里覆盖写或产生并发写。
- 备份整个目录：`<DSH_HOME>/storages/session_projcache/sessions/`，以及 `<DSH_HOME>/auto-archive/state.json`（如果存在）。
- 记录本次要处理的目标会话 id 清单；只在缺失记录时写入。

### 1. 从 v4 日志提取最小字段

日志位于 `<DSH_HOME>/sessions/<project>/<encodeSegment(id)>/session.v4.jsonl.zstd`（配置 `compression: none` 时是 `session.v4.jsonl`）。需要的字段：

- **identity（必须与 v4 header 完全一致，否则 DSH 会拒绝该缓存）**：
  - `formatVersion`: `4`
  - `createdAt`: header 的 `createdAt`（数字）
  - `cwd`: header 的 `cwd`
  - `isSeeded`: header 的 `isSeeded`（缺省 `false`）
  - `inheritedEventCount`: header/迁移得到的值，通常为 `0`
- **title 行**：最新 `session/title` 事件的 `data.title` 与事件 `seq`。
- **sessionListMetadata 行**：`{ blank, lastPromptAt }`。`blank` 可按日志里是否有 `turn/start` 事件判断（有则 `false`），`lastPromptAt` 取最近一条 user 消息 `time`，没有则 `null`。报告者的最小回填正是只补这两行（`title` + `sessionListMetadata`）。

### 2. 写入最小投影缓存记录

目标路径：`<DSH_HOME>/storages/session_projcache/sessions/<id>.json`（**只在文件缺失时创建**）。

结构（与 DSH `session_projcache` domain v7 的 `record` schema 对齐）：

```json
{
  "version": 7,
  "record": {
    "identity": {
      "formatVersion": 4,
      "createdAt": 1795162664686,
      "cwd": "C:\\path\\to\\workspace",
      "isSeeded": false,
      "inheritedEventCount": 0
    },
    "rows": {
      "title": { "ver": 1, "seq": 3, "val": "原始会话标题" },
      "sessionListMetadata": {
        "ver": 1,
        "seq": 3,
        "val": { "blank": false, "lastPromptAt": 1795162668441 }
      }
    }
  }
}
```

要求：

- 只补 `title` 与 `sessionListMetadata`；**不要**批量重建其它 30 余个投影行——DSH 打开会话时会在冷读路径补全其它行。
- 使用原子写（先写同目录临时文件再改名），权限沿用目标目录；不要改写会话日志、附件、`workspace.json` 或其它已有 projcache 文件。
- 对每条会话单独处理，失败就跳过并记录原因；不要“猜”标题，也不要把 id 当标题写入。

### 3. 冷启动验证

1. 重新启动 DSH。
2. **不要打开会话详情**，先看会话列表（或调用 `session/list`）：目标条目应重新带回 `title`，且 `projections.kind` 为 `cached`；列表不再显示 `Untitled`。
3. 再抽查打开一个恢复过的会话，确认正文与附件正常、缓存未损坏。
4. 确认无误前保留备份；若 DSH 启动时把该记录判为无效并移走（看到 `.bak.*`）或列表仍缺失，停止继续写入，按下一步回滚后检查日志/identity。

### 4. 回滚

- 删除本次新建的缺失记录，并用步骤 0 的备份恢复 `storages/session_projcache/sessions/` 目录。
- 恢复操作不影响会话日志与归档状态，回滚是纯文件拷贝。

## 明确不做的内容

- 不把回填逻辑放进插件的定时巡检或 `/api/run`；插件运行期仍只写自己的 `auto-archive/{config,state}.json` 与官方归档状态。
- 不批量读取/改写 transcript，不为了标题去打开或恢复会话，不删除/重建 `storages/` 中的其它数据。
- 不保证所有 Untitled 会话都能恢复：日志没有 `session/title` 事件、header 无法解析或缓存被其它机制锁定的情况需单独排查。
- 不自动执行本方案；是否需要恢复、恢复哪些会话由用户决定。

## 长期方案

- 已核对 DSH `0.4.0-rc.2`：`session_projcache` domain 仍是 version 7，`record.identity` 字段不变；缓存服务依然只有整份记录读写接口，没有公开的「保留列表字段、裁剪其余行」或「从日志回填标题」API。等宿主提供这类接口，或让冷列表自身在缓存缺失时回退读取标题事件。
- 在那之前，插件侧保持“暂停整条删除”，恢复旧标题只走本人工方案；两者不混在同一个修复里。
