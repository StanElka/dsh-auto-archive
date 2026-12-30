#!/usr/bin/env node
/**
 * Issue #1 规模回归测试（假宿主，不启动 DSH、不碰真实 ~/.dsh）
 *
 * 依据 Issue #1 最新评论（https://github.com/StanElka/dsh-auto-archive/issues/1#issuecomment-8151288179）：
 * 报告者在 commit 92c2adb、30 天清理阈值下实测「归档 9 条会话、删除 41 条投影缓存」，
 * 41 条原始日志标题全部保留，但 DSH 冷会话列表只读投影缓存，缺失时显示 Untitled。
 *
 * 本脚本用真实 index.js 的 apply()、真实 node:http、真实临时磁盘布局，在**临时 profile**
 * 目录里分别覆盖旧实现的两条删除路径：
 *   A. 表 API 路径：sessionProjectionCache.requireTable().delete(id)
 *   B. 单文件回退路径：没有 sessionProjectionCache 服务时删除 <id>.json
 *
 * 两个场景都保留旧配置 cacheCleanup.enabled=true、unusedDays=30，创建 41 条已归档的清理候选
 * 和 9 条未归档的自动归档候选（共 50 条，正好是报告者一轮 50 次操作上限对应的数量），
 * 连续运行两轮，并在轮次之间/之后做「冷启动」（销毁插件实例与 HTTP 服务，仅从同一磁盘目录重新 apply），
 * 每次冷启动后先模拟 DSH 的冷会话列表（只读投影缓存，不打开任何会话），断言标题都不丢失。
 *
 * 运行：node e2e/issue1-regression.mjs
 * 退出码 0 = 全绿。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, promises as fsp, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PLUGIN_ROOT = existsSync(path.join(REPO, 'plugin', 'index.js')) ? path.join(REPO, 'plugin') : REPO
const PLUGIN_ENTRY = path.join(PLUGIN_ROOT, 'index.js')

const DAY = 24 * 60 * 60 * 1000
/** 固定「现在」，与单测/fake-host-e2e 保持一致。 */
const NOW = Date.UTC(2026, 0, 1)

const CACHE_COUNT = 41
const ARCHIVE_COUNT = 9
const CACHE_AGE_DAYS = 40 // >= cacheCleanup.unusedDays (30)
const ARCHIVE_AGE_DAYS = 20 // >= autoArchive.idleDays (14), < 30：归档后第二轮也不是清理候选
const LEGACY_IDLE_DAYS = 14
const LEGACY_UNUSED_DAYS = 30
const MAX_OPERATIONS = 50

let checks = 0
function ok(message) {
  checks += 1
  console.log(`  ✓ ${message}`)
}
function assertOk(condition, message) {
  assert.ok(condition, message)
  ok(message)
}
function pad2(value) {
  return String(value).padStart(2, '0')
}

