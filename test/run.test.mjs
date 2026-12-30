import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { createRuntime } from '../index.js'
import { defaultConfig, normalizeConfig } from '../lib/config.js'
import { CACHE_CLEANUP_PAUSED_REASON, purgeProjectionCache, runOnce } from '../lib/run.js'
import {
  DAY_MS,
  FakeActiveSessionError,
  NOW,
  makeCtx,
  makeHeader,
  makeLiveSessions,
  makePersistence,
  makeProjectionCache,
  makeSnapshot,
  makeTempDirs,
  makeWorkspaceRegistry,
} from './helpers.mjs'

async function exists(file) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

async function makeRuntime(t, options = {}) {
  const { dataDir, dshHome } = await makeTempDirs(t)
  const registry = makeWorkspaceRegistry({
    workspaces: options.workspaces,
    archived: options.archived,
    pinned: options.pinned,
    onArchive: options.onArchive,
  })
  const cache = makeProjectionCache({ snapshots: options.snapshots, deleteImpl: options.deleteImpl })
  const persistence = makePersistence(options.rows ?? [])
  const ctx = makeCtx({
    sessionPersistence: persistence,
    sessions: makeLiveSessions(options.liveSessions ?? []),
    workspaceRegistry: registry,
    sessionProjectionCache: cache,
  })
  const runtime = createRuntime(ctx, { env: {}, dataDir, dshHome, now: () => NOW })
  await runtime.initialize()
  if (options.configPatch !== undefined) {
    runtime.setConfig(normalizeConfig(options.configPatch, runtime.getConfig()).config)
  }
  return { runtime, registry, cache, persistence, dataDir, dshHome }
}

function oldSnapshot(id, days, extra = {}) {
  return makeSnapshot(makeHeader(id, { createdAt: NOW - days * DAY_MS, ...extra }))
}

test('dry-run：只列候选，零副作用、不写 state/history（§6.5）', async (t) => {
  const { runtime, registry, cache, dataDir } = await makeRuntime(t, {
    rows: [oldSnapshot('old-live', 50), oldSnapshot('old-archived', 120)],
    archived: ['old-archived'],
    snapshots: { 'old-live': { title: '待归档' }, 'old-archived': { title: '待清理' } },
    configPatch: { cacheCleanup: { enabled: true } },
  })
  const beforeState = runtime.getState()
  const outcome = await runOnce(runtime, { dryRun: true })
  assert.equal(outcome.ok, true)
  const result = outcome.result
  assert.equal(result.mode, 'dry-run')
  assert.deepEqual(result.archived.map((operation) => operation.id), ['old-live'])
  // Issue #1：清理已暂停，预览也不能声称“将清理”。
  assert.deepEqual(result.cachePurged, [])
  assert.deepEqual(result.skipped, [{ id: 'old-archived', reason: CACHE_CLEANUP_PAUSED_REASON }])
  assert.equal(result.archived[0].title, '待归档')
  assert.equal(result.archived[0].lastActivityDays, 50)
  assert.equal(result.countsBefore.stored, 2)
  assert.equal(result.countsBefore.archived, 1)

  // 零副作用
  assert.deepEqual(registry.calls.archive, [])
  assert.deepEqual(cache.deleted, [])
  assert.equal(await exists(path.join(dataDir, 'state.json')), false)
  assert.equal(runtime.getState(), beforeState)
  assert.equal(runtime.getState().lastRunAt, null)
  assert.equal(runtime.getState().history.length, 0)
})

test('配置 dryRun:true 时手动 run 默认也是 dry-run', async (t) => {
  const { runtime, registry, cache } = await makeRuntime(t, {
    rows: [oldSnapshot('old-live', 50)],
    configPatch: { dryRun: true },
  })
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result.mode, 'dry-run')
  assert.deepEqual(outcome.result.archived.map((operation) => operation.id), ['old-live'])
  assert.deepEqual(outcome.result.cachePurged, [])
  assert.deepEqual(registry.calls.archive, [])
  assert.deepEqual(cache.deleted, [])
})

