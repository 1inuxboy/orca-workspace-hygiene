// Bilingual i18n dictionary and locale resolver for Workspace Hygiene.
// Supports English ('en') and Simplified Chinese ('zh-CN'), following Orca UI locale by default.

export type SupportedLocale = 'en' | 'zh-CN'
export type LanguageSetting = 'auto' | SupportedLocale

export const STORAGE_KEY_HOST_LOCALE = 'hygiene.hostLocale.v1'

export function normalizeLanguageSetting(raw: unknown): LanguageSetting {
  if (raw === 'en' || raw === 'zh-CN' || raw === 'auto') {
    return raw
  }
  return 'auto'
}

export function isChineseLocaleTag(tag?: string | null): boolean {
  if (typeof tag !== 'string') return false
  const normalized = tag.trim().toLowerCase()
  return normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_')
}

export function resolveLocale(
  setting: unknown,
  hostLocale?: string | null
): SupportedLocale {
  const normalizedSetting = normalizeLanguageSetting(setting)
  if (normalizedSetting === 'en') return 'en'
  if (normalizedSetting === 'zh-CN') return 'zh-CN'
  return isChineseLocaleTag(hostLocale) ? 'zh-CN' : 'en'
}

export function detectFallbackSystemLocale(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().locale
    if (typeof resolved === 'string' && resolved.trim()) {
      return resolved.trim()
    }
  } catch {
    // ignore Intl fallback errors
  }
  if (typeof process !== 'undefined' && process.env) {
    const envLocale = process.env.LC_ALL || process.env.LANG
    if (typeof envLocale === 'string' && envLocale.trim()) {
      return envLocale.trim()
    }
  }
  return 'en'
}

export interface Messages {
  // CLI
  cliEmptyOutput: (args: string) => string
  cliInvalidJson: (snippet: string) => string
  cliExecFailed: string
  cliOpenedFolder: (target: string) => string
  cliOpenFolderFailed: (err: string) => string

  // Domain
  localEnvLabel: string
  conflictActiveSessions: (count: number) => string
  conflictDirtyCrossOccupancy: (dirtyCount: number) => string
  guardMainRootProtected: string
  guardActiveWorking: string
  guardProtectedFallback: string
  cacheStatelessNote: string
  cacheProtectedNote: string
  cacheReadOnlyNote: string
  invalidDirName: (dirName: string) => string
  guardCacheNotWhitelisted: (dirName: string) => string
  calculatingSize: string
  freedSpaceWithUnknown: (known: string, unknownCount: number) => string
  freedSpaceAllUnknown: (unknownCount: number) => string
  batchRemoteUnsupported: string
  batchWorktreeMissing: string
  batchGitStatusUnknown: string
  batchDirtyBlocked: (dirtyCount: number) => string
  batchAheadBlocked: (aheadCount: number) => string

  // Service
  remoteConnectFailed: (env: string, msg: string) => string
  listWorktreesFailed: (err: string) => string
  listOccupancyFailed: (err: string) => string
  untrackedFilesCount: (count: number) => string
  noDiffStat: string
  noDiffPreview: string
  missingWorktreeIdOrPath: string
  remotePatchUnsupported: string
  deleteWorktreeFailed: (env: string, err: string) => string
  deleteFailedBackupKept: (detail: string, patchPath: string) => string
  worktreeRemoved: (env: string, name: string) => string
  backupLabel: (patchPath: string) => string
  branchDeletedSafely: string
  branchKeptProtected: string
  batchListEmpty: string
  guardBlockedNoDelete: string
  batchGuardBlockedLog: (name: string, reason: string) => string
  batchReclaimedLog: (name: string) => string
  deleteFailedShort: (err: string) => string
  batchReclaimFailedLog: (name: string, err: string) => string
  batchSummarySuccess: (succeeded: number, freedText: string) => string
  batchSummaryPartial: (succeeded: number, failed: number, freedText: string) => string
  pathTraversalBlocked: (dirName: string) => string
  cacheCleanedDetail: (dirName: string, removed: number, skipped: number) => string

  // Reminder & Status Bar
  reminderReclaimablePart: (count: number) => string
  reminderDirtyPart: (count: number) => string
  reminderEstimatingSuffix: (base: string) => string
  reminderKnownEstimatingSuffix: (base: string, sizeStr: string) => string
  reminderEstimatedFreeSuffix: (base: string, sizeStr: string) => string
  reminderDirtyOnly: (count: number) => string
  reminderCacheWithSize: (sizeStr: string) => string
  reminderCacheGeneric: string
  reminderActionReclaim: string
  reminderActionInspect: string
  reminderActionClean: string
  statusBarDefaultText: string
  statusBarDefaultTooltip: string
  statusBarConflictsText: (count: number) => string
  statusBarConflictsTooltip: (count: number) => string
  statusBarCacheText: string
  statusBarPendingText: (count: number) => string
  statusBarReminderTooltip: (summary: string) => string
  statusBarReminderFallbackSummary: string

  // Panel
  batchNotExecutedTitle: string
  bucketReclaimable: string
  bucketDirtyZombie: string
  bucketAheadBranch: string
  bucketRemote: string
  bucketActive: string
  dismissReminderFailedTitle: string
  openFolderFailedTitle: string
  deleteSuccessPatchTitle: string
  deleteSuccessTitle: string
  deleteFailedTitle: string
  cacheCleanedTitle: (freed: string) => string
  cacheCleanFailedTitle: string
  todayReminderBadge: string
  dismissTodayBtn: string
  sizeUnknownLabel: string
  statusQueued: string
  statusReclaimingSpinner: string
  statusReclaimingBadge: string
  statusReclaimedBadge: string
  statusFailedBadge: string
  mainRootBadge: string
  conflictBadge: string
  batchFailedLine: (err: string) => string
  sizeAndIdleDays: (sizeLabel: string, idleDays: number) => string
  dirtyStatusUnknownSuffix: string
  occupancyLine: (status: string, active: number, total: number, terminals: number) => string
  openFolderTooltip: string
  openBtn: string
  dirtyDetailTooltip: string
  collapseDiffBtn: string
  dirtyCountBtn: (count: number) => string
  backupPatchTooltip: string
  backupAndDeleteBtn: string
  deleteRemoteTooltip: string
  deleteLocalTooltip: string
  deleteBtn: string
  loadingDirtySpinner: string
  loadFailedLine: (err: string) => string
  retryBtn: string
  dirtyFilesHeader: (count: number) => string
  dirtyFilesStatLabel: string
  moreFilesSuffix: (count: number) => string
  diffPreviewLabel: string
  noDirtyDetail: string
  confirmDeleteRemoteTitle: (name: string, env: string) => string
  confirmDeletePatchTitle: (name: string) => string
  confirmDeleteLocalTitle: (name: string) => string
  remoteDeleteWarning: string
  targetPathLine: (p: string) => string
  deleteBranchSwitchLabel: string
  executingBtn: string
  confirmBackupDeleteBtn: string
  confirmDeleteBtn: string
  cancelBtn: string
  noOccupancyTitle: string
  noOccupancyDesc: string
  conflictAlertBadge: string
  radarOccupancyLine: (active: number, total: number, terminals: number) => string
  storageOverviewRemoteLabel: (env: string) => string
  workspacesTotalLabel: string
  appDataTotalLabel: string
  noteLabel: string
  remoteStorageUnsupportedValue: string
  remoteStorageUnsupportedTitle: string
  remoteStorageUnsupportedDesc: string
  switchLocalForStorageBtn: string
  storageOverviewLocalLabel: string
  sizeStatusLabel: string
  sizeStatusScanning: string
  sizeStatusSynced: (time: string, hits: number, misses: number) => string
  backgroundSizingSpinner: string
  workspacesByRepoHeading: string
  openRootDirBtn: string
  noWorkspacesDetected: string
  openRepoAria: (repoName: string) => string
  appDataTopDirsHeading: string
  openDirBtn: string
  appDataPolicyNote: string
  openDirAria: (dirName: string) => string
  safeCleanBtn: string
  readOnlyProtectedBadge: string
  confirmCleanCacheTitle: (dirName: string) => string
  confirmCleanCacheDesc: (dirPath: string) => string
  cleaningBtn: string
  confirmCleanCacheBtn: string
  auditLogsTitle: (count: number) => string
  noAuditLogs: string
  batchSelectedCount: (selected: number, total: number) => string
  batchSkippedFresh: (count: number) => string
  batchIncludesFresh: (count: number) => string
  batchEstimatedFree: (formatted: string) => string
  batchRunningSpinner: string
  batchProgressLine: (current: number, total: number, name: string, freed: string) => string
  batchProgressAria: string
  batchProgressStats: (completed: number, total: number, succeeded: number, failed: number) => string
  batchFailedItemsHint: string
  closeSummaryBtn: string
  selectAllBtn: (count: number) => string
  selectIdleOnlyBtn: string
  clearSelectionBtn: string
  batchReclaimBtn: (count: number) => string
  confirmBatchTitle: (count: number) => string
  confirmBatchDesc: (formattedTotal: string) => string
  batchDeleteBranchLabel: string
  batchCancelHint: string
  confirmBatchBtn: (count: number) => string
  worktreesCountBadge: (count: number) => string
  syncingLabel: string
  refreshAria: string
  refreshTooltip: string
  environmentLabel: string
  remoteScanFailedTitle: (env: string) => string
  localScanFailedTitle: string
  switchToLocalBtn: string
  dismissBtn: string
  scanningSpinner: string
  conflictBannerTitle: (count: number) => string
  conflictBannerDesc: string
  viewRadarBtn: string
  modulesTabsAria: string
  tabWorktreesLabel: (count: number) => string
  remoteDegradationNotice: (env: string) => string
  bucketFilterToolbarAria: string
  filterAll: string
  filterRemote: string
  filterActive: string
  filterReclaimable: string
  filterAhead: string
  filterConflict: string
  searchWorktreesAria: string
  searchPlaceholder: string
  sortByAria: string
  sortBySize: string
  sortByIdleDays: string
  includeMainRootsLabel: (count: number) => string
  resetFiltersBtn: string
  emptyNoWorktreesTitle: string
  emptyNoWorktreesDesc: string
  emptyNoMatchTitle: string
  emptyNoMatchDesc: string
  tabRadarConflictLabel: (count: number) => string
  tabRadarLabel: string
  tabStorageLabel: string

