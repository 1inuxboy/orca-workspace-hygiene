// Pure daily reminder evaluation and status-bar projection for Workspace Hygiene.
// Zero I/O, zero token, strictly uses local timezone dates (never toISOString UTC dates).
import { DEFAULT_LOW_DISK_WARNING_GB, formatBytes } from './domain.ts'
import { getMessages, type SupportedLocale } from './i18n.ts'
import {
  STATUS_BAR_ITEM_ID,
  type DailyReminderSettings,
  type DailyReminderState,
  type HygieneSnapshot,
  type PersistedDailyReminderState,
  type ReminderActionKind,
  type ReminderDismissReason
} from './protocol.ts'

export const STORAGE_KEY_DAILY_REMINDER = 'hygiene.dailyReminderState.v1'

export const DEFAULT_DAILY_REMINDER_SETTINGS: DailyReminderSettings = {
  dailyReminderEnabled: true,
  reminderHour: 9,
  minReclaimableCount: 1,
  minReclaimableMB: 0,
  lowDiskWarningGB: DEFAULT_LOW_DISK_WARNING_GB
}

export const CACHE_REMINDER_FLOOR_MB = 200
export const STATUS_BAR_SIZE_THRESHOLD_BYTES = 100 * 1024 * 1024
export const STATUS_BAR_TEXT_MAX_LEN = 64
export const STATUS_BAR_TOOLTIP_MAX_LEN = 256

const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export type StatusBarTone = 'neutral' | 'accent' | 'warning' | 'danger'

export type StatusBarUpdatePayload = {
  id: string
  text: string
  tone: StatusBarTone
  tooltip: string
}

export type EvaluateDailyReminderInput = {
  snapshot: HygieneSnapshot
  settings: DailyReminderSettings
  persisted: PersistedDailyReminderState
  now?: Date | number
  locale?: SupportedLocale
}

function toLocalDate(now?: Date | number): Date {
  if (now instanceof Date) {
    return now
  }
  if (typeof now === 'number' && Number.isFinite(now)) {
    return new Date(now)
  }
  return new Date()
}

/** Local natural date key `YYYY-MM-DD` (never uses UTC `toISOString()`). */
export function getLocalDateKey(now?: Date | number): string {
  const d = toLocalDate(now)
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Local hour of day `0..23`. */
export function getLocalHour(now?: Date | number): number {
  return toLocalDate(now).getHours()
}

function parseIntInRange(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  const intVal = Math.trunc(value)
  if (intVal < min || intVal > max) {
    return fallback
  }
  return intVal
}

export function parseReminderSettings(raw: unknown): DailyReminderSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_DAILY_REMINDER_SETTINGS }
  }
  const record = raw as Record<string, unknown>
  return {
    dailyReminderEnabled:
      typeof record.dailyReminderEnabled === 'boolean'
        ? record.dailyReminderEnabled
        : DEFAULT_DAILY_REMINDER_SETTINGS.dailyReminderEnabled,
    reminderHour: parseIntInRange(
      record.reminderHour,
      DEFAULT_DAILY_REMINDER_SETTINGS.reminderHour,
      0,
      23
    ),
    minReclaimableCount: parseIntInRange(
      record.minReclaimableCount,
      DEFAULT_DAILY_REMINDER_SETTINGS.minReclaimableCount,
      1,
      1000
    ),
    minReclaimableMB: parseIntInRange(
      record.minReclaimableMB,
      DEFAULT_DAILY_REMINDER_SETTINGS.minReclaimableMB,
      0,
      1024 * 1024
    ),
    lowDiskWarningGB: parseIntInRange(
      record.lowDiskWarningGB,
      DEFAULT_LOW_DISK_WARNING_GB,
      0,
      10_240
    )
  }
}

function parseDateKeyOrNull(value: unknown): string | null {
  if (typeof value === 'string' && DATE_KEY_PATTERN.test(value)) {
    return value
  }
  return null
}

function parseDismissReason(value: unknown): ReminderDismissReason {
  if (value === 'user_dismissed' || value === 'cleared') {
    return value
  }
  return null
}

