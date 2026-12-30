#!/usr/bin/env node
/**
 * Issue #1 真实 DSH 临时 profile 回归（需本机有 DSH CLI，手动运行）
 *
 * 依据 Issue #1 最新评论（https://github.com/StanElka/dsh-auto-archive/issues/1#issuecomment-8151288179）：
 * 报告者在 commit 92c2adb、30 天清理阈值下实测「归档 9 条会话、删除 41 条投影缓存」，
 * 41 条原始日志标题全部保留，但 DSH 冷会话列表只读投影缓存，缺失时显示 Untitled。
 *
 * 本脚本在临时 DSH_HOME + scratch profile 里用真实 DSH 验证修复后的行为；已实测：
 *   - DSH 0.4.0-rc.2（最新版：sessionProjections.getProjectionsFromCache + Workspace environments）
 *   - DSH 0.3.0-rc.5
 *   - DSH 0.2.2-rc.5（Issue 报告环境：sessionProjectionCache.cachedSnapshot + Workspace.path）
 * 脚本按服务形状自动选择读取路径，同一份用例在三个版本上运行：
 *   - 旧配置 cacheCleanup.enabled=true, unusedDays=30, maxOperationsPerRun=50；
 *   - 41 条已归档会话（闲置 40 天，清理候选）+ 9 条未归档会话（闲置 20 天，自动归档候选），共 50 条；
 *   - 连续运行两轮，并在轮次之间/之后完全退出并冷启动 DSH；每次冷启动先调 session/list
 *     （不打开任何会话详情），断言 50 条标题仍是缓存的唯一标题、不是 Untitled；
 *   - 第一轮归档 9 条、cachePurged=[]、41 条 skipped(cache-cleanup-paused)；
 *   - transcript 与 projcache 哈希从始至终不变；config.json 旧值保持原样；
 *   - 另在临时 profile 数据上验证「无表中删 API 时的单文件回退入口」不会删 projcache
 *     （完整两轮回退流程另见 e2e/issue1-regression.mjs）。
 *
 * 准备 DSH CLI（任选 0.2.2-rc.5 / 0.3.0-rc.5 / 0.4.0-rc.2；本机测试示例）：
 *   npm install --prefix %TEMP%\dsh-regression-040 @deepseek-ai/dsh@0.4.0-rc.2
 *   $env:DSH_CLI = "$env:TEMP\dsh-regression-040\node_modules\@deepseek-ai\dsh\lib\bin.js"
 *   node e2e/issue1-real-host.mjs
 *
 * 可选：--keep 保留临时目录（失败时也会保留并打印路径）；--dsh-cli <path> 指定 CLI。
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')

const DAY = 24 * 60 * 60 * 1000
const CACHE_COUNT = 41
const ARCHIVE_COUNT = 9
const CACHE_AGE_DAYS = 40
const ARCHIVE_AGE_DAYS = 20
const LEGACY_IDLE_DAYS = 14
const LEGACY_UNUSED_DAYS = 30
const MAX_OPERATIONS = 50

const KEEP = process.argv.includes('--keep')
function argValue(flag) {
  const index = process.argv.indexOf(flag)
  return index >= 0 ? process.argv[index + 1] : undefined
}

let checks = 0
function ok(message) {
  checks += 1
  console.log(`  ✓ ${message}`)
}
function assertOk(condition, message) {
  assert.ok(condition, message)
  ok(message)
}
function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}
function pad2(value) {
  return String(value).padStart(2, '0')
}

async function pathExists(target) {
  try {
    await fsp.stat(target)
    return true
  } catch {
    return false
  }
}

async function findPluginDir() {
  for (const candidate of [path.join(REPO, 'plugin'), REPO]) {
    try {
      const pkg = JSON.parse(await fsp.readFile(path.join(candidate, 'package.json'), 'utf8'))
      if (pkg.name === 'dsh-auto-archive') return candidate
    } catch {
      /* try next */
    }
  }
    throw new Error(`找不到 dsh-auto-archive 插件包根目录（repo=${REPO}）`)
}

