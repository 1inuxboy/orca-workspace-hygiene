// Native Orca components sidebar panel for Workspace Hygiene (0 Token, pure TS/JSX).
// Follows narrow-sidebar micro-craft: compact header, single-layer cards, one-color-one-meaning,
// tiered high-impact actions, 5-state data display, and stale-response race protection.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  CodeView,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  Input,
  KeyValue,
  plugin,
  Progress,
  read,
  Row,
  Select,
  Separator,
  set,
  settings,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Toolbar,
  type PanelContext,
  type Tone
} from 'orca'
import {
  evaluateLowDiskGuard,
  evaluatePreOperationDiskGuard,
  resolveMinFreeDiskGB
} from './disk-guard.ts'
import {
  computeSmartBatchPreselection,
  DEFAULT_LOW_DISK_WARNING_GB,
  formatBytes,
  formatClockTime,
  formatFreedSpaceSummary,
  isBatchReclaimEligible,
  isLowFreeDisk,
  sortWorktrees,
  summarizeBatchSelection
} from './domain.ts'
import { explainWorktree } from './explain.ts'
import {
  getMessages,
  normalizeLanguageSetting,
  resolveLocale,
  type LanguageSetting,
  type SupportedLocale
} from './i18n.ts'
import type {
  AppDataDirEntry,
  ArchivedWorktreeEntry,
  BatchDeleteItemStatus,
  BatchDeleteProgressEvent,
  BatchDeleteWorktreesResult,
  DailyReminderState,
  DirtyDetail,
  EnvironmentOption,
  HygieneSnapshot,
  OrcaDatabaseEntry,
  PrunableWorktreeEntry,
  ReintegrateMode,
  ReintegratePreview,
  SizesUpdatedPayload,
  WorktreeBucket,
  WorktreeItem,
  WorktreeSortBy
} from './protocol.ts'

type BucketFilter = 'all' | WorktreeBucket | 'conflict'
type TabKey = 'worktrees' | 'archive' | 'radar' | 'storage'
type PendingDelete = {
  worktreeId: string
  path: string
  displayName: string
  environment: string
  isRemote: boolean
  backupPatchFirst: boolean
  deleteBranch: boolean
}
type PendingArchive = {
  worktreeId: string
  displayName: string
  branch: string
  isDirty: boolean
  note: string
  backupPatch: boolean
}
type BannerNotice = {
  tone: Tone
  title: string
  detail: string
}

const snapshot = atom<HygieneSnapshot | null>(null)
const loading = atom<boolean>(true)
const errorMsg = atom<string | null>(null)
const activeTab = atom<TabKey>('tab', 'worktrees', { persist: 'plugin' })
const bucketFilter = atom<BucketFilter>('bucketFilter', 'all', { persist: 'plugin' })
const sortBy = atom<WorktreeSortBy>('sortBy', 'size', { persist: 'plugin' })
const includeMainRoots = atom<boolean>('includeMainRoots', false, { persist: 'plugin' })
const selectedEnvironment = atom<string>('environment', 'local', { persist: 'plugin' })
const knownEnvironments = atom<EnvironmentOption[]>([
  { id: 'local', label: 'Local', isRemote: false, platform: null }
])
const languageSetting = atom<LanguageSetting>('auto')
const searchQuery = atom<string>('')

function currentLocale(): SupportedLocale {
  return resolveLocale(read(languageSetting), env.locale)
}

const expandedDirtyIds = atom<Record<string, boolean>>({})
const dirtyDetails = atom<Record<string, DirtyDetail>>({})
const dirtyLoadingIds = atom<Record<string, boolean>>({})
const dirtyErrorIds = atom<Record<string, string>>({})

const pendingDelete = atom<PendingDelete | null>(null)
const pendingCacheClean = atom<string | null>(null)
const busyTargetId = atom<string | null>(null)
const dismissingReminder = atom<boolean>(false)
const notice = atom<BannerNotice | null>(null)

// Ghost prunable worktrees state (local only).
const ghostDetailsOpen = atom<boolean>(false)
const ghostConfirmOpen = atom<boolean>(false)
const ghostPruning = atom<boolean>(false)

// v0.4: Tags & Pin UI state (local only).
const selectedTagFilter = atom<string | null>(null)
const tagEditorWorktreeId = atom<string | null>(null)
const tagInputDraft = atom<string>('')

// v0.4: Child-to-parent reintegration drawer state (local only).
const reintegrateOpenId = atom<string | null>(null)
const reintegrateLoading = atom<boolean>(false)
const reintegratePreview = atom<ReintegratePreview | null>(null)
const reintegrateError = atom<string | null>(null)
const reintegrateMode = atom<ReintegrateMode>('ff-only')
const reintegrateSquashMsg = atom<string>('')
const reintegrateCleanupAfter = atom<boolean>(false)
const reintegrateDeleteBranchAfter = atom<boolean>(false)
const reintegrateRunning = atom<boolean>(false)

// v0.4: Soft Archive Box UI state (local only).
const pendingArchive = atom<PendingArchive | null>(null)
const pendingRemoveArchiveId = atom<string | null>(null)
const restoreReapplyPatchMap = atom<Record<string, boolean>>({})

// Batch safe reclaim state (local + reclaimable bucket only).
const batchSelectedIds = atom<Record<string, boolean>>({})
const batchSelectionInitialized = atom<boolean>(false)
const batchConfirmOpen = atom<boolean>(false)
const batchDeleteBranch = atom<boolean>(true)
const batchRunning = atom<boolean>(false)
const batchProgress = atom<BatchDeleteProgressEvent | null>(null)
const batchResult = atom<BatchDeleteWorktreesResult | null>(null)
const batchItemStatuses = atom<Record<string, BatchDeleteItemStatus>>({})
const batchItemErrors = atom<Record<string, string>>({})

// Monotonic request generation guard: stale async responses never overwrite newer state.
let scanRequestSeq = 0

function resetBatchState(options?: { keepResult?: boolean }): void {
  set(batchSelectedIds, {})
  set(batchSelectionInitialized, false)
  set(batchConfirmOpen, false)
  set(batchProgress, null)
  set(batchItemStatuses, {})
  set(batchItemErrors, {})
  if (!options?.keepResult) {
    set(batchResult, null)
  }
}

function initializeBatchPreselection(items: readonly WorktreeItem[]): void {
  const pre = computeSmartBatchPreselection(items)
  const next: Record<string, boolean> = {}
  for (const id of pre.selectedIds) {
    next[id] = true
  }
  set(batchSelectedIds, next)
  set(batchSelectionInitialized, true)
}

function pruneBatchSelection(items: readonly WorktreeItem[]): void {
  const eligibleSet = new Set(items.filter(isBatchReclaimEligible).map((w) => w.id))
  const current = read(batchSelectedIds)
  let changed = false
  const next: Record<string, boolean> = {}
  for (const [id, selected] of Object.entries(current)) {
    if (selected && eligibleSet.has(id)) {
      next[id] = true
    } else if (selected) {
      changed = true
    }
  }
  if (changed) {
    set(batchSelectedIds, next)
  }
}

function selectBucket(nextBucket: BucketFilter): void {
  if (read(batchRunning)) return
  set(bucketFilter, nextBucket)
  set(pendingDelete, null)
  if (nextBucket === 'reclaimable') {
    set(batchConfirmOpen, false)
    const data = read(snapshot)
    if (data && !data.isRemote) {
      initializeBatchPreselection(data.worktrees)
    } else {
      set(batchSelectionInitialized, false)
      set(batchSelectedIds, {})
    }
  } else {
    resetBatchState()
  }
}

function toggleBatchItem(wtId: string, checked: boolean): void {
  if (read(batchRunning)) return
  const next = { ...read(batchSelectedIds) }
  if (checked) {
    next[wtId] = true
  } else {
    delete next[wtId]
  }
  set(batchSelectedIds, next)
  set(batchSelectionInitialized, true)
  if (Object.keys(next).length === 0) {
    set(batchConfirmOpen, false)
  }
}

function selectAllBatchItems(eligibleItems: readonly WorktreeItem[]): void {
  if (read(batchRunning)) return
  const next: Record<string, boolean> = {}
  for (const wt of eligibleItems) {
    next[wt.id] = true
  }
  set(batchSelectedIds, next)
  set(batchSelectionInitialized, true)
}

function selectIdleBatchItems(eligibleItems: readonly WorktreeItem[]): void {
  if (read(batchRunning)) return
  initializeBatchPreselection(eligibleItems)
}

function clearBatchSelection(): void {
  if (read(batchRunning)) return
  set(batchSelectedIds, {})
  set(batchSelectionInitialized, true)
  set(batchConfirmOpen, false)
}