test('真实 run：归档过期未归档会话，写入 state.json', async (t) => {
  const { runtime, registry, cache, dataDir } = await makeRuntime(t, {
    rows: [oldSnapshot('s1', 50), oldSnapshot('s2', 120)],
    archived: ['s2'],
    snapshots: { s1: { title: 'Alpha' }, s2: { title: 'Beta' } },
    configPatch: { cacheCleanup: { enabled: true } },
  })
  const outcome = await runOnce(runtime, { mode: 'auto' })
  assert.equal(outcome.ok, true)
  const result = outcome.result
  assert.equal(result.mode, 'auto')
  assert.deepEqual(registry.calls.archive, ['s1'])
  assert.deepEqual(cache.deleted, [])
  assert.deepEqual(result.archived, [{ id: 's1', title: 'Alpha', lastActivityDays: 50 }])
  assert.deepEqual(result.cachePurged, [])
  assert.deepEqual(result.skipped, [{ id: 's2', reason: CACHE_CLEANUP_PAUSED_REASON }])
  assert.deepEqual(result.errors, [])

  const state = runtime.getState()
  assert.equal(state.lastRunAt, result.finishedAt)
  assert.equal(state.history.length, 1)
  assert.equal(state.history[0].runId, result.runId)
  const onDisk = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'))
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.lastResult.runId, result.runId)
  assert.equal(onDisk.history.length, 1)
})

test('归档遇 WorkspaceActiveSessionError → skipped reason=active，不打断用户会话', async (t) => {
  const { runtime, registry, cache } = await makeRuntime(t, {
    rows: [oldSnapshot('busy', 50)],
    onArchive(sessionId) {
      throw new FakeActiveSessionError(sessionId)
    },
  })
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result.skipped, [{ id: 'busy', reason: 'active' }])
  assert.deepEqual(outcome.result.errors, [])
  assert.deepEqual(outcome.result.archived, [])
  assert.deepEqual(registry.calls.archive, ['busy'])
  assert.deepEqual(cache.deleted, [])
})

test('归档遇 WorkspaceUnknownSessionError → skipped reason=gone，不算错误', async (t) => {
  const { runtime } = await makeRuntime(t, {
    rows: [oldSnapshot('vanished', 50)],
    onArchive() {
      const error = new Error("workspace: archive session 'vanished': live sessions and session persistence hold no such session")
      error.name = 'WorkspaceUnknownSessionError'
      throw error
    },
  })
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result.skipped, [{ id: 'vanished', reason: 'gone' }])
  assert.deepEqual(outcome.result.errors, [])
  assert.deepEqual(outcome.result.archived, [])
})

test('归档抛普通错误 → skipped reason=error + errors，不逃逸', async (t) => {
  const { runtime } = await makeRuntime(t, {
    rows: [oldSnapshot('broken', 50)],
    onArchive() {
      throw new Error('registry exploded')
    },
  })
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result.skipped, [{ id: 'broken', reason: 'error' }])
  assert.equal(outcome.result.errors.length, 1)
  assert.match(outcome.result.errors[0].error, /registry exploded/)
  assert.deepEqual(outcome.result.archived, [])
})

test('清理只把 eligible 记为暂停跳过：pinned/未过期/未归档不进入清理候选（§6.3）', async (t) => {
  const { runtime, cache } = await makeRuntime(t, {
    rows: [
      oldSnapshot('cache-eligible', 120),
      oldSnapshot('cache-recent', 30),
      oldSnapshot('cache-pinned', 200),
      oldSnapshot('live-old', 200),
    ],
    archived: ['cache-eligible', 'cache-recent', 'cache-pinned'],
    pinned: ['cache-pinned'],
    configPatch: { autoArchive: { idleDays: 3650 }, cacheCleanup: { enabled: true } },
  })
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result.cachePurged, [])
  assert.deepEqual(outcome.result.skipped, [{ id: 'cache-eligible', reason: CACHE_CLEANUP_PAUSED_REASON }])
  assert.deepEqual(cache.deleted, [])
  assert.deepEqual(outcome.result.archived, [])
  assert.deepEqual(outcome.result.errors, [])
})