function resolveDshCli() {
  const fromArg = argValue('--dsh-cli')
  const candidates = [
    fromArg,
    process.env.DSH_CLI,
    // 本机 desktop 自带 CLI（版本过新时会在版本检查处给出明确提示）
    'D:/programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd',
    'D:/programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cjs',
  ].filter((value) => typeof value === 'string' && value !== '')
  for (const candidate of candidates) {
    return candidate
  }
  throw new Error('未找到 DSH CLI：请设置 DSH_CLI 或传 --dsh-cli')
}

function runSync(command, args, { env, timeout = 180000 } = {}) {
  const result = spawnSync(command, args, {
    env: env ?? process.env,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  })
  if (result.error) throw result.error
  return result
}

function assertSupportedDshVersion(versionText) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(versionText)
  if (!match) throw new Error(`无法识别 DSH 版本：${versionText.trim()}`)
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major !== 0 || minor < 2 || minor > 4) {
    throw new Error(
      `本回归针对 DSH 0.2.x/0.3.x/0.4.x（插件 engines 要求 >=0.2.2-rc.5 <0.5.0-0）；` +
      `当前 CLI 版本 ${versionText.trim()} 不受支持。请设置 DSH_CLI 指向 0.2.2-rc.5、0.3.x 或 0.4.0-rc.2。`,
    )
  }
}

async function hashTree(root) {
  const rows = []
  async function walk(dir) {
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) rows.push(`${path.relative(root, full).split(path.sep).join('/')}=${sha256(await fsp.readFile(full))}`)
    }
  }
  await walk(root)
  return rows.join('\n')
}

async function findSessionLogs(home) {
  const map = new Map()
  const root = path.join(home, 'sessions')
  async function walk(dir) {
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile() && /^session(?:\.v\d+)?\.jsonl$/.test(entry.name)) {
        map.set(path.basename(dir), full)
      }
    }
  }
  await walk(root)
  return map
}

/**
 * 投影缓存的 write-behind 默认每 5 秒落盘一次（writeEveryEvents/writeIntervalMs）；
 * 会话日志的最后一笔也可能还在句柄队列里。等待全部 50 条会话日志与标题行都落盘后再停 host，
 * 避免「kill host 太早」把测试本身变成缺文件。
 */
async function waitForMaterialized(home, sessions, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  let missingLogs = []
  let missingTitles = []
  for (;;) {
    const logs = await findSessionLogs(home)
    missingLogs = []
    missingTitles = []
    for (const session of sessions) {
      if (!logs.has(session.id)) missingLogs.push(session.id)
      const projectionFile = path.join(home, 'storages', 'session_projcache', 'sessions', `${session.id}.json`)
      try {
        const document = JSON.parse(await fsp.readFile(projectionFile, 'utf8'))
        if (document?.record?.rows?.title?.val !== session.title) missingTitles.push(session.id)
      } catch {
        missingTitles.push(session.id)
      }
    }
    if (missingLogs.length === 0 && missingTitles.length === 0) return
    if (Date.now() > deadline) {
      throw new Error(
        `等待会话日志/投影缓存落盘超时：缺日志 ${missingLogs.length} 条（${missingLogs.slice(0, 3).join(', ')}），` +
        `缺标题 ${missingTitles.length} 条（${missingTitles.slice(0, 3).join(', ')}）`,
      )
    }
    await sleep(300)
  }
}

/** 把明文 v4 日志和投影缓存里的身份时间改老，让插件按 mtime/createdAt 判定闲置天数。 */
async function backdateSession({ logFile, projectionFile }, ageDays, nowMs) {
  const targetCreatedAt = nowMs - ageDays * DAY
  const text = await fsp.readFile(logFile, 'utf8')
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  const header = JSON.parse(lines[0])
  if (typeof header.createdAt !== 'number') throw new Error(`会话日志头缺少 createdAt：${logFile}`)
  const delta = targetCreatedAt - header.createdAt
  header.createdAt = targetCreatedAt
  const rewritten = [JSON.stringify(header)]
  for (const line of lines.slice(1)) {
    const event = JSON.parse(line)
    if (typeof event.time === 'number') event.time += delta
    rewritten.push(JSON.stringify(event))
  }
  await fsp.writeFile(logFile, rewritten.join('\n') + '\n', 'utf8')
  const oldDate = new Date(targetCreatedAt)
  await fsp.utimes(logFile, oldDate, oldDate)

  const projection = JSON.parse(await fsp.readFile(projectionFile, 'utf8'))
  if (!projection.record?.identity) throw new Error(`投影缓存缺少 identity：${projectionFile}`)
  projection.record.identity.createdAt = targetCreatedAt
  await fsp.writeFile(projectionFile, JSON.stringify(projection), 'utf8')
}