  // v0.3: Explainable classification
  explainMainRoot: string
  explainRemote: string
  explainActive: (activeSessions: number, liveTerminals: number) => string
  explainActiveFallback: string
  explainDirty: (modifiedCount: number, untrackedCount: number, idleDays: number) => string
  explainAhead: (aheadCount: number, baseRef: string) => string
  explainReclaimable: (idleDays: number) => string

  // v0.3: Ghost prunable worktrees
  ghostNoticeSummary: (count: number, repoCount: number) => string
  ghostExpandBtn: string
  ghostCollapseBtn: string
  ghostPruneBtn: string
  ghostConfirmTitle: (count: number, repoCount: number) => string
  ghostConfirmDesc: string
  ghostConfirmBtn: string
  ghostPruningBtn: string
  ghostPruneSuccessTitle: string
  ghostPruneFailedTitle: string
  ghostPruneNoneToPrune: string
  ghostPruneRepoSuccess: (repoName: string, count: number) => string
  ghostPruneRepoFailed: (repoName: string, err: string) => string
  ghostPruneSummarySuccess: (pruned: number, repos: number) => string
  ghostPruneSummaryPartial: (pruned: number, succeeded: number, failed: number) => string

  // v0.3: File-lock retry & hint
  deleteRetriedSuffix: string
  deleteFileLockHint: (rawErr: string) => string

  // v0.3: Read-only SQLite DBs & Low Free Disk
  freeDiskSpaceLabel: string
  freeDiskUnknown: string
  lowDiskWarningTitle: (freeFormatted: string, thresholdGB: number) => string
  lowDiskWarningDesc: string
  statusBarLowDiskSuffix: (freeFormatted: string) => string
  orcaDbsHeading: string
  orcaDbsReadOnlyNote: string
  orcaDbsEmpty: string
  orcaDbReadOnlyBadge: string
  orcaDbLargeBadge: string
  orcaDbStaleJournalBadge: string
  orcaDbAgeDays: (days: number) => string
  orcaDbAgeToday: string

  // v0.4: Explain extensions, Tags/Pin, Squash-Merged, WSL, Remote Cleanup, Reintegrate, Soft Archive, Low-Disk Guard
  guardOccupancyUnknown: string
  batchPinnedBlocked: string
  reintegrateBlockedReason: (code: string, fallbackDetail?: string) => string
  explainPinned: string
  explainSquashMerged: (baseRef: string, idleDays: number) => string
  explainRemoteCandidate: (reason: string) => string
  explainRemoteEvaluated: (reason: string) => string
  squashMergedBadge: string
  pinnedBadge: string
  wslBadge: (distro: string) => string
  remoteCandidateBadge: string
  remotePreviewFallbackNotice: (warning: string) => string
  remotePreviewActiveNotice: (candidates: number) => string
  topLowDiskBannerTitle: (freeFormatted: string, thresholdGB: number, critical: boolean) => string
  topLowDiskBannerBtn: string
  preOpLowDiskTitle: string
  preOpLowDiskDesc: (freeFormatted: string, thresholdGB: number) => string

  // v0.4: Tags & Pin UI
  allTagsChip: string
  pinBtn: string
  unpinBtn: string
  addTagBtn: string
  tagInputPlaceholder: string
  tagSaveBtn: string
  removeTagAria: (tag: string) => string
  pinUpdatedTitle: (pinned: boolean) => string
  tagAddedTitle: (tag: string) => string
  tagActionFailedTitle: string

  // v0.4: Child-to-Parent Reintegrate UI
  mergeParentBtn: string
  reintegratePanelTitle: string
  reintegrateLoadingSpinner: string
  reintegrateTargetLine: (childBranch: string, parentBranch: string, ahead: number, behind: number) => string
  reintegrateCleanDryRun: string
  reintegrateConflictAlert: (count: number) => string
  reintegrateModeLabel: string
  reintegrateModeFfOnly: string
  reintegrateModeMerge: string
  reintegrateModeSquash: string
  reintegrateSquashMsgPlaceholder: string
  reintegrateCleanupAfterLabel: string
  reintegrateDeleteBranchAfterLabel: string
  reintegrateExecuteBtn: string
  reintegrateExecutingBtn: string
  reintegrateSuccessTitle: string
  reintegrateFailedTitle: string

  // v0.4: Soft Archive Box UI
  tabArchiveLabel: (count: number) => string
  archiveBtn: string
  confirmArchiveTitle: (name: string) => string
  confirmArchiveDesc: (branch: string) => string
  archiveNotePlaceholder: string
  archiveBackupPatchLabel: string
  confirmArchiveBtn: string
  archivingBtn: string
  archiveSuccessTitle: string
  archiveFailedTitle: string
  archiveBoxEmptyTitle: string
  archiveBoxEmptyDesc: string
  archiveBoxHeaderNote: string
  archiveBranchPreservedBadge: string
  archivePatchBackedBadge: string
  archiveReapplyPatchLabel: string
  restoreBtn: string
  restoringBtn: string
  restoreSuccessTitle: string
  restoreFailedTitle: string
  removeArchiveEntryBtn: string
  confirmRemoveArchiveTitle: (name: string) => string
  confirmRemoveArchiveDesc: (branch: string) => string
  confirmRemoveArchiveBtn: string
  removeArchiveSuccessTitle: string
}

