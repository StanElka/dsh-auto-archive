/**
 * dsh-auto-archive —— 一轮巡检编排（CONTRACT.md §6.2–§6.5）。
 *
 * 一次 run：
 * 1. 枚举会话 + 计算 lastActivity / 标题 / pinned / archived（sessions.js）。
 * 2. 候选按 lastActivity 升序；归档与清理共享 limits.maxOperationsPerRun 预算，先归档后清理。
 * 3. 归档：`workspaceRegistry.archiveSession(id)`（**绝不传 stopActivity**）；活动中的会话记 skipped: 'active'。
 * 4. 清理：Issue #1 起暂停删除投影缓存整条记录（表 API 与单文件回退路径都不执行）；
 *    符合条件的候选记入 skipped，reason = 'cache-cleanup-paused'。
 * 5. dry-run 只列候选，零变更、不写 state。
 * 6. 所有异常捕获进 result.errors / skipped，绝不抛出。
 *
 * Runtime 约定（index.js 构造）：
 *   { now(), logger, dataDir, dshHome, getConfig(), getServices(), getState(), saveState(state), activeRun }
 */
import { randomUUID } from 'node:crypto'

import { DAY_MS, classifySessions, collectSessionInventory, computeCounts } from './sessions.js'
import { defaultState, recordRun } from './state.js'
import { describeError } from './config.js'

const MAX_ERROR_TEXT = 500

/**
 * Issue #1：DSH 0.2.2-rc.5 的冷会话列表通过
 * `sessionProjectionCache.cachedSnapshot()` / `cachedPredecessorTitle()` 读取标题和
 * `sessionListMetadata`；DSH 0.4.0-rc.2 改为
 * `sessionProjections.getProjectionsFromCache(header, summaryKeys())`（`summarizeCold`）。
 * 两代实现都一样：整条投影记录不存在时，列表不会为了显示标题而回读 transcript，
 * 会话因此显示为 Untitled。
 *
 * 2026-12-19 核对 DSH 0.2.2-rc.5 源码、2026-12-30 复核 DSH 0.4.0-rc.2 源码：
 * 两代 `SessionProjectionCache` 都没有公开的删除/裁剪/保留接口；记录行结构（identity + rows）
 * 属于内部实现。0.4 的公开读面是 `sessionProjections.getProjectionsFromCache()`，缓存服务只
 * 暴露 recordFor / checkpointRowsFor / checkpointRowsForHeader / write 等读写整份记录的方法，
 * 无法在保留列表所需字段的同时安全回收其余行。因此暂停整条记录删除：表 API 与单文件回退
 * 两条路径都不再删除；即使旧配置显式写了 cacheCleanup.enabled=true 也一样。
 */
export const CACHE_CLEANUP_PAUSED = true
export const CACHE_CLEANUP_PAUSED_REASON = 'cache-cleanup-paused'