function createHostManager({ cli, home, patchFile }) {
  let active = null
  async function start(label) {
    const child = spawn(
      process.execPath,
      [cli, '--profile', 'issue1', '--patch', patchFile, '--no-open', '--host', '127.0.0.1', '--port', '0'],
      {
        env: { ...process.env, DSH_HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    const exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })

    let match
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      match = /dsh web: (http:\/\/127\.0\.0\.1:\d+)\/\?token=([A-Za-z0-9_-]+)/.exec(stdout)
      if (match !== null) break
      if (child.exitCode !== null) {
        throw new Error(`[${label}] DSH host 提前退出（code=${child.exitCode}）\nstdout:\n${stdout}\nstderr:\n${stderr}`)
      }
      await sleep(100)
    }
    if (match === null) {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      throw new Error(`[${label}] 等待 DSH web URL 超时\nstdout:\n${stdout}\nstderr:\n${stderr}`)
    }
    const base = match[1]
    const token = match[2]

    // 用 launch token 换 API cookie（真实客户端的认证路径）。
    const connect = await fetch(`${base}/connect?token=${token}&interactions=none`, { redirect: 'manual' })
    const setCookies = typeof connect.headers.getSetCookie === 'function'
      ? connect.headers.getSetCookie()
      : [connect.headers.get('set-cookie')]
    const cookie = String(setCookies[0] ?? '').split(';')[0]
    if (cookie === '') throw new Error(`[${label}] /connect 未返回 cookie (status=${connect.status})`)

    let rpcSeq = 0
    async function rpc(method, args) {
      const rpcId = `issue1-${label}-${(++rpcSeq).toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      const response = await fetch(`${base}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      })
      const text = await response.text()
      let json
      try {
        json = JSON.parse(text)
      } catch {
        throw new Error(`[${label}] ${method} 非 JSON 响应 (HTTP ${response.status}): ${text.slice(0, 500)}`)
      }
      if (json?.result?.ok !== true) {
        throw new Error(`[${label}] ${method} 失败: ${JSON.stringify(json?.result?.error ?? json)}`)
      }
      return json.result.value
    }

    async function pluginJson(pathname, { method = 'GET', body } = {}) {
      const response = await fetch(`${base}${pathname}`, {
        method,
        // DSH 0.2.2+ 的 WebServer 路由默认要求认证（0.4.0-rc.2 同样）；带上 /connect 换来的 Cookie。
        headers: { 'content-type': 'application/json', cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await response.text()
      let json
      try {
        json = JSON.parse(text)
      } catch {
        json = undefined
      }
      return { status: response.status, json, text }
    }

    // 等插件路由就绪（host 打印 URL 后插件可能还在加载）。
    let stateReady = false
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const probe = await pluginJson('/dsh-auto-archive/api/state')
        if (probe.status === 200 && probe.json?.ok === true) {
          stateReady = true
          break
        }
      } catch {
        /* retry */
      }
      await sleep(100)
    }
    if (!stateReady) {
      throw new Error(`[${label}] dsh-auto-archive API 未就绪（路由未注册？）\nstdout:\n${stdout}\nstderr:\n${stderr}`)
    }

    const host = {
      child,
      base,
      token,
      rpc,
      pluginJson,
      stdout: () => stdout,
      stderr: () => stderr,
      async stop() {
        if (active === host) active = null
        if (child.exitCode !== null) return
        try {
          child.kill()
        } catch {
          /* ignore */
        }
        const settled = await Promise.race([exitPromise.then(() => 'exited'), sleep(5000).then(() => 'timeout')])
        if (settled === 'timeout') {
          if (process.platform === 'win32') {
            spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
          } else {
            try {
              process.kill(child.pid, 'SIGKILL')
            } catch {
              /* ignore */
            }
          }
          await Promise.race([exitPromise, sleep(3000)])
        }
      },
    }
    active = host
    return host
  }

  return {
    start,
    async stopActive() {
      if (active !== null) await active.stop()
    },
  }
}