test('maxOperationsPerRun 只约束归档；暂停的清理候选不占预算且记 skipped', async (t) => {
  const { runtime } = await makeRuntime(t, {
    rows: [oldSnapshot('archive-me', 50), oldSnapshot('archive-me-2', 60), oldSnapshot('purge-me', 120)],
    archived: ['purge-me'],
    configPatch: { cacheCleanup: { enabled: true }, limits: { maxOperationsPerRun: 1 } },
  })
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  // byActivity 升序：archive-me-2（60 天）比 archive-me（50 天）更旧，先占用唯一预算。
  assert.deepEqual(outcome.result.archived.map((operation) => operation.id), ['archive-me-2'])
  assert.deepEqual(outcome.result.cachePurged, [])
  assert.deepEqual(outcome.result.skipped, [
    { id: 'archive-me', reason: 'limit' },
    { id: 'purge-me', reason: CACHE_CLEANUP_PAUSED_REASON },
  ])
})

test('autoArchive.enabled=false：不归档；旧配置的清理候选也仅记为暂停跳过（§6.2）', async (t) => {
  const { runtime, registry, cache } = await makeRuntime(t, {
    rows: [oldSnapshot('archive-candidate', 50), oldSnapshot('purge-candidate', 120)],
    archived: ['purge-candidate'],
    configPatch: { autoArchive: { enabled: false }, cacheCleanup: { enabled: true } },
  })
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result.archived, [])
  assert.deepEqual(registry.calls.archive, [])
  assert.deepEqual(outcome.result.cachePurged, [])
  assert.deepEqual(outcome.result.skipped, [{ id: 'purge-candidate', reason: CACHE_CLEANUP_PAUSED_REASON }])
  assert.deepEqual(cache.deleted, [])
})

test('cacheCleanup.enabled=false：不删任何缓存', async (t) => {
  const { runtime, cache } = await makeRuntime(t, {
    rows: [oldSnapshot('purge-candidate', 120)],
    archived: ['purge-candidate'],
    configPatch: { cacheCleanup: { enabled: false }, autoArchive: { idleDays: 3650 } },
  })
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result.cachePurged, [])
  assert.deepEqual(outcome.result.skipped, [])
  assert.deepEqual(cache.deleted, [])
})

test('单飞：并发调用第二个立即 busy，activeRun 结束后释放（§6.4）', async (t) => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const { runtime, registry } = await makeRuntime(t, {
    rows: [oldSnapshot('s1', 50)],
    async onArchive() {
      await gate
    },
  })
  const first = runOnce(runtime, { mode: 'auto' })
  const second = await runOnce(runtime, { mode: 'auto' })
  assert.deepEqual(second, { ok: false, busy: true })
  assert.notEqual(runtime.activeRun, null)
  release()
  const outcome = await first
  assert.equal(outcome.ok, true)
  assert.deepEqual(registry.calls.archive, ['s1'])
  assert.equal(runtime.activeRun, null)
  // 释放后可以再次运行
  const third = await runOnce(runtime, { mode: 'auto' })
  assert.equal(third.ok, true)
})

test('枚举失败：runOnce 不抛错，错误进 result.errors', async (t) => {
  const { dataDir, dshHome } = await makeTempDirs(t)
  const runtime = createRuntime(makeCtx({}), { env: {}, dataDir, dshHome, now: () => NOW })
  await runtime.initialize()
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.result.errors.length, 1)
  assert.match(outcome.result.errors[0].error, /sessionPersistence/)
})

