// Orca trusted-worker entrypoint for Workspace Hygiene.
// Exposes RPC handlers for the sidebar panel, global open command, daily reminder lifecycle,
// dynamic status bar updates, and pushes async disk-size updates.
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { type CommandRunner, NodeCommandRunner } from './cli.ts'
import { evaluateLowDiskGuard, resolveMinFreeDiskGB } from './disk-guard.ts'
import { DEFAULT_LOW_DISK_WARNING_GB } from './domain.ts'
import { HygieneService, type HygieneServiceOptions } from './hygiene-service.ts'
import {
  detectFallbackSystemLocale,
  getMessages,
  normalizeLanguageSetting,
  resolveLocale,
  STORAGE_KEY_HOST_LOCALE,
  type LanguageSetting,
  type SupportedLocale
} from './i18n.ts'
import {
  COMMAND_OPEN_HYGIENE,
  PANEL_ID,
  type DailyReminderSettings,
  type DailyReminderState,
  type HygieneSnapshot,
  type PersistedDailyReminderState,
  type SizesUpdatedPayload
} from './protocol.ts'
import {
  computeStatusBarUpdate,
  createDefaultStatusBarUpdate,
  createEmptyPersistedReminderState,
  DEFAULT_DAILY_REMINDER_SETTINGS,
  evaluateDailyReminder,
  getLocalDateKey,
  getLocalHour,
  parsePersistedReminderState,
  parseReminderSettings,
  shouldRunDailyAutoCheck,
  STORAGE_KEY_DAILY_REMINDER,
  type StatusBarUpdatePayload
} from './reminder.ts'

const AUTO_CHECK_DELAY_MS = 4_000
const WATCH_INTERVAL_MS = 15 * 60 * 1000

type PluginListResult = {
  plugins?: Array<{
    pluginKey?: unknown
    panels?: Array<{ id?: unknown }>
  }>
}

export type OpenPanelResult = {
  ok: boolean
  opened: boolean
  pluginKey?: string
  code?: string
}

export type WorkerTestDeps = {
  runner?: CommandRunner
  isCheckMode?: boolean
  now?: () => number
  autoCheckDelayMs?: number
  watchIntervalMs?: number
  fallbackHostLocale?: string
  serviceOverrides?: Partial<HygieneServiceOptions>
}

let testDepsOverride: WorkerTestDeps | undefined
const activeDisposables = new Set<Disposable>()

export function setWorkerTestDeps(deps?: WorkerTestDeps): void {
  testDepsOverride = deps
}

function detectPluginCheckRuntime(): boolean {
  if (process.env.ORCA_PLUGIN_CHECK === '1') {
    return true
  }
  return process.argv.includes('check') && process.argv.includes('plugin')
}

function extractErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && code.trim()) {
      return code.trim()
    }
  }
  return 'action_failed'
}

function mergeSizesIntoSnapshot(
  snapshot: HygieneSnapshot,
  payload: SizesUpdatedPayload
): HygieneSnapshot {
  const nextWorktrees = snapshot.worktrees.map((wt) => {
    const updated = payload.worktreeSizes[wt.id]
    if (!updated) return wt
    return {
      ...wt,
      sizeBytes: updated.sizeBytes,
      sizeCached: updated.cached
    }
  })
  return {
    ...snapshot,
    worktrees: nextWorktrees,
    storage: payload.storage
  }
}