async function assertCachedTitles(host, expected, stage) {
  const value = await host.rpc('session/list', { _request: {} })
  const items = Array.isArray(value?.items) ? value.items : []
  assertOk(items.length === expected.length, `${stage}：session/list 返回 ${expected.length} 条（实际 ${items.length}）`)
  const byId = new Map(items.map((item) => [item.sessionId, item]))
  let missing = 0
  let notCached = 0
  let wrong = 0
  for (const session of expected) {
    const item = byId.get(session.id)
    if (item === undefined) {
      missing += 1
      continue
    }
    if (item.projections?.kind !== 'cached') notCached += 1
    if (item.projections?.values?.title !== session.title) wrong += 1
  }
  assertOk(missing === 0, `${stage}：50 条会话都在列表里（缺失 ${missing}）`)
  assertOk(notCached === 0, `${stage}：50 条都带 projections.kind="cached"（非 cached ${notCached}）`)
  assertOk(wrong === 0, `${stage}：50 条标题全部匹配且不是 Untitled（不匹配 ${wrong}）`)
}

async function run() {
  const dshCliArg = resolveDshCli()
  // 若默认候选是 .cmd 或不存在，交给错误提示；spawnSync node 需要真实可执行文件路径。
  if (!(await pathExists(dshCliArg)) && !dshCliArg.endsWith('.cmd')) {
    throw new Error(`DSH CLI 不存在：${dshCliArg}`)
  }
  const cli = dshCliArg
  const isCmd = cli.toLowerCase().endsWith('.cmd')
  if (isCmd) {
    throw new Error('DSH_CLI 请指向 DSH 包内的 lib/bin.js，以便用 node 直接启动（不要传 .cmd 包装器）。')
  }
  const pluginDir = await findPluginDir()
  const version = runSync(process.execPath, [cli, '--version'], { timeout: 60000 })
  if (version.status !== 0) throw new Error(`dsh --version 失败: ${version.stderr || version.stdout}`)
  const versionText = String(version.stdout).trim()
  console.log(`[issue1-real-host] DSH CLI = ${cli}\n[issue1-real-host] version = ${versionText}`)
  assertSupportedDshVersion(versionText)

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-auto-archive-issue1-real-'))
  const home = path.join(root, 'home')
  const workspaceDir = path.join(root, 'workspace')
  const patchFile = path.join(root, 'no-zstd.yml')
  const env = { ...process.env, DSH_HOME: home }
  let manager
  let failed = false
  console.log(`[issue1-real-host] temp root = ${root}`)

  try {
    await fsp.mkdir(home, { recursive: true })
    await fsp.mkdir(workspaceDir, { recursive: true })
    // 明文 JSONL 让回归可以安全地回拨会话创建时间/事件时间（等价于 40/20 天前创建的会话），
    // 不改真实用户数据；profile 是全新的 scratch profile。
    await fsp.writeFile(
      patchFile,
      [
        '- id: session-persistence-jsonl',
        '  config:',
        "    root: !!js dshHomePath('sessions')",
        '    compression: none',
        '',
      ].join('\n'),
      'utf8',
    )

    // 1) 初始化临时 profile 并安装本地插件
    const init = runSync(
      process.execPath,
      [cli, '--profile', 'issue1', '--from-default-profile', 'web', '--dump-config'],
      { env },
    )
    if (init.status !== 0) throw new Error(`初始化 scratch profile 失败:\n${init.stdout}\n${init.stderr}`)
    ok('临时 DSH_HOME + scratch profile issue1 已创建')
    const fileSpec = `file:${pluginDir.replace(/\\/g, '/')}`
    const install = runSync(
      process.execPath,
      [cli, 'plugin', '--profile', 'issue1', 'add', fileSpec],
      { env },
    )
    if (install.status !== 0) throw new Error(`安装插件到 scratch profile 失败:\n${install.stdout}\n${install.stderr}`)
    ok(`插件已安装到临时 profile（${fileSpec}）`)

    // 2) 写入报告者同型旧配置（cacheCleanup.enabled=true / unusedDays=30）
    await fsp.mkdir(path.join(home, 'auto-archive'), { recursive: true })
    const configFile = path.join(home, 'auto-archive', 'config.json')
    const legacyConfig = {
      version: 1,
      autoArchive: { enabled: true, idleDays: LEGACY_IDLE_DAYS, checkIntervalMinutes: 30 },
      cacheCleanup: { enabled: true, unusedDays: LEGACY_UNUSED_DAYS },
      protect: { pinnedSessions: true, worktrees: true, sessionIds: [], workspaces: [] },
      limits: { maxOperationsPerRun: MAX_OPERATIONS },
      dryRun: false,
    }
    await fsp.writeFile(configFile, JSON.stringify(legacyConfig, null, 2), 'utf8')
    ok('旧配置 cacheCleanup.enabled=true, unusedDays=30, maxOperationsPerRun=50 已写入临时 profile')

    manager = createHostManager({ cli, home, patchFile })

    // 3) 用真实 DSH RPC 创建 41 条已归档 + 9 条未归档会话，并给每条设置唯一标题
    const nonce = `R${Date.now().toString(36).toUpperCase()}`
    const cacheSessions = []
    const archiveSessions = []
    let host = await manager.start('create')
    for (let index = 0; index < CACHE_COUNT; index += 1) {
      const title = `ISSUE1-CACHE-TITLE-${pad2(index)}-${nonce}`
      const created = await host.rpc('session/create', { request: { cwd: workspaceDir } })
      await host.rpc('session/rename', { request: { sessionId: created.sessionId, title } })
      await host.rpc('workspace/archiveSession', { request: { sessionId: created.sessionId } })
      cacheSessions.push({ id: created.sessionId, title })
    }
    for (let index = 0; index < ARCHIVE_COUNT; index += 1) {
      const title = `ISSUE1-ARCHIVE-TITLE-${pad2(index)}-${nonce}`
      const created = await host.rpc('session/create', { request: { cwd: workspaceDir } })
      await host.rpc('session/rename', { request: { sessionId: created.sessionId, title } })
      archiveSessions.push({ id: created.sessionId, title })
    }
    const allSessions = [...cacheSessions, ...archiveSessions]
    ok(`真实 DSH 已创建 ${allSessions.length} 条会话（41 已归档 + 9 未归档），标题均为唯一值`)
    await waitForMaterialized(home, allSessions)
    ok('50 条会话日志与投影缓存标题行已全部落盘（等待 write-behind 完成）')
    await host.stop()

    // 4) 完全退出后回拨时间：cache 40 天前、archive 20 天前；同时同步投影缓存 identity。
    const logs = await findSessionLogs(home)
    const nowMs = Date.now()
    for (const session of cacheSessions) {
      const logFile = logs.get(session.id)
      const projectionFile = path.join(home, 'storages', 'session_projcache', 'sessions', `${session.id}.json`)
      if (logFile === undefined || !(await pathExists(projectionFile))) {
        throw new Error(`会话 ${session.id} 的日志或投影缓存缺失（log=${logFile}）`)
      }
      await backdateSession({ logFile, projectionFile }, CACHE_AGE_DAYS, nowMs)
    }
    for (const session of archiveSessions) {
      const logFile = logs.get(session.id)
      const projectionFile = path.join(home, 'storages', 'session_projcache', 'sessions', `${session.id}.json`)
      if (logFile === undefined || !(await pathExists(projectionFile))) {
        throw new Error(`会话 ${session.id} 的日志或投影缓存缺失（log=${logFile}）`)
      }
      await backdateSession({ logFile, projectionFile }, ARCHIVE_AGE_DAYS, nowMs)
    }
    ok('41 条缓存候选回拨到 40 天前，9 条自动归档候选回拨到 20 天前')

    const transcriptHashBefore = await hashTree(path.join(home, 'sessions'))
    const projcacheHashBefore = await hashTree(path.join(home, 'storages', 'session_projcache'))

    // 5) 冷启动 #1：先看会话列表（不打开任何会话）
    host = await manager.start('cold-0')
    await assertCachedTitles(host, allSessions, '冷启动 0')
    const state0 = await host.pluginJson('/dsh-auto-archive/api/state')
    assertOk(state0.status === 200 && state0.json?.ok === true, 'GET /api/state → 200 ok')
    assertOk(state0.json?.config?.cacheCleanup?.enabled === true, '旧配置 cacheCleanup.enabled=true 原样读入')
    assertOk(state0.json?.config?.cacheCleanup?.unusedDays === LEGACY_UNUSED_DAYS, '旧配置 unusedDays=30 原样读入')
    assertOk(state0.json?.cacheCleanupPaused === true, 'state 标记 cacheCleanupPaused=true')
    assertOk(state0.json?.counts?.stored === 50 && state0.json?.counts?.archived === 41, 'counts: stored=50 / archived=41')
    assertOk(state0.json?.counts?.eligibleArchive === 9 && state0.json?.counts?.eligibleCache === 41, 'counts: eligibleArchive=9 / eligibleCache=41')
    const sessionsApi0 = await host.pluginJson('/dsh-auto-archive/api/sessions?limit=200')
    const apiSessions0 = sessionsApi0.json?.sessions ?? []
    const expectedById = new Map(allSessions.map((session) => [session.id, session.title]))
    assertOk(
      sessionsApi0.status === 200 && apiSessions0.length === 50,
      `插件 /api/sessions 返回全部 50 条（实际 ${apiSessions0.length}）`,
    )
    assertOk(
      apiSessions0.every((row) => expectedById.get(row.id) === row.title),
      '插件侧标题解析全部正确（0.4 走 sessionProjections，旧版走 cachedSnapshot/文件）',
    )

    // 6) 第一轮
    const run1 = await host.pluginJson('/dsh-auto-archive/api/run', { method: 'POST', body: { dryRun: false } })
    assertOk(run1.status === 200 && run1.json?.ok === true, '第 1 轮 POST /api/run → 200 ok')
    const run1Result = run1.json ?? {}
    assertOk(run1Result.archived?.length === ARCHIVE_COUNT, `第 1 轮归档 9 条会话（实际 ${run1Result.archived?.length}）`)
    const run1ArchivedIds = (run1Result.archived ?? []).map((item) => item.id).sort()
    assertOk(JSON.stringify(run1ArchivedIds) === JSON.stringify(archiveSessions.map((s) => s.id).sort()), '第 1 轮归档的正好是 9 条未归档候选')
    assertOk((run1Result.cachePurged ?? []).length === 0, `第 1 轮 cachePurged 为空（实际 ${(run1Result.cachePurged ?? []).length}）`)
    const run1PausedIds = (run1Result.skipped ?? []).filter((item) => item.reason === 'cache-cleanup-paused').map((item) => item.id).sort()
    assertOk(JSON.stringify(run1PausedIds) === JSON.stringify(cacheSessions.map((s) => s.id).sort()), '第 1 轮 41 条清理候选全部记为 cache-cleanup-paused')
    assertOk((run1Result.errors ?? []).length === 0, '第 1 轮 errors 为空')
    const stateAfterRun1 = await host.pluginJson('/dsh-auto-archive/api/state')
    assertOk(stateAfterRun1.json?.counts?.archived === 50, `第 1 轮后 counts.archived === 50（实际 ${stateAfterRun1.json?.counts?.archived}）`)
    await host.stop()

    // 7) 冷启动 #2：先看列表，再跑第二轮
    host = await manager.start('cold-1')
    await assertCachedTitles(host, allSessions, '第 1 轮后冷启动')
    const run2 = await host.pluginJson('/dsh-auto-archive/api/run', { method: 'POST', body: { dryRun: false } })
    assertOk(run2.status === 200 && run2.json?.ok === true, '第 2 轮 POST /api/run → 200 ok')
    assertOk((run2.json?.archived ?? []).length === 0, '第 2 轮没有新的归档')
    assertOk((run2.json?.cachePurged ?? []).length === 0, '第 2 轮 cachePurged 为空')
    const run2PausedIds = (run2.json?.skipped ?? []).filter((item) => item.reason === 'cache-cleanup-paused').map((item) => item.id).sort()
    assertOk(JSON.stringify(run2PausedIds) === JSON.stringify(cacheSessions.map((s) => s.id).sort()), '第 2 轮仍有 41 条 cache-cleanup-paused')
    await host.stop()

    // 8) 冷启动 #3：再次先看列表（仍未打开任何会话）
    host = await manager.start('cold-2')
    await assertCachedTitles(host, allSessions, '第 2 轮后冷启动')
    const stateFinal = await host.pluginJson('/dsh-auto-archive/api/state')
    assertOk(stateFinal.json?.counts?.archived === 50, '两轮后 counts.archived === 50')
    await host.stop()

    // 9) 原始日志与投影缓存字节级不变
    assertOk((await hashTree(path.join(home, 'sessions'))) === transcriptHashBefore, '两轮 + 三次冷启动后 transcript 树哈希不变')
    assertOk((await hashTree(path.join(home, 'storages', 'session_projcache'))) === projcacheHashBefore, '两轮 + 三次冷启动后投影缓存树哈希不变')
    let rawTitlesMissing = 0
    for (const session of allSessions) {
      const text = await fsp.readFile(logs.get(session.id), 'utf8')
      if (!text.includes(session.title)) rawTitlesMissing += 1
    }
    assertOk(rawTitlesMissing === 0, `50 条原始 v4 日志里的标题事件全部保留（缺失 ${rawTitlesMissing}）`)

    const configDisk = JSON.parse(await fsp.readFile(configFile, 'utf8'))
    assertOk(configDisk.cacheCleanup?.enabled === true && configDisk.cacheCleanup?.unusedDays === LEGACY_UNUSED_DAYS, '磁盘 config.json 仍保留旧值 enabled=true / unusedDays=30')
    const stateDisk = JSON.parse(await fsp.readFile(path.join(home, 'auto-archive', 'state.json'), 'utf8'))
    assertOk(stateDisk.history?.length === 2, `state.json 记录 2 轮历史（实际 ${stateDisk.history?.length}）`)

    // 10) 单文件回退入口（无表 API 时）在同一个临时 profile 数据上验证不删除
    const { purgeProjectionCache } = await import(pathToFileURL(path.join(pluginDir, 'lib', 'run.js')).href)
    const fallbackId = cacheSessions[0].id
    const fallbackFile = path.join(home, 'storages', 'session_projcache', 'sessions', `${fallbackId}.json`)
    const beforeFallback = sha256(await fsp.readFile(fallbackFile))
    const outcome = await purgeProjectionCache({ getServices: () => ({}) }, fallbackId)
    assertOk(
      outcome?.purged === false && outcome?.method === 'paused' && outcome?.reason === 'cache-cleanup-paused',
      '无表 API 的回退入口返回 paused（不删除）',
    )
    assertOk(await pathExists(fallbackFile), '回退入口调用后 projcache json 仍然存在')
    assertOk(sha256(await fsp.readFile(fallbackFile)) === beforeFallback, '回退入口调用后 projcache json 哈希不变')
    ok('真实宿主表 API 路径 + 无表 API 单文件回退入口均已验证')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      await manager?.stopActive()
    } catch {
      /* ignore */
    }
    if (KEEP || failed) {
      console.log(`[issue1-real-host] 保留临时目录：${root}`)
    } else {
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
    }
  }
}

run()
  .then(() => {
    console.log(`\n[issue1-real-host] ${checks} 项断言通过`)
  })
  .catch((error) => {
    console.error('\n[issue1-real-host] 失败：', error)
    process.exitCode = 1
  })