test('purgeProjectionCache：表 API 路径已暂停，不调用 delete、不改文件、不碰 transcript', async (t) => {
  const { dataDir, dshHome } = await makeTempDirs(t)
  const projectionRoot = path.join(dshHome, 'storages', 'session_projcache', 'sessions')
  await mkdir(projectionRoot, { recursive: true })
  const projectionFile = path.join(projectionRoot, 's1.json')
  const projectionBytes = '{"record":{"rows":{"title":{"val":"X"},"sessionListMetadata":{"val":{"blank":false}}}}}'
  await writeFile(projectionFile, projectionBytes, 'utf8')
  const transcriptDir = path.join(dshHome, 'sessions', '--p--', 's1')
  await mkdir(transcriptDir, { recursive: true })
  const transcript = path.join(transcriptDir, 'session.v4.jsonl.zstd')
  await writeFile(transcript, 'transcript', 'utf8')

  const cache = makeProjectionCache({ snapshots: { s1: { title: 'X' } } })
  const runtime = createRuntime(makeCtx({ sessionProjectionCache: cache }), {
    env: {},
    dataDir,
    dshHome,
    now: () => NOW,
  })
  const outcome = await purgeProjectionCache(runtime, 's1')
  assert.deepEqual(outcome, { purged: false, method: 'paused', reason: CACHE_CLEANUP_PAUSED_REASON })
  // 表 API 路径：没有调用 delete；列表读缓存仍能拿到标题。
  assert.deepEqual(cache.deleted, [])
  assert.equal(cache.cachedSnapshot({ id: 's1' }).values.title, 'X')
  // 同时存在的单文件也保持原样；transcript 未被触碰。
  assert.equal(await readFile(projectionFile, 'utf8'), projectionBytes)
  assert.equal(await readFile(transcript, 'utf8'), 'transcript')
})

test('purgeProjectionCache：单文件回退路径已暂停，projcache json 原样保留，不碰 transcript', async (t) => {
  const { dataDir, dshHome } = await makeTempDirs(t)
  const projectionRoot = path.join(dshHome, 'storages', 'session_projcache', 'sessions')
  await mkdir(projectionRoot, { recursive: true })
  const projectionFile = path.join(projectionRoot, 's1.json')
  const projectionBytes = '{"record":{"rows":{"title":{"val":"X"}}}}'
  await writeFile(projectionFile, projectionBytes, 'utf8')
  const transcriptDir = path.join(dshHome, 'sessions', '--p--', 's1')
  await mkdir(transcriptDir, { recursive: true })
  await writeFile(path.join(transcriptDir, 'session.v4.jsonl.zstd'), 'transcript', 'utf8')

  const runtime = createRuntime(makeCtx({}), { env: {}, dataDir, dshHome, now: () => NOW })
  const outcome = await purgeProjectionCache(runtime, 's1')
  assert.deepEqual(outcome, { purged: false, method: 'paused', reason: CACHE_CLEANUP_PAUSED_REASON })
  assert.equal(await readFile(projectionFile, 'utf8'), projectionBytes)
  assert.equal(await exists(path.join(transcriptDir, 'session.v4.jsonl.zstd')), true)

  const missing = await purgeProjectionCache(runtime, 'missing-session')
  assert.deepEqual(missing, { purged: false, method: 'paused', reason: CACHE_CLEANUP_PAUSED_REASON })
})

test('旧配置显式 cacheCleanup.enabled=true/unusedDays=14：自动与手动入口都不能绕过保护（表 API 路径）', async (t) => {
  const { dataDir, dshHome } = await makeTempDirs(t)
  await mkdir(dataDir, { recursive: true })
  await writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      version: 1,
      autoArchive: { enabled: true, idleDays: 14, checkIntervalMinutes: 30 },
      cacheCleanup: { enabled: true, unusedDays: 14 },
      protect: { pinnedSessions: true, worktrees: true, sessionIds: [], workspaces: [] },
      limits: { maxOperationsPerRun: 50 },
      dryRun: false,
    }),
    'utf8',
  )
  const registry = makeWorkspaceRegistry({ archived: ['legacy-session'] })
  const cache = makeProjectionCache({ snapshots: { 'legacy-session': { title: 'Legacy Title' } } })
  const runtime = createRuntime(
    makeCtx({
      sessionPersistence: makePersistence([oldSnapshot('legacy-session', 20)]),
      sessions: makeLiveSessions([]),
      workspaceRegistry: registry,
      sessionProjectionCache: cache,
    }),
    { env: {}, dataDir, dshHome, now: () => NOW },
  )
  await runtime.initialize()
  // 旧安装磁盘上的 true/14 仍然被原样读出（不靠改默认值生效）。
  assert.equal(runtime.getConfig().cacheCleanup.enabled, true)
  assert.equal(runtime.getConfig().cacheCleanup.unusedDays, 14)

  for (const mode of ['auto', 'manual']) {
    const outcome = await runOnce(runtime, { mode })
    assert.equal(outcome.ok, true)
    assert.equal(outcome.result.mode, mode)
    assert.deepEqual(outcome.result.cachePurged, [])
    assert.deepEqual(outcome.result.skipped, [{ id: 'legacy-session', reason: CACHE_CLEANUP_PAUSED_REASON }])
    assert.deepEqual(outcome.result.errors, [])
    assert.deepEqual(cache.deleted, [])
    assert.equal(cache.cachedSnapshot({ id: 'legacy-session' }).values.title, 'Legacy Title')
  }
})

