// Shared panel <-> worker contract and domain types for Workspace Hygiene.
import type {
  ArchivedWorktreeEntry,
  ArchiveWorktreeResult,
  RestoreWorktreeResult
} from './archive-store.ts'
import type { LowDiskGuardStatus, PreOperationDiskWarning } from './disk-guard.ts'
import type {
  ReintegrateExecuteResult,
  ReintegrateMode,
  ReintegratePreview
} from './reintegrate.ts'
import type { RemoteCleanupEvaluation, RemoteCleanupSummary } from './remote-hygiene.ts'

export type {
  ArchivedWorktreeEntry,
  ArchiveWorktreeResult,
  LowDiskGuardStatus,
  PreOperationDiskWarning,
  ReintegrateExecuteResult,
  ReintegrateMode,
  ReintegratePreview,
  RemoteCleanupEvaluation,
  RemoteCleanupSummary,
  RestoreWorktreeResult
}

export const PANEL_ID = 'workspace-hygiene'
export const COMMAND_OPEN_HYGIENE = 'workspaceHygiene.open'
export const STATUS_BAR_ITEM_ID = 'workspace-hygiene-entry'

export type WorktreeBucket = 'reclaimable' | 'dirty_zombie' | 'ahead_branch' | 'active' | 'remote'

export type WorktreeSortBy = 'size' | 'idleDays'

export type EnvironmentOption = {
  id: string
  label: string
  isRemote: boolean
  platform: string | null
}

export type SessionSummary = {
  label: string
  agentType: string
  state: string
}

export type WorktreeOccupancy = {
  status: string
  isWorking: boolean
  liveTerminalCount: number
  activeSessionCount: number
  totalSessionCount: number
  sessions: SessionSummary[]
  conflict: boolean
  conflictReason: string | null
}

export type WorktreeItem = {
  id: string
  environment: string
  isRemote: boolean
  repoName: string
  displayName: string
  path: string
  branch: string
  isMainWorktree: boolean
  isArchived: boolean
  bucket: WorktreeBucket
  dirtyCount: number | null
  stagedCount: number | null
  unstagedCount: number | null
  untrackedCount: number | null
  aheadCount: number | null
  baseRef: string | null
  idleDays: number
  lastActivityAt: number
  sizeBytes: number | null
  sizeCached: boolean
  occupancy: WorktreeOccupancy
  canDelete: boolean
  deleteBlockedReason: string | null
  // v0.4 metadata (optional for backwards compatibility with v0.3 snapshots/tests)
  repoId?: string | null
  parentWorktreeId?: string | null
  wslDistro?: string | null
  isSquashMerged?: boolean
  squashMergedBaseRef?: string | null
  pinned?: boolean
  tags?: string[]
  remoteCleanup?: RemoteCleanupEvaluation | null
}

export type DirtyFileEntry = {
  status: string
  filePath: string
  category: 'staged' | 'unstaged' | 'untracked'
}

export type DirtyDetail = {
  worktreeId: string
  path: string
  files: DirtyFileEntry[]
  diffStat: string
  diffPreview: string
  untrackedFiles: string[]
  truncated: boolean
}

export type RepoStorageEntry = {
  repoName: string
  path: string
  worktreeCount: number
  sizeBytes: number | null
  cached: boolean
}

export type AppDataDirEntry = {
  name: string
  path: string
  sizeBytes: number | null
  cached: boolean
  cleanable: boolean
  protected: boolean
  note: string
}

export type OrcaDatabaseAdvisory = 'none' | 'large' | 'stale_journal'

export type OrcaDatabaseEntry = {
  name: string
  path: string
  sizeBytes: number
  mtimeMs: number
  idleDays: number
  isLegacyJournal: boolean
  advisory: OrcaDatabaseAdvisory
}

export type StorageOverview = {
  workspacesRoot: string
  workspacesTotalBytes: number | null
  workspacesByRepo: RepoStorageEntry[]
  appDataRoot: string
  appDataTotalBytes: number | null
  appDataTopDirs: AppDataDirEntry[]
  orcaDatabases?: OrcaDatabaseEntry[]
  freeDiskBytes?: number | null
  lowDiskWarningGB?: number
  lowDiskWarningActive?: boolean
  diskGuard?: LowDiskGuardStatus
  scanning: boolean
  scannedAt: number | null
  cacheHits: number
  cacheMisses: number
}

export type PrunableWorktreeEntry = {
  repoName: string
  repoPath: string
  missingPath: string
  reason: string
}

export type PruneGhostRepoResult = {
  repoName: string
  repoPath: string
  ok: boolean
  prunedCount: number
  detail: string
}

export type PruneGhostWorktreesResult = {
  ok: boolean
  totalRepos: number
  succeededRepos: number
  failedRepos: number
  totalPruned: number
  results: PruneGhostRepoResult[]
  detail: string
}