export function createEmptyPersistedReminderState(): PersistedDailyReminderState {
  return {
    dismissedDate: null,
    dismissReason: null,
    remindedDate: null,
    lastAutoCheckDate: null,
    updatedAt: 0
  }
}

export function parsePersistedReminderState(raw: unknown): PersistedDailyReminderState {
  if (!raw || typeof raw !== 'object') {
    return createEmptyPersistedReminderState()
  }
  const record = raw as Record<string, unknown>
  const dismissedDate = parseDateKeyOrNull(record.dismissedDate)
  return {
    dismissedDate,
    dismissReason: dismissedDate ? parseDismissReason(record.dismissReason) : null,
    remindedDate: parseDateKeyOrNull(record.remindedDate),
    lastAutoCheckDate: parseDateKeyOrNull(record.lastAutoCheckDate),
    updatedAt:
      typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : 0
  }
}

/**
 * Whether the background daily lightweight auto-check should run now.
 * Crucially returns false before `reminderHour` so `lastAutoCheckDate` is NOT consumed early.
 */
export function shouldRunDailyAutoCheck(
  settings: DailyReminderSettings,
  persisted: PersistedDailyReminderState,
  now?: Date | number
): boolean {
  if (!settings.dailyReminderEnabled) {
    return false
  }
  const today = getLocalDateKey(now)
  if (getLocalHour(now) < settings.reminderHour) {
    return false
  }
  if (persisted.dismissedDate === today) {
    return false
  }
  if (persisted.lastAutoCheckDate === today) {
    return false
  }
  return true
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text
  }
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`
}

function buildReminderSummary(params: {
  actionKind: ReminderActionKind
  reclaimableCount: number
  dirtyZombieCount: number
  reclaimableBytes: number | null
  cacheCleanableBytes: number | null
  estimatingSizes: boolean
  locale: SupportedLocale
}): string {
  const {
    actionKind,
    reclaimableCount,
    dirtyZombieCount,
    reclaimableBytes,
    cacheCleanableBytes,
    estimatingSizes,
    locale
  } = params
  const m = getMessages(locale)

  if (actionKind === 'reclaimable') {
    const parts = [m.reminderReclaimablePart(reclaimableCount)]
    if (dirtyZombieCount > 0) {
      parts.push(m.reminderDirtyPart(dirtyZombieCount))
    }
    const base = parts.join(' · ')
    if (reclaimableBytes === null) {
      return m.reminderEstimatingSuffix(base)
    }
    if (reclaimableBytes > 0) {
      const sizeStr = formatBytes(reclaimableBytes, { locale })
      return estimatingSizes
        ? m.reminderKnownEstimatingSuffix(base, sizeStr)
        : m.reminderEstimatedFreeSuffix(base, sizeStr)
    }
    if (estimatingSizes) {
      return m.reminderEstimatingSuffix(base)
    }
    return base
  }

  if (actionKind === 'dirty_zombie') {
    return m.reminderDirtyOnly(dirtyZombieCount)
  }

  if (cacheCleanableBytes !== null && cacheCleanableBytes > 0) {
    return m.reminderCacheWithSize(formatBytes(cacheCleanableBytes, { locale }))
  }
  return m.reminderCacheGeneric
}

export function evaluateDailyReminder(input: EvaluateDailyReminderInput): DailyReminderState {
  const { snapshot, settings, persisted, now } = input
  const locale: SupportedLocale = input.locale ?? 'en'
  const m = getMessages(locale)
  const dateKey = getLocalDateKey(now)
  const hour = getLocalHour(now)
  const dismissedToday = persisted.dismissedDate === dateKey
  const dismissReason: ReminderDismissReason = dismissedToday ? persisted.dismissReason : null

  // Remote environments never trigger local daily reminders or overwrite local status bar.
  if (snapshot.isRemote) {
    return {
      visible: false,
      dateKey,
      tone: 'accent',
      summary: '',
      actionKind: 'reclaimable',
      actionLabel: m.reminderActionReclaim,
      reclaimableCount: 0,
      dirtyZombieCount: 0,
      reclaimableBytes: null,
      cacheCleanableBytes: null,
      estimatingSizes: false,
      dismissedToday,
      dismissReason
    }
  }

  const reclaimableItems = snapshot.worktrees.filter(
    (wt) => !wt.isMainWorktree && !wt.isRemote && wt.bucket === 'reclaimable'
  )
  const reclaimableCount = snapshot.counts.reclaimable
  const dirtyZombieCount = snapshot.counts.dirtyZombie
  const actionableCount = reclaimableCount + dirtyZombieCount

  // Safe reclaimable bytes: ONLY non-main reclaimable worktrees + whitelisted cleanable AppData caches.
  // Dirty zombies are strictly excluded from reclaimable bytes.
  let wtKnownBytes = 0
  let wtKnownCount = 0
  let wtUnknownCount = 0
  for (const wt of reclaimableItems) {
    if (typeof wt.sizeBytes === 'number' && Number.isFinite(wt.sizeBytes)) {
      wtKnownBytes += wt.sizeBytes
      wtKnownCount += 1
    } else {
      wtUnknownCount += 1
    }
  }

  const cleanableCaches = snapshot.storage.appDataTopDirs.filter(
    (dir) => dir.cleanable && !dir.protected
  )
  let cacheKnownBytes = 0
  let cacheKnownCount = 0
  let cacheUnknownCount = 0
  for (const dir of cleanableCaches) {
    if (typeof dir.sizeBytes === 'number' && Number.isFinite(dir.sizeBytes)) {
      cacheKnownBytes += dir.sizeBytes
      cacheKnownCount += 1
    } else {
      cacheUnknownCount += 1
    }
  }

  const worktreeReclaimableBytes: number | null =
    reclaimableItems.length === 0 ? 0 : wtKnownCount > 0 ? wtKnownBytes : null
  const cacheCleanableBytes: number | null =
    cleanableCaches.length === 0 ? 0 : cacheKnownCount > 0 ? cacheKnownBytes : null

  // Do not fabricate 0 B when reclaimable worktree sizes are still null and cache has no bytes.
  let reclaimableBytes: number | null
  if (worktreeReclaimableBytes === null && (cacheCleanableBytes === null || cacheCleanableBytes === 0)) {
    reclaimableBytes = null
  } else {
    reclaimableBytes = (worktreeReclaimableBytes ?? 0) + (cacheCleanableBytes ?? 0)
  }

  const estimatingSizes = Boolean(
    snapshot.storage.scanning ||
      wtUnknownCount > 0 ||
      (reclaimableCount > 0 && reclaimableItems.length === 0) ||
      cacheUnknownCount > 0
  )

  const minBytes = settings.minReclaimableMB * 1024 * 1024
  const cacheFallbackMinBytes = Math.max(settings.minReclaimableMB, CACHE_REMINDER_FLOOR_MB) * 1024 * 1024

  let meetsThreshold = false
  let actionKind: ReminderActionKind = 'reclaimable'
  let tone: 'accent' | 'warning' = 'accent'
  let actionLabel = m.reminderActionReclaim

  if (reclaimableCount > 0 && actionableCount >= settings.minReclaimableCount) {
    const sizeReady = minBytes <= 0 || (reclaimableBytes !== null && reclaimableBytes >= minBytes)
    if (sizeReady) {
      meetsThreshold = true
      actionKind = 'reclaimable'
      tone = 'accent'
      actionLabel = m.reminderActionReclaim
    }
  } else if (reclaimableCount === 0 && dirtyZombieCount > 0 && actionableCount >= settings.minReclaimableCount) {
    const sizeReady = minBytes <= 0 || (cacheCleanableBytes !== null && cacheCleanableBytes >= minBytes)
    if (sizeReady) {
      meetsThreshold = true
      actionKind = 'dirty_zombie'
      tone = 'warning'
      actionLabel = m.reminderActionInspect
    }
  }

  if (!meetsThreshold && cacheCleanableBytes !== null && cacheCleanableBytes >= cacheFallbackMinBytes) {
    meetsThreshold = true
    actionKind = 'storage'
    tone = 'accent'
    actionLabel = m.reminderActionClean
  }

  const visible =
    settings.dailyReminderEnabled &&
    !dismissedToday &&
    hour >= settings.reminderHour &&
    meetsThreshold

  const summary = meetsThreshold
    ? buildReminderSummary({
        actionKind,
        reclaimableCount,
        dirtyZombieCount,
        reclaimableBytes,
        cacheCleanableBytes,
        estimatingSizes,
        locale
      })
    : ''

  return {
    visible,
    dateKey,
    tone,
    summary,
    actionKind,
    actionLabel,
    reclaimableCount,
    dirtyZombieCount,
    reclaimableBytes,
    cacheCleanableBytes,
    estimatingSizes,
    dismissedToday,
    dismissReason
  }
}

export function createDefaultStatusBarUpdate(
  locale: SupportedLocale = 'en'
): StatusBarUpdatePayload {
  const m = getMessages(locale)
  return {
    id: STATUS_BAR_ITEM_ID,
    text: m.statusBarDefaultText,
    tone: 'neutral',
    tooltip: m.statusBarDefaultTooltip
  }
}

export function computeStatusBarUpdate(
  snapshot: HygieneSnapshot,
  reminder: DailyReminderState,
  locale: SupportedLocale = 'en'
): StatusBarUpdatePayload {
  const m = getMessages(locale)
  if (snapshot.isRemote) {
    return createDefaultStatusBarUpdate(locale)
  }

  if (snapshot.counts.conflicts > 0) {
    return {
      id: STATUS_BAR_ITEM_ID,
      text: truncateText(m.statusBarConflictsText(snapshot.counts.conflicts), STATUS_BAR_TEXT_MAX_LEN),
      tone: 'danger',
      tooltip: truncateText(
        m.statusBarConflictsTooltip(snapshot.counts.conflicts),
        STATUS_BAR_TOOLTIP_MAX_LEN
      )
    }
  }

  const lowDiskSuffix =
    snapshot.storage.lowDiskWarningActive && typeof snapshot.storage.freeDiskBytes === 'number'
      ? m.statusBarLowDiskSuffix(formatBytes(snapshot.storage.freeDiskBytes, { locale }))
      : null

  if (!reminder.visible) {
    const base = createDefaultStatusBarUpdate(locale)
    if (lowDiskSuffix) {
      return {
        ...base,
        tooltip: truncateText(`${base.tooltip} · ${lowDiskSuffix}`, STATUS_BAR_TOOLTIP_MAX_LEN)
      }
    }
    return base
  }

  let text: string
  if (reminder.actionKind === 'storage') {
    if (
      reminder.cacheCleanableBytes !== null &&
      reminder.cacheCleanableBytes >= STATUS_BAR_SIZE_THRESHOLD_BYTES
    ) {
      text = `Hygiene · ${formatBytes(reminder.cacheCleanableBytes, { locale })}`
    } else {
      text = m.statusBarCacheText
    }
  } else if (
    reminder.actionKind === 'reclaimable' &&
    reminder.reclaimableBytes !== null &&
    reminder.reclaimableBytes >= STATUS_BAR_SIZE_THRESHOLD_BYTES
  ) {
    text = `Hygiene · ${formatBytes(reminder.reclaimableBytes, { locale })}`
  } else {
    const pendingCount = reminder.reclaimableCount + reminder.dirtyZombieCount
    text = m.statusBarPendingText(pendingCount)
  }

  const baseTooltip = m.statusBarReminderTooltip(
    reminder.summary || m.statusBarReminderFallbackSummary
  )
  return {
    id: STATUS_BAR_ITEM_ID,
    text: truncateText(text, STATUS_BAR_TEXT_MAX_LEN),
    tone: reminder.actionKind === 'dirty_zombie' ? 'warning' : 'accent',
    tooltip: truncateText(
      lowDiskSuffix ? `${baseTooltip} · ${lowDiskSuffix}` : baseTooltip,
      STATUS_BAR_TOOLTIP_MAX_LEN
    )
  }
}
