# 安装、验证与回滚（dsh-auto-archive）

> 本文只写**已经实测过**的步骤；未实测的步骤单独标注 **【未验证】**。
> 所有实验都在临时 `DSH_HOME` / scratch profile 里做，**没有**触碰真实用户的 `~/.dsh` 数据。

---

## 0. 前置

| 项 | 值（实测） |
|---|---|
| DSH CLI | 桌面版自带：`<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd` |
| 版本 | DSH `0.2.2-rc.5`、`0.3.0-rc.5`、`0.4.0-rc.2` 均已测试（插件 `engines.dsh: >=0.2.2-rc.5 <0.5.0-0`） |
| Node | `>=24.9`（`dsh.cmd` 以 `ELECTRON_RUN_AS_NODE=1` 跑内置 Node） |
| 插件包 | 仓库根目录（`name: dsh-auto-archive`，`version: 0.3.0`） |

本仓库根目录就是插件包（`package.json` + `index.js` + `client.js` + `lib/` + `cordis.patch.yml`）。
调用 CLI 时把 `<repo>` 换成你的本地路径：

```powershell
$dsh = "D:\programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd"
```

---

## 1. 方式 A：临时 DSH_HOME + scratch profile（安全预演，**已实测**）

用途：在不碰真实数据的前提下，验证「profile 能创建 / 插件能装进 profile / 配置能合成」。

```powershell
# 1) 独立 DSH_HOME（临时目录，随便删）
$env:DSH_HOME = Join-Path $env:LOCALAPPDATA "Temp\dsh-e2e-home"

# 2) 用官方 web 模板生成 scratch profile（不会启动服务）
& $dsh --profile scratch --from-default-profile web --dump-config

# 3) 把本仓库根目录以 file: 方式装进 scratch profile
& $dsh plugin --profile scratch add "file:D:/path/to/dsh-auto-archive"

# 4) 只验证「配置层能合成出插件 row」，不启动服务
& $dsh --profile scratch --dump-config | Select-String "dsh-auto-archive"

# 5) 收尾：删掉整个临时 DSH_HOME（不影响真实环境）
Remove-Item -Recurse -Force (Join-Path $env:LOCALAPPDATA "Temp\dsh-e2e-home")
```

安装后 profile 的 `package.json` 会多出 `dsh-auto-archive` 依赖与 `dsh.profile.bundles` 条目。

实测提示：

- 安装路径含中文（`file:D:/…`）在多数环境可行；若 `pnpm add` 对非 ASCII 路径报错，改用 §4 的 tgz 方案。
- DSH `0.4.0-rc.2` 的 WebServer 路由默认要求认证；插件 API 在真实宿主上由浏览器同源请求自动带 Cookie。
  脚本或测试访问时需要先通过 `/connect` 换取 Cookie（见 `e2e/issue1-real-host.mjs`）。

### 1.1 卸载（scratch profile）

```powershell
& $dsh plugin --profile scratch remove dsh-auto-archive
```

若 CLI 的 `remove` 异常，可手工编辑 profile 的 `package.json`，删掉 `dependencies` 里的条目和
`dsh.profile.bundles` 里的名字，再跑 `& $dsh plugin --profile scratch install`。

---

## 2. 方式 B：真实 desktop profile

desktop profile 由 DSH Desktop 应用管理。安全顺序：

1. **完全退出 DSH Desktop**（托盘也要退），确认进程不在：`Get-Process | Where-Object Name -like "*DeepSeek*"`。
2. 备份 profile 清单（**只备份、不修改**）：
   ```powershell
   Copy-Item "$env:USERPROFILE\.dsh\profiles\desktop\package.json" "$env:USERPROFILE\.dsh\profiles\desktop\package.json.bak-autoarchive"
   Copy-Item "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml" "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml.bak-autoarchive"
   ```
3. 安装（CLI 不需要 GUI 在跑）：
   ```powershell
   & $dsh plugin --profile desktop add "file:D:/path/to/dsh-auto-archive"
   ```
4. 验证配置层（不启动 GUI）：
   ```powershell
   & $dsh --profile desktop --dump-config | Select-String "dsh-auto-archive"
   ```
5. 启动 DSH Desktop → 设置页应出现「自动归档」；打开插件面板，先点**预览**（dryRun），确认候选合理，再执行。

> **实测**：应用运行中用 DSH 插件管理器的安装动作（`file:` 规格）即可，返回 `application: applied`，
> 宿主直接挂载新插件、`/dsh-auto-archive/api/state` 立刻可用；设置页需刷新一次（Ctrl+R）才加载新的 client bundle。
> 也可以从 GitHub 安装：`dsh plugin --profile desktop add github:StanElka/dsh-auto-archive`。