/** 复刻内核 encodeSegment（与 sessions.js 一致）。 */
function encodeSegment(text) {
  const value = String(text)
  if (value === '.') return '~002E'
  if (value === '..') return '~002E~002E'
  let out = ''
  for (const char of value) {
    out += /[A-Za-z0-9._-]/.test(char) ? char : `~${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

async function writeJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, JSON.stringify(value, null, 2))
}

async function readJsonFile(file) {
  return JSON.parse(await fsp.readFile(file, 'utf8'))
}

/** 递归哈希一棵目录树（相对路径 + 内容），用于断言数据未被改动。 */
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
      else if (entry.isFile()) {
        rows.push(`${path.relative(root, full).split(path.sep).join('/')}=${sha256(await fsp.readFile(full))}`)
      }
    }
  }
  await walk(root)
  return rows.join('\n')
}

function createNoopTimers() {
  const handle = () => ({ unref() {} })
  return {
    setTimeout: () => handle(),
    clearTimeout: () => {},
    setInterval: () => handle(),
    clearInterval: () => {},
  }
}

/** 最小假 webServer：真实 node:http + exact/prefix 路由。 */
function createFakeWebServer() {
  const exact = new Map()
  const prefixes = []
  const server = createServer(async (req, res) => {
    const url = new URL(String(req.url ?? '/'), 'http://127.0.0.1')
    let handler = exact.get(url.pathname)
    if (handler === undefined) {
      const match = [...prefixes]
        .sort((a, b) => b.path.length - a.path.length)
        .find((entry) => url.pathname === entry.path || url.pathname.startsWith(`${entry.path}/`))
      handler = match?.handler
    }
    if (handler === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('no route')
      return
    }
    try {
      await handler(req, res)
    } catch {
      if (!res.headersSent) {
        res.writeHead(400)
        res.end('bad request')
      } else {
        res.destroy()
      }
    }
  })
  const webServer = {
    register(route) {
      if (route.kind === 'exact') {
        exact.set(route.path, route.handler)
        return () => exact.delete(route.path)
      }
      if (route.kind === 'prefix') {
        const entry = { path: route.path, handler: route.handler }
        prefixes.push(entry)
        return () => {
          const index = prefixes.indexOf(entry)
          if (index >= 0) prefixes.splice(index, 1)
        }
      }
      throw new Error(`unknown route kind: ${route.kind}`)
    },
  }
  return { server, webServer }
}

function createFakeCtx(services) {
  const effects = []
  const logs = []
  const ctx = {
    logs,
    effects,
    logger: {
      info: (message) => logs.push({ level: 'info', message: String(message) }),
      warn: (message) => logs.push({ level: 'warn', message: String(message) }),
      error: (message) => logs.push({ level: 'error', message: String(message) }),
    },
    get(name) {
      return services[name]
    },
    effect(setup, label) {
      const disposer = setup()
      effects.push({ label, disposer: typeof disposer === 'function' ? disposer : undefined })
      return () => disposer?.()
    },
  }
  for (const [name, value] of Object.entries(services)) {
    if (value !== undefined) ctx[name] = value
  }
  return ctx
}

async function httpJson(base, { method = 'GET', pathname, body } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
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

/**
 * 构建一个临时 profile + 50 条会话夹具。
 * profile 目录是真实 DSH profile 的最小形状（package.json 声明 dsh.profile.bundles），
 * DSH_HOME 落盘布局与 fake-host-e2e 一致。
 */
async function buildFixture(root, profileName, nonce) {
  const dshHome = path.join(root, 'dsh-home')
  const dataDir = path.join(dshHome, 'auto-archive')
  const profileDir = path.join(root, 'profiles', profileName)
  const workspaceDir = path.join(root, 'workspace')
  const projectionRoot = path.join(dshHome, 'storages', 'session_projcache', 'sessions')
  const sessionsRoot = path.join(dshHome, 'sessions')
  await fsp.mkdir(profileDir, { recursive: true })
  await fsp.mkdir(workspaceDir, { recursive: true })
  await fsp.mkdir(projectionRoot, { recursive: true })
  await writeJson(path.join(profileDir, 'package.json'), {
    name: `dsh-profile-${profileName}`,
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-auto-archive'] } },
  })
  // 旧配置：保留 cacheCleanup.enabled=true 与报告者的 30 天阈值。
  await writeJson(path.join(dataDir, 'config.json'), {
    version: 1,
    autoArchive: { enabled: true, idleDays: LEGACY_IDLE_DAYS, checkIntervalMinutes: 30 },
    cacheCleanup: { enabled: true, unusedDays: LEGACY_UNUSED_DAYS },
    protect: { pinnedSessions: true, worktrees: true, sessionIds: [], workspaces: [] },
    limits: { maxOperationsPerRun: MAX_OPERATIONS },
    dryRun: false,
  })

  const sessions = []
  async function addSession(kind, index, archived) {
    const id = `session-issue1-${kind}-${pad2(index)}-${nonce}`
    const title = `ISSUE1-${kind.toUpperCase()}-TITLE-${pad2(index)}-${nonce}`
    const ageDays = kind === 'cache' ? CACHE_AGE_DAYS : ARCHIVE_AGE_DAYS
    const createdAt = NOW - ageDays * DAY
    const header = { type: 'session', version: 4, id, createdAt, cwd: workspaceDir, isSeeded: false }
    const logDir = path.join(sessionsRoot, '--profile--', encodeSegment(id))
    await fsp.mkdir(logDir, { recursive: true })
    const logFile = path.join(logDir, 'session.v4.jsonl.zstd')
    // 假宿主不解析 zstd；保留真实的原始会话日志标题事件语义，供「原始日志标题仍在」断言。
    await fsp.writeFile(
      logFile,
      [
        JSON.stringify(header),
        JSON.stringify({ type: 'session/title', seq: 2, time: createdAt + 1000, data: { title } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const mtime = new Date(createdAt)
    await fsp.utimes(logFile, mtime, mtime)

    const record = {
      version: 7,
      record: {
        identity: { formatVersion: 4, createdAt, cwd: workspaceDir, isSeeded: false },
        rows: {
          title: { ver: 1, seq: 2, val: title },
          sessionListMetadata: { ver: 1, seq: 2, val: { blank: false, lastPromptAt: createdAt + 1000 } },
        },
      },
    }
    await writeJson(path.join(projectionRoot, `${id}.json`), record)
    sessions.push({ id, title, kind, archived, header, logFile, projectionFile: path.join(projectionRoot, `${id}.json`) })
  }

  for (let index = 0; index < CACHE_COUNT; index += 1) await addSession('cache', index, true)
  for (let index = 0; index < ARCHIVE_COUNT; index += 1) await addSession('archive', index, false)

  const allIds = sessions.map((session) => session.id)
  const archivedIds = sessions.filter((session) => session.archived).map((session) => session.id)
  const workspaceFile = path.join(dshHome, 'storages', 'workspace-issue1.json')
  await writeJson(workspaceFile, { archivedSessionIds: archivedIds })

  const rows = sessions.map((session) => ({
    header: session.header,
    revision: 1,
    sizeBytes: 1,
    formatStatus: 'current',
  }))

  return { dshHome, dataDir, profileDir, workspaceDir, projectionRoot, sessionsRoot, workspaceFile, sessions, allIds, rows, dataDirConfigFile: path.join(dataDir, 'config.json') }
}

function createServices(
  fixture,
  { withTableApi, modern = false, cacheDeleteCalls = [], archiveCalls = [], projectionsCalls = [] } = {},
) {
  const archived = new Set((JSON.parse(readFileSync(fixture.workspaceFile, 'utf8')) || {}).archivedSessionIds ?? [])
  const registry = {
    calls: { archive: archiveCalls },
    list() {
      const base = { id: 'ws-issue1', title: 'Issue1', sessionIds: [...fixture.allIds] }
      // DSH 0.4 的 Workspace 没有 path：主目录来自默认环境；旧形状保留 path 供 0.2/0.3 回归。
      return [modern ? { ...base, defaultEnvironmentId: 'env-issue1' } : { ...base, path: fixture.workspaceDir }]
    },
    get archivedSessionIds() {
      return [...archived]
    },
    get pinnedSessionIds() {
      return []
    },
    async archiveSession(sessionId) {
      archiveCalls.push(sessionId)
      archived.add(sessionId)
      await writeJson(fixture.workspaceFile, { archivedSessionIds: [...archived] })
    },
    async unarchiveSession(sessionId) {
      archived.delete(sessionId)
      await writeJson(fixture.workspaceFile, { archivedSessionIds: [...archived] })
    },
  }
  if (modern) {
    registry.environments = {
      mainDirectory(id) {
        return id === 'env-issue1' ? fixture.workspaceDir : undefined
      },
    }
  }

  const persistence = {
    async list() {
      return fixture.rows
    },
    async stat(id) {
      return fixture.rows.find((row) => row.header.id === id)
    },
  }

  const services = {
    sessionPersistence: persistence,
    sessions: { list: () => [] },
    workspaceRegistry: registry,
  }

  if (withTableApi) {
    // 模拟真实 DSH 0.2.2-rc.5 的冷列表读面：只读投影缓存文件，不读 transcript。
    // requireTable().delete 会真删文件（旧实现的表 API 路径）；若被调用，后续标题断言会失败。
    const cachedSnapshot = (meta, keys) => {
      let document
      try {
        document = JSON.parse(readFileSync(path.join(fixture.projectionRoot, `${meta?.id}.json`), 'utf8'))
      } catch {
        return undefined
      }
      const rows = document?.record?.rows
      if (!rows || typeof rows !== 'object') return undefined
      const values = {}
      for (const key of keys ?? Object.keys(rows)) {
        if (rows[key] !== undefined) values[key] = rows[key].val
      }
      const keysPresent = Object.keys(values)
      if (keysPresent.length === 0) return undefined
      let asOfSeq = Infinity
      for (const key of keysPresent) asOfSeq = Math.min(asOfSeq, rows[key].seq)
      return { asOfSeq, values }
    }
    const cacheService = {
      requireTable() {
        return {
          async delete(sessionId) {
            cacheDeleteCalls.push(sessionId)
            const file = path.join(fixture.projectionRoot, `${sessionId}.json`)
            try {
              await fsp.rm(file, { force: true })
              return true
            } catch {
              return false
            }
          },
        }
      },
    }
    // 0.4 的 SessionProjectionCache 已移除 cachedSnapshot，标题改由 sessionProjections 读；
    // 仅在旧版场景保留 cachedSnapshot 以验证 0.2.2/0.3 兼容降级。
    if (!modern) cacheService.cachedSnapshot = cachedSnapshot
    services.sessionProjectionCache = cacheService
  }

  if (modern) {
    services.sessionProjections = {
      getProjectionsFromCache(header, keys, options) {
        projectionsCalls.push({ id: header?.id, keys, options })
        let document
        try {
          document = JSON.parse(readFileSync(path.join(fixture.projectionRoot, `${header?.id}.json`), 'utf8'))
        } catch {
          return undefined
        }
        const rows = document?.record?.rows
        if (!rows || typeof rows !== 'object') return undefined
        const values = {}
        for (const key of keys ?? Object.keys(rows)) {
          if (rows[key] !== undefined) values[key] = rows[key].val
        }
        const keysPresent = Object.keys(values)
        if (keysPresent.length === 0) return undefined
        let asOfSeq = Infinity
        for (const key of keysPresent) asOfSeq = Math.min(asOfSeq, rows[key].seq)
        return { asOfSeq, values }
      },
    }
  }

  return { services, registry, persistence, archiveCalls }
}

/**
 * 模拟 DSH 0.2.2-rc.5 的冷会话列表（summarizeCold）：
 * 只从投影缓存取标题；缓存缺失时没有 title，客户端 displayTitle 落到 "Untitled"。
 * 这里不调用任何会话详情/打开接口。
 */
async function coldSessionList(fixture) {
  const result = []
  for (const session of fixture.sessions) {
    let title
    try {
      const document = JSON.parse(await fsp.readFile(session.projectionFile, 'utf8'))
      title = document?.record?.rows?.title?.val
    } catch {
      title = undefined
    }
    result.push({
      id: session.id,
      title: typeof title === 'string' && title !== '' ? title : undefined,
      displayTitle: typeof title === 'string' && title !== '' ? title : 'Untitled',
    })
  }
  return result
}

async function assertColdTitles(fixture, stage) {
  const rows = await coldSessionList(fixture)
  const missing = rows.filter((row) => row.displayTitle === 'Untitled')
  assertOk(missing.length === 0, `${stage}：冷会话列表（未打开任何会话）50 条标题全部存在（缺失 ${missing.length} 条）`)
  for (const session of fixture.sessions) {
    const row = rows.find((item) => item.id === session.id)
    assert.ok(row !== undefined && row.title === session.title, `${stage}：${session.id} 标题匹配`)
  }
  ok(`${stage}：50 条标题逐条匹配（41 cache + 9 archive）`)
}

async function assertRawLogTitles(fixture, stage) {
  let missing = 0
  for (const session of fixture.sessions) {
    const text = await fsp.readFile(session.logFile, 'utf8')
    if (!text.includes(session.title)) missing += 1
  }
  assertOk(missing === 0, `${stage}：50 条原始 v4 日志中的标题事件全部保留（缺失 ${missing} 条）`)
}

async function startHost({ fixture, withTableApi, modern, cacheDeleteCalls, archiveCalls, projectionsCalls }) {
  const { services, registry } = createServices(fixture, {
    withTableApi,
    modern,
    cacheDeleteCalls,
    archiveCalls,
    projectionsCalls,
  })
  const { server, webServer } = createFakeWebServer()
  const ctx = createFakeCtx({ webServer, ...services })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  const { apply } = await import(pathToFileURL(PLUGIN_ENTRY).href)
  await apply(ctx, {
    dataDir: fixture.dataDir,
    dshHome: fixture.dshHome,
    now: () => NOW,
    timers: createNoopTimers(),
  })
  return {
    base,
    ctx,
    registry,
    async dispose() {
      for (const entry of ctx.effects) {
        try {
          entry.disposer?.()
        } catch {
          /* ignore */
        }
      }
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function runScenario({ label, withTableApi, modern, nonce }) {
  console.log(`\n[Issue #1 规模回归] ${label}`)
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-auto-archive-issue1-'))
  let host
  try {
    const fixture = await buildFixture(root, 'issue1', nonce)
    const cacheDeleteCalls = []
    const archiveCalls = []
    const projectionsCalls = []

    const transHashBefore = await hashTree(fixture.sessionsRoot)
    const projHashBefore = await hashTree(fixture.projectionRoot)

    host = await startHost({ fixture, withTableApi, modern, cacheDeleteCalls, archiveCalls, projectionsCalls })

    // 冷启动 0：先看列表（不打开会话）
    await assertColdTitles(fixture, '冷启动 0')
    const state0 = await httpJson(host.base, { pathname: '/dsh-auto-archive/api/state' })
    assertOk(state0.status === 200 && state0.json?.ok === true, 'GET /api/state → 200 ok')
    assertOk(state0.json?.config?.cacheCleanup?.enabled === true, '旧配置 cacheCleanup.enabled=true 原样读入')
    assertOk(state0.json?.config?.cacheCleanup?.unusedDays === LEGACY_UNUSED_DAYS, '旧配置 unusedDays=30 原样读入')
    assertOk(state0.json?.cacheCleanupPaused === true, 'state 标记 cacheCleanupPaused=true')
    assertOk(state0.json?.counts?.stored === CACHE_COUNT + ARCHIVE_COUNT, `counts.stored === 50（实际 ${state0.json?.counts?.stored}）`)
    assertOk(state0.json?.counts?.archived === CACHE_COUNT, `counts.archived === 41（实际 ${state0.json?.counts?.archived}）`)
    assertOk(state0.json?.counts?.eligibleArchive === ARCHIVE_COUNT, `counts.eligibleArchive === 9（实际 ${state0.json?.counts?.eligibleArchive}）`)
    assertOk(state0.json?.counts?.eligibleCache === CACHE_COUNT, `counts.eligibleCache === 41（实际 ${state0.json?.counts?.eligibleCache}）`)
    if (modern) {
      assertOk(projectionsCalls.length > 0, 'DSH 0.4 路径：标题读取走 sessionProjections.getProjectionsFromCache()')
    }

    // 第一轮
    const run1 = await httpJson(host.base, { method: 'POST', pathname: '/dsh-auto-archive/api/run', body: { dryRun: false } })
    assertOk(run1.status === 200 && run1.json?.ok === true, '第 1 轮 POST /api/run → 200 ok')
    const run1Result = run1.json ?? {}
    assertOk(run1Result.archived?.length === ARCHIVE_COUNT, `第 1 轮归档 9 条（实际 ${run1Result.archived?.length}）`)
    const expectedArchiveIds = fixture.sessions.filter((session) => !session.archived).map((session) => session.id).sort()
    const actualArchiveIds = (run1Result.archived ?? []).map((item) => item.id).sort()
    assertOk(JSON.stringify(actualArchiveIds) === JSON.stringify(expectedArchiveIds), '第 1 轮归档的正好是 9 条未归档候选')
    assertOk((run1Result.cachePurged ?? []).length === 0, `第 1 轮 cachePurged 为空（实际 ${JSON.stringify((run1Result.cachePurged ?? []).map((item) => item.id))}）`)
    const expectedPausedIds = fixture.sessions.filter((session) => session.archived).map((session) => session.id).sort()
    const run1Paused = (run1Result.skipped ?? []).filter((item) => item.reason === 'cache-cleanup-paused').map((item) => item.id).sort()
    assertOk(JSON.stringify(run1Paused) === JSON.stringify(expectedPausedIds), '第 1 轮 41 条清理候选全部记为 cache-cleanup-paused')
    assertOk((run1Result.errors ?? []).length === 0, '第 1 轮 errors 为空')
    assertOk(
      cacheDeleteCalls.length === 0,
      withTableApi ? '第 1 轮未调用表 API delete' : '回退路径没有表 API，未触发任何删除入口',
    )
    assertOk(archiveCalls.length === ARCHIVE_COUNT, '第 1 轮只归档 9 条，未动已归档会话')

    // 冷启动 1（完全销毁插件/HTTP 实例，只留磁盘）
    await host.dispose()
    host = await startHost({ fixture, withTableApi, modern, cacheDeleteCalls, archiveCalls, projectionsCalls })
    await assertColdTitles(fixture, '第 1 轮后冷启动')
    await assertRawLogTitles(fixture, '第 1 轮后')
    const state1 = await httpJson(host.base, { pathname: '/dsh-auto-archive/api/state' })
    assertOk(state1.json?.counts?.archived === CACHE_COUNT + ARCHIVE_COUNT, `冷启动后 counts.archived === 50（实际 ${state1.json?.counts?.archived}）`)
    assertOk(state1.json?.config?.cacheCleanup?.enabled === true, '冷启动后旧配置仍为 enabled=true')

    // 第二轮
    const run2 = await httpJson(host.base, { method: 'POST', pathname: '/dsh-auto-archive/api/run', body: { dryRun: false } })
    assertOk(run2.status === 200 && run2.json?.ok === true, '第 2 轮 POST /api/run → 200 ok')
    const run2Result = run2.json ?? {}
    assertOk((run2Result.archived ?? []).length === 0, '第 2 轮没有新的归档')
    assertOk((run2Result.cachePurged ?? []).length === 0, '第 2 轮 cachePurged 为空')
    const run2Paused = (run2Result.skipped ?? []).filter((item) => item.reason === 'cache-cleanup-paused').map((item) => item.id).sort()
    assertOk(JSON.stringify(run2Paused) === JSON.stringify(expectedPausedIds), '第 2 轮仍有 41 条 cache-cleanup-paused')
    assertOk((run2Result.errors ?? []).length === 0, '第 2 轮 errors 为空')
    assertOk(
      cacheDeleteCalls.length === 0,
      withTableApi ? '第 2 轮未调用表 API delete' : '回退路径没有表 API，未触发任何删除入口',
    )

    // 冷启动 2
    await host.dispose()
    host = await startHost({ fixture, withTableApi, modern, cacheDeleteCalls, archiveCalls, projectionsCalls })
    await assertColdTitles(fixture, '第 2 轮后冷启动')
    await assertRawLogTitles(fixture, '第 2 轮后')
    const state2 = await httpJson(host.base, { pathname: '/dsh-auto-archive/api/state' })
    assertOk(state2.json?.counts?.archived === 50, `两轮后 counts.archived === 50（实际 ${state2.json?.counts?.archived}）`)
    const stateDisk = await readJsonFile(path.join(fixture.dataDir, 'state.json'))
    assertOk(stateDisk.history?.length === 2, `state.json 记录 2 轮历史（实际 ${stateDisk.history?.length}）`)

    // 磁盘旧配置未被改写
    const configDisk = await readJsonFile(fixture.dataDirConfigFile)
    assertOk(configDisk.cacheCleanup?.enabled === true && configDisk.cacheCleanup?.unusedDays === LEGACY_UNUSED_DAYS, '磁盘 config.json 仍保留旧值 enabled=true / unusedDays=30')

    // 原始日志、投影缓存字节级未变
    assertOk((await hashTree(fixture.sessionsRoot)) === transHashBefore, '两轮 + 两次冷启动后 transcript 树哈希不变')
    assertOk((await hashTree(fixture.projectionRoot)) === projHashBefore, '两轮 + 两次冷启动后投影缓存树哈希不变')

    // 插件自己的会话清单/标题解析也仍然正确（表路径读缓存，回退路径读文件）
    const apiSessions = await httpJson(host.base, { pathname: '/dsh-auto-archive/api/sessions?limit=200' })
    const rows = apiSessions.json?.sessions ?? []
    const titlesMissing = rows.filter((row) => !fixture.sessions.some((session) => session.id === row.id && session.title === row.title))
    assertOk(apiSessions.status === 200 && rows.length === 50 && titlesMissing.length === 0, 'GET /api/sessions 返回全部 50 条正确标题')
  } finally {
    if (host !== undefined) await host.dispose().catch(() => {})
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 供 fake-host-e2e.mjs 复用；单独运行时也会打印自己的断言计数。
 * @returns {Promise<{checks: number}>}
 */
export async function runIssue1Regression() {
  const nonce = `R${Date.now().toString(36).toUpperCase()}`
  const before = checks
  await runScenario({
    label: 'DSH 0.4 表 API 路径（sessionProjections 读标题 + requireTable().delete 陷阱）',
    withTableApi: true,
    modern: true,
    nonce: `${nonce}T`,
  })
  await runScenario({
    label: '单文件回退路径（无 sessionProjectionCache 服务、旧版 Workspace.path）',
    withTableApi: false,
    modern: false,
    nonce: `${nonce}F`,
  })
  return { checks: checks - before }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  runIssue1Regression()
    .then(({ checks: count }) => {
      console.log(`\n[issue1-regression] ${count} 项断言通过`)
    })
    .catch((error) => {
      console.error('\n[issue1-regression] 失败：', error)
      process.exitCode = 1
    })
}