export function createWorkerService(
  orca: OrcaWorkerApi,
  overrides?: Partial<HygieneServiceOptions>
): HygieneService {
  return new HygieneService({
    storage: {
      get: (key) => orca.storage.get(key),
      set: (key, value) => orca.storage.set(key, value as never)
    },
    onSizesUpdated: (payload) => {
      orca.panels.post('hygiene.sizesUpdated', payload)
    },
    log: (msg) => orca.log(msg),
    ...overrides
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  const isCheckMode = testDepsOverride?.isCheckMode ?? detectPluginCheckRuntime()
  const nowFn = testDepsOverride?.now ?? (() => Date.now())
  const autoCheckDelayMs = testDepsOverride?.autoCheckDelayMs ?? AUTO_CHECK_DELAY_MS
  const watchIntervalMs = testDepsOverride?.watchIntervalMs ?? WATCH_INTERVAL_MS

  let disposed = false
  let cachedPluginKey: string | null = null
  let latestLocalSnapshot: HygieneSnapshot | null = null
  let cachedSettings: DailyReminderSettings = { ...DEFAULT_DAILY_REMINDER_SETTINGS }
  let cachedLanguageSetting: LanguageSetting = 'auto'
  let cachedHostLocale: string | null = null
  let hostLocaleLoaded = false
  let lastStatusBarPayload: StatusBarUpdatePayload | null = null
  let loggedSettingsDenied = false
  let autoCheckInFlight = false
  let lastObservedDateKey = getLocalDateKey(nowFn())
  let lastAutoCheckRunDate: string | null = null
  let lastDismissedDateMem: string | null = null

  const getActiveLocale = (): SupportedLocale =>
    resolveLocale(
      cachedLanguageSetting,
      cachedHostLocale ?? testDepsOverride?.fallbackHostLocale ?? detectFallbackSystemLocale()
    )

  const ensureHostLocaleLoaded = async (): Promise<void> => {
    if (hostLocaleLoaded) return
    hostLocaleLoaded = true
    try {
      const raw = await orca.storage.get(STORAGE_KEY_HOST_LOCALE)
      if (typeof raw === 'string' && raw.trim()) {
        cachedHostLocale = raw.trim()
      }
    } catch {
      // ignore storage read error
    }
  }

  const syncHostLocale = async (rawLocale?: string): Promise<void> => {
    await ensureHostLocaleLoaded()
    if (typeof rawLocale !== 'string' || !rawLocale.trim()) return
    const next = rawLocale.trim()
    if (cachedHostLocale === next) return
    cachedHostLocale = next
    try {
      await orca.storage.set(STORAGE_KEY_HOST_LOCALE, next as never)
    } catch (err) {
      const code = extractErrorCode(err)
      orca.log(`workspace-hygiene: host locale persist skipped (${code})`)
    }
  }

  const runner =
    testDepsOverride?.runner ?? new NodeCommandRunner(undefined, () => getActiveLocale())

  const readReminderSettings = async (): Promise<DailyReminderSettings> => {
    await ensureHostLocaleLoaded()
    if (!orca.settings || typeof orca.settings.get !== 'function') {
      cachedLanguageSetting = 'auto'
      return { ...DEFAULT_DAILY_REMINDER_SETTINGS }
    }
    try {
      const raw = await orca.settings.get()
      const rawRecord = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined
      cachedLanguageSetting = normalizeLanguageSetting(rawRecord?.language)
      cachedSettings = parseReminderSettings(raw)
      return cachedSettings
    } catch (err) {
      const code = extractErrorCode(err)
      if (!loggedSettingsDenied) {
        loggedSettingsDenied = true
        orca.log(`workspace-hygiene: settings read degraded to defaults (${code})`)
      }
      cachedLanguageSetting = 'auto'
      cachedSettings = { ...DEFAULT_DAILY_REMINDER_SETTINGS }
      return cachedSettings
    }
  }

  const readPersistedReminder = async (): Promise<PersistedDailyReminderState> => {
    try {
      const raw = await orca.storage.get(STORAGE_KEY_DAILY_REMINDER)
      const parsed = parsePersistedReminderState(raw)
      lastAutoCheckRunDate = parsed.lastAutoCheckDate
      lastDismissedDateMem = parsed.dismissedDate
      return parsed
    } catch {
      return createEmptyPersistedReminderState()
    }
  }

  const writePersistedReminder = async (next: PersistedDailyReminderState): Promise<void> => {
    lastAutoCheckRunDate = next.lastAutoCheckDate
    lastDismissedDateMem = next.dismissedDate
    try {
      await orca.storage.set(STORAGE_KEY_DAILY_REMINDER, next as never)
    } catch (err) {
      const code = extractErrorCode(err)
      orca.log(`workspace-hygiene: reminder state persist skipped (${code})`)
    }
  }

  const applyStatusBar = async (payload: StatusBarUpdatePayload): Promise<void> => {
    if (disposed) return
    if (
      lastStatusBarPayload &&
      lastStatusBarPayload.text === payload.text &&
      lastStatusBarPayload.tone === payload.tone &&
      lastStatusBarPayload.tooltip === payload.tooltip
    ) {
      return
    }
    if (!orca.host || typeof orca.host.call !== 'function') {
      return
    }
    if (typeof orca.host.has === 'function' && !orca.host.has('statusBar.update')) {
      return
    }
    try {
      await orca.host.call('statusBar.update', payload)
      lastStatusBarPayload = payload
    } catch (err) {
      const code = extractErrorCode(err)
      if (code !== 'unknown_method' && code !== 'unavailable') {
        orca.log(`workspace-hygiene: statusBar.update skipped (${code})`)
      }
    }
  }

  const evaluateAndSyncLocal = async (
    snapshot: HygieneSnapshot,
    options?: { afterMutation?: boolean; markAutoChecked?: boolean }
  ): Promise<HygieneSnapshot> => {
    const nowMs = nowFn()
    const settings = await readReminderSettings()
    const locale = getActiveLocale()
    let persisted = await readPersistedReminder()

    // Remote snapshots never trigger local reminders or overwrite local status bar.
    if (snapshot.isRemote) {
      const remoteReminder = evaluateDailyReminder({
        snapshot,
        settings,
        persisted,
        now: nowMs,
        locale
      })
      return { ...snapshot, reminder: remoteReminder }
    }

    const lowDiskWarningGB = resolveMinFreeDiskGB({
      lowDiskWarningGB:
        typeof settings.lowDiskWarningGB === 'number'
          ? settings.lowDiskWarningGB
          : DEFAULT_LOW_DISK_WARNING_GB
    })
    const diskGuard = evaluateLowDiskGuard(snapshot.storage.freeDiskBytes, lowDiskWarningGB)
    const lowDiskWarningActive = diskGuard.isLow
    const enrichedSnapshot: HygieneSnapshot = {
      ...snapshot,
      storage: {
        ...snapshot.storage,
        lowDiskWarningGB,
        lowDiskWarningActive,
        diskGuard
      }
    }

    latestLocalSnapshot = enrichedSnapshot
    const today = getLocalDateKey(nowMs)
    let persistedChanged = false

    if (options?.markAutoChecked && persisted.lastAutoCheckDate !== today) {
      persisted = {
        ...persisted,
        lastAutoCheckDate: today,
        updatedAt: nowMs
      }
      persistedChanged = true
    }

    let reminder = evaluateDailyReminder({
      snapshot: enrichedSnapshot,
      settings,
      persisted,
      now: nowMs,
      locale
    })

    // After a user cleanup drops reclaimable items below threshold, auto-silence for today.
    if (
      options?.afterMutation &&
      !reminder.visible &&
      !reminder.dismissedToday &&
      settings.dailyReminderEnabled &&
      getLocalHour(nowMs) >= settings.reminderHour
    ) {
      persisted = {
        ...persisted,
        dismissedDate: today,
        dismissReason: 'cleared',
        updatedAt: nowMs
      }
      persistedChanged = true
      reminder = evaluateDailyReminder({
        snapshot: enrichedSnapshot,
        settings,
        persisted,
        now: nowMs,
        locale
      })
    }

    if (reminder.visible && persisted.remindedDate !== today) {
      persisted = {
        ...persisted,
        remindedDate: today,
        updatedAt: nowMs
      }
      persistedChanged = true
    }

    if (persistedChanged) {
      await writePersistedReminder(persisted)
    }

    await applyStatusBar(computeStatusBarUpdate(enrichedSnapshot, reminder, locale))
    return { ...enrichedSnapshot, reminder }
  }

  const handleAsyncSizesUpdated = async (payload: SizesUpdatedPayload): Promise<void> => {
    if (disposed) return
    if (!latestLocalSnapshot) {
      orca.panels.post('hygiene.sizesUpdated', payload)
      return
    }
    if (
      typeof payload.scanId === 'number' &&
      typeof latestLocalSnapshot.scanId === 'number' &&
      payload.scanId < latestLocalSnapshot.scanId
    ) {
      orca.panels.post('hygiene.sizesUpdated', payload)
      return
    }
    const merged = mergeSizesIntoSnapshot(latestLocalSnapshot, payload)
    const enriched = await evaluateAndSyncLocal(merged)
    if (disposed) return
    orca.panels.post('hygiene.sizesUpdated', {
      ...payload,
      storage: enriched.storage,
      reminder: enriched.reminder
    })
  }

  const service = createWorkerService(orca, {
    runner,
    getLocale: () => getActiveLocale(),
    onSizesUpdated: (payload) => {
      void handleAsyncSizesUpdated(payload)
    },
    ...(testDepsOverride?.serviceOverrides ?? {})
  })

  const openHygienePanel = async (): Promise<OpenPanelResult> => {
    if (isCheckMode) {
      return { ok: true, opened: false }
    }
    try {
      if (!cachedPluginKey) {
        const listResult = await runner.runOrcaJson<PluginListResult>(
          ['plugin', 'list', '--json'],
          10_000
        )
        const match = (listResult?.plugins ?? []).find((plugin) =>
          plugin.panels?.some((panel) => panel?.id === PANEL_ID)
        )
        if (typeof match?.pluginKey === 'string' && match.pluginKey.trim()) {
          cachedPluginKey = match.pluginKey.trim()
        }
      }
      if (!cachedPluginKey) {
        orca.log('workspace-hygiene: plugin key not found in plugin list')
        return { ok: false, opened: false, code: 'not_found' }
      }
      await runner.runOrcaJson<unknown>(
        ['plugin', 'open', cachedPluginKey, '--panel', PANEL_ID, '--json'],
        10_000
      )
      return { ok: true, opened: true, pluginKey: cachedPluginKey }
    } catch (err) {
      const code = extractErrorCode(err)
      if (code !== 'no_workspace') {
        orca.log(`workspace-hygiene: plugin open failed (${code})`)
      }
      return { ok: false, opened: false, code }
    }
  }

  const runDailyAutoCheckIfDue = async (): Promise<void> => {
    if (disposed || autoCheckInFlight) return
    const nowMs = nowFn()
    const settings = await readReminderSettings()
    const persisted = await readPersistedReminder()
    if (!shouldRunDailyAutoCheck(settings, persisted, nowMs)) {
      return
    }
    autoCheckInFlight = true
    try {
      const snap = await service.scanFast({ forceRefresh: false })
      if (disposed) return
      await evaluateAndSyncLocal(snap, { markAutoChecked: true })
    } catch (err) {
      const code = extractErrorCode(err)
      orca.log(`workspace-hygiene: daily auto-check skipped (${code})`)
    } finally {
      autoCheckInFlight = false
    }
  }

  const track = (disposable: Disposable): void => {
    activeDisposables.add(disposable)
  }

  track({
    dispose: () => {
      disposed = true
    }
  })

  track(
    orca.commands.register(COMMAND_OPEN_HYGIENE, async () => {
      return openHygienePanel()
    })
  )

  track(
    orca.panels.handle('hygiene.setLocale', async (input) => {
      await syncHostLocale(input?.locale)
      await readReminderSettings()
      const locale = getActiveLocale()
      if (latestLocalSnapshot) {
        const persisted = await readPersistedReminder()
        const reminder = evaluateDailyReminder({
          snapshot: latestLocalSnapshot,
          settings: cachedSettings,
          persisted,
          now: nowFn(),
          locale
        })
        await applyStatusBar(computeStatusBarUpdate(latestLocalSnapshot, reminder, locale))
        orca.panels.post('hygiene.reminderUpdated', reminder)
      }
      return { locale }
    })
  )

  track(
    orca.panels.handle('hygiene.scan', async (input) => {
      if (input?.locale) {
        await syncHostLocale(input.locale)
      }
      await readReminderSettings()
      const snap = await service.scanFast({
        forceRefresh: Boolean(input?.forceRefresh),
        includeMainRoots: Boolean(input?.includeMainRoots),
        environment: input?.environment
      })
      return evaluateAndSyncLocal(snap)
    })
  )

  track(
    orca.panels.handle('hygiene.dirtyDetail', async (input) => {
      return service.getDirtyDetail(input.worktreeId, input.path)
    })
  )

  track(
    orca.panels.handle('hygiene.deleteWorktree', async (input) => {
      const result = await service.deleteWorktree(input)
      if (result.ok) {
        const refreshed = await service.scanFast({
          forceRefresh: false,
          environment: input.environment
        })
        const enriched = await evaluateAndSyncLocal(refreshed, {
          afterMutation: !refreshed.isRemote
        })
        orca.panels.post('hygiene.snapshotUpdated', enriched)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.batchDeleteWorktrees', async (input) => {
      const result = await service.batchDeleteWorktrees(input, (event) => {
        orca.panels.post('hygiene.batchDeleteProgress', event)
      })
      if (result.succeeded > 0) {
        const refreshed = await service.scanFast({
          forceRefresh: false,
          environment: 'local'
        })
        const enriched = await evaluateAndSyncLocal(refreshed, {
          afterMutation: true
        })
        orca.panels.post('hygiene.snapshotUpdated', enriched)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.openFolder', async (input) => {
      return service.openFolder(input.path)
    })
  )

  track(
    orca.panels.handle('hygiene.pruneGhostWorktrees', async (input) => {
      const result = await service.pruneGhostWorktrees(input)
      const refreshed = await service.scanFast({ forceRefresh: false })
      const enriched = await evaluateAndSyncLocal(refreshed, { afterMutation: true })
      orca.panels.post('hygiene.snapshotUpdated', enriched)
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.cleanAppDataCache', async (input) => {
      const result = await service.cleanAppDataCache(input.dirName)
      if (result.ok) {
        const refreshed = await service.scanFast({ forceRefresh: false })
        const enriched = await evaluateAndSyncLocal(refreshed, { afterMutation: true })
        orca.panels.post('hygiene.snapshotUpdated', enriched)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.logs', async () => {
      return { logs: await service.getLogs() }
    })
  )

  track(
    orca.panels.handle('hygiene.dismissDailyReminder', async () => {
      const nowMs = nowFn()
      const today = getLocalDateKey(nowMs)
      const prev = await readPersistedReminder()
      const nextPersisted: PersistedDailyReminderState = {
        ...prev,
        dismissedDate: today,
        dismissReason: 'user_dismissed',
        updatedAt: nowMs
      }
      await writePersistedReminder(nextPersisted)

      let reminder: DailyReminderState
      const settings = await readReminderSettings()
      const locale = getActiveLocale()
      if (latestLocalSnapshot) {
        reminder = evaluateDailyReminder({
          snapshot: latestLocalSnapshot,
          settings,
          persisted: nextPersisted,
          now: nowMs,
          locale
        })
        await applyStatusBar(computeStatusBarUpdate(latestLocalSnapshot, reminder, locale))
      } else {
        reminder = {
          visible: false,
          dateKey: today,
          tone: 'accent',
          summary: '',
          actionKind: 'reclaimable',
          actionLabel: getMessages(locale).reminderActionReclaim,
          reclaimableCount: 0,
          dirtyZombieCount: 0,
          reclaimableBytes: null,
          cacheCleanableBytes: null,
          estimatingSizes: false,
          dismissedToday: true,
          dismissReason: 'user_dismissed'
        }
        await applyStatusBar(createDefaultStatusBarUpdate(locale))
      }
      orca.panels.post('hygiene.reminderUpdated', reminder)
      return reminder
    })
  )

  track(
    orca.panels.handle('hygiene.previewReintegrate', async (input) => {
      return service.previewReintegrateWorktree(input.worktreeId)
    })
  )

  track(
    orca.panels.handle('hygiene.executeReintegrate', async (input) => {
      const result = await service.executeReintegrateWorktree(input)
      if (result.ok) {
        const refreshed = await service.scanFast({ forceRefresh: false })
        const enriched = await evaluateAndSyncLocal(refreshed, { afterMutation: true })
        orca.panels.post('hygiene.snapshotUpdated', enriched)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.archiveWorktree', async (input) => {
      const result = await service.archiveWorktreeById(input)
      if (result.ok) {
        const refreshed = await service.scanFast({ forceRefresh: false })
        const enriched = await evaluateAndSyncLocal(refreshed, { afterMutation: true })
        orca.panels.post('hygiene.snapshotUpdated', enriched)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.restoreWorktree', async (input) => {
      const result = await service.restoreArchivedWorktreeById(input)
      if (result.ok) {
        const refreshed = await service.scanFast({ forceRefresh: false })
        const enriched = await evaluateAndSyncLocal(refreshed)
        orca.panels.post('hygiene.snapshotUpdated', enriched)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.removeArchiveEntry', async (input) => {
      const result = await service.removeArchivedWorktreeEntry(input.archiveId)
      if (result.removed && latestLocalSnapshot) {
        const updated: HygieneSnapshot = {
          ...latestLocalSnapshot,
          archivedWorktrees: result.entries
        }
        latestLocalSnapshot = updated
        orca.panels.post('hygiene.snapshotUpdated', updated)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.addTag', async (input) => {
      const result = await service.addTag(input.worktreeId, input.tag)
      if (result.ok && latestLocalSnapshot) {
        const updated: HygieneSnapshot = {
          ...latestLocalSnapshot,
          allTags: result.allTags,
          worktrees: latestLocalSnapshot.worktrees.map((wt) =>
            wt.id === input.worktreeId ? { ...wt, tags: result.tags } : wt
          )
        }
        latestLocalSnapshot = updated
        orca.panels.post('hygiene.snapshotUpdated', updated)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.removeTag', async (input) => {
      const result = await service.removeTag(input.worktreeId, input.tag)
      if (latestLocalSnapshot) {
        const updated: HygieneSnapshot = {
          ...latestLocalSnapshot,
          allTags: result.allTags,
          worktrees: latestLocalSnapshot.worktrees.map((wt) =>
            wt.id === input.worktreeId ? { ...wt, tags: result.tags } : wt
          )
        }
        latestLocalSnapshot = updated
        orca.panels.post('hygiene.snapshotUpdated', updated)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.setPinned', async (input) => {
      const result = await service.setPinned(input.worktreeId, input.pinned)
      if (latestLocalSnapshot) {
        const updated: HygieneSnapshot = {
          ...latestLocalSnapshot,
          worktrees: latestLocalSnapshot.worktrees.map((wt) =>
            wt.id === input.worktreeId ? { ...wt, pinned: result.pinned } : wt
          )
        }
        latestLocalSnapshot = updated
        orca.panels.post('hygiene.snapshotUpdated', updated)
      }
      return result
    })
  )

  // Live settings subscription with graceful degradation on capability_denied or older hosts.
  if (orca.settings && typeof orca.settings.onDidChange === 'function') {
    try {
      const settingsDisposable = orca.settings.onDidChange(() => {
        if (disposed) return
        void (async () => {
          const settings = await readReminderSettings()
          if (disposed || !latestLocalSnapshot) return
          const locale = getActiveLocale()
          const persisted = await readPersistedReminder()
          const lowDiskWarningGB = resolveMinFreeDiskGB({
            lowDiskWarningGB:
              typeof settings.lowDiskWarningGB === 'number'
                ? settings.lowDiskWarningGB
                : DEFAULT_LOW_DISK_WARNING_GB
          })
          const diskGuard = evaluateLowDiskGuard(
            latestLocalSnapshot.storage.freeDiskBytes,
            lowDiskWarningGB
          )
          const lowDiskWarningActive = diskGuard.isLow
          const prevLowDiskGB = latestLocalSnapshot.storage.lowDiskWarningGB
          const prevLowDiskActive = latestLocalSnapshot.storage.lowDiskWarningActive
          latestLocalSnapshot = {
            ...latestLocalSnapshot,
            storage: {
              ...latestLocalSnapshot.storage,
              lowDiskWarningGB,
              lowDiskWarningActive,
              diskGuard
            }
          }
          const reminder = evaluateDailyReminder({
            snapshot: latestLocalSnapshot,
            settings,
            persisted,
            now: nowFn(),
            locale
          })
          await applyStatusBar(computeStatusBarUpdate(latestLocalSnapshot, reminder, locale))
          if (disposed) return
          orca.panels.post('hygiene.reminderUpdated', reminder)
          if (prevLowDiskGB !== lowDiskWarningGB || prevLowDiskActive !== lowDiskWarningActive) {
            orca.panels.post('hygiene.snapshotUpdated', { ...latestLocalSnapshot, reminder })
          }
        })()
      })
      track(settingsDisposable)
    } catch (err) {
      const code = extractErrorCode(err)
      orca.log(`workspace-hygiene: settings.onDidChange degraded (${code})`)
    }
  }

  // Zero-power startup lightweight check + 15-minute in-memory date-rollover watch (skipped in check mode).
  if (!isCheckMode) {
    const startupTimer = setTimeout(() => {
      void runDailyAutoCheckIfDue()
    }, autoCheckDelayMs)
    if (typeof startupTimer === 'object' && startupTimer !== null && 'unref' in startupTimer) {
      ;(startupTimer as { unref?: () => void }).unref?.()
    }
    track({
      dispose: () => {
        clearTimeout(startupTimer)
      }
    })

    const watchTimer = setInterval(() => {
      if (disposed) return
      const nowMs = nowFn()
      const currentDate = getLocalDateKey(nowMs)
      const currentHour = getLocalHour(nowMs)
      const dateRolledOver = currentDate !== lastObservedDateKey
      lastObservedDateKey = currentDate

      // Pure in-memory gate: 0 I/O when today was already checked or dismissed or before reminderHour.
      if (!cachedSettings.dailyReminderEnabled) {
        return
      }
      if (currentHour < cachedSettings.reminderHour) {
        return
      }
      if (lastDismissedDateMem === currentDate || lastAutoCheckRunDate === currentDate) {
        return
      }
      if (dateRolledOver || lastAutoCheckRunDate !== currentDate) {
        void runDailyAutoCheckIfDue()
      }
    }, watchIntervalMs)
    if (typeof watchTimer === 'object' && watchTimer !== null && 'unref' in watchTimer) {
      ;(watchTimer as { unref?: () => void }).unref?.()
    }
    track({
      dispose: () => {
        clearInterval(watchTimer)
      }
    })
  }
}

export function deactivate(): void {
  for (const disposable of activeDisposables) {
    disposable.dispose()
  }
  activeDisposables.clear()
}