test('旧配置显式启用 + 无表 API（单文件回退）：运行后 projcache/标题原样保留，transcript 哈希不变', async (t) => {
  const { dataDir, dshHome } = await makeTempDirs(t)
  await mkdir(dataDir, { recursive: true })
  await writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      version: 1,
      autoArchive: { enabled: true, idleDays: 14, checkIntervalMinutes: 30 },
      cacheCleanup: { enabled: true, unusedDays: 14 },
      protect: {},
      limits: { maxOperationsPerRun: 50 },
      dryRun: false,
    }),
    'utf8',
  )
  const projectionRoot = path.join(dshHome, 'storages', 'session_projcache', 'sessions')
  await mkdir(projectionRoot, { recursive: true })
  const projectionFile = path.join(projectionRoot, 'legacy-file-session.json')
  const projectionBytes = JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: NOW - 20 * DAY_MS, cwd: 'C:\\work\\demo', isSeeded: false },
      rows: {
        title: { ver: 1, seq: 42, val: 'Legacy File Title' },
        sessionListMetadata: { ver: 1, seq: 42, val: { blank: false, lastPromptAt: NOW - 20 * DAY_MS } },
      },
    },
  })
  await writeFile(projectionFile, projectionBytes, 'utf8')
  const transcriptDir = path.join(dshHome, 'sessions', '--p--', 'legacy-file-session')
  await mkdir(transcriptDir, { recursive: true })
  const transcript = path.join(transcriptDir, 'session.v4.jsonl.zstd')
  const transcriptBytes = Buffer.from('original-transcript-bytes')
  await writeFile(transcript, transcriptBytes)
  const oldTime = new Date(NOW - 20 * DAY_MS)
  await utimes(transcript, oldTime, oldTime)

  const runtime = createRuntime(
    makeCtx({
      sessionPersistence: makePersistence([oldSnapshot('legacy-file-session', 20)]),
      sessions: makeLiveSessions([]),
      workspaceRegistry: makeWorkspaceRegistry({ archived: ['legacy-file-session'] }),
      // 无 sessionProjectionCache：旧实现会降级到单文件删除路径。
    }),
    { env: {}, dataDir, dshHome, now: () => NOW },
  )
  await runtime.initialize()
  assert.equal(runtime.getConfig().cacheCleanup.enabled, true)
  const outcome = await runOnce(runtime, { mode: 'manual' })
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result.cachePurged, [])
  assert.deepEqual(outcome.result.skipped, [{ id: 'legacy-file-session', reason: CACHE_CLEANUP_PAUSED_REASON }])
  // 单文件原样保留，标题仍可解析；transcript 字节不变。
  assert.equal(await readFile(projectionFile, 'utf8'), projectionBytes)
  assert.deepEqual(await readFile(transcript), transcriptBytes)
})