export type OperationLogEntry = {
  id: string
  at: number
  action:
    | 'delete_worktree'
    | 'backup_and_delete'
    | 'batch_delete_worktree'
    | 'prune_ghost_worktrees'
    | 'clean_cache'
    | 'open_folder'
    | 'reintegrate_worktree'
    | 'archive_worktree'
    | 'restore_worktree'
    | 'remote_reclaim_worktree'
  target: string
  ok: boolean
  detail: string
}

export type HygieneCounts = {
  total: number
  mainRoots: number
  reclaimable: number
  dirtyZombie: number
  aheadBranch: number
  active: number
  remote: number
  conflicts: number
}

export type ReminderActionKind = 'reclaimable' | 'dirty_zombie' | 'storage'

export type ReminderDismissReason = 'user_dismissed' | 'cleared' | null

export type DailyReminderSettings = {
  dailyReminderEnabled: boolean
  reminderHour: number
  minReclaimableCount: number
  minReclaimableMB: number
  lowDiskWarningGB?: number
}

export type PersistedDailyReminderState = {
  dismissedDate: string | null
  dismissReason: ReminderDismissReason
  remindedDate: string | null
  lastAutoCheckDate: string | null
  updatedAt: number
}

export type DailyReminderState = {
  visible: boolean
  dateKey: string
  tone: 'accent' | 'warning'
  summary: string
  actionKind: ReminderActionKind
  actionLabel: string
  reclaimableCount: number
  dirtyZombieCount: number
  reclaimableBytes: number | null
  cacheCleanableBytes: number | null
  estimatingSizes: boolean
  dismissedToday: boolean
  dismissReason: ReminderDismissReason
}

export type HygieneSnapshot = {
  scanId?: number
  environment: string
  isRemote: boolean
  environments: EnvironmentOption[]
  scannedAt: number
  scanDurationMs: number
  worktrees: WorktreeItem[]
  prunableEntries?: PrunableWorktreeEntry[]
  counts: HygieneCounts
  storage: StorageOverview
  logs: OperationLogEntry[]
  warnings: string[]
  reminder?: DailyReminderState
  // v0.4 snapshot extensions
  archivedWorktrees?: ArchivedWorktreeEntry[]
  allTags?: Array<{ tag: string; count: number }>
  remoteCleanup?: RemoteCleanupSummary | null
}

export type DeleteWorktreeInput = {
  worktreeId: string
  path: string
  environment?: string
  deleteBranch?: boolean
  backupPatchFirst?: boolean
}

export type DeleteWorktreeResult = {
  ok: boolean
  worktreeId: string
  path: string
  patchPath: string | null
  branchDeleted: boolean | null
  retried?: boolean
  detail: string
}

export type BatchDeleteTarget = {
  worktreeId: string
  path: string
  displayName?: string
  sizeBytes?: number | null
}

export type BatchDeleteWorktreesInput = {
  batchId?: string
  environment?: string
  deleteBranch?: boolean
  targets: BatchDeleteTarget[]
}

export type BatchDeleteItemStatus = 'queued' | 'deleting' | 'deleted' | 'failed'

export type BatchDeleteItemResult = {
  worktreeId: string
  path: string
  displayName: string
  status: 'deleted' | 'failed'
  sizeBytes: number | null
  branchDeleted: boolean | null
  retried?: boolean
  detail: string
  error: string | null
}

export type BatchDeleteProgressEvent = {
  batchId: string
  environment: string
  phase: 'started' | 'item_deleting' | 'item_deleted' | 'item_failed' | 'completed'
  total: number
  completed: number
  succeeded: number
  failed: number
  freedBytes: number
  freedHasUnknown: boolean
  currentWorktreeId: string | null
  currentDisplayName: string | null
  itemStatuses: Record<string, BatchDeleteItemStatus>
  itemErrors: Record<string, string>
  results?: BatchDeleteItemResult[]
}

export type BatchDeleteWorktreesResult = {
  batchId: string
  ok: boolean
  total: number
  succeeded: number
  failed: number
  freedBytes: number
  freedHasUnknown: boolean
  results: BatchDeleteItemResult[]
  detail: string
}

export type CleanCacheResult = {
  ok: boolean
  dirName: string
  path: string
  freedBytes: number
  removedEntries: number
  skippedEntries: number
  detail: string
}

export type SizesUpdatedPayload = {
  scanId?: number
  storage: StorageOverview
  worktreeSizes: Record<string, { sizeBytes: number; cached: boolean }>
  reminder?: DailyReminderState
}