const EN_MESSAGES: Messages = {
  // CLI
  cliEmptyOutput: (args) => `Orca CLI returned empty output: orca ${args}`,
  cliInvalidJson: (snippet) => `Failed to parse Orca CLI JSON output: ${snippet}`,
  cliExecFailed: 'Orca CLI command failed',
  cliOpenedFolder: (target) => `Opened folder: ${target}`,
  cliOpenFolderFailed: (err) => `Failed to open folder: ${err}`,

  // Domain
  localEnvLabel: 'Local',
  conflictActiveSessions: (count) => `${count} active sessions concurrently occupying this worktree`,
  conflictDirtyCrossOccupancy: (dirtyCount) =>
    `${dirtyCount} uncommitted changes with concurrent multi-session/terminal occupancy`,
  guardMainRootProtected: 'Main repository root is protected and cannot be deleted',
  guardActiveWorking: 'Worktree is actively occupied (working) and cannot be deleted',
  guardProtectedFallback: 'Cannot delete protected worktree',
  cacheStatelessNote: 'Stateless cache directory, safe to clean',
  cacheProtectedNote: 'Core session/credential/history directory, strictly protected',
  cacheReadOnlyNote: 'Read-only by default (not in cache whitelist)',
  invalidDirName: (dirName) => `Invalid directory name: ${dirName}`,
  guardCacheNotWhitelisted: (dirName) =>
    `Safety guardrail blocked: "${dirName}" is not in the stateless cache whitelist`,
  calculatingSize: 'Calculating...',
  freedSpaceWithUnknown: (known, unknownCount) => `${known} (+ ${unknownCount} unknown)`,
  freedSpaceAllUnknown: (unknownCount) => `${unknownCount} with unknown size`,
  batchRemoteUnsupported: 'Batch reclaim is not supported on remote environments; verify and delete individually',
  batchWorktreeMissing: 'Worktree no longer exists or was already removed; skipped',
  batchGitStatusUnknown: 'Unable to verify worktree Git status; safely blocked from batch reclaim',
  batchDirtyBlocked: (dirtyCount) =>
    `Worktree has ${dirtyCount} uncommitted changes (Dirty); excluded from batch reclaim`,
  batchAheadBlocked: (aheadCount) =>
    `Worktree has ${aheadCount} unpushed commits (Ahead); excluded from batch reclaim`,

  // Service
  remoteConnectFailed: (env, msg) => `Remote environment "${env}" failed to connect or is offline: ${msg}`,
  listWorktreesFailed: (err) => `Failed to list worktrees: ${err}`,
  listOccupancyFailed: (err) => `Failed to read occupancy state: ${err}`,
  untrackedFilesCount: (count) => `${count} untracked files`,
  noDiffStat: 'No diff summary',
  noDiffPreview: 'No text diff available',
  missingWorktreeIdOrPath: 'Missing worktreeId or path',
  remotePatchUnsupported:
    'Local .patch backup is not supported on remote environments; confirm remote deletion or handle remotely',
  deleteWorktreeFailed: (env, err) => `[${env}] Failed to delete worktree: ${err}`,
  deleteFailedBackupKept: (detail, patchPath) => `${detail} (backup kept at: ${patchPath})`,
  worktreeRemoved: (env, name) => `[${env}] Removed worktree ${name}`,
  backupLabel: (patchPath) => `Backup: ${patchPath}`,
  branchDeletedSafely: 'Branch safely deleted',
  branchKeptProtected: 'Branch kept (unmerged or protected)',
  batchListEmpty: 'Batch reclaim list is empty',
  guardBlockedNoDelete: 'Blocked by safety guardrail; not deleted',
  batchGuardBlockedLog: (name, reason) => `[batch] Guardrail blocked ${name}: ${reason}`,
  batchReclaimedLog: (name) => `[batch] Reclaimed ${name}`,
  deleteFailedShort: (err) => `Delete failed: ${err}`,
  batchReclaimFailedLog: (name, err) => `[batch] Reclaim failed ${name}: ${err}`,
  batchSummarySuccess: (succeeded, freedText) => `Reclaim complete: ${succeeded} removed, freed ${freedText}`,
  batchSummaryPartial: (succeeded, failed, freedText) =>
    `Reclaim complete: ${succeeded} removed, ${failed} failed, freed ${freedText}`,
  pathTraversalBlocked: (dirName) => `Path traversal blocked: ${dirName}`,
  cacheCleanedDetail: (dirName, removed, skipped) =>
    `Cleaned ${dirName}: removed ${removed} items${skipped > 0 ? `, skipped ${skipped} in-use files` : ''}`,

  // Reminder & Status Bar
  reminderReclaimablePart: (count) => `${count} reclaimable`,
  reminderDirtyPart: (count) => `${count} dirty zombie`,
  reminderEstimatingSuffix: (base) => `${base} (estimating size...)`,
  reminderKnownEstimatingSuffix: (base, sizeStr) => `${base} (~${sizeStr} known, estimating...)`,
  reminderEstimatedFreeSuffix: (base, sizeStr) => `${base} (~${sizeStr} reclaimable)`,
  reminderDirtyOnly: (count) => `${count} stale dirty worktrees to inspect`,
  reminderCacheWithSize: (sizeStr) => `~${sizeStr} whitelisted disk cache cleanable`,
  reminderCacheGeneric: 'Whitelisted disk cache cleanable',
  reminderActionReclaim: 'Reclaim',
  reminderActionInspect: 'Inspect',
  reminderActionClean: 'Clean',
  statusBarDefaultText: 'Hygiene',
  statusBarDefaultTooltip: 'Open Workspace Hygiene',
  statusBarConflictsText: (count) => `Hygiene · ${count} conflict${count === 1 ? '' : 's'}`,
  statusBarConflictsTooltip: (count) =>
    `Workspace Hygiene: ${count} worktree occupancy conflict${count === 1 ? '' : 's'} detected. Click to open Radar.`,
  statusBarCacheText: 'Hygiene · Cache',
  statusBarPendingText: (count) => `Hygiene · ${count} cleanable`,
  statusBarReminderTooltip: (summary) => `Workspace Hygiene: ${summary}`,
  statusBarReminderFallbackSummary: 'Cleanable workspaces available',

  // Panel
  batchNotExecutedTitle: 'Batch reclaim could not run',
  bucketReclaimable: 'Reclaimable',
  bucketDirtyZombie: 'Dirty Zombie',
  bucketAheadBranch: 'Ahead Branch',
  bucketRemote: 'Remote',
  bucketActive: 'Active',
  dismissReminderFailedTitle: 'Failed to dismiss reminder',
  openFolderFailedTitle: 'Failed to open folder',
  deleteSuccessPatchTitle: 'Backed up .patch and deleted',
  deleteSuccessTitle: 'Worktree safely deleted',
  deleteFailedTitle: 'Delete failed or blocked',
  cacheCleanedTitle: (freed) => `Cache cleaned (freed ${freed})`,
  cacheCleanFailedTitle: 'Cache cleanup failed',
  todayReminderBadge: 'Daily Check',
  dismissTodayBtn: 'Dismiss Today',
  sizeUnknownLabel: 'Size —',
  statusQueued: 'Queued',
  statusReclaimingSpinner: 'Reclaiming',
  statusReclaimingBadge: 'Reclaiming...',
  statusReclaimedBadge: 'Reclaimed ✓',
  statusFailedBadge: 'Failed ✕',
  mainRootBadge: 'Main Root',
  conflictBadge: 'Conflict',
  batchFailedLine: (err) => `Batch reclaim failed: ${err}`,
  sizeAndIdleDays: (sizeLabel, idleDays) => `${sizeLabel} · Idle ${idleDays}d`,
  dirtyStatusUnknownSuffix: ' · Dirty —',
  occupancyLine: (status, active, total, terminals) =>
    `Occupancy: ${status} · Active ${active}/${total} · Terminals ${terminals}`,
  openFolderTooltip: 'Open folder in file explorer',
  openBtn: 'Open',
  dirtyDetailTooltip: 'Expand dirty file list and compact diff on demand',
  collapseDiffBtn: 'Hide Diff',
  dirtyCountBtn: (count) => `Dirty (${count})`,
  backupPatchTooltip: 'Export .patch backup to safe directory before deleting',
  backupAndDeleteBtn: 'Backup & Delete',
  deleteRemoteTooltip: 'Remove this remote Orca worktree (confirmation required)',
  deleteLocalTooltip: 'Remove this Orca worktree (confirmation required)',
  deleteBtn: 'Delete',
  loadingDirtySpinner: 'Loading dirty files and diff summary...',
  loadFailedLine: (err) => `Load failed: ${err}`,
  retryBtn: 'Retry',
  dirtyFilesHeader: (count) => `Dirty Files (${count})`,
  dirtyFilesStatLabel: 'Dirty files & diff stat',
  moreFilesSuffix: (count) => `\n... ${count} more files`,
  diffPreviewLabel: 'Compact Diff Preview',
  noDirtyDetail: 'No dirty change details',
  confirmDeleteRemoteTitle: (name, env) => `Confirm remote delete: "${name}" (${env})`,
  confirmDeletePatchTitle: (name) => `Confirm backup .patch & delete: "${name}"`,
  confirmDeleteLocalTitle: (name) => `Confirm delete worktree: "${name}"`,
  remoteDeleteWarning:
    'Remote mode does not probe uncommitted changes locally. Confirm no unsaved work before deleting.',
  targetPathLine: (p) => `Target path: ${p}`,
  deleteBranchSwitchLabel: 'Also delete merged local branch (--delete-branch)',
  executingBtn: 'Running...',
  confirmBackupDeleteBtn: 'Confirm Backup & Delete',
  confirmDeleteBtn: 'Confirm Delete',
  cancelBtn: 'Cancel',
  noOccupancyTitle: 'No active occupancy',
  noOccupancyDesc: 'No running sessions or terminals detected in any worktree.',
  conflictAlertBadge: 'Occupancy Conflict',
  radarOccupancyLine: (active, total, terminals) =>
    `Active ${active}/${total} · Terminals ${terminals}`,
  storageOverviewRemoteLabel: (env) => `Storage Overview (Remote: ${env})`,
  workspacesTotalLabel: 'Workspaces Total',
  appDataTotalLabel: 'AppData/orca Total',
  noteLabel: 'Note',
  remoteStorageUnsupportedValue: 'Remote mode does not read remote disk directly',
  remoteStorageUnsupportedTitle: 'Disk audit unavailable on remote environment',
  remoteStorageUnsupportedDesc:
    'Remote mode does not read remote disks directly. Worktree list, Occupancy Radar, and remote deletion remain available.',
  switchLocalForStorageBtn: 'Switch to Local for Disk Audit',
  storageOverviewLocalLabel: 'Disk Storage Overview',
  sizeStatusLabel: 'Sizing Status',
  sizeStatusScanning: 'Calculating asynchronously...',
  sizeStatusSynced: (time, hits, misses) => `Synced ${time} (cache ${hits} / scanned ${misses})`,
  backgroundSizingSpinner: 'Estimating disk sizes in background; list is ready to use...',
  workspacesByRepoHeading: 'Workspaces by Repository',
  openRootDirBtn: 'Open Root',
  noWorkspacesDetected: 'No child worktree directories detected',
  openRepoAria: (repoName) => `Open ${repoName}`,
  appDataTopDirsHeading: 'AppData / Orca Top Directories',
  openDirBtn: 'Open Folder',
  appDataPolicyNote:
    'Read-only by default; only whitelisted stateless caches (logs / acp-temp / Cache / Code Cache / GPUCache) can be cleaned. Core sessions and credentials are never touched.',
  openDirAria: (dirName) => `Open ${dirName}`,
  safeCleanBtn: 'Clean',
  readOnlyProtectedBadge: 'Protected',
  confirmCleanCacheTitle: (dirName) => `Confirm clean cache: "${dirName}"`,
  confirmCleanCacheDesc: (dirPath) =>
    `Removes stateless cache files under ${dirPath} (in-use files are skipped automatically).`,
  cleaningBtn: 'Cleaning...',
  confirmCleanCacheBtn: 'Confirm Clean Cache',
  auditLogsTitle: (count) => `Audit Logs (${count})`,
  noAuditLogs: 'No operation records yet',
  batchSelectedCount: (selected, total) => `Selected ${selected}/${total}`,
  batchSkippedFresh: (count) => `Skipped ${count} fresh (0d)`,
  batchIncludesFresh: (count) => `Includes ${count} fresh (0d)`,
  batchEstimatedFree: (formatted) => `Est. free ${formatted}`,
  batchRunningSpinner: 'Batch reclaim in progress',
  batchProgressLine: (current, total, name, freed) =>
    `Reclaiming ${current}/${total}${name ? ` · ${name}` : ''} · Freed ${freed}`,
  batchProgressAria: 'Batch reclaim progress',
  batchProgressStats: (completed, total, succeeded, failed) =>
    `Processed ${completed}/${total} (${succeeded} ok · ${failed} failed) · Environment & bucket switches locked`,
  batchFailedItemsHint:
    'Failed items are preserved in the list (never silently hidden). Inspect the reason below:',
  closeSummaryBtn: 'Dismiss Summary',
  selectAllBtn: (count) => `Select All (${count})`,
  selectIdleOnlyBtn: 'Idle ≥ 1d Only',
  clearSelectionBtn: 'Clear',
  batchReclaimBtn: (count) => `Batch Reclaim (${count})`,
  confirmBatchTitle: (count) => `Confirm batch reclaim of ${count} worktrees`,
  confirmBatchDesc: (formattedTotal) =>
    `Worker will re-verify non-root, inactive, and clean status before deleting each item. Estimated space to free: ${formattedTotal}`,
  batchDeleteBranchLabel: 'Also delete local branches (only when safely merged)',
  batchCancelHint: 'Click Cancel anytime to close the manifest',
  confirmBatchBtn: (count) => `Confirm Reclaim (${count})`,
  worktreesCountBadge: (count) => `${count} worktrees`,
  syncingLabel: 'Syncing...',
  refreshAria: 'Refresh Hygiene',
  refreshTooltip: 'Rescan worktrees, occupancy, and cache sizes',
  environmentLabel: 'Environment',
  remoteScanFailedTitle: (env) => `Remote environment "${env}" connection failed`,
  localScanFailedTitle: 'Scan failed',
  switchToLocalBtn: 'Switch to Local',
  dismissBtn: 'Dismiss',
  scanningSpinner: 'Scanning worktrees and occupancy radar...',
  conflictBannerTitle: (count) => `Occupancy Conflict Alert: ${count} worktree${count === 1 ? '' : 's'}`,
  conflictBannerDesc: 'Multiple active sessions or dirty cross-occupancy detected.',
  viewRadarBtn: 'View Radar',
  modulesTabsAria: 'Hygiene Modules',
  tabWorktreesLabel: (count) => `Hygiene (${count})`,
  remoteDegradationNotice: (env) =>
    `Remote environment (${env}) does not read remote disks directly; size and dirty status show as —. Worktree list, Occupancy Radar, and remote delete are available.`,
  bucketFilterToolbarAria: 'Bucket Filter',
  filterAll: 'All',
  filterRemote: 'Remote',
  filterActive: 'Active',
  filterReclaimable: 'Reclaimable',
  filterAhead: 'Ahead',
  filterConflict: 'Conflict',
  searchWorktreesAria: 'Search worktrees',
  searchPlaceholder: 'Search repo, branch, or path',
  sortByAria: 'Sort by',
  sortBySize: 'By Size',
  sortByIdleDays: 'By Idle Days',
  includeMainRootsLabel: (count) => `Include Main Roots (${count})`,
  resetFiltersBtn: 'Reset Filters',
  emptyNoWorktreesTitle: 'No Orca child worktrees',
  emptyNoWorktreesDesc: 'All child worktrees are clean, or enable "Include Main Roots" to view main repos.',
  emptyNoMatchTitle: 'No matching worktrees',
  emptyNoMatchDesc: 'Switch bucket filter or reset search query to restore the list.',
  tabRadarConflictLabel: (count) => `Radar (${count} conflict${count === 1 ? '' : 's'})`,
  tabRadarLabel: 'Radar',
  tabStorageLabel: 'Storage',

  // v0.3: Explainable classification
  explainMainRoot: 'Protected main repository checkout — never deleted',
  explainRemote: 'Remote environment — local git status and disk size skipped',
  explainActive: (activeSessions, liveTerminals) =>
    `Active lock · ${activeSessions} live session${activeSessions === 1 ? '' : 's'} · ${liveTerminals} terminal${liveTerminals === 1 ? '' : 's'}`,
  explainActiveFallback: 'Active lock · worktree currently marked working',
  explainDirty: (modifiedCount, untrackedCount, idleDays) => {
    const parts: string[] = []
    if (modifiedCount > 0) parts.push(`${modifiedCount} modified`)
    if (untrackedCount > 0) parts.push(`${untrackedCount} untracked`)
    const changeSummary = parts.length > 0 ? parts.join(', ') : 'uncommitted changes'
    return `${changeSummary} · idle ${idleDays}d · .patch backup recommended`
  },
  explainAhead: (aheadCount, baseRef) =>
    `+${aheadCount} unpushed commit${aheadCount === 1 ? '' : 's'} vs ${baseRef} · protected from batch reclaim`,
  explainReclaimable: (idleDays) =>
    `Clean · 0 unpushed · no live agent · idle ${idleDays}d`,

  // v0.3: Ghost prunable worktrees
  ghostNoticeSummary: (count, repoCount) =>
    `${count} ghost worktree${count === 1 ? '' : 's'} across ${repoCount} repo${repoCount === 1 ? '' : 's'}`,
  ghostExpandBtn: 'Details',
  ghostCollapseBtn: 'Hide',
  ghostPruneBtn: 'Prune Ghosts',
  ghostConfirmTitle: (count, repoCount) =>
    `Confirm git worktree prune (${count} ghost${count === 1 ? '' : 's'} in ${repoCount} repo${repoCount === 1 ? '' : 's'})`,
  ghostConfirmDesc:
    'Runs git worktree prune on affected repos to clean stale Git metadata for missing directories. No existing folders or branches are deleted.',
  ghostConfirmBtn: 'Confirm Prune',
  ghostPruningBtn: 'Pruning...',
  ghostPruneSuccessTitle: 'Ghost worktrees pruned',
  ghostPruneFailedTitle: 'Ghost prune failed',
  ghostPruneNoneToPrune: 'No prunable ghost worktree metadata found',
  ghostPruneRepoSuccess: (repoName, count) =>
    `Pruned ${count} ghost entr${count === 1 ? 'y' : 'ies'} in ${repoName}`,
  ghostPruneRepoFailed: (repoName, err) =>
    `git worktree prune failed in ${repoName}: ${err}`,
  ghostPruneSummarySuccess: (pruned, repos) =>
    `Pruned ${pruned} ghost entr${pruned === 1 ? 'y' : 'ies'} across ${repos} repo${repos === 1 ? '' : 's'}`,
  ghostPruneSummaryPartial: (pruned, succeeded, failed) =>
    `Pruned ${pruned} ghost entr${pruned === 1 ? 'y' : 'ies'} (${succeeded} repos succeeded, ${failed} failed)`,

  // v0.3: File-lock retry & hint
  deleteRetriedSuffix: 'succeeded after lock backoff retry',
  deleteFileLockHint: (rawErr) =>
    `${rawErr} — File handle lock persisted after retry. Close open terminals, IDE windows, or file explorer tabs using this folder and retry.`,

  // v0.3: Read-only SQLite DBs & Low Free Disk
  freeDiskSpaceLabel: 'Free Disk Space',
  freeDiskUnknown: '—',
  lowDiskWarningTitle: (freeFormatted, thresholdGB) =>
    `Low free disk space: ${freeFormatted} left (below ${thresholdGB} GB threshold)`,
  lowDiskWarningDesc:
    'Consider reclaiming idle worktrees or cleaning whitelisted caches to avoid build or agent failures.',
  statusBarLowDiskSuffix: (freeFormatted) => `Low disk: ${freeFormatted} free`,
  orcaDbsHeading: 'Orca Databases (Read-Only)',
  orcaDbsReadOnlyNote:
    'Read-only size visibility via fs.stat. Never opened, vacuumed, or deleted by this plugin.',
  orcaDbsEmpty: 'No top-level SQLite database files detected in Orca data directory.',
  orcaDbReadOnlyBadge: 'Read-Only',
  orcaDbLargeBadge: 'Large DB',
  orcaDbStaleJournalBadge: 'Stale Journal',
  orcaDbAgeDays: (days) => `Updated ${days}d ago`,
  orcaDbAgeToday: 'Updated today',

  // v0.4
  guardOccupancyUnknown: 'Live session occupancy unavailable — destructive actions blocked',
  batchPinnedBlocked: 'Pinned / protected by user — excluded from batch reclaim',
  reintegrateBlockedReason: (code, fallbackDetail) => {
    switch (code) {
      case 'no_parent':
        return 'No parent worktree could be resolved for this worktree.'
      case 'same_branch':
        return 'Child and parent worktrees are on the same branch.'
      case 'detached_head':
        return 'Child or parent worktree is in detached HEAD state.'
      case 'child_dirty':
        return 'Child worktree has uncommitted changes. Commit or stash them before merging.'
      case 'parent_dirty':
        return 'Parent worktree has uncommitted changes. Commit or stash them before merging.'
      case 'child_active':
        return 'Child worktree has an active session running.'
      case 'parent_active':
        return 'Parent worktree has an active session running.'
      case 'parent_missing':
        return 'Parent worktree path is missing or no longer registered.'
      case 'remote_unsupported':
        return 'Local Git reintegration is unavailable for remote Orca environments.'
      case 'cross_repo':
        return 'Child and parent belong to different Git repositories; cross-repo merge refused.'
      case 'stale_preview':
        return 'Worktree state changed since preview; re-run preview before merging.'
      case 'merge_conflict':
        return 'Merge dry-run detected conflicts. Resolve manually in Git before merging.'
      case 'not_ff_possible':
        return 'Fast-forward is not possible; choose Merge or Squash mode.'
      case 'nothing_to_merge':
        return 'Child branch has no commits ahead of parent branch.'
      default:
        return fallbackDetail || 'Git reintegration pre-check failed.'
    }
  },
  explainPinned: 'Pinned / protected — excluded from batch reclaim preselection',
  explainSquashMerged: (baseRef, idleDays) =>
    `squash-merged (local patch match) into ${baseRef} · idle ${idleDays}d`,
  explainRemoteCandidate: (reason) => `Remote cleanup candidate · ${reason}`,
  explainRemoteEvaluated: (reason) => `Remote host · ${reason}`,
  squashMergedBadge: 'Squash-merged',
  pinnedBadge: 'Pinned',
  wslBadge: (distro) => `WSL · ${distro}`,
  remoteCandidateBadge: 'Cleanup candidate',
  remotePreviewFallbackNotice: (warning) =>
    `Remote cleanup preview unavailable (${warning}) — using occupancy-only guardrails.`,
  remotePreviewActiveNotice: (candidates) =>
    `Remote cleanup preview evaluated via Orca CLI · ${candidates} reclaimable candidate${candidates === 1 ? '' : 's'}.`,
  topLowDiskBannerTitle: (freeFormatted, thresholdGB, critical) =>
    critical
      ? `Critical low disk: ${freeFormatted} free (threshold ${thresholdGB} GB)`
      : `Low disk warning: ${freeFormatted} free (below ${thresholdGB} GB)`,
  topLowDiskBannerBtn: 'Storage',
  preOpLowDiskTitle: 'Low free disk space warning',
  preOpLowDiskDesc: (freeFormatted, thresholdGB) =>
    `Only ${freeFormatted} free (below ${thresholdGB} GB threshold). Proceeding may fail if checkout or merge needs extra space.`,

  // v0.4: Tags & Pin UI
  allTagsChip: 'All tags',
  pinBtn: 'Pin',
  unpinBtn: 'Unpin',
  addTagBtn: '+ Tag',
  tagInputPlaceholder: 'Add tag (e.g. release)',
  tagSaveBtn: 'Add',
  removeTagAria: (tag) => `Remove tag ${tag}`,
  pinUpdatedTitle: (pinned) => (pinned ? 'Worktree pinned & protected' : 'Worktree unpinned'),
  tagAddedTitle: (tag) => `Added tag #${tag}`,
  tagActionFailedTitle: 'Tag / pin update failed',

  // v0.4: Child-to-Parent Reintegrate UI
  mergeParentBtn: 'Merge',
  reintegratePanelTitle: 'Reintegrate into Parent',
  reintegrateLoadingSpinner: 'Running non-mutating merge dry-run...',
  reintegrateTargetLine: (childBranch, parentBranch, ahead, behind) =>
    `${childBranch} -> ${parentBranch} (+${ahead} ahead, -${behind} behind)`,
  reintegrateCleanDryRun: 'Clean dry-run (0 conflicts via git merge-tree)',
  reintegrateConflictAlert: (count) =>
    `Conflict detected in ${count} file${count === 1 ? '' : 's'} — resolve manually in Git`,
  reintegrateModeLabel: 'Merge mode',
  reintegrateModeFfOnly: 'Fast-forward only',
  reintegrateModeMerge: 'Merge commit (--no-ff)',
  reintegrateModeSquash: 'Squash commit',
  reintegrateSquashMsgPlaceholder: 'Optional squash commit message',
  reintegrateCleanupAfterLabel: 'Remove child worktree after merge succeeds',
  reintegrateDeleteBranchAfterLabel: 'Also delete child branch safely (--delete-branch)',
  reintegrateExecuteBtn: 'Confirm Merge',
  reintegrateExecutingBtn: 'Merging...',
  reintegrateSuccessTitle: 'Reintegrated into parent',
  reintegrateFailedTitle: 'Reintegration blocked or failed',

  // v0.4: Soft Archive Box UI
  tabArchiveLabel: (count) => (count > 0 ? `Archive (${count})` : 'Archive'),
  archiveBtn: 'Archive',
  confirmArchiveTitle: (name) => `Soft-archive "${name}"?`,
  confirmArchiveDesc: (branch) =>
    `Removes the local checkout via orca worktree rm while strictly preserving Git branch "${branch}" (never passes --delete-branch). Stored in plugin archive box for 1-click restore.`,
  archiveNotePlaceholder: 'Optional archive note',
  archiveBackupPatchLabel: 'Export .patch backup for dirty changes before archiving',
  confirmArchiveBtn: 'Confirm Archive',
  archivingBtn: 'Archiving...',
  archiveSuccessTitle: 'Worktree archived (branch preserved)',
  archiveFailedTitle: 'Archive failed',
  archiveBoxEmptyTitle: 'Soft Archive Box is empty',
  archiveBoxEmptyDesc:
    'Archive idle or paused worktrees from the Worktrees tab to free disk space while keeping Git branches ready for 1-click restore.',
  archiveBoxHeaderNote:
    'Plugin-managed Soft Archive Box (storage:own). Restores via orca worktree create without mutating Orca native sidebar state.',
  archiveBranchPreservedBadge: 'Branch kept',
  archivePatchBackedBadge: '.patch saved',
  archiveReapplyPatchLabel: 'Re-apply saved .patch after restore (checked first)',
  restoreBtn: 'Restore',
  restoringBtn: 'Restoring...',
  restoreSuccessTitle: 'Worktree restored',
  restoreFailedTitle: 'Restore failed',
  removeArchiveEntryBtn: 'Remove',
  confirmRemoveArchiveTitle: (name) => `Remove archive entry "${name}"?`,
  confirmRemoveArchiveDesc: (branch) =>
    `Removes this record from the plugin Archive Box only. Local Git branch "${branch}" is NOT deleted.`,
  confirmRemoveArchiveBtn: 'Remove Entry',
  removeArchiveSuccessTitle: 'Archive entry removed'
}