test('默认配置的 14/90 天：新建会话不会被归档/清理', async (t) => {
  const { runtime, registry, cache } = await makeRuntime(t, {
    rows: [oldSnapshot('fresh', 1), oldSnapshot('old-archived', 120)],
    archived: ['old-archived'],
    configPatch: {},
  })
  const outcome = await runOnce(runtime)
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.result.archived, [])
  assert.deepEqual(outcome.result.cachePurged, [])
  assert.deepEqual(registry.calls.archive, [])
  assert.deepEqual(cache.deleted, [])
  assert.equal(defaultConfig().autoArchive.idleDays, 14)
  assert.equal(defaultConfig().cacheCleanup.unusedDays, 90)
  // 新安装默认关闭缓存清理；已归档 120 天的会话也不会进入 paused 候选。
  assert.equal(defaultConfig().cacheCleanup.enabled, false)
  assert.deepEqual(outcome.result.skipped, [])
})

test('Issue #1 规模回归：旧配置 enabled=true/unusedDays=30，9 归档 + 41 缓存候选，两轮 + 冷重启（表 API 路径）', async (t) => {
  const { dataDir, dshHome } = await makeTempDirs(t)
  await mkdir(dataDir, { recursive: true })
  await writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      version: 1,
      autoArchive: { enabled: true, idleDays: 14, checkIntervalMinutes: 30 },
      cacheCleanup: { enabled: true, unusedDays: 30 },
      protect: { pinnedSessions: true, worktrees: true, sessionIds: [], workspaces: [] },
      limits: { maxOperationsPerRun: 50 },
      dryRun: false,
    }),
    'utf8',
  )
  const cacheIds = Array.from({ length: 41 }, (_, index) => `legacy-cache-${index}`)
  const archiveIds = Array.from({ length: 9 }, (_, index) => `legacy-archive-${index}`)
  const allIds = [...cacheIds, ...archiveIds]
  const rows = [
    ...cacheIds.map((id) => oldSnapshot(id, 40)),
    ...archiveIds.map((id) => oldSnapshot(id, 20)),
  ]
  const snapshots = Object.fromEntries(allIds.map((id) => [id, { title: `title-${id}` }]))
  const cache = makeProjectionCache({
    snapshots,
    deleteImpl(id) {
      delete snapshots[id]
      return true
    },
  })

  const makeColdRuntime = (archived) => {
    const cacheService = makeProjectionCache({ snapshots })
    return createRuntime(
      makeCtx({
        sessionPersistence: makePersistence(rows),
        sessions: makeLiveSessions([]),
        workspaceRegistry: makeWorkspaceRegistry({ archived }),
        sessionProjectionCache: cacheService,
      }),
      { env: {}, dataDir, dshHome, now: () => NOW },
    )
  }

  const runtime1 = makeColdRuntime(cacheIds)
  await runtime1.initialize()
  assert.equal(runtime1.getConfig().cacheCleanup.enabled, true)
  assert.equal(runtime1.getConfig().cacheCleanup.unusedDays, 30)
  const run1 = await runOnce(runtime1, { mode: 'manual' })
  assert.equal(run1.ok, true)
  assert.deepEqual(run1.result.archived.map((item) => item.id).sort(), [...archiveIds].sort())
  assert.deepEqual(run1.result.cachePurged, [])
  assert.equal(run1.result.skipped.filter((item) => item.reason === CACHE_CLEANUP_PAUSED_REASON).length, 41)
  assert.deepEqual(cache.deleted, [])

  // 冷重启：所有服务与 runtime 重建，只从同一磁盘目录读取 config/state。
  const runtime2 = makeColdRuntime([...cacheIds, ...archiveIds])
  await runtime2.initialize()
  assert.equal(runtime2.getConfig().cacheCleanup.enabled, true)
  assert.equal(runtime2.getConfig().cacheCleanup.unusedDays, 30)
  for (const id of allIds) {
    assert.equal(runtime2.getServices().sessionProjectionCache.cachedSnapshot({ id }).values.title, `title-${id}`)
  }
  const run2 = await runOnce(runtime2, { mode: 'manual' })
  assert.equal(run2.ok, true)
  assert.deepEqual(run2.result.archived, [])
  assert.deepEqual(run2.result.cachePurged, [])
  assert.equal(run2.result.skipped.filter((item) => item.reason === CACHE_CLEANUP_PAUSED_REASON).length, 41)
  assert.equal(runtime2.getState().history.length, 2)
  for (const id of allIds) {
    assert.equal(runtime2.getServices().sessionProjectionCache.cachedSnapshot({ id }).values.title, `title-${id}`)
  }
})

