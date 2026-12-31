import { assert, test } from 'orca/testing'
import {
  BYTES_PER_GB,
  CRITICAL_DISK_RATIO,
  DEFAULT_MIN_FREE_DISK_GB,
  evaluateLowDiskGuard,
  evaluatePreOperationDiskGuard,
  resolveMinFreeDiskGB
} from './disk-guard.ts'

test('resolveMinFreeDiskGB prefers minFreeDiskGB, falls back to legacy lowDiskWarningGB, and supports 0 to disable', () => {
  assert.equal(resolveMinFreeDiskGB(undefined), DEFAULT_MIN_FREE_DISK_GB)
  assert.equal(resolveMinFreeDiskGB(null), DEFAULT_MIN_FREE_DISK_GB)
  assert.equal(resolveMinFreeDiskGB({}), DEFAULT_MIN_FREE_DISK_GB)

  assert.equal(resolveMinFreeDiskGB({ lowDiskWarningGB: 15 }), 15)
  assert.equal(resolveMinFreeDiskGB({ minFreeDiskGB: 20, lowDiskWarningGB: 15 }), 20)
  assert.equal(resolveMinFreeDiskGB({ minFreeDiskGB: 0, lowDiskWarningGB: 15 }), 0)
  assert.equal(resolveMinFreeDiskGB({ lowDiskWarningGB: 0 }), 0)

  // Invalid negative / NaN / string values fall back cleanly.
  assert.equal(resolveMinFreeDiskGB({ minFreeDiskGB: -5, lowDiskWarningGB: 25 }), 25)
  assert.equal(resolveMinFreeDiskGB({ minFreeDiskGB: Number.NaN, lowDiskWarningGB: 'bad' }), 10)
})

test('evaluateLowDiskGuard classifies disabled, unknown, ok, warning, and critical thresholds accurately', () => {
  assert.equal(DEFAULT_MIN_FREE_DISK_GB, 10)
  assert.equal(CRITICAL_DISK_RATIO, 0.5)

  const disabled = evaluateLowDiskGuard(1 * BYTES_PER_GB, 0)
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.severity, 'disabled')
  assert.equal(disabled.isLow, false)
  assert.equal(disabled.isCritical, false)
  assert.equal(disabled.deficitBytes, 0)

  const unknownNull = evaluateLowDiskGuard(null, 10)
  assert.equal(unknownNull.enabled, true)
  assert.equal(unknownNull.severity, 'unknown')
  assert.equal(unknownNull.freeDiskBytes, null)
  assert.equal(unknownNull.freeDiskGB, null)
  assert.equal(unknownNull.isLow, false)

  const unknownNeg = evaluateLowDiskGuard(-100, 10)
  assert.equal(unknownNeg.severity, 'unknown')

  // Boundary: exact threshold is OK.
  const okBoundary = evaluateLowDiskGuard(10 * BYTES_PER_GB, 10)
  assert.equal(okBoundary.severity, 'ok')
  assert.equal(okBoundary.isLow, false)
  assert.equal(okBoundary.isCritical, false)
  assert.equal(okBoundary.deficitBytes, 0)
  assert.equal(okBoundary.freeDiskGB, 10)

  // Warning band: [50% .. <100%) of threshold.
  const warningHalf = evaluateLowDiskGuard(5 * BYTES_PER_GB, 10)
  assert.equal(warningHalf.severity, 'warning')
  assert.equal(warningHalf.isLow, true)
  assert.equal(warningHalf.isCritical, false)
  assert.equal(warningHalf.deficitBytes, 5 * BYTES_PER_GB)

  const warningNear = evaluateLowDiskGuard(8.5 * BYTES_PER_GB, 10)
  assert.equal(warningNear.severity, 'warning')
  assert.equal(warningNear.isLow, true)
  assert.equal(warningNear.isCritical, false)
  assert.equal(warningNear.freeDiskGB, 8.5)

  // Critical band: < 50% of threshold.
  const critical = evaluateLowDiskGuard(3.2 * BYTES_PER_GB, 10)
  assert.equal(critical.severity, 'critical')
  assert.equal(critical.isLow, true)
  assert.equal(critical.isCritical, true)
  assert.equal(critical.freeDiskGB, 3.2)
  assert.ok(critical.deficitBytes > 6 * BYTES_PER_GB)

  const zeroFree = evaluateLowDiskGuard(0, 10)
  assert.equal(zeroFree.severity, 'critical')
  assert.equal(zeroFree.isCritical, true)
  assert.equal(zeroFree.deficitBytes, 10 * BYTES_PER_GB)
})

test('evaluatePreOperationDiskGuard produces structured warnings for restore, reintegrate, and create without hook permissions', () => {
  const okRestore = evaluatePreOperationDiskGuard('restore', 25 * BYTES_PER_GB, 10)
  assert.equal(okRestore.shouldWarn, false)
  assert.equal(okRestore.severity, 'ok')
  assert.equal(okRestore.reason, null)

  const disabledCreate = evaluatePreOperationDiskGuard('create', 0, 0)
  assert.equal(disabledCreate.shouldWarn, false)
  assert.equal(disabledCreate.severity, 'disabled')
  assert.equal(disabledCreate.reason, null)

  const unknownReintegrate = evaluatePreOperationDiskGuard('reintegrate', undefined, 10)
  assert.equal(unknownReintegrate.shouldWarn, false)
  assert.equal(unknownReintegrate.severity, 'unknown')
  assert.equal(unknownReintegrate.reason, null)

  const warnRestore = evaluatePreOperationDiskGuard('restore', 7.5 * BYTES_PER_GB, 10)
  assert.equal(warnRestore.shouldWarn, true)
  assert.equal(warnRestore.severity, 'warning')
  assert.equal(warnRestore.operation, 'restore')
  assert.equal(warnRestore.thresholdGB, 10)
  assert.ok(warnRestore.reason)
  assert.match(warnRestore.reason, /Low free disk space/i)
  assert.match(warnRestore.reason, /restoring an archived worktree/i)

  const critReintegrate = evaluatePreOperationDiskGuard('reintegrate', 2.1 * BYTES_PER_GB, 10)
  assert.equal(critReintegrate.shouldWarn, true)
  assert.equal(critReintegrate.severity, 'critical')
  assert.ok(critReintegrate.reason)
  assert.match(critReintegrate.reason, /Critically low/i)
  assert.match(critReintegrate.reason, /reintegrating a worktree/i)

  const critCreate = evaluatePreOperationDiskGuard('create', 1 * BYTES_PER_GB, 10)
  assert.equal(critCreate.shouldWarn, true)
  assert.equal(critCreate.severity, 'critical')
  assert.ok(critCreate.reason)
  assert.match(critCreate.reason, /creating a new worktree/i)
})