function errorText(error) {
  const text = describeError(error)
  return text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}…` : text
}

/** 工作中会话错误（kernel: WorkspaceActiveSessionError）。 */
export function isActiveSessionError(error) {
  if (error === undefined || error === null) return false
  if (error.name === 'WorkspaceActiveSessionError') return true
  if (typeof error.code === 'string' && /ACTIVE/i.test(error.code)) return true
  return typeof error.message === 'string' && /is active|active session/i.test(error.message)
}

/** 会话在枚举与归档之间被删掉（kernel: WorkspaceUnknownSessionError）；不算失败。 */
export function isUnknownSessionError(error) {
  if (error === undefined || error === null) return false
  if (error.name === 'WorkspaceUnknownSessionError') return true
  if (typeof error.code === 'string' && /UNKNOWN_SESSION/i.test(error.code)) return true
  return typeof error.message === 'string' && /no such session/i.test(error.message)
}

function toOperation(record) {
  return {
    id: record.id,
    title: record.title,
    lastActivityDays: Math.round(record.idleDays * 10) / 10,
  }
}

function emptyResult(mode, startedAt) {
  return {
    runId: randomUUID(),
    at: startedAt,
    mode,
    archived: [],
    cachePurged: [],
    skipped: [],
    errors: [],
    startedAt,
    finishedAt: startedAt,
    countsBefore: { stored: 0, live: 0, archived: 0, pinned: 0, eligibleArchive: 0, eligibleCache: 0 },
  }
}

/**
 * 投影缓存清理入口（Issue #1 起暂停）。
 *
 * 过去这里走 `sessionProjectionCache.requireTable().delete(id)`，失败时降级删除整份
 * `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`。整条记录同时包含标题、
 * sessionListMetadata 与其它投影行；删除后冷会话列表无法再显示标题（Untitled）。
 * 宿主没有可安全保留列表字段的公开接口，因此这里不再删除任何表行或文件，也不读取/改写
 * transcript、会话目录、附件或 spill。
 *
 * @returns {Promise<{purged: false, method: 'paused', reason: string}>}
 */
export async function purgeProjectionCache(_runtime, _sessionId) {
  return { purged: false, method: 'paused', reason: CACHE_CLEANUP_PAUSED_REASON }
}

async function persistResult(runtime, result) {
  try {
    const previous = runtime.getState() ?? defaultState(runtime.now())
    const next = recordRun(previous, result)
    await runtime.saveState(next)
  } catch (error) {
    const message = `写入 state.json 失败：${errorText(error)}`
    runtime.logger?.warn?.(message)
    result.errors.push({ id: '*', error: message })
  }
}

/**
 * 执行一轮巡检。
 *
 * @param {object} runtime
 * @param {{mode?: 'auto'|'manual', dryRun?: boolean}} [options]
 * @returns {Promise<{ok: true, busy: false, result: object} | {ok: false, busy: true} | {ok: false, busy: false, error: string}>}
 */
export async function runOnce(runtime, options = {}) {
  // 单飞：同一时刻只允许一轮；并发调用立即返回 busy（API 层回 409）。
  if (runtime.activeRun !== undefined && runtime.activeRun !== null) {
    return { ok: false, busy: true }
  }
  const promise = executeRun(runtime, options)
  runtime.activeRun = promise
  try {
    const result = await promise
    return { ok: true, busy: false, result }
  } catch (error) {
    const message = errorText(error)
    runtime.logger?.error?.(`巡检意外失败：${message}`)
    return { ok: false, busy: false, error: message }
  } finally {
    if (runtime.activeRun === promise) runtime.activeRun = null
  }
}

async function executeRun(runtime, options) {
  const startedAt = runtime.now()
  const config = runtime.getConfig()
  const requestedDryRun = typeof options?.dryRun === 'boolean' ? options.dryRun : undefined
  const dryRun = requestedDryRun === undefined ? config?.dryRun === true : requestedDryRun
  const mode = dryRun ? 'dry-run' : (options?.mode === 'auto' ? 'auto' : 'manual')
  const result = emptyResult(mode, startedAt)

  try {
    const inventory = await collectSessionInventory(runtime, { now: startedAt })
    const classified = classifySessions(inventory.records, config, startedAt)
    result.countsBefore = computeCounts(classified, {
      archivedIds: inventory.archivedIds,
      pinnedIds: inventory.pinnedIds,
      live: inventory.live,
    })

    const archiveEnabled = config?.autoArchive?.enabled !== false
    // 只有显式 enabled===true 才把它列成“本应清理但已暂停”的候选；默认值已是 false。
    const cleanupEnabled = config?.cacheCleanup?.enabled === true
    const maxOperations = Number.isFinite(config?.limits?.maxOperationsPerRun)
      ? Math.max(1, Math.trunc(config.limits.maxOperationsPerRun))
      : 50

    const byActivity = (a, b) => (a.lastActivityMs - b.lastActivityMs) || a.id.localeCompare(b.id)
    const archiveCandidates = archiveEnabled
      ? classified.filter((record) => record.eligibleArchive === true).sort(byActivity)
      : []
    const cleanupCandidates = cleanupEnabled
      ? classified.filter((record) => record.eligibleCache === true).sort(byActivity)
      : []

    let operations = 0
    const nextOperation = () => {
      if (operations >= maxOperations) return false
      operations += 1
      return true
    }

    if (dryRun) {
      for (const record of archiveCandidates) {
        if (!nextOperation()) {
          result.skipped.push({ id: record.id, reason: 'limit' })
          continue
        }
        result.archived.push(toOperation(record))
      }
      for (const record of cleanupCandidates) {
        // 清理已暂停：候选不进入 cachePurged，也不消耗归档操作预算。
        result.skipped.push({ id: record.id, reason: CACHE_CLEANUP_PAUSED_REASON })
      }
      if (cleanupCandidates.length > 0) {
        runtime.logger?.info?.(
          `缓存清理已暂停：保留 ${cleanupCandidates.length} 个会话的投影缓存以保护列表标题（未删除任何缓存）`,
        )
      }
    } else {
      const registry = runtime.getServices()?.workspaceRegistry
      for (const record of archiveCandidates) {
        if (!nextOperation()) {
          result.skipped.push({ id: record.id, reason: 'limit' })
          continue
        }
        if (registry === undefined || registry === null || typeof registry.archiveSession !== 'function') {
          result.skipped.push({ id: record.id, reason: 'error' })
          result.errors.push({ id: record.id, error: 'workspaceRegistry.archiveSession 不可用' })
          continue
        }
        try {
          // 不传 stopActivity：有活动由 kernel 抛 WorkspaceActiveSessionError，本插件绝不打断用户会话。
          await registry.archiveSession(record.id)
          result.archived.push(toOperation(record))
        } catch (error) {
          if (isActiveSessionError(error)) {
            result.skipped.push({ id: record.id, reason: 'active' })
          } else if (isUnknownSessionError(error)) {
            result.skipped.push({ id: record.id, reason: 'gone' })
          } else {
            result.skipped.push({ id: record.id, reason: 'error' })
            result.errors.push({ id: record.id, error: errorText(error) })
          }
        }
      }

      for (const record of cleanupCandidates) {
        // 清理已暂停：不调用表 API、不删除单文件，也不消耗操作预算。
        result.skipped.push({ id: record.id, reason: CACHE_CLEANUP_PAUSED_REASON })
      }
      if (cleanupCandidates.length > 0) {
        runtime.logger?.info?.(
          `缓存清理已暂停：保留 ${cleanupCandidates.length} 个会话的投影缓存以保护列表标题（未删除任何缓存）`,
        )
      }
    }
  } catch (error) {
    const message = errorText(error)
    result.errors.push({ id: '*', error: message })
    runtime.logger?.warn?.(`巡检中断：${message}`)
  }

  result.finishedAt = runtime.now()
  if (!dryRun) await persistResult(runtime, result)
  return result
}

export { DAY_MS }