test('Issue #1 规模回归：单文件回退路径两轮 + 冷重启，41 份 projcache 与标题原样保留', async (t) => {
  const { dataDir, dshHome } = await makeTempDirs(t)
  await mkdir(dataDir, { recursive: true })
  await writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      version: 1,
      autoArchive: { enabled: true, idleDays: 14, checkIntervalMinutes: 30 },
      cacheCleanup: { enabled: true, unusedDays: 30 },
      protect: { pinnedSessions: true, worktrees: true, sessionIds: [], workspaces: [] },
      limits: { maxOperationsPerRun: 50 },
      dryRun: false,
    }),
    'utf8',
  )
  const cacheIds = Array.from({ length: 41 }, (_, index) => `legacy-file-cache-${index}`)
  const archiveIds = Array.from({ length: 9 }, (_, index) => `legacy-file-archive-${index}`)
  const allIds = [...cacheIds, ...archiveIds]
  const rows = [
    ...cacheIds.map((id) => oldSnapshot(id, 40)),
    ...archiveIds.map((id) => oldSnapshot(id, 20)),
  ]
  const projectionRoot = path.join(dshHome, 'storages', 'session_projcache', 'sessions')
  await mkdir(projectionRoot, { recursive: true })
  const contents = {}
  for (const id of allIds) {
    const text = JSON.stringify({
      version: 7,
      record: {
        identity: { formatVersion: 4, createdAt: NOW - 40 * DAY_MS, cwd: 'C:\\work\\demo', isSeeded: false },
        rows: {
          title: { ver: 1, seq: 2, val: `title-${id}` },
          sessionListMetadata: { ver: 1, seq: 2, val: { blank: false, lastPromptAt: NOW - 40 * DAY_MS } },
        },
      },
    })
    contents[id] = text
    await writeFile(path.join(projectionRoot, `${id}.json`), text, 'utf8')
  }

  const makeColdRuntime = (archived) =>
    createRuntime(
      makeCtx({
        sessionPersistence: makePersistence(rows),
        sessions: makeLiveSessions([]),
        workspaceRegistry: makeWorkspaceRegistry({ archived }),
        // 故意不提供 sessionProjectionCache：旧实现会走单文件回退删除。
      }),
      { env: {}, dataDir, dshHome, now: () => NOW },
    )

  const runtime1 = makeColdRuntime(cacheIds)
  await runtime1.initialize()
  const run1 = await runOnce(runtime1, { mode: 'manual' })
  assert.equal(run1.ok, true)
  assert.deepEqual(run1.result.archived.map((item) => item.id).sort(), [...archiveIds].sort())
  // 标题来自单文件回退解析。
  assert.equal(run1.result.archived[0].title, `title-${run1.result.archived[0].id}`)
  assert.deepEqual(run1.result.cachePurged, [])
  assert.equal(run1.result.skipped.filter((item) => item.reason === CACHE_CLEANUP_PAUSED_REASON).length, 41)

  const runtime2 = makeColdRuntime([...cacheIds, ...archiveIds])
  await runtime2.initialize()
  const run2 = await runOnce(runtime2, { mode: 'manual' })
  assert.equal(run2.ok, true)
  assert.deepEqual(run2.result.archived, [])
  assert.deepEqual(run2.result.cachePurged, [])
  assert.equal(run2.result.skipped.filter((item) => item.reason === CACHE_CLEANUP_PAUSED_REASON).length, 41)
  assert.equal(runtime2.getState().history.length, 2)
  for (const id of allIds) {
    assert.equal(await readFile(path.join(projectionRoot, `${id}.json`), 'utf8'), contents[id])
  }
})