declare module 'orca' {
  interface PluginRequests {
    /** Fast scan of worktrees, occupancy radar, and cached storage sizes. */
    'hygiene.scan': {
      input:
        | { forceRefresh?: boolean; includeMainRoots?: boolean; environment?: string; locale?: string }
        | undefined
      output: HygieneSnapshot
    }
    /** Syncs Orca UI locale from panel to worker and returns the active resolved locale. */
    'hygiene.setLocale': { input: { locale: string }; output: { locale: 'en' | 'zh-CN' } }
    /** On-demand dirty file list and compact diff/untracked preview for a worktree. */
    'hygiene.dirtyDetail': { input: { worktreeId: string; path: string }; output: DirtyDetail }
    /** Safely deletes a non-root, non-working worktree (optionally backing up a .patch first). */
    'hygiene.deleteWorktree': { input: DeleteWorktreeInput; output: DeleteWorktreeResult }
    /** Safely batch-deletes local reclaimable worktrees with streaming progress events. */
    'hygiene.batchDeleteWorktrees': {
      input: BatchDeleteWorktreesInput
      output: BatchDeleteWorktreesResult
    }
    /** Runs git worktree prune on local repos that have prunable ghost entries. */
    'hygiene.pruneGhostWorktrees': {
      input: { repoPaths?: string[] } | undefined
      output: PruneGhostWorktreesResult
    }
    /** Opens a folder in the OS file manager. */
    'hygiene.openFolder': { input: { path: string }; output: { ok: boolean; detail: string } }
    /** Cleans a whitelisted stateless cache directory under %APPDATA%/orca. */
    'hygiene.cleanAppDataCache': { input: { dirName: string }; output: CleanCacheResult }
    /** Returns recent operation logs. */
    'hygiene.logs': { output: { logs: OperationLogEntry[] } }
    /** Dismisses today's daily reminder and persists the local date key. */
    'hygiene.dismissDailyReminder': { output: DailyReminderState }
    /** Non-mutating pre-flight child-to-parent reintegration preview (v0.4). */
    'hygiene.previewReintegrate': {
      input: { worktreeId: string }
      output: ReintegratePreview
    }
    /** Guarded foreground child-to-parent reintegration execution (v0.4). */
    'hygiene.executeReintegrate': {
      input: {
        worktreeId: string
        mode: ReintegrateMode
        squashMessage?: string
        cleanupChildAfterMerge?: boolean
        deleteChildBranch?: boolean
        expectedParentId?: string | null
        expectedChildHeadSha?: string | null
        expectedParentHeadSha?: string | null
      }
      output: ReintegrateExecuteResult
    }
    /** Soft-archives a local worktree in storage:own while strictly preserving its Git branch (v0.4). */
    'hygiene.archiveWorktree': {
      input: {
        worktreeId: string
        note?: string | null
        backupPatch?: boolean
      }
      output: ArchiveWorktreeResult
    }
    /** Restores a soft-archived worktree onto its preserved Git branch (v0.4). */
    'hygiene.restoreWorktree': {
      input: {
        archiveId: string
        newName?: string
        reapplyPatch?: boolean
      }
      output: RestoreWorktreeResult
    }
    /** Removes an entry from the plugin Soft Archive Box metadata without deleting any Git branch (v0.4). */
    'hygiene.removeArchiveEntry': {
      input: { archiveId: string }
      output: { ok: boolean; removed: boolean; entries: ArchivedWorktreeEntry[] }
    }
    /** Adds a normalized custom tag to a worktree in storage:own (v0.4). */
    'hygiene.addTag': {
      input: { worktreeId: string; tag: string }
      output: {
        ok: boolean
        added: string | null
        tags: string[]
        allTags: Array<{ tag: string; count: number }>
      }
    }
    /** Removes a custom tag from a worktree in storage:own (v0.4). */
    'hygiene.removeTag': {
      input: { worktreeId: string; tag: string }
      output: {
        ok: boolean
        tags: string[]
        allTags: Array<{ tag: string; count: number }>
      }
    }
    /** Sets Pin/Protect status on a worktree in storage:own (v0.4). */
    'hygiene.setPinned': {
      input: { worktreeId: string; pinned: boolean }
      output: { ok: boolean; worktreeId: string; pinned: boolean }
    }
  }
  interface PluginPanelEvents {
    /** Pushed when background async disk sizing finishes or updates. */
    'hygiene.sizesUpdated': SizesUpdatedPayload
    /** Pushed after a mutating action refreshes the snapshot. */
    'hygiene.snapshotUpdated': HygieneSnapshot
    /** Pushed incrementally while hygiene.batchDeleteWorktrees processes each item. */
    'hygiene.batchDeleteProgress': BatchDeleteProgressEvent
    /** Pushed when daily reminder state changes (dismissal or settings update). */
    'hygiene.reminderUpdated': DailyReminderState
  }
}