async function executeBatchDelete(targets: readonly WorktreeItem[]): Promise<void> {
  if (read(batchRunning) || read(busyTargetId) !== null || targets.length === 0) return
  const data = read(snapshot)
  if (!data || data.isRemote) return

  const initialStatuses: Record<string, BatchDeleteItemStatus> = {}
  for (const wt of targets) {
    initialStatuses[wt.id] = 'queued'
  }

  set(batchRunning, true)
  set(batchConfirmOpen, false)
  set(batchResult, null)
  set(pendingDelete, null)
  set(batchItemStatuses, initialStatuses)
  set(batchItemErrors, {})
  set(batchProgress, {
    batchId: 'pending',
    environment: 'local',
    phase: 'started',
    total: targets.length,
    completed: 0,
    succeeded: 0,
    failed: 0,
    freedBytes: 0,
    freedHasUnknown: false,
    currentWorktreeId: targets[0]?.id ?? null,
    currentDisplayName: targets[0]?.displayName ?? null,
    itemStatuses: initialStatuses,
    itemErrors: {}
  })

  try {
    const res = await plugin.request('hygiene.batchDeleteWorktrees', {
      environment: 'local',
      deleteBranch: read(batchDeleteBranch),
      targets: targets.map((wt) => ({
        worktreeId: wt.id,
        path: wt.path,
        displayName: wt.displayName,
        sizeBytes: wt.sizeBytes
      }))
    })

    const nextSelected: Record<string, boolean> = {}
    const finalStatuses: Record<string, BatchDeleteItemStatus> = {}
    const finalErrors: Record<string, string> = {}
    for (const item of res.results) {
      if (item.status === 'failed') {
        finalStatuses[item.worktreeId] = 'failed'
        if (item.error) {
          finalErrors[item.worktreeId] = item.error
        }
        nextSelected[item.worktreeId] = true
      }
    }

    set(batchItemStatuses, finalStatuses)
    set(batchItemErrors, finalErrors)
    set(batchSelectedIds, nextSelected)
    set(batchResult, res)
  } catch (err) {
    const m = getMessages(currentLocale())
    set(notice, {
      tone: 'danger',
      title: m.batchNotExecutedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(batchRunning, false)
    set(batchProgress, null)
  }
}

function bucketMeta(bucket: WorktreeBucket, locale: SupportedLocale): { label: string; tone: Tone } {
  const m = getMessages(locale)
  switch (bucket) {
    case 'reclaimable':
      return { label: m.bucketReclaimable, tone: 'success' }
    case 'dirty_zombie':
      return { label: m.bucketDirtyZombie, tone: 'warning' }
    case 'ahead_branch':
      return { label: m.bucketAheadBranch, tone: 'neutral' }
    case 'remote':
      return { label: m.bucketRemote, tone: 'neutral' }
    case 'active':
      return { label: m.bucketActive, tone: 'neutral' }
  }
}

function applySizesUpdate(payload: SizesUpdatedPayload): void {
  const current = read(snapshot)
  if (!current || current.isRemote) return
  if (
    typeof payload.scanId === 'number' &&
    typeof current.scanId === 'number' &&
    payload.scanId < current.scanId
  ) {
    return
  }
  const nextWorktrees = current.worktrees.map((wt) => {
    const updated = payload.worktreeSizes[wt.id]
    if (!updated) return wt
    return {
      ...wt,
      sizeBytes: updated.sizeBytes,
      sizeCached: updated.cached
    }
  })
  set(snapshot, {
    ...current,
    worktrees: nextWorktrees,
    storage: payload.storage,
    reminder: payload.reminder ?? current.reminder
  })
}

function handleReminderAction(reminder: DailyReminderState): void {
  if (reminder.actionKind === 'reclaimable') {
    set(activeTab, 'worktrees')
    set(bucketFilter, 'reclaimable')
    set(searchQuery, '')
    return
  }
  if (reminder.actionKind === 'dirty_zombie') {
    set(activeTab, 'worktrees')
    set(bucketFilter, 'dirty_zombie')
    set(searchQuery, '')
    return
  }
  set(activeTab, 'storage')
}

async function handleDismissDailyReminder(): Promise<void> {
  if (read(dismissingReminder)) return
  set(dismissingReminder, true)
  try {
    const updated = await plugin.request('hygiene.dismissDailyReminder')
    const current = read(snapshot)
    if (current && !current.isRemote) {
      set(snapshot, { ...current, reminder: updated })
    }
  } catch (err) {
    const m = getMessages(currentLocale())
    set(notice, {
      tone: 'danger',
      title: m.dismissReminderFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(dismissingReminder, false)
  }
}

async function runScan(
  forceRefresh = false,
  showMainRoots?: boolean,
  envOverride?: string
): Promise<void> {
  if (read(batchRunning)) return
  const mySeq = ++scanRequestSeq
  const targetEnv = envOverride ?? read(selectedEnvironment)
  const prevSnap = read(snapshot)
  const switchingEnv = Boolean(prevSnap && prevSnap.environment !== targetEnv)
  if (switchingEnv) {
    // Switching data scope clears previous environment snapshot so old host data is never misread.
    set(snapshot, null)
  }
  set(loading, true)
  set(errorMsg, null)
  try {
    const res = await plugin.request('hygiene.scan', {
      forceRefresh,
      includeMainRoots: showMainRoots ?? read(includeMainRoots),
      environment: targetEnv,
      locale: env.locale
    })
    if (mySeq !== scanRequestSeq) return
    if (Array.isArray(res.environments) && res.environments.length > 0) {
      set(knownEnvironments, res.environments)
    }
    set(snapshot, res)
    if (!res.isRemote && read(bucketFilter) === 'reclaimable') {
      if (!read(batchSelectionInitialized)) {
        initializeBatchPreselection(res.worktrees)
      } else {
        pruneBatchSelection(res.worktrees)
      }
    }
  } catch (err) {
    if (mySeq !== scanRequestSeq) return
    set(errorMsg, err instanceof Error ? err.message : String(err))
  } finally {
    if (mySeq === scanRequestSeq) {
      set(loading, false)
    }
  }
}

function switchEnvironment(nextEnv: string): Promise<void> {
  if (read(batchRunning)) return Promise.resolve()
  set(selectedEnvironment, nextEnv)
  set(bucketFilter, 'all')
  set(selectedTagFilter, null)
  set(tagEditorWorktreeId, null)
  set(tagInputDraft, '')
  set(reintegrateOpenId, null)
  set(reintegratePreview, null)
  set(reintegrateError, null)
  set(pendingArchive, null)
  set(pendingRemoveArchiveId, null)
  set(pendingDelete, null)
  set(pendingCacheClean, null)
  set(expandedDirtyIds, {})
  set(ghostDetailsOpen, false)
  set(ghostConfirmOpen, false)
  resetBatchState()
  return runScan(false, undefined, nextEnv)
}

async function handleTogglePin(wt: WorktreeItem): Promise<void> {
  if (read(busyTargetId) !== null || read(batchRunning)) return
  const m = getMessages(currentLocale())
  const nextPinned = !Boolean(wt.pinned)
  set(busyTargetId, `pin:${wt.id}`)
  try {
    await plugin.request('hygiene.setPinned', { worktreeId: wt.id, pinned: nextPinned })
    set(notice, {
      tone: 'accent',
      title: m.pinUpdatedTitle(nextPinned),
      detail: `${wt.repoName} / ${wt.displayName}`
    })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.tagActionFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

async function handleAddTag(worktreeId: string): Promise<void> {
  const raw = read(tagInputDraft).trim()
  if (!raw || read(busyTargetId) !== null) return
  const m = getMessages(currentLocale())
  set(busyTargetId, `tag:${worktreeId}`)
  try {
    const res = await plugin.request('hygiene.addTag', { worktreeId, tag: raw })
    if (res.added) {
      set(tagInputDraft, '')
      set(tagEditorWorktreeId, null)
      set(notice, {
        tone: 'success',
        title: m.tagAddedTitle(res.added),
        detail: res.tags.map((t) => `#${t}`).join(' ')
      })
    }
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.tagActionFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

async function handleRemoveTag(worktreeId: string, tag: string): Promise<void> {
  if (read(busyTargetId) !== null) return
  const m = getMessages(currentLocale())
  set(busyTargetId, `tag:${worktreeId}`)
  try {
    await plugin.request('hygiene.removeTag', { worktreeId, tag })
    if (read(selectedTagFilter) === tag) {
      set(selectedTagFilter, null)
    }
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.tagActionFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

async function openReintegrateDrawer(wt: WorktreeItem): Promise<void> {
  if (read(reintegrateOpenId) === wt.id) {
    set(reintegrateOpenId, null)
    set(reintegratePreview, null)
    set(reintegrateError, null)
    return
  }
  set(pendingDelete, null)
  set(pendingArchive, null)
  set(reintegrateOpenId, wt.id)
  set(reintegrateLoading, true)
  set(reintegratePreview, null)
  set(reintegrateError, null)
  set(reintegrateSquashMsg, '')
  set(reintegrateCleanupAfter, false)
  set(reintegrateDeleteBranchAfter, false)
  try {
    const preview = await plugin.request('hygiene.previewReintegrate', { worktreeId: wt.id })
    if (read(reintegrateOpenId) !== wt.id) return
    set(reintegratePreview, preview)
    const defaultMode: ReintegrateMode = preview.supportedModes.includes('ff-only')
      ? 'ff-only'
      : preview.supportedModes.includes('merge')
        ? 'merge'
        : 'squash'
    set(reintegrateMode, defaultMode)
  } catch (err) {
    if (read(reintegrateOpenId) !== wt.id) return
    set(reintegrateError, err instanceof Error ? err.message : String(err))
  } finally {
    if (read(reintegrateOpenId) === wt.id) {
      set(reintegrateLoading, false)
    }
  }
}

async function confirmExecuteReintegrate(worktreeId: string): Promise<void> {
  if (read(reintegrateRunning) || read(busyTargetId) !== null) return
  const m = getMessages(currentLocale())
  set(reintegrateRunning, true)
  set(busyTargetId, `reintegrate:${worktreeId}`)
  try {
    const mode = read(reintegrateMode)
    const squashMessage = read(reintegrateSquashMsg).trim()
    const cleanupChildAfterMerge = read(reintegrateCleanupAfter)
    const deleteChildBranch = cleanupChildAfterMerge && read(reintegrateDeleteBranchAfter)
    const preview = read(reintegratePreview)
    const payload: {
      worktreeId: string
      mode: ReintegrateMode
      squashMessage?: string
      cleanupChildAfterMerge: boolean
      deleteChildBranch: boolean
      expectedParentId?: string
      expectedChildHeadSha?: string
      expectedParentHeadSha?: string
    } = {
      worktreeId,
      mode,
      cleanupChildAfterMerge,
      deleteChildBranch
    }
    if (mode === 'squash' && squashMessage) {
      payload.squashMessage = squashMessage
    }
    if (preview?.parentWorktreeId) {
      payload.expectedParentId = preview.parentWorktreeId
    }
    if (preview?.childHeadSha) {
      payload.expectedChildHeadSha = preview.childHeadSha
    }
    if (preview?.parentHeadSha) {
      payload.expectedParentHeadSha = preview.parentHeadSha
    }
    const res = await plugin.request('hygiene.executeReintegrate', payload)
    if (res.ok) {
      set(reintegrateOpenId, null)
      set(reintegratePreview, null)
      set(notice, {
        tone: 'success',
        title: m.reintegrateSuccessTitle,
        detail: res.detail
      })
    } else {
      set(notice, {
        tone: 'warning',
        title: m.reintegrateFailedTitle,
        detail: res.detail
      })
    }
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.reintegrateFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(reintegrateRunning, false)
    set(busyTargetId, null)
  }
}

async function confirmArchiveWorktree(): Promise<void> {
  const target = read(pendingArchive)
  if (!target || read(busyTargetId) !== null) return
  const m = getMessages(currentLocale())
  set(busyTargetId, `archive:${target.worktreeId}`)
  try {
    const res = await plugin.request('hygiene.archiveWorktree', {
      worktreeId: target.worktreeId,
      note: target.note.trim() || null,
      backupPatch: target.backupPatch
    })
    if (res.ok) {
      set(pendingArchive, null)
      set(notice, {
        tone: 'success',
        title: m.archiveSuccessTitle,
        detail: res.detail
      })
    } else {
      set(notice, {
        tone: 'warning',
        title: m.archiveFailedTitle,
        detail: res.detail
      })
    }
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.archiveFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

async function handleRestoreArchive(entry: ArchivedWorktreeEntry): Promise<void> {
  if (read(busyTargetId) !== null) return
  const m = getMessages(currentLocale())
  const reapplyMap = read(restoreReapplyPatchMap)
  const reapplyPatch = entry.patchPath ? (reapplyMap[entry.id] ?? true) : false
  set(busyTargetId, `restore:${entry.id}`)
  try {
    const res = await plugin.request('hygiene.restoreWorktree', {
      archiveId: entry.id,
      reapplyPatch
    })
    set(notice, {
      tone: res.ok ? (res.patchWarning ? 'warning' : 'success') : 'danger',
      title: res.ok ? m.restoreSuccessTitle : m.restoreFailedTitle,
      detail: res.patchWarning ? `${res.detail} (${res.patchWarning})` : res.detail
    })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.restoreFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

async function confirmRemoveArchiveEntry(archiveId: string): Promise<void> {
  if (read(busyTargetId) !== null) return
  const m = getMessages(currentLocale())
  set(busyTargetId, `rm-archive:${archiveId}`)
  try {
    await plugin.request('hygiene.removeArchiveEntry', { archiveId })
    set(pendingRemoveArchiveId, null)
    set(notice, {
      tone: 'neutral',
      title: m.removeArchiveSuccessTitle,
      detail: archiveId
    })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.archiveFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

async function confirmPruneGhosts(entries: readonly PrunableWorktreeEntry[]): Promise<void> {
  const m = getMessages(currentLocale())
  const repoPaths = [...new Set(entries.map((e) => e.repoPath))]
  if (repoPaths.length === 0) return
  set(ghostPruning, true)
  try {
    const res = await plugin.request('hygiene.pruneGhostWorktrees', { repoPaths })
    set(ghostConfirmOpen, false)
    set(ghostDetailsOpen, false)
    set(notice, {
      tone: res.ok ? 'success' : 'warning',
      title: res.ok ? m.ghostPruneSuccessTitle : m.ghostPruneFailedTitle,
      detail: res.detail
    })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.ghostPruneFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(ghostPruning, false)
  }
}

async function toggleDirtyDetail(wt: WorktreeItem): Promise<void> {
  const expanded = read(expandedDirtyIds)
  if (expanded[wt.id]) {
    set(expandedDirtyIds, { ...expanded, [wt.id]: false })
    return
  }
  set(expandedDirtyIds, { ...expanded, [wt.id]: true })
  if (read(dirtyDetails)[wt.id]) return

  set(dirtyLoadingIds, { ...read(dirtyLoadingIds), [wt.id]: true })
  const prevErrors = { ...read(dirtyErrorIds) }
  delete prevErrors[wt.id]
  set(dirtyErrorIds, prevErrors)

  try {
    const detail = await plugin.request('hygiene.dirtyDetail', {
      worktreeId: wt.id,
      path: wt.path
    })
    set(dirtyDetails, { ...read(dirtyDetails), [wt.id]: detail })
  } catch (err) {
    set(dirtyErrorIds, {
      ...read(dirtyErrorIds),
      [wt.id]: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(dirtyLoadingIds, { ...read(dirtyLoadingIds), [wt.id]: false })
  }
}

async function handleOpenFolder(targetPath: string): Promise<void> {
  const m = getMessages(currentLocale())
  try {
    const res = await plugin.request('hygiene.openFolder', { path: targetPath })
    if (!res.ok) {
      set(notice, {
        tone: 'danger',
        title: m.openFolderFailedTitle,
        detail: res.detail
      })
    }
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.openFolderFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  }
}

async function confirmDeleteWorktree(): Promise<void> {
  const target = read(pendingDelete)
  if (!target || read(busyTargetId) !== null) return
  const m = getMessages(currentLocale())
  set(busyTargetId, target.worktreeId)
  try {
    const res = await plugin.request('hygiene.deleteWorktree', {
      worktreeId: target.worktreeId,
      path: target.path,
      environment: target.environment,
      deleteBranch: target.deleteBranch,
      backupPatchFirst: target.backupPatchFirst
    })
    set(pendingDelete, null)
    set(notice, {
      tone: 'success',
      title: target.backupPatchFirst ? m.deleteSuccessPatchTitle : m.deleteSuccessTitle,
      detail: res.detail
    })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.deleteFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

async function confirmCleanCache(dirName: string): Promise<void> {
  if (read(busyTargetId) !== null) return
  const locale = currentLocale()
  const m = getMessages(locale)
  set(busyTargetId, `cache:${dirName}`)
  try {
    const res = await plugin.request('hygiene.cleanAppDataCache', { dirName })
    set(pendingCacheClean, null)
    set(notice, {
      tone: 'success',
      title: m.cacheCleanedTitle(formatBytes(res.freedBytes, { locale })),
      detail: res.detail
    })
  } catch (err) {
    set(notice, {
      tone: 'danger',
      title: m.cacheCleanFailedTitle,
      detail: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyTargetId, null)
  }
}

export function setup(ctx: PanelContext): void {
  scanRequestSeq = 0
  set(batchRunning, false)
  set(languageSetting, 'auto')
  set(selectedTagFilter, null)
  set(tagEditorWorktreeId, null)
  set(tagInputDraft, '')
  set(reintegrateOpenId, null)
  set(reintegratePreview, null)
  set(reintegrateError, null)
  set(pendingArchive, null)
  set(pendingRemoveArchiveId, null)
  resetBatchState()

  const refreshLanguageSetting = (): void => {
    if (!settings || typeof settings.get !== 'function') return
    void settings
      .get('language')
      .then((val) => {
        set(languageSetting, normalizeLanguageSetting(val))
      })
      .catch(() => {
        set(languageSetting, 'auto')
      })
  }
  refreshLanguageSetting()

  if (settings && typeof settings.onDidChange === 'function') {
    try {
      ctx.subscriptions.push(
        settings.onDidChange((change) => {
          if (change.key === 'language') {
            refreshLanguageSetting()
          }
        })
      )
    } catch {
      // degrade gracefully if settings subscription is unavailable
    }
  }

  ctx.subscriptions.push(
    plugin.on('hygiene.sizesUpdated', (payload) => applySizesUpdate(payload)),
    plugin.on('hygiene.batchDeleteProgress', (event) => {
      set(batchRunning, event.phase !== 'completed')
      set(batchProgress, event.phase === 'completed' ? null : event)
      set(batchItemStatuses, event.itemStatuses)
      set(batchItemErrors, event.itemErrors)
    }),
    plugin.on('hygiene.reminderUpdated', (nextReminder) => {
      const current = read(snapshot)
      if (!current || current.isRemote) return
      set(snapshot, { ...current, reminder: nextReminder })
    }),
    plugin.on('hygiene.snapshotUpdated', (next) => {
      if (next.environment !== read(selectedEnvironment)) {
        return
      }
      const current = read(snapshot)
      if (
        current &&
        typeof next.scanId === 'number' &&
        typeof current.scanId === 'number' &&
        next.scanId < current.scanId
      ) {
        return
      }
      if (Array.isArray(next.environments) && next.environments.length > 0) {
        set(knownEnvironments, next.environments)
      }
      set(snapshot, next)
      if (!next.isRemote && read(bucketFilter) === 'reclaimable') {
        pruneBatchSelection(next.worktrees)
      }
    })
  )
  void runScan(false)
}

function DailyReminderBanner(props: {
  reminder: DailyReminderState
  busy: boolean
  locale: SupportedLocale
}) {
  const { reminder, busy, locale } = props
  const m = getMessages(locale)
  return (
    <Box key="daily-reminder-banner" padding="xs" radius="sm" border background="muted">
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow minWidth={0}>
          <Row gap="xs" align="center" wrap>
            <Badge tone={reminder.tone}>{m.todayReminderBadge}</Badge>
            <Text size="xs" truncate>
              {reminder.summary}
            </Text>
          </Row>
        </Box>
        <Box shrink={false}>
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="outline"
              tone={reminder.tone}
              onPress={() => handleReminderAction(reminder)}
            >
              {reminder.actionLabel}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => void handleDismissDailyReminder()}
            >
              {m.dismissTodayBtn}
            </Button>
          </Row>
        </Box>
      </Row>
    </Box>
  )
}

function BucketChip(props: {
  label: string
  count: number
  selected: boolean
  tone?: Tone
  disabled?: boolean
  onPress: () => void
}) {
  return (
    <Button
      size="xs"
      variant={props.selected ? 'solid' : 'ghost'}
      tone={props.selected ? 'accent' : (props.tone ?? 'neutral')}
      disabled={props.disabled}
      onPress={props.onPress}
    >
      {`${props.label} ${props.count}`}
    </Button>
  )
}

function WorktreeCard(props: {
  wt: WorktreeItem
  scanningSizes: boolean
  freeDiskBytes?: number | null
  lowDiskThresholdGB?: number
  batchSelectable?: boolean
  locale: SupportedLocale
}) {
  const { wt, scanningSizes, freeDiskBytes, lowDiskThresholdGB, batchSelectable, locale } = props
  const m = getMessages(locale)
  const meta = bucketMeta(wt.bucket, locale)
  const isExpanded = Boolean(read(expandedDirtyIds)[wt.id])
  const isDirtyLoading = Boolean(read(dirtyLoadingIds)[wt.id])
  const dirtyErr = read(dirtyErrorIds)[wt.id]
  const detail = read(dirtyDetails)[wt.id]
  const currentPending = read(pendingDelete)
  const isConfirming = currentPending?.worktreeId === wt.id
  const currentArchive = read(pendingArchive)
  const isConfirmingArchive = currentArchive?.worktreeId === wt.id
  const isReintegrateOpen = read(reintegrateOpenId) === wt.id
  const isReintegrateLoading = isReintegrateOpen && read(reintegrateLoading)
  const currentReintegratePreview = isReintegrateOpen ? read(reintegratePreview) : null
  const currentReintegrateErr = isReintegrateOpen ? read(reintegrateError) : null
  const isReintegrateBusy = read(reintegrateRunning)
  const isTagEditorOpen = read(tagEditorWorktreeId) === wt.id
  const busyId = read(busyTargetId)
  const isBatchBusy = read(batchRunning)
  const isThisBusy = busyId === wt.id
  const isAnyBusy = busyId !== null || isBatchBusy
  const isSelected = Boolean(batchSelectable && read(batchSelectedIds)[wt.id])
  const itemBatchStatus = read(batchItemStatuses)[wt.id]
  const itemBatchError = read(batchItemErrors)[wt.id]
  const wtTags = wt.tags ?? []
  const preMergeDiskWarn = isReintegrateOpen
    ? evaluatePreOperationDiskGuard('reintegrate', freeDiskBytes, lowDiskThresholdGB)
    : null

  const sizeLabel = wt.isRemote
    ? m.sizeUnknownLabel
    : formatBytes(wt.sizeBytes, {
        scanning: scanningSizes && !wt.isMainWorktree,
        locale
      })
  const dirtyCount = wt.dirtyCount
  const aheadCount = wt.aheadCount
  const explanation = explainWorktree(wt, locale)

  const cardBorder: boolean | Tone =
    itemBatchStatus === 'deleting'
      ? 'accent'
      : itemBatchStatus === 'deleted'
        ? 'success'
        : itemBatchStatus === 'failed' || wt.occupancy.conflict
          ? 'danger'
          : isSelected
            ? 'accent'
            : true

  const cardBackground: 'card' | Tone =
    itemBatchStatus === 'deleting'
      ? 'accent'
      : itemBatchStatus === 'deleted'
        ? 'success'
        : itemBatchStatus === 'failed'
          ? 'danger'
          : isSelected
            ? 'accent'
            : 'card'

  return (
    <Box
      key={wt.id}
      border={cardBorder}
      padding="sm"
      radius="md"
      background={cardBackground}
      gap="xs"
    >
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow minWidth={0}>
          {batchSelectable ? (
            <Checkbox
              label={`${wt.repoName} / ${wt.displayName}`}
              checked={isSelected}
              disabled={isAnyBusy}
              onChange={(checked) => toggleBatchItem(wt.id, checked)}
            />
          ) : (
            <Text weight="semibold" size="sm" truncate>
              {`${wt.repoName} / ${wt.displayName}`}
            </Text>
          )}
        </Box>
        <Box shrink={false}>
          <Row gap="xs" align="center">
            {itemBatchStatus === 'queued' ? (
              <Badge tone="neutral">{m.statusQueued}</Badge>
            ) : itemBatchStatus === 'deleting' ? (
              <>
                <Spinner label={m.statusReclaimingSpinner} labelHidden />
                <Badge tone="accent">{m.statusReclaimingBadge}</Badge>
              </>
            ) : itemBatchStatus === 'deleted' ? (
              <Badge tone="success">{m.statusReclaimedBadge}</Badge>
            ) : itemBatchStatus === 'failed' ? (
              <Badge tone="danger">{m.statusFailedBadge}</Badge>
            ) : (
              <>
                {wt.isMainWorktree ? <Badge tone="neutral">{m.mainRootBadge}</Badge> : null}
                {!wt.isMainWorktree ? <Badge tone={meta.tone}>{meta.label}</Badge> : null}
                {wt.pinned ? <Badge tone="accent">{m.pinnedBadge}</Badge> : null}
                {wt.isSquashMerged ? <Badge tone="success">{m.squashMergedBadge}</Badge> : null}
                {wt.isRemote && wt.remoteCleanup?.eligible ? (
                  <Badge tone="success">{m.remoteCandidateBadge}</Badge>
                ) : null}
                {wt.occupancy.conflict ? <Badge tone="danger">{m.conflictBadge}</Badge> : null}
              </>
            )}
          </Row>
        </Box>
      </Row>

      {itemBatchStatus === 'failed' && itemBatchError ? (
        <Text size="xs" tone="danger">
          {m.batchFailedLine(itemBatchError)}
        </Text>
      ) : null}

      <Row gap="xs" wrap align="center">
        <Badge tone="neutral">{wt.branch}</Badge>
        {wt.wslDistro ? <Badge tone="neutral">{m.wslBadge(wt.wslDistro)}</Badge> : null}
        <Text size="xs" muted>
          {m.sizeAndIdleDays(sizeLabel, wt.idleDays)}
        </Text>
        {wt.isRemote ? (
          <Text size="xs" muted>
            {m.dirtyStatusUnknownSuffix}
          </Text>
        ) : (
          <>
            {dirtyCount !== null && dirtyCount > 0 ? (
              <Badge tone="warning">{`Dirty ${dirtyCount}`}</Badge>
            ) : null}
            {aheadCount !== null && aheadCount > 0 && !wt.isSquashMerged ? (
              <Badge tone="neutral">{`Ahead +${aheadCount}`}</Badge>
            ) : null}
          </>
        )}
      </Row>

      {!wt.isRemote && (wtTags.length > 0 || isTagEditorOpen) ? (
        <Row gap="xs" wrap align="center">
          {wtTags.map((tag) => (
            <Button
              key={`${wt.id}-tag-${tag}`}
              size="xs"
              variant="outline"
              disabled={isAnyBusy}
              tooltip={m.removeTagAria(tag)}
              onPress={() => handleRemoveTag(wt.id, tag)}
            >
              {`#${tag} ×`}
            </Button>
          ))}
          {isTagEditorOpen ? (
            <>
              <Box grow minWidth={110}>
                <Input
                  label={m.tagInputPlaceholder}
                  labelHidden
                  placeholder={m.tagInputPlaceholder}
                  value={read(tagInputDraft)}
                  disabled={isAnyBusy}
                  onChange={(v) => set(tagInputDraft, v)}
                />
              </Box>
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                disabled={isAnyBusy || !read(tagInputDraft).trim()}
                onPress={() => handleAddTag(wt.id)}
              >
                {m.tagSaveBtn}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={isAnyBusy}
                onPress={() => {
                  set(tagEditorWorktreeId, null)
                  set(tagInputDraft, '')
                }}
              >
                {m.cancelBtn}
              </Button>
            </>
          ) : null}
        </Row>
      ) : null}

      <Text size="xs" muted truncate>
        {explanation.text}
      </Text>

      {wt.occupancy.conflict && wt.occupancy.conflictReason ? (
        <Text size="xs" tone="danger">
          {wt.occupancy.conflictReason}
        </Text>
      ) : wt.occupancy.isWorking || wt.occupancy.totalSessionCount > 0 || wt.occupancy.liveTerminalCount > 0 ? (
        <Text size="xs" muted>
          {m.occupancyLine(
            wt.occupancy.status,
            wt.occupancy.activeSessionCount,
            wt.occupancy.totalSessionCount,
            wt.occupancy.liveTerminalCount
          )}
        </Text>
      ) : null}

      <Text size="xs" muted truncate>
        {wt.path}
      </Text>

      <Row justify="between" align="center" wrap gap="xs">
        {!wt.isRemote ? (
          <Row gap="xs" wrap align="center">
            <Button
              size="xs"
              variant="ghost"
              icon="folder"
              tooltip={m.openFolderTooltip}
              onPress={() => handleOpenFolder(wt.path)}
            >
              {m.openBtn}
            </Button>
            {dirtyCount !== null && dirtyCount > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                icon="file-text"
                tooltip={m.dirtyDetailTooltip}
                onPress={() => toggleDirtyDetail(wt)}
              >
                {isExpanded ? m.collapseDiffBtn : m.dirtyCountBtn(dirtyCount)}
              </Button>
            ) : null}
            {!wt.isMainWorktree ? (
              <>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="star"
                  tone={wt.pinned ? 'accent' : 'neutral'}
                  disabled={isAnyBusy}
                  onPress={() => handleTogglePin(wt)}
                >
                  {wt.pinned ? m.unpinBtn : m.pinBtn}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={isAnyBusy}
                  onPress={() => {
                    set(tagEditorWorktreeId, isTagEditorOpen ? null : wt.id)
                    set(tagInputDraft, '')
                  }}
                >
                  {m.addTagBtn}
                </Button>
              </>
            ) : null}
          </Row>
        ) : null}

        {wt.canDelete ? (
          <Row gap="xs" wrap align="center">
            {!wt.isRemote && !wt.isMainWorktree ? (
              <>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="branch"
                  disabled={isAnyBusy}
                  onPress={() => openReintegrateDrawer(wt)}
                >
                  {m.mergeParentBtn}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="package"
                  disabled={isAnyBusy}
                  onPress={() => {
                    set(pendingDelete, null)
                    set(reintegrateOpenId, null)
                    set(pendingArchive, {
                      worktreeId: wt.id,
                      displayName: wt.displayName,
                      branch: wt.branch,
                      isDirty: (dirtyCount ?? 0) > 0,
                      note: '',
                      backupPatch: true
                    })
                  }}
                >
                  {m.archiveBtn}
                </Button>
              </>
            ) : null}
            {!wt.isRemote && dirtyCount !== null && dirtyCount > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                tone="neutral"
                icon="download"
                tooltip={m.backupPatchTooltip}
                disabled={isAnyBusy}
                onPress={() => {
                  set(pendingArchive, null)
                  set(reintegrateOpenId, null)
                  set(pendingDelete, {
                    worktreeId: wt.id,
                    path: wt.path,
                    displayName: wt.displayName,
                    environment: wt.environment,
                    isRemote: false,
                    backupPatchFirst: true,
                    deleteBranch: false
                  })
                }}
              >
                {m.backupAndDeleteBtn}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              tone="danger"
              icon="delete"
              tooltip={wt.isRemote ? m.deleteRemoteTooltip : m.deleteLocalTooltip}
              disabled={isAnyBusy}
              onPress={() => {
                set(pendingArchive, null)
                set(reintegrateOpenId, null)
                set(pendingDelete, {
                  worktreeId: wt.id,
                  path: wt.path,
                  displayName: wt.displayName,
                  environment: wt.environment,
                  isRemote: wt.isRemote,
                  backupPatchFirst: false,
                  deleteBranch: false
                })
              }}
            >
              {m.deleteBtn}
            </Button>
          </Row>
        ) : (
          <Text size="xs" muted>
            {wt.deleteBlockedReason}
          </Text>
        )}
      </Row>

      {isReintegrateOpen ? (
        <Box padding="xs" radius="sm" background="muted" gap="xs">
          <Text size="xs" weight="semibold">
            {m.reintegratePanelTitle}
          </Text>
          {isReintegrateLoading ? (
            <Spinner label={m.reintegrateLoadingSpinner} />
          ) : currentReintegrateErr ? (
            <Text size="xs" tone="danger">
              {currentReintegrateErr}
            </Text>
          ) : currentReintegratePreview ? (
            <Stack gap="xs">
              {currentReintegratePreview.parentBranch ? (
                <Text size="xs">
                  {m.reintegrateTargetLine(
                    currentReintegratePreview.childBranch,
                    currentReintegratePreview.parentBranch,
                    currentReintegratePreview.aheadCount,
                    currentReintegratePreview.behindCount
                  )}
                </Text>
              ) : null}

              {preMergeDiskWarn?.shouldWarn && typeof freeDiskBytes === 'number' ? (
                <Stack gap="xs">
                  <Row gap="xs" align="center" wrap>
                    <Badge tone={preMergeDiskWarn.severity === 'critical' ? 'danger' : 'warning'}>
                      {m.preOpLowDiskTitle}
                    </Badge>
                    <Text
                      size="xs"
                      tone={preMergeDiskWarn.severity === 'critical' ? 'danger' : 'warning'}
                    >
                      {m.preOpLowDiskDesc(
                        formatBytes(freeDiskBytes, { locale }),
                        preMergeDiskWarn.thresholdGB
                      )}
                    </Text>
                  </Row>
                </Stack>
              ) : null}

              {currentReintegratePreview.hasConflicts ? (
                <Stack gap="xs">
                  <Text size="xs" tone="danger" weight="medium">
                    {m.reintegrateConflictAlert(currentReintegratePreview.conflictFiles.length)}
                  </Text>
                  {currentReintegratePreview.conflictFiles.slice(0, 8).map((file) => (
                    <Text key={file} size="xs" tone="danger" truncate>
                      {`! ${file}`}
                    </Text>
                  ))}
                </Stack>
              ) : currentReintegratePreview.ok ? (
                <Text size="xs" tone="success">
                  {m.reintegrateCleanDryRun}
                </Text>
              ) : null}

              {currentReintegratePreview.blockedReasons.map((reason, idx) => (
                <Text key={`${reason.code}-${idx}`} size="xs" tone="warning">
                  {m.reintegrateBlockedReason(reason.code, reason.message)}
                </Text>
              ))}

              {currentReintegratePreview.ok && !currentReintegratePreview.hasConflicts ? (
                <Stack gap="xs">
                  <Select
                    label={m.reintegrateModeLabel}
                    value={read(reintegrateMode)}
                    disabled={isReintegrateBusy}
                    onChange={(val) => set(reintegrateMode, val as ReintegrateMode)}
                    options={[
                      ...(currentReintegratePreview.canFastForward
                        ? [{ value: 'ff-only', label: m.reintegrateModeFfOnly }]
                        : []),
                      { value: 'merge', label: m.reintegrateModeMerge },
                      { value: 'squash', label: m.reintegrateModeSquash }
                    ]}
                  />
                  {read(reintegrateMode) === 'squash' ? (
                    <Input
                      label={m.reintegrateSquashMsgPlaceholder}
                      labelHidden
                      placeholder={m.reintegrateSquashMsgPlaceholder}
                      value={read(reintegrateSquashMsg)}
                      disabled={isReintegrateBusy}
                      onChange={(val) => set(reintegrateSquashMsg, val)}
                    />
                  ) : null}
                  <Checkbox
                    label={m.reintegrateCleanupAfterLabel}
                    checked={read(reintegrateCleanupAfter)}
                    disabled={isReintegrateBusy}
                    onChange={(checked) => set(reintegrateCleanupAfter, checked)}
                  />
                  {read(reintegrateCleanupAfter) ? (
                    <Checkbox
                      label={m.reintegrateDeleteBranchAfterLabel}
                      checked={read(reintegrateDeleteBranchAfter)}
                      disabled={isReintegrateBusy}
                      onChange={(checked) => set(reintegrateDeleteBranchAfter, checked)}
                    />
                  ) : null}
                </Stack>
              ) : null}

              <Row gap="xs">
                {currentReintegratePreview.ok && !currentReintegratePreview.hasConflicts ? (
                  <Button
                    size="xs"
                    variant="solid"
                    tone="accent"
                    disabled={isAnyBusy || isReintegrateBusy}
                    onPress={() => confirmExecuteReintegrate(wt.id)}
                  >
                    {isReintegrateBusy ? m.reintegrateExecutingBtn : m.reintegrateExecuteBtn}
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={isReintegrateBusy}
                  onPress={() => {
                    set(reintegrateOpenId, null)
                    set(reintegratePreview, null)
                  }}
                >
                  {m.cancelBtn}
                </Button>
              </Row>
            </Stack>
          ) : null}
        </Box>
      ) : null}

      {isConfirmingArchive && currentArchive ? (
        <Callout tone="accent" title={m.confirmArchiveTitle(wt.displayName)}>
          <Stack gap="xs">
            <Text size="xs">{m.confirmArchiveDesc(wt.branch)}</Text>
            <Input
              label={m.archiveNotePlaceholder}
              labelHidden
              placeholder={m.archiveNotePlaceholder}
              value={currentArchive.note}
              disabled={isAnyBusy}
              onChange={(val) => set(pendingArchive, { ...currentArchive, note: val })}
            />
            {currentArchive.isDirty ? (
              <Checkbox
                label={m.archiveBackupPatchLabel}
                checked={currentArchive.backupPatch}
                disabled={isAnyBusy}
                onChange={(checked) =>
                  set(pendingArchive, { ...currentArchive, backupPatch: checked })
                }
              />
            ) : null}
            <Row gap="xs">
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                disabled={isAnyBusy}
                onPress={() => confirmArchiveWorktree()}
              >
                {busyId === `archive:${wt.id}` ? m.archivingBtn : m.confirmArchiveBtn}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={isAnyBusy}
                onPress={() => set(pendingArchive, null)}
              >
                {m.cancelBtn}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {isExpanded ? (
        <Box padding="xs" radius="sm" background="muted" gap="xs">
          {isDirtyLoading ? (
            <Spinner label={m.loadingDirtySpinner} />
          ) : dirtyErr ? (
            <Row justify="between" align="center" gap="xs">
              <Text size="xs" tone="danger">
                {m.loadFailedLine(dirtyErr)}
              </Text>
              <Button
                size="xs"
                variant="ghost"
                onPress={() => {
                  const nextDetails = { ...read(dirtyDetails) }
                  delete nextDetails[wt.id]
                  set(dirtyDetails, nextDetails)
                  set(expandedDirtyIds, { ...read(expandedDirtyIds), [wt.id]: false })
                  return toggleDirtyDetail(wt)
                }}
              >
                {m.retryBtn}
              </Button>
            </Row>
          ) : detail ? (
            <Stack gap="xs">
              <Text size="xs" weight="medium">
                {m.dirtyFilesHeader(detail.files.length)}
              </Text>
              <CodeView
                label={m.dirtyFilesStatLabel}
                language="diff"
                maxHeight="sm"
                code={`${detail.files
                  .slice(0, 20)
                  .map((f) => `${f.status.padEnd(2, ' ')} ${f.filePath}`)
                  .join('\n')}${detail.files.length > 20 ? m.moreFilesSuffix(detail.files.length - 20) : ''}\n\n${detail.diffStat}`}
              />
              <CodeView
                label={m.diffPreviewLabel}
                language="diff"
                maxHeight="sm"
                wrap
                code={detail.diffPreview}
              />
            </Stack>
          ) : (
            <Text size="xs" muted>
              {m.noDirtyDetail}
            </Text>
          )}
        </Box>
      ) : null}

      {isConfirming && currentPending ? (
        <Callout
          tone="warning"
          title={
            currentPending.isRemote
              ? m.confirmDeleteRemoteTitle(wt.displayName, currentPending.environment)
              : currentPending.backupPatchFirst
                ? m.confirmDeletePatchTitle(wt.displayName)
                : m.confirmDeleteLocalTitle(wt.displayName)
          }
        >
          <Stack gap="xs">
            {currentPending.isRemote ? (
              <Text size="xs" tone="warning" weight="medium">
                {m.remoteDeleteWarning}
              </Text>
            ) : null}
            <Text size="xs">{m.targetPathLine(wt.path)}</Text>
            <Checkbox
              label={m.deleteBranchSwitchLabel}
              checked={currentPending.deleteBranch}
              onChange={(checked) =>
                set(pendingDelete, { ...currentPending, deleteBranch: checked })
              }
            />
            <Row gap="xs">
              <Button
                size="xs"
                variant="solid"
                tone="danger"
                disabled={isAnyBusy}
                onPress={() => confirmDeleteWorktree()}
              >
                {isThisBusy
                  ? m.executingBtn
                  : currentPending.backupPatchFirst
                    ? m.confirmBackupDeleteBtn
                    : m.confirmDeleteBtn}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={isThisBusy}
                onPress={() => set(pendingDelete, null)}
              >
                {m.cancelBtn}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
    </Box>
  )
}

function ArchiveTab(props: { data: HygieneSnapshot; locale: SupportedLocale }) {
  const { data, locale } = props
  const m = getMessages(locale)
  const entries = data.archivedWorktrees ?? []
  const busyId = read(busyTargetId)
  const isAnyBusy = busyId !== null || read(batchRunning)
  const confirmingRemoveId = read(pendingRemoveArchiveId)
  const reapplyMap = read(restoreReapplyPatchMap)

  if (data.isRemote) {
    return (
      <EmptyState
        icon="package"
        title={m.archiveBoxEmptyTitle}
        description={m.archiveBoxHeaderNote}
      >
        <Button size="xs" variant="outline" onPress={() => switchEnvironment('local')}>
          {m.switchToLocalBtn}
        </Button>
      </EmptyState>
    )
  }

  const thresholdGB = resolveMinFreeDiskGB({
    lowDiskWarningGB: data.storage.lowDiskWarningGB ?? DEFAULT_LOW_DISK_WARNING_GB
  })
  const restoreDiskWarn = evaluatePreOperationDiskGuard(
    'restore',
    data.storage.freeDiskBytes,
    thresholdGB
  )

  return (
    <Stack gap="xs">
      <Text size="xs" muted>
        {m.archiveBoxHeaderNote}
      </Text>

      {restoreDiskWarn.shouldWarn && typeof data.storage.freeDiskBytes === 'number' ? (
        <Callout
          tone={restoreDiskWarn.severity === 'critical' ? 'danger' : 'warning'}
          title={m.preOpLowDiskTitle}
        >
          <Text size="xs">
            {m.preOpLowDiskDesc(
              formatBytes(data.storage.freeDiskBytes, { locale }),
              restoreDiskWarn.thresholdGB
            )}
          </Text>
        </Callout>
      ) : null}

      {entries.length === 0 ? (
        <EmptyState
          icon="package"
          title={m.archiveBoxEmptyTitle}
          description={m.archiveBoxEmptyDesc}
        />
      ) : (
        entries.map((entry) => {
          const isRestoring = busyId === `restore:${entry.id}`
          const isConfirmingRemove = confirmingRemoveId === entry.id
          const reapplyChecked = reapplyMap[entry.id] ?? true
          return (
            <Box key={entry.id} border padding="sm" radius="md" background="card" gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Box grow minWidth={0}>
                  <Text size="sm" weight="semibold" truncate>
                    {`${entry.repoName} / ${entry.displayName}`}
                  </Text>
                </Box>
                <Box shrink={false}>
                  <Row gap="xs" align="center">
                    <Badge tone="success">{m.archiveBranchPreservedBadge}</Badge>
                    {entry.patchPath ? (
                      <Badge tone="warning">{m.archivePatchBackedBadge}</Badge>
                    ) : null}
                  </Row>
                </Box>
              </Row>

              <Row gap="xs" wrap align="center">
                <Badge tone="neutral">{entry.branch}</Badge>
                {entry.headSha ? (
                  <Text size="xs" muted>
                    {entry.headSha.slice(0, 7)}
                  </Text>
                ) : null}
                <Text size="xs" muted>
                  {formatClockTime(entry.archivedAt)}
                </Text>
              </Row>

              {entry.note ? (
                <Text size="xs" muted>
                  {entry.note}
                </Text>
              ) : null}

              {entry.patchPath ? (
                <Checkbox
                  label={m.archiveReapplyPatchLabel}
                  checked={reapplyChecked}
                  disabled={isAnyBusy}
                  onChange={(checked) =>
                    set(restoreReapplyPatchMap, { ...reapplyMap, [entry.id]: checked })
                  }
                />
              ) : null}

              <Row justify="between" align="center" gap="xs">
                <Button
                  size="xs"
                  variant="solid"
                  tone="accent"
                  icon="upload"
                  disabled={isAnyBusy}
                  onPress={() => handleRestoreArchive(entry)}
                >
                  {isRestoring ? m.restoringBtn : m.restoreBtn}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  tone="neutral"
                  disabled={isAnyBusy}
                  onPress={() => set(pendingRemoveArchiveId, entry.id)}
                >
                  {m.removeArchiveEntryBtn}
                </Button>
              </Row>

              {isConfirmingRemove ? (
                <Callout tone="warning" title={m.confirmRemoveArchiveTitle(entry.displayName)}>
                  <Stack gap="xs">
                    <Text size="xs">{m.confirmRemoveArchiveDesc(entry.branch)}</Text>
                    <Row gap="xs">
                      <Button
                        size="xs"
                        variant="solid"
                        tone="warning"
                        disabled={isAnyBusy}
                        onPress={() => confirmRemoveArchiveEntry(entry.id)}
                      >
                        {m.confirmRemoveArchiveBtn}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={isAnyBusy}
                        onPress={() => set(pendingRemoveArchiveId, null)}
                      >
                        {m.cancelBtn}
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              ) : null}
            </Box>
          )
        })
      )}
    </Stack>
  )
}

function RadarTab(props: { worktrees: readonly WorktreeItem[]; locale: SupportedLocale }) {
  const m = getMessages(props.locale)
  const occupied = props.worktrees
    .filter(
      (wt) =>
        wt.occupancy.conflict ||
        wt.occupancy.isWorking ||
        wt.occupancy.totalSessionCount > 0 ||
        wt.occupancy.liveTerminalCount > 0
    )
    .sort((a, b) => {
      if (a.occupancy.conflict !== b.occupancy.conflict) return a.occupancy.conflict ? -1 : 1
      if (a.occupancy.isWorking !== b.occupancy.isWorking) return a.occupancy.isWorking ? -1 : 1
      return b.occupancy.activeSessionCount - a.occupancy.activeSessionCount
    })

  if (occupied.length === 0) {
    return (
      <EmptyState
        icon="activity"
        title={m.noOccupancyTitle}
        description={m.noOccupancyDesc}
      />
    )
  }

  return (
    <Stack gap="xs">
      {occupied.map((wt) => (
        <Box
          key={`radar-${wt.id}`}
          border={wt.occupancy.conflict ? 'danger' : true}
          padding="sm"
          radius="md"
          background="card"
          gap="xs"
        >
          <Row justify="between" align="center" gap="xs">
            <Box grow minWidth={0}>
              <Text weight="semibold" size="sm" truncate>
                {`${wt.repoName} / ${wt.displayName}`}
              </Text>
            </Box>
            <Box shrink={false}>
              <Row gap="xs">
                {wt.isMainWorktree ? <Badge tone="neutral">{m.mainRootBadge}</Badge> : null}
                {wt.occupancy.conflict ? <Badge tone="danger">{m.conflictAlertBadge}</Badge> : null}
                <Badge tone={wt.occupancy.isWorking ? 'accent' : 'neutral'}>
                  {wt.occupancy.status}
                </Badge>
              </Row>
            </Box>
          </Row>

          <Row gap="xs" wrap align="center">
            <Badge tone="neutral">{wt.branch}</Badge>
            <Text size="xs" muted>
              {m.radarOccupancyLine(
                wt.occupancy.activeSessionCount,
                wt.occupancy.totalSessionCount,
                wt.occupancy.liveTerminalCount
              )}
            </Text>
            {!wt.isRemote && wt.dirtyCount !== null && wt.dirtyCount > 0 ? (
              <Badge tone="warning">{`Dirty ${wt.dirtyCount}`}</Badge>
            ) : null}
          </Row>

          {wt.occupancy.conflictReason ? (
            <Text size="xs" tone="danger">
              {wt.occupancy.conflictReason}
            </Text>
          ) : null}

          {wt.occupancy.sessions.length > 0 ? (
            <Stack gap="xs">
              {wt.occupancy.sessions.slice(0, 6).map((s, idx) => (
                <Row key={`${wt.id}-s-${idx}`} justify="between" align="center" gap="xs">
                  <Text size="xs" truncate>
                    {`[${s.agentType}] ${s.label}`}
                  </Text>
                  <Badge tone={s.state === 'working' || s.state === 'permission' ? 'accent' : 'neutral'}>
                    {s.state}
                  </Badge>
                </Row>
              ))}
            </Stack>
          ) : null}
        </Box>
      ))}
    </Stack>
  )
}

function StorageTab(props: { data: HygieneSnapshot; locale: SupportedLocale }) {
  const { storage, logs } = props.data
  const locale = props.locale
  const m = getMessages(locale)
  const confirmingDir = read(pendingCacheClean)
  const busyId = read(busyTargetId)
  const isAnyBusy = busyId !== null

  if (props.data.isRemote) {
    return (
      <Stack gap="sm">
        <KeyValue
          label={m.storageOverviewRemoteLabel(props.data.environment)}
          items={[
            { label: m.workspacesTotalLabel, value: '—' },
            { label: m.appDataTotalLabel, value: '—' },
            { label: m.noteLabel, value: m.remoteStorageUnsupportedValue }
          ]}
        />
        <EmptyState
          icon="cloud"
          title={m.remoteStorageUnsupportedTitle}
          description={m.remoteStorageUnsupportedDesc}
        >
          <Button size="xs" variant="outline" onPress={() => switchEnvironment('local')}>
            {m.switchLocalForStorageBtn}
          </Button>
        </EmptyState>
      </Stack>
    )
  }

  const freeDiskBytes = storage.freeDiskBytes
  const lowDiskThresholdGB = storage.lowDiskWarningGB ?? DEFAULT_LOW_DISK_WARNING_GB
  const lowDiskActive =
    storage.lowDiskWarningActive ?? isLowFreeDisk(freeDiskBytes, lowDiskThresholdGB)
  const freeDiskValue =
    typeof freeDiskBytes === 'number' && Number.isFinite(freeDiskBytes)
      ? formatBytes(freeDiskBytes, { locale })
      : m.freeDiskUnknown
  const orcaDatabases: readonly OrcaDatabaseEntry[] = storage.orcaDatabases ?? []

  return (
    <Stack gap="sm">
      <KeyValue
        label={m.storageOverviewLocalLabel}
        items={[
          {
            label: m.workspacesTotalLabel,
            value: formatBytes(storage.workspacesTotalBytes, { scanning: storage.scanning, locale })
          },
          {
            label: m.appDataTotalLabel,
            value: formatBytes(storage.appDataTotalBytes, { scanning: storage.scanning, locale })
          },
          {
            label: m.freeDiskSpaceLabel,
            value: freeDiskValue,
            tone: lowDiskActive ? 'warning' : undefined
          },
          {
            label: m.sizeStatusLabel,
            value: storage.scanning
              ? m.sizeStatusScanning
              : m.sizeStatusSynced(
                  formatClockTime(storage.scannedAt),
                  storage.cacheHits,
                  storage.cacheMisses
                ),
            tone: storage.scanning ? 'neutral' : 'success'
          }
        ]}
      />

      {lowDiskActive && typeof freeDiskBytes === 'number' ? (
        <Callout
          tone="warning"
          title={m.lowDiskWarningTitle(formatBytes(freeDiskBytes, { locale }), lowDiskThresholdGB)}
        >
          <Text size="xs">{m.lowDiskWarningDesc}</Text>
        </Callout>
      ) : null}

      {storage.scanning ? <Spinner label={m.backgroundSizingSpinner} /> : null}

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>{m.workspacesByRepoHeading}</Heading>
          <Button
            size="xs"
            variant="ghost"
            icon="folder"
            onPress={() => handleOpenFolder(storage.workspacesRoot)}
          >
            {m.openRootDirBtn}
          </Button>
        </Row>
        {storage.workspacesByRepo.length === 0 ? (
          <Text size="xs" muted>
            {m.noWorkspacesDetected}
          </Text>
        ) : (
          storage.workspacesByRepo.map((repo) => (
            <Box key={repo.path} border padding="xs" radius="sm" background="card" gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Box grow minWidth={0}>
                  <Text size="sm" weight="medium" truncate>
                    {repo.repoName}
                  </Text>
                </Box>
                <Box shrink={false}>
                  <Row gap="xs" align="center">
                    <Text size="xs" muted>
                      {`${repo.worktreeCount} wt`}
                    </Text>
                    <Badge tone="neutral">
                      {formatBytes(repo.sizeBytes, { scanning: storage.scanning, locale })}
                    </Badge>
                    <IconButton
                      icon="folder"
                      label={m.openRepoAria(repo.repoName)}
                      size="xs"
                      variant="ghost"
                      onPress={() => handleOpenFolder(repo.path)}
                    />
                  </Row>
                </Box>
              </Row>
            </Box>
          ))
        )}
      </Stack>

      <Separator />

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>{m.appDataTopDirsHeading}</Heading>
          <Button
            size="xs"
            variant="ghost"
            icon="folder"
            onPress={() => handleOpenFolder(storage.appDataRoot)}
          >
            {m.openDirBtn}
          </Button>
        </Row>
        <Text size="xs" muted>
          {m.appDataPolicyNote}
        </Text>

        {storage.appDataTopDirs.map((dir: AppDataDirEntry) => {
          const isThisBusy = busyId === `cache:${dir.name}`
          return (
            <Box key={dir.path} border padding="xs" radius="sm" background="card" gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Box grow minWidth={0}>
                  <Text size="sm" weight="medium" truncate>
                    {dir.name}
                  </Text>
                </Box>
                <Box shrink={false}>
                  <Row gap="xs" align="center">
                    <Badge tone={dir.cleanable ? 'warning' : 'neutral'}>
                      {formatBytes(dir.sizeBytes, { scanning: storage.scanning, locale })}
                    </Badge>
                    <IconButton
                      icon="folder"
                      label={m.openDirAria(dir.name)}
                      size="xs"
                      variant="ghost"
                      onPress={() => handleOpenFolder(dir.path)}
                    />
                    {dir.cleanable ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        tone="warning"
                        disabled={isAnyBusy}
                        onPress={() => set(pendingCacheClean, dir.name)}
                      >
                        {m.safeCleanBtn}
                      </Button>
                    ) : (
                      <Badge tone="neutral">{m.readOnlyProtectedBadge}</Badge>
                    )}
                  </Row>
                </Box>
              </Row>
              <Text size="xs" muted>
                {dir.note}
              </Text>

              {confirmingDir === dir.name ? (
                <Callout tone="warning" title={m.confirmCleanCacheTitle(dir.name)}>
                  <Stack gap="xs">
                    <Text size="xs">{m.confirmCleanCacheDesc(dir.path)}</Text>
                    <Row gap="xs">
                      <Button
                        size="xs"
                        variant="solid"
                        tone="danger"
                        disabled={isAnyBusy}
                        onPress={() => confirmCleanCache(dir.name)}
                      >
                        {isThisBusy ? m.cleaningBtn : m.confirmCleanCacheBtn}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={isThisBusy}
                        onPress={() => set(pendingCacheClean, null)}
                      >
                        {m.cancelBtn}
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              ) : null}
            </Box>
          )
        })}
      </Stack>

      <Separator />

      <Stack gap="xs">
        <Heading level={3}>{m.orcaDbsHeading}</Heading>
        <Text size="xs" muted>
          {m.orcaDbsReadOnlyNote}
        </Text>
        {orcaDatabases.length === 0 ? (
          <Text size="xs" muted>
            {m.orcaDbsEmpty}
          </Text>
        ) : (
          orcaDatabases.map((db) => (
            <Box key={db.path} border padding="xs" radius="sm" background="card" gap="xs">
              <Row justify="between" align="center" gap="xs">
                <Box grow minWidth={0}>
                  <Text size="sm" weight="medium" truncate>
                    {db.name}
                  </Text>
                </Box>
                <Box shrink={false}>
                  <Row gap="xs" align="center">
                    <Badge tone={db.advisory !== 'none' ? 'warning' : 'neutral'}>
                      {formatBytes(db.sizeBytes, { locale })}
                    </Badge>
                    {db.advisory === 'stale_journal' ? (
                      <Badge tone="warning">{m.orcaDbStaleJournalBadge}</Badge>
                    ) : db.advisory === 'large' ? (
                      <Badge tone="warning">{m.orcaDbLargeBadge}</Badge>
                    ) : null}
                    <Badge tone="neutral">{m.orcaDbReadOnlyBadge}</Badge>
                  </Row>
                </Box>
              </Row>
              <Text size="xs" muted>
                {db.idleDays > 0 ? m.orcaDbAgeDays(db.idleDays) : m.orcaDbAgeToday}
              </Text>
            </Box>
          ))
        )}
      </Stack>

      <Collapsible title={m.auditLogsTitle(logs.length)} defaultOpen={false}>
        {logs.length === 0 ? (
          <Text size="xs" muted>
            {m.noAuditLogs}
          </Text>
        ) : (
          <Stack gap="xs">
            {logs.slice(0, 15).map((entry) => (
              <Box key={entry.id} padding="xs" radius="sm" background="muted" gap="xs">
                <Row justify="between" align="center">
                  <Badge tone={entry.ok ? 'success' : 'danger'}>{entry.action}</Badge>
                  <Text size="xs" muted>
                    {formatClockTime(entry.at)}
                  </Text>
                </Row>
                <Text size="xs">{entry.detail}</Text>
              </Box>
            ))}
          </Stack>
        )}
      </Collapsible>
    </Stack>
  )
}

function GhostWorktreesBar(props: {
  entries: readonly PrunableWorktreeEntry[]
  disabled: boolean
  locale: SupportedLocale
}) {
  const { entries, disabled, locale } = props
  if (entries.length === 0) return null

  const m = getMessages(locale)
  const detailsOpen = read(ghostDetailsOpen)
  const confirmOpen = read(ghostConfirmOpen)
  const isPruning = read(ghostPruning)
  const repoCount = new Set(entries.map((e) => e.repoPath.toLowerCase())).size

  return (
    <Box border="warning" padding="xs" radius="sm" background="card" gap="xs">
      <Row justify="between" align="center" gap="xs" wrap>
        <Box grow minWidth={0}>
          <Text size="xs" weight="medium" truncate>
            {m.ghostNoticeSummary(entries.length, repoCount)}
          </Text>
        </Box>
        <Box shrink={false}>
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled || isPruning}
              onPress={() => set(ghostDetailsOpen, !detailsOpen)}
            >
              {detailsOpen ? m.ghostCollapseBtn : m.ghostExpandBtn}
            </Button>
            <Button
              size="xs"
              variant="outline"
              tone="warning"
              disabled={disabled || isPruning}
              onPress={() => set(ghostConfirmOpen, true)}
            >
              {m.ghostPruneBtn}
            </Button>
          </Row>
        </Box>
      </Row>

      {detailsOpen ? (
        <Box padding="xs" radius="sm" background="muted" gap="xs">
          {entries.map((entry) => (
            <Text key={`${entry.repoPath}:${entry.missingPath}`} size="xs" muted truncate>
              {`${entry.repoName} · ${entry.missingPath}`}
            </Text>
          ))}
        </Box>
      ) : null}

      {confirmOpen ? (
        <Callout tone="warning" title={m.ghostConfirmTitle(entries.length, repoCount)}>
          <Stack gap="xs">
            <Text size="xs">{m.ghostConfirmDesc}</Text>
            <Row gap="xs">
              <Button
                size="xs"
                variant="solid"
                tone="warning"
                disabled={isPruning}
                onPress={() => confirmPruneGhosts(entries)}
              >
                {isPruning ? m.ghostPruningBtn : m.ghostConfirmBtn}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={isPruning}
                onPress={() => set(ghostConfirmOpen, false)}
              >
                {m.cancelBtn}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
    </Box>
  )
}

function BatchReclaimBar(props: {
  eligibleItems: readonly WorktreeItem[]
  scanningSizes: boolean
  locale: SupportedLocale
}) {
  const { eligibleItems, scanningSizes, locale } = props
  const m = getMessages(locale)
  const selectedMap = read(batchSelectedIds)
  const confirmOpen = read(batchConfirmOpen)
  const deleteBranch = read(batchDeleteBranch)
  const isBatchBusy = read(batchRunning)
  const isAnyBusy = read(busyTargetId) !== null || isBatchBusy
  const progress = read(batchProgress)
  const result = read(batchResult)

  const selectedSet = new Set(
    Object.entries(selectedMap)
      .filter(([, checked]) => checked)
      .map(([id]) => id)
  )
  const selectedItems = eligibleItems.filter((wt) => selectedSet.has(wt.id))
  const preselection = computeSmartBatchPreselection(eligibleItems)
  const summary = summarizeBatchSelection(eligibleItems, selectedSet, locale)

  const freshSet = new Set(preselection.freshIds)
  let unselectedFreshCount = 0
  let selectedFreshCount = 0
  for (const id of freshSet) {
    if (selectedSet.has(id)) selectedFreshCount += 1
    else unselectedFreshCount += 1
  }

  const allSelected = eligibleItems.length > 0 && summary.selectedCount === eligibleItems.length

  const summaryParts = [m.batchSelectedCount(summary.selectedCount, eligibleItems.length)]
  if (unselectedFreshCount > 0) {
    summaryParts.push(m.batchSkippedFresh(unselectedFreshCount))
  } else if (selectedFreshCount > 0) {
    summaryParts.push(m.batchIncludesFresh(selectedFreshCount))
  }
  summaryParts.push(m.batchEstimatedFree(summary.formattedTotal))

  const progressPercent =
    progress && progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0
  const progressFreedText = progress
    ? formatFreedSpaceSummary(progress.freedBytes, progress.freedHasUnknown ? 1 : 0, locale)
    : '0 B'
  const failedResults = result ? result.results.filter((r) => r.status === 'failed') : []

  return (
    <Stack gap="xs">
      {isBatchBusy && progress ? (
        <Box border="accent" background="accent" padding="sm" radius="md" gap="xs">
          <Row justify="between" align="center" gap="xs">
            <Row gap="xs" align="center">
              <Spinner label={m.batchRunningSpinner} labelHidden />
              <Text size="xs" weight="semibold">
                {m.batchProgressLine(
                  Math.min(progress.completed + 1, progress.total),
                  progress.total,
                  progress.currentDisplayName ?? '',
                  progressFreedText
                )}
              </Text>
            </Row>
            <Badge tone="accent">{`${progressPercent}%`}</Badge>
          </Row>
          <Progress label={m.batchProgressAria} labelHidden value={progressPercent} />
          <Text size="xs" muted>
            {m.batchProgressStats(
              progress.completed,
              progress.total,
              progress.succeeded,
              progress.failed
            )}
          </Text>
        </Box>
      ) : null}

      {!isBatchBusy && result ? (
        <Callout
          tone={result.failed === 0 ? 'success' : result.succeeded > 0 ? 'warning' : 'danger'}
          title={result.detail}
        >
          <Stack gap="xs">
            {failedResults.length > 0 ? (
              <Stack gap="xs">
                <Text size="xs" muted>
                  {m.batchFailedItemsHint}
                </Text>
                {failedResults.map((item) => (
                  <Text key={item.worktreeId} size="xs" tone="danger">
                    {`✕ ${item.displayName}: ${item.error || item.detail}`}
                  </Text>
                ))}
              </Stack>
            ) : null}
            <Row justify="end">
              <Button
                size="xs"
                variant="ghost"
                onPress={() => {
                  set(batchResult, null)
                  set(batchItemStatuses, {})
                  set(batchItemErrors, {})
                }}
              >
                {m.closeSummaryBtn}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {!isBatchBusy && eligibleItems.length > 0 ? (
        <Box
          border={summary.selectedCount > 0 ? 'accent' : true}
          background="card"
          padding="sm"
          radius="md"
          gap="xs"
        >
          <Text size="xs" weight="medium">
            {summaryParts.join(' · ')}
          </Text>
          <Row justify="between" align="center" wrap gap="xs">
            <Row gap="xs" wrap align="center">
              <Button
                size="xs"
                variant="ghost"
                disabled={allSelected || isAnyBusy}
                onPress={() => selectAllBatchItems(eligibleItems)}
              >
                {m.selectAllBtn(eligibleItems.length)}
              </Button>
              {preselection.freshIds.length > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={isAnyBusy}
                  onPress={() => selectIdleBatchItems(eligibleItems)}
                >
                  {m.selectIdleOnlyBtn}
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                disabled={summary.selectedCount === 0 || isAnyBusy}
                onPress={() => clearBatchSelection()}
              >
                {m.clearSelectionBtn}
              </Button>
            </Row>

            <Button
              size="xs"
              variant="solid"
              tone="danger"
              icon="delete"
              disabled={summary.selectedCount === 0 || isAnyBusy}
              onPress={() => set(batchConfirmOpen, !confirmOpen)}
            >
              {m.batchReclaimBtn(summary.selectedCount)}
            </Button>
          </Row>
        </Box>
      ) : null}

      {!isBatchBusy && confirmOpen && selectedItems.length > 0 ? (
        <Box border="danger" background="danger" padding="sm" radius="md" gap="xs">
          <Text size="xs" weight="semibold" tone="danger">
            {m.confirmBatchTitle(selectedItems.length)}
          </Text>
          <Text size="xs" muted>
            {m.confirmBatchDesc(summary.formattedTotal)}
          </Text>
          <Box
            maxHeight={160}
            scroll="y"
            padding="xs"
            radius="sm"
            background="card"
            border={true}
            gap="xs"
          >
            {selectedItems.map((wt) => (
              <Row key={wt.id} justify="between" align="center" gap="xs">
                <Box grow minWidth={0}>
                  <Text size="xs" weight="medium" truncate>
                    {`${wt.repoName} / ${wt.displayName}`}
                  </Text>
                </Box>
                <Box shrink={false}>
                  <Text size="xs" muted>
                    {m.sizeAndIdleDays(
                      formatBytes(wt.sizeBytes, { scanning: scanningSizes, locale }),
                      wt.idleDays
                    )}
                  </Text>
                </Box>
              </Row>
            ))}
          </Box>
          <Switch
            label={m.batchDeleteBranchLabel}
            checked={deleteBranch}
            disabled={isAnyBusy}
            onChange={(checked) => set(batchDeleteBranch, checked)}
          />
          <Row justify="between" align="center" wrap gap="xs">
            <Text size="xs" muted>
              {m.batchCancelHint}
            </Text>
            <Row gap="xs">
              <Button
                size="xs"
                variant="ghost"
                disabled={isAnyBusy}
                onPress={() => set(batchConfirmOpen, false)}
              >
                {m.cancelBtn}
              </Button>
              <Button
                size="xs"
                variant="solid"
                tone="danger"
                icon="delete"
                disabled={isAnyBusy}
                onPress={() => void executeBatchDelete(selectedItems)}
              >
                {m.confirmBatchBtn(selectedItems.length)}
              </Button>
            </Row>
          </Row>
        </Box>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const locale = currentLocale()
  const m = getMessages(locale)
  const data = read(snapshot)
  const isLoading = read(loading)
  const err = read(errorMsg)
  const currentTab = read(activeTab)
  const currentBucket = read(bucketFilter)
  const currentSort = read(sortBy)
  const showMainRoots = read(includeMainRoots)
  const currentEnv = read(selectedEnvironment)
  const envOptions = read(knownEnvironments)
  const rawQuery = read(searchQuery)
  const query = rawQuery.trim().toLowerCase()
  const activeTagFilter = read(selectedTagFilter)
  const currentNotice = read(notice)
  const isBatchBusy = read(batchRunning)
  const currentBatchResult = read(batchResult)

  const hasActiveFilter = currentBucket !== 'all' || query.length > 0 || activeTagFilter !== null

  const filteredWorktrees = data
    ? sortWorktrees(
        data.worktrees.filter((wt) => {
          if (!showMainRoots && wt.isMainWorktree) return false
          if (currentBucket === 'conflict' && !wt.occupancy.conflict) return false
          if (
            currentBucket !== 'all' &&
            currentBucket !== 'conflict' &&
            wt.bucket !== currentBucket
          ) {
            return false
          }
          if (activeTagFilter && !(wt.tags ?? []).includes(activeTagFilter)) {
            return false
          }
          if (!query) return true
          return (
            wt.repoName.toLowerCase().includes(query) ||
            wt.displayName.toLowerCase().includes(query) ||
            wt.branch.toLowerCase().includes(query) ||
            wt.path.toLowerCase().includes(query) ||
            (wt.tags ?? []).some((t) => t.toLowerCase().includes(query))
          )
        }),
        currentSort
      )
    : []

  const topDiskThresholdGB = data
    ? resolveMinFreeDiskGB({
        lowDiskWarningGB: data.storage.lowDiskWarningGB ?? DEFAULT_LOW_DISK_WARNING_GB
      })
    : DEFAULT_LOW_DISK_WARNING_GB
  const topDiskGuard =
    data && !data.isRemote
      ? (data.storage.diskGuard ?? evaluateLowDiskGuard(data.storage.freeDiskBytes, topDiskThresholdGB))
      : null
  const showTopLowDiskBanner = Boolean(
    data &&
      !data.isRemote &&
      currentTab !== 'storage' &&
      topDiskGuard &&
      (data.storage.lowDiskWarningActive ?? topDiskGuard.isLow) &&
      typeof data.storage.freeDiskBytes === 'number'
  )

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Workspace Hygiene</Heading>
          {data ? <Badge tone="neutral">{m.worktreesCountBadge(data.counts.total)}</Badge> : null}
        </Row>
        <Row gap="xs" align="center">
          {data ? (
            <Text size="xs" muted>
              {isLoading
                ? m.syncingLabel
                : `${formatClockTime(data.scannedAt)} · ${data.scanDurationMs}ms`}
            </Text>
          ) : null}
          <IconButton
            icon="refresh"
            label={m.refreshAria}
            tooltip={m.refreshTooltip}
            size="xs"
            variant="ghost"
            disabled={isLoading || isBatchBusy}
            onPress={() => runScan(true)}
          />
        </Row>
      </Row>

      {envOptions.length > 1 ? (
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" muted>
            {m.environmentLabel}
          </Text>
          <Box grow minWidth={140}>
            <Select
              label={m.environmentLabel}
              labelHidden
              value={currentEnv}
              disabled={isBatchBusy}
              onChange={(nextEnv) => void switchEnvironment(nextEnv)}
              options={envOptions.map((e) => ({
                value: e.id,
                label: e.id === 'local' ? m.localEnvLabel : e.label
              }))}
            />
          </Box>
        </Row>
      ) : null}

      {err ? (
        <Callout
          tone="danger"
          title={currentEnv !== 'local' ? m.remoteScanFailedTitle(currentEnv) : m.localScanFailedTitle}
        >
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Row gap="xs">
              <Button size="xs" variant="outline" onPress={() => runScan(true)}>
                {m.retryBtn}
              </Button>
              {currentEnv !== 'local' ? (
                <Button size="xs" variant="ghost" onPress={() => switchEnvironment('local')}>
                  {m.switchToLocalBtn}
                </Button>
              ) : null}
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {currentNotice ? (
        <Callout tone={currentNotice.tone} title={currentNotice.title}>
          <Row justify="between" align="center" gap="xs">
            <Text size="xs">{currentNotice.detail}</Text>
            <Button size="xs" variant="ghost" onPress={() => set(notice, null)}>
              {m.dismissBtn}
            </Button>
          </Row>
        </Callout>
      ) : null}

      {isLoading && !data ? (
        <Spinner label={m.scanningSpinner} />
      ) : data ? (
        <Stack gap="sm">
          {data.counts.conflicts > 0 ? (
            <Callout tone="danger" title={m.conflictBannerTitle(data.counts.conflicts)}>
              <Row justify="between" align="center" gap="xs">
                <Text size="xs">{m.conflictBannerDesc}</Text>
                <Button
                  size="xs"
                  variant="ghost"
                  tone="danger"
                  onPress={() => set(activeTab, 'radar')}
                >
                  {m.viewRadarBtn}
                </Button>
              </Row>
            </Callout>
          ) : null}

          {showTopLowDiskBanner && topDiskGuard && typeof data.storage.freeDiskBytes === 'number' ? (
            <Box
              key="top-low-disk-banner"
              border={topDiskGuard.isCritical ? 'danger' : 'warning'}
              padding="xs"
              radius="sm"
              background="muted"
            >
              <Row justify="between" align="center" gap="xs">
                <Box grow minWidth={0}>
                  <Text
                    size="xs"
                    weight="medium"
                    tone={topDiskGuard.isCritical ? 'danger' : 'warning'}
                    truncate
                  >
                    {m.topLowDiskBannerTitle(
                      formatBytes(data.storage.freeDiskBytes, { locale }),
                      topDiskGuard.thresholdGB,
                      topDiskGuard.isCritical
                    )}
                  </Text>
                </Box>
                <Box shrink={false}>
                  <Button
                    size="xs"
                    variant="outline"
                    tone={topDiskGuard.isCritical ? 'danger' : 'warning'}
                    onPress={() => set(activeTab, 'storage')}
                  >
                    {m.topLowDiskBannerBtn}
                  </Button>
                </Box>
              </Row>
            </Box>
          ) : null}

          {!err && !data.isRemote && data.reminder?.visible ? (
            <DailyReminderBanner
              reminder={data.reminder}
              busy={read(dismissingReminder)}
              locale={locale}
            />
          ) : null}

          <Tabs
            label={m.modulesTabsAria}
            value={currentTab}
            onChange={(val) => {
              if (isBatchBusy) return
              set(activeTab, val as TabKey)
            }}
          >
            <Tab value="worktrees" label={m.tabWorktreesLabel(data.counts.total)} icon="layers">
              <Stack gap="xs">
                {data.isRemote ? (
                  <Box padding="xs" radius="sm" background="muted" gap="xs">
                    <Text size="xs" muted>
                      {m.remoteDegradationNotice(data.environment)}
                    </Text>
                    {data.remoteCleanup ? (
                      <Text size="xs" muted>
                        {data.remoteCleanup.previewSupported
                          ? m.remotePreviewActiveNotice(data.remoteCleanup.reclaimableCandidateCount)
                          : data.remoteCleanup.previewWarning
                            ? m.remotePreviewFallbackNotice(data.remoteCleanup.previewWarning)
                            : ''}
                      </Text>
                    ) : null}
                  </Box>
                ) : null}

                <Toolbar label={m.bucketFilterToolbarAria} gap="xs">
                  <BucketChip
                    label={m.filterAll}
                    count={data.counts.total}
                    selected={currentBucket === 'all'}
                    disabled={isBatchBusy}
                    onPress={() => selectBucket('all')}
                  />
                  {data.isRemote ? (
                    <>
                      <BucketChip
                        label={m.filterRemote}
                        count={data.counts.remote}
                        selected={currentBucket === 'remote'}
                        disabled={isBatchBusy}
                        onPress={() => selectBucket('remote')}
                      />
                      <BucketChip
                        label={m.filterActive}
                        count={data.counts.active}
                        selected={currentBucket === 'active'}
                        disabled={isBatchBusy}
                        onPress={() => selectBucket('active')}
                      />
                    </>
                  ) : (
                    <>
                      <BucketChip
                        label={m.filterReclaimable}
                        count={data.counts.reclaimable}
                        selected={currentBucket === 'reclaimable'}
                        tone="success"
                        disabled={isBatchBusy}
                        onPress={() => selectBucket('reclaimable')}
                      />
                      <BucketChip
                        label="Dirty"
                        count={data.counts.dirtyZombie}
                        selected={currentBucket === 'dirty_zombie'}
                        tone="warning"
                        disabled={isBatchBusy}
                        onPress={() => selectBucket('dirty_zombie')}
                      />
                      <BucketChip
                        label={m.filterAhead}
                        count={data.counts.aheadBranch}
                        selected={currentBucket === 'ahead_branch'}
                        disabled={isBatchBusy}
                        onPress={() => selectBucket('ahead_branch')}
                      />
                      <BucketChip
                        label={m.filterActive}
                        count={data.counts.active}
                        selected={currentBucket === 'active'}
                        disabled={isBatchBusy}
                        onPress={() => selectBucket('active')}
                      />
                    </>
                  )}
                  {data.counts.conflicts > 0 ? (
                    <BucketChip
                      label={m.filterConflict}
                      count={data.counts.conflicts}
                      selected={currentBucket === 'conflict'}
                      tone="danger"
                      disabled={isBatchBusy}
                      onPress={() => selectBucket('conflict')}
                    />
                  ) : null}
                </Toolbar>

                <Row gap="xs" align="center" wrap>
                  <Box grow minWidth={140}>
                    <Input
                      label={m.searchWorktreesAria}
                      labelHidden
                      type="search"
                      placeholder={m.searchPlaceholder}
                      value={rawQuery}
                      disabled={isBatchBusy}
                      onChange={(v) => set(searchQuery, v)}
                    />
                  </Box>
                  <Box shrink={false}>
                    <Select
                      label={m.sortByAria}
                      labelHidden
                      value={currentSort}
                      disabled={isBatchBusy}
                      onChange={(v) => set(sortBy, v as WorktreeSortBy)}
                      options={[
                        { value: 'size', label: m.sortBySize },
                        { value: 'idleDays', label: m.sortByIdleDays }
                      ]}
                    />
                  </Box>
                </Row>

                <Row justify="between" align="center" gap="xs">
                  <Switch
                    label={m.includeMainRootsLabel(data.counts.mainRoots)}
                    checked={showMainRoots}
                    disabled={isBatchBusy}
                    onChange={(checked) => {
                      set(includeMainRoots, checked)
                      if (checked) {
                        void runScan(false, true)
                      }
                    }}
                  />
                  {hasActiveFilter ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={isBatchBusy}
                      onPress={() => {
                        selectBucket('all')
                        set(selectedTagFilter, null)
                        set(searchQuery, '')
                      }}
                    >
                      {m.resetFiltersBtn}
                    </Button>
                  ) : null}
                </Row>

                {!data.isRemote && (data.allTags?.length ?? 0) > 0 ? (
                  <Row gap="xs" wrap align="center">
                    <Button
                      size="xs"
                      variant={activeTagFilter === null ? 'solid' : 'ghost'}
                      tone={activeTagFilter === null ? 'accent' : 'neutral'}
                      disabled={isBatchBusy}
                      onPress={() => set(selectedTagFilter, null)}
                    >
                      {m.allTagsChip}
                    </Button>
                    {(data.allTags ?? []).map((entry) => (
                      <Button
                        key={`filter-tag-${entry.tag}`}
                        size="xs"
                        variant={activeTagFilter === entry.tag ? 'solid' : 'ghost'}
                        tone={activeTagFilter === entry.tag ? 'accent' : 'neutral'}
                        disabled={isBatchBusy}
                        onPress={() =>
                          set(selectedTagFilter, activeTagFilter === entry.tag ? null : entry.tag)
                        }
                      >
                        {`#${entry.tag} (${entry.count})`}
                      </Button>
                    ))}
                  </Row>
                ) : null}

                {!data.isRemote && (data.prunableEntries?.length ?? 0) > 0 ? (
                  <GhostWorktreesBar
                    entries={data.prunableEntries ?? []}
                    disabled={isBatchBusy}
                    locale={locale}
                  />
                ) : null}

                {!data.isRemote &&
                currentBucket === 'reclaimable' &&
                (filteredWorktrees.some(isBatchReclaimEligible) ||
                  isBatchBusy ||
                  currentBatchResult !== null) ? (
                  <BatchReclaimBar
                    eligibleItems={filteredWorktrees.filter(isBatchReclaimEligible)}
                    scanningSizes={data.storage.scanning}
                    locale={locale}
                  />
                ) : null}

                {filteredWorktrees.length === 0 ? (
                  data.counts.total === 0 && !showMainRoots ? (
                    <EmptyState
                      icon="layers"
                      title={m.emptyNoWorktreesTitle}
                      description={m.emptyNoWorktreesDesc}
                    />
                  ) : (
                    <EmptyState
                      icon="search"
                      title={m.emptyNoMatchTitle}
                      description={m.emptyNoMatchDesc}
                    >
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={isBatchBusy}
                        onPress={() => {
                          selectBucket('all')
                          set(selectedTagFilter, null)
                          set(searchQuery, '')
                        }}
                      >
                        {m.resetFiltersBtn}
                      </Button>
                    </EmptyState>
                  )
                ) : (
                  <Stack gap="xs">
                    {filteredWorktrees.map((wt) => (
                      <WorktreeCard
                        key={wt.id}
                        wt={wt}
                        scanningSizes={data.storage.scanning}
                        freeDiskBytes={data.storage.freeDiskBytes}
                        lowDiskThresholdGB={topDiskThresholdGB}
                        locale={locale}
                        batchSelectable={
                          !data.isRemote &&
                          currentBucket === 'reclaimable' &&
                          isBatchReclaimEligible(wt)
                        }
                      />
                    ))}
                  </Stack>
                )}
              </Stack>
            </Tab>

            <Tab
              value="archive"
              label={m.tabArchiveLabel(data.archivedWorktrees?.length ?? 0)}
              icon="package"
            >
              <ArchiveTab data={data} locale={locale} />
            </Tab>

            <Tab
              value="radar"
              label={
                data.counts.conflicts > 0
                  ? m.tabRadarConflictLabel(data.counts.conflicts)
                  : m.tabRadarLabel
              }
              icon="activity"
            >
              <RadarTab worktrees={data.worktrees} locale={locale} />
            </Tab>

            <Tab value="storage" label={m.tabStorageLabel} icon="database">
              <StorageTab data={data} locale={locale} />
            </Tab>
          </Tabs>
        </Stack>
      ) : null}
    </Stack>
  )
}