const ZH_MESSAGES: Messages = {
  // CLI
  cliEmptyOutput: (args) => `Orca CLI 返回空输出: orca ${args}`,
  cliInvalidJson: (snippet) => `无法解析 Orca CLI JSON 输出: ${snippet}`,
  cliExecFailed: 'Orca CLI 执行失败',
  cliOpenedFolder: (target) => `已打开目录：${target}`,
  cliOpenFolderFailed: (err) => `打开目录失败：${err}`,

  // Domain
  localEnvLabel: '本机',
  conflictActiveSessions: (count) => `${count} 个活跃会话并行占用同一工作区`,
  conflictDirtyCrossOccupancy: (dirtyCount) =>
    `存在 ${dirtyCount} 项未提交改动且被多会话/终端交叉占用`,
  guardMainRootProtected: '主仓 Root 受保护，禁止删除',
  guardActiveWorking: '当前工作区处于活跃占用状态（working），禁止删除',
  guardProtectedFallback: '禁止删除受保护的工作区',
  cacheStatelessNote: '无状态缓存目录，可安全清理',
  cacheProtectedNote: '核心会话/凭证/历史目录，强保护永不触碰',
  cacheReadOnlyNote: '默认只读展示（非白名单缓存）',
  invalidDirName: (dirName) => `非法目录名：${dirName}`,
  guardCacheNotWhitelisted: (dirName) =>
    `安全护栏拦截：目录 "${dirName}" 不在无状态缓存白名单内，禁止清理`,
  calculatingSize: '计算中…',
  freedSpaceWithUnknown: (known, unknownCount) => `${known}（另有 ${unknownCount} 项未知）`,
  freedSpaceAllUnknown: (unknownCount) => `含 ${unknownCount} 项未知体积`,
  batchRemoteUnsupported: '远端环境不支持批量一键回收，请逐项核验后删除',
  batchWorktreeMissing: '工作区已不存在或已被移除，已跳过',
  batchGitStatusUnknown: '无法确认工作区 Git 状态，安全拦截批量回收',
  batchDirtyBlocked: (dirtyCount) =>
    `工作区存在 ${dirtyCount} 项未提交改动（Dirty），已移出批量回收保护范围`,
  batchAheadBlocked: (aheadCount) =>
    `工作区存在 ${aheadCount} 个未推送提交（Ahead），已移出批量回收保护范围`,

  // Service
  remoteConnectFailed: (env, msg) => `远端环境 "${env}" 连接失败或已离线：${msg}`,
  listWorktreesFailed: (err) => `读取 worktree 列表失败：${err}`,
  listOccupancyFailed: (err) => `读取占用态失败：${err}`,
  untrackedFilesCount: (count) => `${count} 个未跟踪文件`,
  noDiffStat: '无 diff 统计',
  noDiffPreview: '无文本 diff 内容',
  missingWorktreeIdOrPath: '缺少 worktreeId 或 path',
  remotePatchUnsupported: '远端环境不支持导出本地 .patch 备份，请直接确认远端删除或在远端处理',
  deleteWorktreeFailed: (env, err) => `[${env}] 删除工作区失败：${err}`,
  deleteFailedBackupKept: (detail, patchPath) => `${detail}（备份已保留：${patchPath}）`,
  worktreeRemoved: (env, name) => `[${env}] 已移除工作区 ${name}`,
  backupLabel: (patchPath) => `备份：${patchPath}`,
  branchDeletedSafely: '分支已安全删除',
  branchKeptProtected: '分支已保留（未合并或受保护）',
  batchListEmpty: '批量回收清单为空',
  guardBlockedNoDelete: '安全护栏拦截，未执行删除',
  batchGuardBlockedLog: (name, reason) => `[batch] 护栏拦截 ${name}：${reason}`,
  batchReclaimedLog: (name) => `[batch] 已回收 ${name}`,
  deleteFailedShort: (err) => `删除失败：${err}`,
  batchReclaimFailedLog: (name, err) => `[batch] 回收失败 ${name}：${err}`,
  batchSummarySuccess: (succeeded, freedText) => `回收完成：成功 ${succeeded} 项，释放 ${freedText}`,
  batchSummaryPartial: (succeeded, failed, freedText) =>
    `回收完成：成功 ${succeeded} 项，失败 ${failed} 项，已释放 ${freedText}`,
  pathTraversalBlocked: (dirName) => `路径越界拦截：${dirName}`,
  cacheCleanedDetail: (dirName, removed, skipped) =>
    `清理 ${dirName}：删除 ${removed} 项${skipped > 0 ? `，跳过 ${skipped} 个占用中文件` : ''}`,

  // Reminder & Status Bar
  reminderReclaimablePart: (count) => `${count} 个可回收`,
  reminderDirtyPart: (count) => `${count} 个 Dirty 僵尸`,
  reminderEstimatingSuffix: (base) => `${base}（体积估算中…）`,
  reminderKnownEstimatingSuffix: (base, sizeStr) => `${base}（已知约 ${sizeStr}，估算中…）`,
  reminderEstimatedFreeSuffix: (base, sizeStr) => `${base}（约可释放 ${sizeStr}）`,
  reminderDirtyOnly: (count) => `${count} 个长期 Dirty 僵尸待检视`,
  reminderCacheWithSize: (sizeStr) => `白名单本地缓存约 ${sizeStr} 可清理`,
  reminderCacheGeneric: '白名单本地缓存可清理',
  reminderActionReclaim: '去回收',
  reminderActionInspect: '去检视',
  reminderActionClean: '去清理',
  statusBarDefaultText: 'Hygiene',
  statusBarDefaultTooltip: 'Open Workspace Hygiene',
  statusBarConflictsText: (count) => `Hygiene · ${count} 冲突`,
  statusBarConflictsTooltip: (count) =>
    `Workspace Hygiene：检测到 ${count} 个工作区占用冲突，点击查看占用雷达`,
  statusBarCacheText: 'Hygiene · 缓存待清',
  statusBarPendingText: (count) => `Hygiene · ${count} 待清`,
  statusBarReminderTooltip: (summary) => `Workspace Hygiene：${summary}`,
  statusBarReminderFallbackSummary: '存在可清理工作区',

  // Panel
  batchNotExecutedTitle: '批量回收未能执行',
  bucketReclaimable: '可回收',
  bucketDirtyZombie: 'Dirty 僵尸',
  bucketAheadBranch: '挂起分支',
  bucketRemote: '远端工作区',
  bucketActive: '活跃占用',
  dismissReminderFailedTitle: '静默提醒失败',
  openFolderFailedTitle: '打开目录失败',
  deleteSuccessPatchTitle: '已备份 .patch 并删除',
  deleteSuccessTitle: '已安全删除工作区',
  deleteFailedTitle: '删除未执行或失败',
  cacheCleanedTitle: (freed) => `缓存已清理（释放 ${freed}）`,
  cacheCleanFailedTitle: '缓存清理失败',
  todayReminderBadge: '今日提醒',
  dismissTodayBtn: '今日不再提醒',
  sizeUnknownLabel: '体积 —',
  statusQueued: '排队中',
  statusReclaimingSpinner: '回收中',
  statusReclaimingBadge: '回收中…',
  statusReclaimedBadge: '已回收 ✓',
  statusFailedBadge: '失败 ✕',
  mainRootBadge: '主仓 Root',
  conflictBadge: '冲突预警',
  batchFailedLine: (err) => `批量回收失败：${err}`,
  sizeAndIdleDays: (sizeLabel, idleDays) => `${sizeLabel} · 闲置 ${idleDays} 天`,
  dirtyStatusUnknownSuffix: ' · 脏状态 —',
  occupancyLine: (status, active, total, terminals) =>
    `占用：${status} · 活跃 ${active}/${total} · 终端 ${terminals}`,
  openFolderTooltip: '在资源管理器中打开目录',
  openBtn: '打开',
  dirtyDetailTooltip: '按需展开脏文件清单与精简 Diff',
  collapseDiffBtn: '收起改动',
  dirtyCountBtn: (count) => `脏改动 (${count})`,
  backupPatchTooltip: '先导出 .patch 备份到安全目录，再删除工作区',
  backupAndDeleteBtn: '备份并删',
  deleteRemoteTooltip: '通过 Orca 远端移除此子工作区（需二次确认）',
  deleteLocalTooltip: '移除此 Orca 子工作区（需二次确认）',
  deleteBtn: '删除',
  loadingDirtySpinner: '正在读取脏改动与 diff 摘要...',
  loadFailedLine: (err) => `读取失败：${err}`,
  retryBtn: '重试',
  dirtyFilesHeader: (count) => `脏文件清单（${count} 项）`,
  dirtyFilesStatLabel: '脏文件与 diff 统计',
  moreFilesSuffix: (count) => `\n... 其余 ${count} 项`,
  diffPreviewLabel: '精简 Diff 预览',
  noDirtyDetail: '暂无脏改动详情',
  confirmDeleteRemoteTitle: (name, env) => `二次确认：远端删除「${name}」（${env}）`,
  confirmDeletePatchTitle: (name) => `二次确认：导出 .patch 后删除「${name}」`,
  confirmDeleteLocalTitle: (name) => `二次确认：删除工作区「${name}」`,
  remoteDeleteWarning: '远端环境未探测本地未提交改动，请确认无未保存工作后再删除',
  targetPathLine: (p) => `目标路径：${p}`,
  deleteBranchSwitchLabel: '同时安全删除已合并本地分支（--delete-branch）',
  executingBtn: '执行中…',
  confirmBackupDeleteBtn: '确认导出并删除',
  confirmDeleteBtn: '确认删除',
  cancelBtn: '取消',
  noOccupancyTitle: '当前无活跃占用',
  noOccupancyDesc: '所有工作区目前均无运行中的会话或终端。',
  conflictAlertBadge: '占用冲突预警',
  radarOccupancyLine: (active, total, terminals) =>
    `活跃 ${active}/${total} · 终端 ${terminals}`,
  storageOverviewRemoteLabel: (env) => `存储概览（远端：${env}）`,
  workspacesTotalLabel: 'Workspaces 总占用',
  appDataTotalLabel: 'AppData/orca 总占用',
  noteLabel: '说明',
  remoteStorageUnsupportedValue: '远端环境不支持直读远端磁盘',
  remoteStorageUnsupportedTitle: '远端环境不支持本地存储体检',
  remoteStorageUnsupportedDesc: '远端环境不支持直读远端磁盘，已提供工作区列表、占用雷达与远端删除。',
  switchLocalForStorageBtn: '切回本机查看存储体检',
  storageOverviewLocalLabel: '本地存储概览',
  sizeStatusLabel: '体积状态',
  sizeStatusScanning: '后台渐进计算中…',
  sizeStatusSynced: (time, hits, misses) => `已同步 ${time}（命中 ${hits} / 新算 ${misses}）`,
  backgroundSizingSpinner: '后台渐进估算体积中，列表可立即操作...',
  workspacesByRepoHeading: 'Workspaces 按仓体积',
  openRootDirBtn: '打开根目录',
  noWorkspacesDetected: '未检测到子工作区目录',
  openRepoAria: (repoName) => `打开 ${repoName}`,
  appDataTopDirsHeading: '%APPDATA%\\orca Top 目录',
  openDirBtn: '打开目录',
  appDataPolicyNote:
    '默认只读展示；仅无状态缓存白名单（logs / acp-temp / Cache / Code Cache / GPUCache）支持清理，核心会话与凭证永不触碰。',
  openDirAria: (dirName) => `打开 ${dirName}`,
  safeCleanBtn: '安全清理',
  readOnlyProtectedBadge: '只读保护',
  confirmCleanCacheTitle: (dirName) => `二次确认：清理缓存目录「${dirName}」`,
  confirmCleanCacheDesc: (dirPath) =>
    `将清空 ${dirPath} 下的无状态缓存文件（占用中的文件会自动跳过）。`,
  cleaningBtn: '清理中…',
  confirmCleanCacheBtn: '确认清理缓存',
  auditLogsTitle: (count) => `操作审计日志 (${count})`,
  noAuditLogs: '暂无操作记录',
  batchSelectedCount: (selected, total) => `已选 ${selected}/${total} 项`,
  batchSkippedFresh: (count) => `已跳过 ${count} 个今日新建`,
  batchIncludesFresh: (count) => `含 ${count} 个今日新建`,
  batchEstimatedFree: (formatted) => `预计释放 ${formatted}`,
  batchRunningSpinner: '批量回收进行中',
  batchProgressLine: (current, total, name, freed) =>
    `正在回收 ${current}/${total}${name ? ` · ${name}` : ''} · 已释放 ${freed}`,
  batchProgressAria: '批量回收进度',
  batchProgressStats: (completed, total, succeeded, failed) =>
    `已处理 ${completed}/${total}（成功 ${succeeded} · 失败 ${failed}）· 执行期间已锁定环境与分桶切换`,
  batchFailedItemsHint: '以下失败项已保留在列表中（未静默消失），可查看原因后逐项处理：',
  closeSummaryBtn: '关闭汇总',
  selectAllBtn: (count) => `全选 (${count})`,
  selectIdleOnlyBtn: '仅选闲置≥1天',
  clearSelectionBtn: '清空',
  batchReclaimBtn: (count) => `一键回收 (${count})`,
  confirmBatchTitle: (count) => `确认批量回收 ${count} 个可回收工作区`,
  confirmBatchDesc: (formattedTotal) =>
    `Worker 端将在删除前逐项复核非主仓、非活跃且无脏改动。预计释放总空间：${formattedTotal}`,
  batchDeleteBranchLabel: '同步删除本地分支（仅当分支已安全合并时删除）',
  batchCancelHint: '可随时点击取消收起清单',
  confirmBatchBtn: (count) => `确认批量回收 (${count})`,
  worktreesCountBadge: (count) => `${count} 子工作区`,
  syncingLabel: '同步中…',
  refreshAria: '刷新体检',
  refreshTooltip: '重新扫描 Worktree、占用态与缓存体积',
  environmentLabel: '运行环境',
  remoteScanFailedTitle: (env) => `远端环境「${env}」连接失败`,
  localScanFailedTitle: '扫描失败',
  switchToLocalBtn: '切回本机',
  dismissBtn: '关闭',
  scanningSpinner: '正在快速扫描 Worktree 与占用雷达...',
  conflictBannerTitle: (count) => `占用冲突预警：${count} 个工作区`,
  conflictBannerDesc: '存在多活跃会话或带脏改动交叉占用。',
  viewRadarBtn: '查看雷达',
  modulesTabsAria: '体检模块',
  tabWorktreesLabel: (count) => `体检 (${count})`,
  remoteDegradationNotice: (env) =>
    `远端环境（${env}）不支持直读远端磁盘，体积与脏状态显示为 —；已提供工作区列表、占用雷达与远端删除。`,
  bucketFilterToolbarAria: '状态分桶筛选',
  filterAll: '全部',
  filterRemote: '远端',
  filterActive: '活跃',
  filterReclaimable: '可回收',
  filterAhead: '挂起',
  filterConflict: '冲突',
  searchWorktreesAria: '搜索工作区',
  searchPlaceholder: '搜索仓库、分支或路径',
  sortByAria: '排序方式',
  sortBySize: '按体积',
  sortByIdleDays: '按闲置',
  includeMainRootsLabel: (count) => `包含主仓 Root (${count})`,
  resetFiltersBtn: '重置筛选',
  emptyNoWorktreesTitle: '当前无 Orca 子工作区',
  emptyNoWorktreesDesc: '所有子工作区已清理完毕，或可开启「包含主仓 Root」查看主仓。',
  emptyNoMatchTitle: '当前筛选无匹配',
  emptyNoMatchDesc: '可切换状态分桶或重置搜索条件恢复列表。',
  tabRadarConflictLabel: (count) => `雷达 (${count} 冲突)`,
  tabRadarLabel: '占用雷达',
  tabStorageLabel: '存储体检',

  // v0.3: Explainable classification
  explainMainRoot: '受保护主仓检出目录 — 永不删除',
  explainRemote: '远端环境 — 已跳过本机 Git 状态与磁盘体积探测',
  explainActive: (activeSessions, liveTerminals) =>
    `活跃锁定 · ${activeSessions} 个活跃会话 · ${liveTerminals} 个运行中终端`,
  explainActiveFallback: '活跃锁定 · 当前工作区处于运行中状态',
  explainDirty: (modifiedCount, untrackedCount, idleDays) => {
    const parts: string[] = []
    if (modifiedCount > 0) parts.push(`${modifiedCount} 项修改`)
    if (untrackedCount > 0) parts.push(`${untrackedCount} 项未跟踪`)
    const changeSummary = parts.length > 0 ? parts.join('、') : '存在未提交改动'
    return `${changeSummary} · 闲置 ${idleDays} 天 · 建议先导出 .patch 备份`
  },
  explainAhead: (aheadCount, baseRef) =>
    `领先 ${baseRef} 共 +${aheadCount} 个未推送提交 · 已移出批量回收`,
  explainReclaimable: (idleDays) =>
    `工作区干净 · 0 未推送 · 无活跃 Agent · 闲置 ${idleDays} 天`,

  // v0.3: Ghost prunable worktrees
  ghostNoticeSummary: (count, repoCount) =>
    `发现 ${count} 条失效幽灵 worktree 元数据（涉及 ${repoCount} 个仓库）`,
  ghostExpandBtn: '详情',
  ghostCollapseBtn: '收起',
  ghostPruneBtn: '清理幽灵',
  ghostConfirmTitle: (count, repoCount) =>
    `二次确认：执行 git worktree prune（${count} 条幽灵，${repoCount} 个仓库）`,
  ghostConfirmDesc:
    '仅对受影响仓库执行 git worktree prune 以清理缺失目录对应的残留 Git 元数据，不会删除任何现存目录或分支。',
  ghostConfirmBtn: '确认清理',
  ghostPruningBtn: '清理中…',
  ghostPruneSuccessTitle: '幽灵 worktree 元数据已清理',
  ghostPruneFailedTitle: '幽灵 worktree 清理失败',
  ghostPruneNoneToPrune: '未检测到可清理的幽灵 worktree 元数据',
  ghostPruneRepoSuccess: (repoName, count) =>
    `已清理 ${repoName} 的 ${count} 条幽灵元数据`,
  ghostPruneRepoFailed: (repoName, err) =>
    `${repoName} 执行 git worktree prune 失败：${err}`,
  ghostPruneSummarySuccess: (pruned, repos) =>
    `已清理 ${pruned} 条幽灵元数据（共 ${repos} 个仓库）`,
  ghostPruneSummaryPartial: (pruned, succeeded, failed) =>
    `已清理 ${pruned} 条幽灵元数据（成功 ${succeeded} 个仓库，失败 ${failed} 个）`,

  // v0.3: File-lock retry & hint
  deleteRetriedSuffix: '文件占用退避重试后成功',
  deleteFileLockHint: (rawErr) =>
    `${rawErr} — 退避重试后仍存在文件句柄占用，请关闭占用该目录的终端、编辑器或文件管理器窗口后重试。`,

  // v0.3: Read-only SQLite DBs & Low Free Disk
  freeDiskSpaceLabel: '所在卷可用空间',
  freeDiskUnknown: '—',
  lowDiskWarningTitle: (freeFormatted, thresholdGB) =>
    `可用磁盘空间偏低：剩余 ${freeFormatted}（低于 ${thresholdGB} GB 阈值）`,
  lowDiskWarningDesc:
    '建议回收闲置工作区或清理无状态缓存目录，避免构建或 Agent 运行受阻。',
  statusBarLowDiskSuffix: (freeFormatted) => `可用空间偏低：剩余 ${freeFormatted}`,
  orcaDbsHeading: 'Orca 数据库（只读观测）',
  orcaDbsReadOnlyNote:
    '仅通过只读文件元信息统计体积，本插件永不打开、压缩或删除任何数据库文件。',
  orcaDbsEmpty: 'Orca 数据目录顶层未检测到 SQLite 数据库文件。',
  orcaDbReadOnlyBadge: '只读',
  orcaDbLargeBadge: '体积较大',
  orcaDbStaleJournalBadge: '陈旧日志库',
  orcaDbAgeDays: (days) => `${days} 天前更新`,
  orcaDbAgeToday: '今日更新',

  // v0.4
  guardOccupancyUnknown: '无法获取实时会话占用状态 — 已安全拦截破坏性操作',
  batchPinnedBlocked: '已被用户置顶保护 — 已排除在批量回收之外',
  reintegrateBlockedReason: (code, fallbackDetail) => {
    switch (code) {
      case 'no_parent':
        return '未能解析出该工作区对应的父工作区。'
      case 'same_branch':
        return '子工作区与父工作区位于同一分支，无需合入。'
      case 'detached_head':
        return '子工作区或父工作区处于游离 HEAD 状态，请先切换到命名分支。'
      case 'child_dirty':
        return '子工作区存在未提交改动，请先提交或暂存后再合入。'
      case 'parent_dirty':
        return '父工作区存在未提交改动，请先提交或暂存后再合入。'
      case 'child_active':
        return '子工作区存在运行中的活跃会话，请等待结束后再合入。'
      case 'parent_active':
        return '父工作区存在运行中的活跃会话，请等待结束后再合入。'
      case 'parent_missing':
        return '父工作区目录缺失或已从 Orca 移除。'
      case 'remote_unsupported':
        return '远端 Orca 环境不支持本机 Git 直接合入。'
      case 'cross_repo':
        return '子工作区与父工作区不属于同一 Git 仓库（common-dir 不一致），已拦截跨仓合入。'
      case 'stale_preview':
        return '工作区状态自上次预检后已发生变化，请重新预检后再合入。'
      case 'merge_conflict':
        return '无副作用预检检测到合并冲突，请在 Git 终端或编辑器中手动解决。'
      case 'not_ff_possible':
        return '当前无法快进合并（ff-only），请改选合并提交或压缩合并模式。'
      case 'nothing_to_merge':
        return '子分支没有领先父分支的新提交。'
      default:
        return fallbackDetail
          ? `Git 合入预检失败：${fallbackDetail}`
          : 'Git 合入预检失败，请检查仓库状态后重试。'
    }
  },
  explainPinned: '已置顶保护 — 自动排除在批量回收预选之外',
  explainSquashMerged: (baseRef, idleDays) =>
    `本地补丁已 squash 合并至 ${baseRef}（零联网判定）· 闲置 ${idleDays} 天`,
  explainRemoteCandidate: (reason) => `远端待清理候选 · ${reason}`,
  explainRemoteEvaluated: (reason) => `远端主机 · ${reason}`,
  squashMergedBadge: '已 Squash 合并',
  pinnedBadge: '已保护',
  wslBadge: (distro) => `WSL · ${distro}`,
  remoteCandidateBadge: '待清理候选',
  remotePreviewFallbackNotice: (warning) =>
    `远端清理预览暂不可用（${warning}），已降级为仅按会话占用护栏判定。`,
  remotePreviewActiveNotice: (candidates) =>
    `已通过 Orca CLI 完成远端清理预览 · 共 ${candidates} 个可回收候选。`,
  topLowDiskBannerTitle: (freeFormatted, thresholdGB, critical) =>
    critical
      ? `严重磁盘空间不足：剩余 ${freeFormatted}（阈值 ${thresholdGB} GB）`
      : `磁盘空间偏低预警：剩余 ${freeFormatted}（低于 ${thresholdGB} GB）`,
  topLowDiskBannerBtn: '查看存储',
  preOpLowDiskTitle: '操作前低空间提醒',
  preOpLowDiskDesc: (freeFormatted, thresholdGB) =>
    `当前仅剩 ${freeFormatted}（低于 ${thresholdGB} GB 阈值），继续恢复或合并可能因空间不足失败。`,

  // v0.4: Tags & Pin UI
  allTagsChip: '全部标签',
  pinBtn: '保护',
  unpinBtn: '取消保护',
  addTagBtn: '+ 标签',
  tagInputPlaceholder: '输入标签（如 release）',
  tagSaveBtn: '添加',
  removeTagAria: (tag) => `移除标签 ${tag}`,
  pinUpdatedTitle: (pinned) => (pinned ? '已开启置顶保护' : '已取消置顶保护'),
  tagAddedTitle: (tag) => `已添加标签 #${tag}`,
  tagActionFailedTitle: '标签或保护状态更新失败',

  // v0.4: Child-to-Parent Reintegrate UI
  mergeParentBtn: '合入父分支',
  reintegratePanelTitle: '安全合入父工作区',
  reintegrateLoadingSpinner: '正在执行无副作用冲突预检…',
  reintegrateTargetLine: (childBranch, parentBranch, ahead, behind) =>
    `${childBranch} -> ${parentBranch}（领先 +${ahead}，落后 -${behind}）`,
  reintegrateCleanDryRun: '预检通过：无合并冲突（git merge-tree）',
  reintegrateConflictAlert: (count) =>
    `检测到 ${count} 个文件存在冲突 — 请在终端或编辑器中手动处理`,
  reintegrateModeLabel: '合入模式',
  reintegrateModeFfOnly: '仅快进（ff-only）',
  reintegrateModeMerge: '保留合并提交（merge）',
  reintegrateModeSquash: '压缩合并（squash）',
  reintegrateSquashMsgPlaceholder: '可选：自定义 squash 提交说明',
  reintegrateCleanupAfterLabel: '合入成功后清理该子工作区',
  reintegrateDeleteBranchAfterLabel: '同时安全删除已合并子分支（--delete-branch）',
  reintegrateExecuteBtn: '确认合入',
  reintegrateExecutingBtn: '正在合入…',
  reintegrateSuccessTitle: '已安全合入父工作区',
  reintegrateFailedTitle: '合入被拦截或失败',

  // v0.4: Soft Archive Box UI
  tabArchiveLabel: (count) => (count > 0 ? `归档箱 (${count})` : '归档箱'),
  archiveBtn: '软归档',
  confirmArchiveTitle: (name) => `二次确认：软归档「${name}」？`,
  confirmArchiveDesc: (branch) =>
    `将通过 orca worktree rm 移除本地工作区目录以释放空间，但严格保留 Git 分支「${branch}」（绝不传递 --delete-branch），随时可在归档箱一键恢复。`,
  archiveNotePlaceholder: '可选：填写归档备注',
  archiveBackupPatchLabel: '归档前将未提交改动导出为 .patch 备份',
  confirmArchiveBtn: '确认软归档',
  archivingBtn: '正在归档…',
  archiveSuccessTitle: '已软归档（分支已保留）',
  archiveFailedTitle: '软归档失败',
  archiveBoxEmptyTitle: '软归档箱为空',
  archiveBoxEmptyDesc:
    '可在「工作区」页将闲置或暂停的子工作区移入软归档箱，释放本地空间的同时完整保留 Git 分支以便一键恢复。',
  archiveBoxHeaderNote:
    '插件独立托管的软归档箱（storage:own）。一键恢复调用 orca worktree create，绝不修改 Orca 原生侧栏状态。',
  archiveBranchPreservedBadge: '分支已保留',
  archivePatchBackedBadge: '含 .patch 备份',
  archiveReapplyPatchLabel: '恢复后尝试重新应用 .patch 备份（先校验）',
  restoreBtn: '一键恢复',
  restoringBtn: '正在恢复…',
  restoreSuccessTitle: '工作区已恢复',
  restoreFailedTitle: '恢复失败',
  removeArchiveEntryBtn: '移出记录',
  confirmRemoveArchiveTitle: (name) => `移除归档记录「${name}」？`,
  confirmRemoveArchiveDesc: (branch) =>
    `仅从插件归档箱删除该条元数据记录，绝不删除本地 Git 分支「${branch}」。`,
  confirmRemoveArchiveBtn: '确认移出',
  removeArchiveSuccessTitle: '已移除归档记录'
}

const MESSAGES: Record<SupportedLocale, Messages> = {
  en: EN_MESSAGES,
  'zh-CN': ZH_MESSAGES
}

export function getMessages(locale: SupportedLocale = 'en'): Messages {
  return MESSAGES[locale] ?? EN_MESSAGES
}
