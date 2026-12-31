// Configurable Low-Disk Guard evaluation (stablyai/orca#86003).
// Pure zero-I/O, zero-token threshold evaluation for Storage view, top warning banner,
// and pre-restore / pre-reintegrate / pre-create warnings — zero new hook permissions required.

export const BYTES_PER_GB = 1024 * 1024 * 1024
export const DEFAULT_MIN_FREE_DISK_GB = 10
export const CRITICAL_DISK_RATIO = 0.5
const MAX_MIN_FREE_DISK_GB = 10_240

export type LowDiskSeverity = 'disabled' | 'unknown' | 'ok' | 'warning' | 'critical'

export type LowDiskGuardStatus = {
  enabled: boolean
  thresholdGB: number
  thresholdBytes: number
  freeDiskBytes: number | null
  freeDiskGB: number | null
  severity: LowDiskSeverity
  isLow: boolean
  isCritical: boolean
  deficitBytes: number
}

export type PreOperationDiskWarning = {
  shouldWarn: boolean
  severity: LowDiskSeverity
  operation: 'restore' | 'reintegrate' | 'create'
  freeDiskBytes: number | null
  thresholdGB: number
  reason: string | null
}

function parseThresholdGB(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null
  }
  if (value === 0) {
    return 0
  }
  return Math.min(MAX_MIN_FREE_DISK_GB, value)
}

function formatGigabytes(bytes: number): string {
  const gb = bytes / BYTES_PER_GB
  if (gb < 0.1 && bytes > 0) {
    return '<0.1 GB'
  }
  return `${gb >= 100 ? gb.toFixed(0) : gb.toFixed(1)} GB`
}

function describeOperation(operation: PreOperationDiskWarning['operation']): string {
  switch (operation) {
    case 'restore':
      return 'restoring an archived worktree'
    case 'reintegrate':
      return 'reintegrating a worktree'
    case 'create':
      return 'creating a new worktree'
  }
}

/**
 * Resolves the effective free-disk threshold (in GB).
 * Accepts `minFreeDiskGB ?? lowDiskWarningGB ?? DEFAULT_MIN_FREE_DISK_GB` (`0` disables)
 * so existing installs using `lowDiskWarningGB` migrate seamlessly with zero new capabilities.
 */
export function resolveMinFreeDiskGB(
  settings?: { minFreeDiskGB?: unknown; lowDiskWarningGB?: unknown } | null
): number {
  if (!settings || typeof settings !== 'object') {
    return DEFAULT_MIN_FREE_DISK_GB
  }
  const explicit = parseThresholdGB(settings.minFreeDiskGB)
  if (explicit !== null) {
    return explicit
  }
  const legacy = parseThresholdGB(settings.lowDiskWarningGB)
  if (legacy !== null) {
    return legacy
  }
  return DEFAULT_MIN_FREE_DISK_GB
}

export function evaluateLowDiskGuard(
  freeDiskBytes: number | null | undefined,
  minFreeDiskGB: number = DEFAULT_MIN_FREE_DISK_GB
): LowDiskGuardStatus {
  const parsedThreshold = parseThresholdGB(minFreeDiskGB)
  const thresholdGB = parsedThreshold === null ? DEFAULT_MIN_FREE_DISK_GB : parsedThreshold
  const enabled = thresholdGB > 0
  const thresholdBytes = Math.round(thresholdGB * BYTES_PER_GB)

  const hasValidFreeBytes =
    typeof freeDiskBytes === 'number' && Number.isFinite(freeDiskBytes) && freeDiskBytes >= 0
  const normalizedFreeBytes = hasValidFreeBytes ? freeDiskBytes : null
  const freeDiskGB =
    normalizedFreeBytes !== null ? Number((normalizedFreeBytes / BYTES_PER_GB).toFixed(2)) : null

  if (!enabled) {
    return {
      enabled: false,
      thresholdGB: 0,
      thresholdBytes: 0,
      freeDiskBytes: normalizedFreeBytes,
      freeDiskGB,
      severity: 'disabled',
      isLow: false,
      isCritical: false,
      deficitBytes: 0
    }
  }

  if (normalizedFreeBytes === null) {
    return {
      enabled: true,
      thresholdGB,
      thresholdBytes,
      freeDiskBytes: null,
      freeDiskGB: null,
      severity: 'unknown',
      isLow: false,
      isCritical: false,
      deficitBytes: 0
    }
  }

  if (normalizedFreeBytes < thresholdBytes * CRITICAL_DISK_RATIO) {
    return {
      enabled: true,
      thresholdGB,
      thresholdBytes,
      freeDiskBytes: normalizedFreeBytes,
      freeDiskGB,
      severity: 'critical',
      isLow: true,
      isCritical: true,
      deficitBytes: Math.max(0, thresholdBytes - normalizedFreeBytes)
    }
  }

  if (normalizedFreeBytes < thresholdBytes) {
    return {
      enabled: true,
      thresholdGB,
      thresholdBytes,
      freeDiskBytes: normalizedFreeBytes,
      freeDiskGB,
      severity: 'warning',
      isLow: true,
      isCritical: false,
      deficitBytes: Math.max(0, thresholdBytes - normalizedFreeBytes)
    }
  }

  return {
    enabled: true,
    thresholdGB,
    thresholdBytes,
    freeDiskBytes: normalizedFreeBytes,
    freeDiskGB,
    severity: 'ok',
    isLow: false,
    isCritical: false,
    deficitBytes: 0
  }
}

export function evaluatePreOperationDiskGuard(
  operation: 'restore' | 'reintegrate' | 'create',
  freeDiskBytes: number | null | undefined,
  minFreeDiskGB: number = DEFAULT_MIN_FREE_DISK_GB
): PreOperationDiskWarning {
  const status = evaluateLowDiskGuard(freeDiskBytes, minFreeDiskGB)
  if (!status.isLow || status.freeDiskBytes === null) {
    return {
      shouldWarn: false,
      severity: status.severity,
      operation,
      freeDiskBytes: status.freeDiskBytes,
      thresholdGB: status.thresholdGB,
      reason: null
    }
  }

  const levelPrefix = status.isCritical ? 'Critically low' : 'Low'
  const opDesc = describeOperation(operation)
  const freeLabel = formatGigabytes(status.freeDiskBytes)
  return {
    shouldWarn: true,
    severity: status.severity,
    operation,
    freeDiskBytes: status.freeDiskBytes,
    thresholdGB: status.thresholdGB,
    reason: `${levelPrefix} free disk space (${freeLabel} free, threshold ${status.thresholdGB} GB) before ${opDesc}. Consider reclaiming space first.`
  }
}