### 2.1 回滚（真实 profile）

```powershell
# 1) 退出 DSH Desktop
# 2) 从 profile 清单里移除（优先用 CLI；失败则手改 package.json，见 §1.1）
& $dsh plugin --profile desktop remove dsh-auto-archive
# 3) 重建依赖
& $dsh plugin --profile desktop install
# 4) 若手改过，或 CLI 行为异常：直接还原备份
Copy-Item "$env:USERPROFILE\.dsh\profiles\desktop\package.json.bak-autoarchive" "$env:USERPROFILE\.dsh\profiles\desktop\package.json" -Force
Copy-Item "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml.bak-autoarchive" "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml" -Force
# 5) 重启 DSH Desktop
```

**回滚不会丢用户数据**：插件只写自己的 `<DSH_HOME>/auto-archive/`，归档状态写 DSH 的 workspace 存储（标准 schema 字段，卸载后 DSH 照常读）。
**已归档的会话不会自动恢复**；如需恢复，在插件面板点「恢复」或在卸载前先恢复。

### 2.2 卸载后的残留（可安全删除）

```
<DSH_HOME>/auto-archive/config.json
<DSH_HOME>/auto-archive/state.json
```

> 这些是插件自有文件；删除不影响 DSH。**当前版本不会删除 `<DSH_HOME>/storages/session_projcache/` 下的任何文件**
> （Issue #1 起缓存清理已暂停以保护会话标题）；排查或回滚时也请不要手动批量删除它们。

---

## 3. 运行期验证清单

```powershell
# a) 插件是否在 profile 里
Get-Content "$env:USERPROFILE\.dsh\profiles\desktop\package.json" | Select-String "dsh-auto-archive"

# b) 配置层是否合成
& $dsh --profile desktop --dump-config | Select-String "dsh-auto-archive"

# c) 插件自有目录是否创建（首次启动后）
Get-ChildItem "$env:USERPROFILE\.dsh\auto-archive"

# d) 投影缓存数量应保持不变（Issue #1 起清理已暂停，不再删除整条投影记录）
(Get-ChildItem "$env:USERPROFILE\.dsh\storages\session_projcache\sessions\*.json").Count

# e) transcript 完整性（执行前后对比，应完全一致）
Get-ChildItem "$env:USERPROFILE\.dsh\sessions" -Recurse -Filter "session.v4.jsonl.zstd" |
  Get-FileHash -Algorithm SHA256 | Sort-Object Path | Format-Table -AutoSize
```

> d) 与 e) 是 Issue #1 修复后的验收方式：**投影缓存文件与 transcript 哈希在执行前后都应不变**
> （0.1.0 时代「只删 projcache json」的验收标准已废弃）。

---

## 4. 非 ASCII 路径的替代安装法（失败时用）

若 `pnpm add file:<含中文路径>` 失败，可以先打成 tgz 放到纯 ASCII 路径再装：

```powershell
cd <repo>
pnpm pack
# 产出 dsh-auto-archive-0.3.0.tgz（在当前目录）

Copy-Item ".\dsh-auto-archive-0.3.0.tgz" "$env:TEMP\dsh-auto-archive-0.3.0.tgz"
& $dsh plugin --profile desktop add "file:$env:TEMP\dsh-auto-archive-0.3.0.tgz"
```

> `pnpm pack` 会按 `files` 字段打包仓库根目录（`index.js`、`client.js`、`lib`、`cordis.patch.yml`、README、LICENSE 等）。

---

## 5. 已知限制

1. **desktop profile 是应用独占的**：运行中手改 `package.json` 可能被应用覆盖；必须在应用退出时安装。
2. **client bundle 的生效需要重启 + 刷新页面**：host 端 patch 在启动时合成；client 端 `/plugins` 路由在 boot 时注册。
3. **安装的 host 代码在 in-process 运行、位于 workspace sandbox 之外**，插件代码质量直接影响宿主稳定性 —— 本插件对外异常均已捕获并记录日志。
4. **不要用 `dsh --profile desktop --dump-config` 之外的 CLI 直接启动 desktop profile**：desktop 由 GUI 独占管理，CLI 启动可能抢端口/锁。
5. **回滚后 workspace 的归档状态保留**：这是 DSH 官方数据，插件卸载不会也不应清理。
6. **投影缓存清理已暂停（Issue #1）**：旧配置里的 `cacheCleanup.enabled=true` 仍原样保留但不会执行删除；缓存候选仅作为预览展示。
