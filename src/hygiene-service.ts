import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import {
  type ArchivedWorktreeEntry,
  type ArchiveWorktreeResult,
  type RestoreWorktreeResult,
  archiveWorktree,
  computeWorktreeContentFingerprint,
  exportLosslessDirtyPatch,
  loadArchivedWorktrees,
  removeArchiveEntry,
  restoreArchivedWorktree
} from './archive-store.ts'
import {
  type CommandRunner,
  NodeCommandRunner,
  resolveDefaultBackupRoot,
  resolveDefaultWorkspacesRoot,
  resolveOrcaAppDataRoot
} from './cli.ts'
import {
  type DiskFsAdapter,
  type DiskSizeCacheMap,
  defaultDiskFs,
  getOrComputeDirSize,
  normalizeCacheKey,
  sanitizeDiskCache
} from './disk-cache.ts'
import { evaluateLowDiskGuard } from './disk-guard.ts'
import { getMessages, type SupportedLocale } from './i18n.ts'
import {
  type ReintegrateExecuteResult,
  type ReintegrateMode,
  type ReintegratePreview,
  type ReintegrateWorktreeRef,
  executeReintegrate,
  previewReintegrate,
  resolveParentWorktree
} from './reintegrate.ts'
import { evaluateRemoteCleanup, reclaimRemoteWorktree } from './remote-hygiene.ts'
import { detectLocalSquashMerged } from './squash-detect.ts'
import {
  type WorktreeTagsState,
  addWorktreeTag,
  getWorktreeTags,
  isWorktreePinned,
  listAllTags,
  loadTagsState,
  loadTagsStateStrict,
  removeWorktreeTag,
  saveTagsState,
  setWorktreePinned
} from './tags-store.ts'
import { detectWslTarget } from './wsl-git.ts'
import {
  type RawHostEntry,
  type RawPsWorktree,
  DEFAULT_LOW_DISK_WARNING_GB,
  assertAppDataCleanAllowed,
  assertLocalWorktreeHost,
  assertWorktreeDeleteAllowed,
  buildEnvironmentArgs,
  classifyAppDataDir,
  classifyOrcaDatabase,
  classifyWorktreeBucket,
  computeCounts,
  computeIdleDays,
  deriveRepoName,
  evaluateBatchDeleteGuard,
  evaluateDeleteGuard,
  evaluateOccupancy,
  findStrictPsMatch,
  formatFreedSpaceSummary,
  isOrcaDatabaseFileName,
  isTransientFileLockError,
  normalizeEnvironment,
  normalizeFsPath,
  parseGitPorcelain,
  parseGitWorktreeListPorcelain,
  parseHostListEnvironments,
  stripRefsHeads
} from './domain.ts'
import type {
  AppDataDirEntry,
  BatchDeleteItemResult,
  BatchDeleteItemStatus,
  BatchDeleteProgressEvent,
  BatchDeleteWorktreesInput,
  BatchDeleteWorktreesResult,
  CleanCacheResult,
  DeleteWorktreeInput,
  DeleteWorktreeResult,
  DirtyDetail,
  EnvironmentOption,
  HygieneSnapshot,
  OperationLogEntry,
  OrcaDatabaseEntry,
  PrunableWorktreeEntry,
  PruneGhostRepoResult,
  PruneGhostWorktreesResult,
  RepoStorageEntry,
  SizesUpdatedPayload,
  StorageOverview,
  WorktreeItem
} from './protocol.ts'

export const STORAGE_KEY_DISK_CACHE = 'hygiene.diskSizeCache.v1'
export const STORAGE_KEY_OP_LOGS = 'hygiene.operationLogs.v1'
const MAX_OPERATION_LOGS = 50
const MAX_DIFF_PREVIEW_LINES = 120
const MAX_DIFF_PREVIEW_CHARS = 8_000

export interface KeyValueStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type RawListWorktree = {
  id: string
  repoId?: string
  projectId?: string
  hostId?: string | null
  identity?: { executionHostId?: string | null } | null
  path: string
  branch?: string | null
  baseRef?: string | null
  isBare?: boolean
  isMainWorktree?: boolean
  displayName?: string
  isArchived?: boolean
  lastActivityAt?: number
  workspaceStatus?: string
  parentWorktreeId?: string | null
  wslDistro?: string | null
}

export type HygieneServiceOptions = {
  runner?: CommandRunner
  storage: KeyValueStore
  fsAdapter?: DiskFsAdapter
  appDataRoot?: string
  workspacesRoot?: string
  backupRoot?: string
  retryDelayMs?: number
  now?: () => number
  getLocale?: () => SupportedLocale
  onSizesUpdated?: (payload: SizesUpdatedPayload) => void
  log?: (msg: string) => void
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx
      nextIdx += 1
      results[idx] = await fn(items[idx], idx)
    }
  })
  await Promise.all(workers)
  return results
}

function inferWorkspacesRootFromList(worktrees: readonly RawListWorktree[], fallback: string): string {
  for (const wt of worktrees) {
    if (wt.isMainWorktree) continue
    const norm = wt.path.replace(/\\/g, '/')
    const match = norm.match(/^(.*\/orca\/workspaces)\//i)
    if (match?.[1]) {
      return process.platform === 'win32' ? match[1].replace(/\//g, '\\') : match[1]
    }
  }
  return fallback
}

function sanitizeFileSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'worktree'
}

export class HygieneService {
  private readonly runner: CommandRunner
  private readonly storage: KeyValueStore
  private readonly fsAdapter: DiskFsAdapter
  private readonly appDataRoot: string
  private readonly defaultWorkspacesRoot: string
  private readonly backupRoot: string
  private readonly retryDelayMs: number
  private readonly now: () => number
  private readonly getLocale: () => SupportedLocale
  private readonly onSizesUpdated?: (payload: SizesUpdatedPayload) => void
  private readonly logFn?: (msg: string) => void

  private diskCache: DiskSizeCacheMap = {}
  private cacheLoaded = false
  private bgScanToken = 0
  private lastWorktrees: WorktreeItem[] = []
  private lastPrunableEntries: PrunableWorktreeEntry[] = []
  private lastPrunableRepoDistros = new Map<string, string | null>()

  constructor(options: HygieneServiceOptions) {
    this.getLocale = options.getLocale ?? (() => 'en')
    this.runner = options.runner ?? new NodeCommandRunner(undefined, this.getLocale)
    this.storage = options.storage
    this.fsAdapter = options.fsAdapter ?? defaultDiskFs
    this.appDataRoot = options.appDataRoot ?? resolveOrcaAppDataRoot()
    this.defaultWorkspacesRoot = options.workspacesRoot ?? resolveDefaultWorkspacesRoot()
    this.backupRoot = options.backupRoot ?? resolveDefaultBackupRoot()
    this.retryDelayMs =
      typeof options.retryDelayMs === 'number' && options.retryDelayMs >= 0
        ? options.retryDelayMs
        : 900
    this.now = options.now ?? (() => Date.now())
    this.onSizesUpdated = options.onSizesUpdated
    this.logFn = options.log
  }

  private async ensureCacheLoaded(): Promise<void> {
    if (this.cacheLoaded) return
    try {
      const stored = await this.storage.get(STORAGE_KEY_DISK_CACHE)
      this.diskCache = sanitizeDiskCache(stored)
    } catch {
      this.diskCache = {}
    }
    this.cacheLoaded = true
  }

  private async persistCache(): Promise<void> {
    try {
      await this.storage.set(STORAGE_KEY_DISK_CACHE, this.diskCache)
    } catch {
      // Best-effort cache persistence.
    }
  }

  async getLogs(): Promise<OperationLogEntry[]> {
    try {
      const raw = await this.storage.get(STORAGE_KEY_OP_LOGS)
      if (Array.isArray(raw)) {
        return raw as OperationLogEntry[]
      }
    } catch {
      // Ignore storage read failure.
    }
    return []
  }

  private async appendLog(entry: Omit<OperationLogEntry, 'id' | 'at'>): Promise<OperationLogEntry> {
    const logs = await this.getLogs()
    const full: OperationLogEntry = {
      id: `op_${this.now()}_${Math.random().toString(36).slice(2, 7)}`,
      at: this.now(),
      ...entry
    }
    const next = [full, ...logs].slice(0, MAX_OPERATION_LOGS)
    try {
      await this.storage.set(STORAGE_KEY_OP_LOGS, next)
    } catch {
      // Best-effort log persistence.
    }
    return full
  }

  private async inspectGitWorktree(
    wtPath: string,
    branch: string,
    options?: {
      skipRevList?: boolean
      wslDistro?: string | null
      recordedBaseRef?: string | null
    }
  ): Promise<{
    dirtyCount: number | null
    stagedCount: number | null
    unstagedCount: number | null
    untrackedCount: number | null
    aheadCount: number | null
    baseRef: string
    isSquashMerged: boolean
    squashMergedBaseRef: string | null
  }> {
    const gitOpts = options?.wslDistro ? { wslDistro: options.wslDistro } : undefined
    const statusRes = await this.runner.runGit(
      wtPath,
      ['status', '--porcelain', '--branch'],
      6_000,
      gitOpts
    )
    if (statusRes.exitCode !== 0) {
      // Fail closed: never misclassify a failed git status probe as a clean worktree.
      return {
        dirtyCount: null,
        stagedCount: null,
        unstagedCount: null,
        untrackedCount: null,
        aheadCount: null,
        baseRef: options?.recordedBaseRef || 'main',
        isSquashMerged: false,
        squashMergedBaseRef: null
      }
    }
    const parsed = parseGitPorcelain(statusRes.stdout)

    let aheadCount = 0
    let baseRef = parsed.upstreamFromBranchHeader || options?.recordedBaseRef || 'main'

    if (parsed.aheadFromBranchHeader !== null) {
      aheadCount = parsed.aheadFromBranchHeader
    } else if (!options?.skipRevList) {
      const candidates = [
        ...(options?.recordedBaseRef ? [options.recordedBaseRef] : []),
        'origin/main',
        'origin/master',
        'main',
        'master'
      ]
      const seen = new Set<string>()
      for (const ref of candidates) {
        if (!ref || ref === branch || seen.has(ref)) continue
        seen.add(ref)
        const revRes = await this.runner.runGit(
          wtPath,
          ['rev-list', '--count', `${ref}..HEAD`],
          4_000,
          gitOpts
        )
        if (revRes.exitCode === 0) {
          const count = Number.parseInt(revRes.stdout.trim(), 10)
          if (Number.isFinite(count) && count >= 0) {
            aheadCount = count
            baseRef = ref
            break
          }
        }
      }
    }

    let isSquashMerged = false
    let squashMergedBaseRef: string | null = null
    if (!options?.skipRevList && parsed.dirtyCount === 0 && aheadCount > 0) {
      try {
        const squashRes = await detectLocalSquashMerged(
          {
            worktreePath: wtPath,
            branch,
            baseRef: options?.recordedBaseRef || baseRef,
            aheadCount,
            dirtyCount: parsed.dirtyCount
          },
          (cwd, args, timeoutMs) => this.runner.runGit(cwd, args, timeoutMs, gitOpts)
        )
        if (squashRes.isSquashMerged) {
          isSquashMerged = true
          squashMergedBaseRef = squashRes.checkedBaseRef
        }
      } catch {
        // Pure-local heuristic failure never blocks scan; falls back safely to ahead_branch.
      }
    }

    return {
      dirtyCount: parsed.dirtyCount,
      stagedCount: parsed.stagedCount,
      unstagedCount: parsed.unstagedCount,
      untrackedCount: parsed.untrackedCount,
      aheadCount,
      baseRef,
      isSquashMerged,
      squashMergedBaseRef
    }
  }

  private async listTopDirNames(rootDir: string): Promise<string[]> {
    try {
      const entries = await this.fsAdapter.readdirWithTypes(rootDir)
      return entries
        .filter((e) => e.isDirectory() && !e.isSymbolicLink())
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b))
    } catch {
      return []
    }
  }

  async listEnvironments(): Promise<EnvironmentOption[]> {
    try {
      const res = await this.runner.runOrcaJson<{ hosts?: RawHostEntry[] }>(
        ['host', 'list', '--json'],
        6_000
      )
      return parseHostListEnvironments(res.hosts, process.platform, this.getLocale())
    } catch {
      return parseHostListEnvironments(undefined, process.platform, this.getLocale())
    }
  }

  /**
   * Fast scan: returns worktrees, occupancy radar, and cached storage sizes immediately,
   * then kicks off async progressive disk sizing (local environment only).
   */
  async scanFast(options?: {
    forceRefresh?: boolean
    includeMainRoots?: boolean
    environment?: string
    skipBackgroundScan?: boolean
  }): Promise<HygieneSnapshot> {
    const startedAt = this.now()
    const environment = normalizeEnvironment(options?.environment)
    const isRemote = environment !== 'local'
    const envArgs = buildEnvironmentArgs(environment)
    const warnings: string[] = []

    if (!isRemote) {
      await this.ensureCacheLoaded()
    }

    const locale = this.getLocale()
    const m = getMessages(locale)
    let psQueryFailed = false
    const [environments, listRes, psRes] = await Promise.all([
      this.listEnvironments(),
      this.runner
        .runOrcaJson<{ worktrees?: RawListWorktree[] }>(
          ['worktree', 'list', '--json', ...envArgs],
          isRemote ? 15_000 : 12_000
        )
        .catch((err) => {
          if (isRemote) {
            throw new Error(
              m.remoteConnectFailed(environment, err instanceof Error ? err.message : String(err))
            )
          }
          warnings.push(m.listWorktreesFailed(String(err)))
          return { worktrees: [] as RawListWorktree[] }
        }),
      this.runner
        .runOrcaJson<{ worktrees?: RawPsWorktree[] }>(
          ['worktree', 'ps', '--limit', '500', '--json', ...envArgs],
          isRemote ? 15_000 : 12_000
        )
        .catch((err) => {
          psQueryFailed = true
          warnings.push(m.listOccupancyFailed(String(err)))
          return { worktrees: [] as RawPsWorktree[] }
        })
    ])

    const rawWorktrees = Array.isArray(listRes.worktrees) ? listRes.worktrees : []
    if (!isRemote) {
      for (const wt of rawWorktrees) {
        assertLocalWorktreeHost(wt)
      }
    }
    const rawPs = Array.isArray(psRes.worktrees) ? psRes.worktrees : []

    const psById = new Map<string, RawPsWorktree>()
    const psByPath = new Map<string, RawPsWorktree>()
    for (const entry of rawPs) {
      if (entry.worktreeId) psById.set(entry.worktreeId, entry)
      if (entry.path) psByPath.set(normalizeFsPath(entry.path), entry)
    }

    const [tagsState, archivedWorktrees] = isRemote
      ? [{} as WorktreeTagsState, [] as ArchivedWorktreeEntry[]]
      : await Promise.all([
          loadTagsState(this.storage).catch(() => ({}) as WorktreeTagsState),
          loadArchivedWorktrees(this.storage).catch(() => [] as ArchivedWorktreeEntry[])
        ])

    const nowMs = this.now()
    const includeMainRoots = Boolean(options?.includeMainRoots)
    const worktrees = await mapWithConcurrency(rawWorktrees, 8, async (raw): Promise<WorktreeItem> => {
      const branch = stripRefsHeads(raw.branch)
      const isMainWorktree = Boolean(raw.isMainWorktree)
      const ps = psById.get(raw.id) ?? psByPath.get(normalizeFsPath(raw.path))

      if (isRemote) {
        const occupancy = evaluateOccupancy(ps, null, locale)
        const lastActivityAt = Math.max(
          raw.lastActivityAt ?? 0,
          ps?.lastActivityAt ?? 0,
          ps?.lastOutputAt ?? 0
        )
        const idleDays = computeIdleDays(lastActivityAt, nowMs)
        const bucket = classifyWorktreeBucket({
          isWorking: occupancy.isWorking,
          dirtyCount: null,
          aheadCount: null,
          idleDays,
          isRemote: true
        })
        const guard = psQueryFailed
          ? { canDelete: false, reason: m.guardOccupancyUnknown }
          : evaluateDeleteGuard({ isMainWorktree, isWorking: occupancy.isWorking }, locale)
        return {
          id: raw.id,
          repoId: raw.repoId ?? null,
          parentWorktreeId: raw.parentWorktreeId ?? null,
          environment,
          isRemote: true,
          repoName: deriveRepoName(raw.projectId, raw.path),
          displayName: raw.displayName || path.basename(raw.path) || branch,
          path: raw.path,
          branch,
          isMainWorktree,
          isArchived: Boolean(raw.isArchived),
          bucket,
          dirtyCount: null,
          stagedCount: null,
          unstagedCount: null,
          untrackedCount: null,
          aheadCount: null,
          baseRef: raw.baseRef ?? null,
          idleDays,
          lastActivityAt,
          sizeBytes: null,
          sizeCached: false,
          occupancy,
          canDelete: guard.canDelete,
          deleteBlockedReason: guard.reason
        }
      }

      const wslTarget = detectWslTarget(raw.path, raw.wslDistro)
      const resolvedWslDistro = wslTarget.isWsl ? wslTarget.distro : (raw.wslDistro ?? null)
      const preliminaryOccupancy = evaluateOccupancy(ps, 0, locale)
      const shouldInspectGit =
        !isMainWorktree ||
        includeMainRoots ||
        preliminaryOccupancy.isWorking ||
        preliminaryOccupancy.totalSessionCount > 0 ||
        preliminaryOccupancy.liveTerminalCount > 0

      const gitInfo = shouldInspectGit
        ? await this.inspectGitWorktree(raw.path, branch, {
            skipRevList: isMainWorktree,
            wslDistro: resolvedWslDistro,
            recordedBaseRef: raw.baseRef ?? null
          })
        : {
            dirtyCount: 0,
            stagedCount: 0,
            unstagedCount: 0,
            untrackedCount: 0,
            aheadCount: 0,
            baseRef: branch,
            isSquashMerged: false,
            squashMergedBaseRef: null
          }
      const occupancy = evaluateOccupancy(ps, gitInfo.dirtyCount, locale)
      const lastActivityAt = Math.max(
        raw.lastActivityAt ?? 0,
        ps?.lastActivityAt ?? 0,
        ps?.lastOutputAt ?? 0
      )
      const idleDays = computeIdleDays(lastActivityAt, nowMs)
      const gitStatusUnknown = gitInfo.dirtyCount === null || gitInfo.aheadCount === null
      // Fail closed: unknown local Git status or failed occupancy probe NEVER enters 'reclaimable'.
      const bucket =
        gitStatusUnknown || psQueryFailed
          ? 'active'
          : classifyWorktreeBucket({
              isWorking: occupancy.isWorking,
              dirtyCount: gitInfo.dirtyCount,
              aheadCount: gitInfo.aheadCount,
              idleDays,
              isRemote: false,
              isSquashMerged: gitInfo.isSquashMerged
            })
      const baseGuard = evaluateDeleteGuard(
        { isMainWorktree, isWorking: occupancy.isWorking },
        locale
      )
      const guard = !baseGuard.canDelete
        ? baseGuard
        : psQueryFailed
          ? { canDelete: false, reason: m.guardOccupancyUnknown }
          : gitStatusUnknown
            ? { canDelete: false, reason: m.batchGitStatusUnknown }
            : baseGuard
      const cacheEntry = !options?.forceRefresh ? this.diskCache[normalizeCacheKey(raw.path)] : undefined
      const pinned = isWorktreePinned(tagsState, raw.id)
      const tags = getWorktreeTags(tagsState, raw.id)

      return {
        id: raw.id,
        repoId: raw.repoId ?? null,
        parentWorktreeId: raw.parentWorktreeId ?? null,
        wslDistro: resolvedWslDistro,
        environment: 'local',
        isRemote: false,
        repoName: deriveRepoName(raw.projectId, raw.path),
        displayName: raw.displayName || path.basename(raw.path) || branch,
        path: raw.path,
        branch,
        isMainWorktree,
        isArchived: Boolean(raw.isArchived),
        bucket,
        dirtyCount: gitInfo.dirtyCount,
        stagedCount: gitInfo.stagedCount,
        unstagedCount: gitInfo.unstagedCount,
        untrackedCount: gitInfo.untrackedCount,
        aheadCount: gitInfo.aheadCount,
        baseRef: gitInfo.baseRef,
        isSquashMerged: gitInfo.isSquashMerged,
        squashMergedBaseRef: gitInfo.squashMergedBaseRef,
        pinned,
        tags,
        idleDays,
        lastActivityAt,
        sizeBytes: cacheEntry ? cacheEntry.sizeBytes : null,
        sizeCached: Boolean(cacheEntry),
        occupancy,
        canDelete: guard.canDelete,
        deleteBlockedReason: guard.reason
      }
    })

    const scanId = ++this.bgScanToken
    const logs = await this.getLogs()

    if (isRemote) {
      const remoteCleanup = await evaluateRemoteCleanup({
        environment,
        worktrees: worktrees.map((wt) => ({
          id: wt.id,
          path: wt.path,
          isMainWorktree: wt.isMainWorktree,
          isWorking: wt.occupancy.isWorking,
          idleDays: wt.idleDays,
          branch: wt.branch
        })),
        runner: this.runner,
        timeoutMs: 8_000
      })

      const enrichedRemoteWorktrees = worktrees.map((wt) => {
        const evalEntry =
          remoteCleanup.evaluationsById[wt.id] ??
          remoteCleanup.evaluationsByPath[normalizeFsPath(wt.path)] ??
          null
        return {
          ...wt,
          remoteCleanup: evalEntry
        }
      })
      this.lastWorktrees = enrichedRemoteWorktrees

      const remoteStorage: StorageOverview = {
        workspacesRoot: '',
        workspacesTotalBytes: null,
        workspacesByRepo: [],
        appDataRoot: '',
        appDataTotalBytes: null,
        appDataTopDirs: [],
        orcaDatabases: [],
        freeDiskBytes: null,
        lowDiskWarningActive: false,
        scanning: false,
        scannedAt: null,
        cacheHits: 0,
        cacheMisses: 0
      }
      return {
        scanId,
        environment,
        isRemote: true,
        environments,
        scannedAt: this.now(),
        scanDurationMs: Math.max(0, this.now() - startedAt),
        worktrees: enrichedRemoteWorktrees,
        prunableEntries: [],
        counts: computeCounts(enrichedRemoteWorktrees),
        storage: remoteStorage,
        logs,
        warnings,
        remoteCleanup
      }
    }

    this.lastWorktrees = worktrees

    const workspacesRoot = inferWorkspacesRootFromList(rawWorktrees, this.defaultWorkspacesRoot)
    const [wsRepoDirs, appDataDirNames, prunableEntries, orcaDatabases, freeDiskBytes] =
      await Promise.all([
        this.listTopDirNames(workspacesRoot),
        this.listTopDirNames(this.appDataRoot),
        this.scanPrunableWorktrees(rawWorktrees),
        this.inspectOrcaDatabases(nowMs),
        this.inspectFreeDiskBytes()
      ])
    this.lastPrunableEntries = prunableEntries

    const wtCountByRepo = new Map<string, number>()
    for (const wt of worktrees) {
      if (!wt.isMainWorktree) {
        wtCountByRepo.set(wt.repoName, (wtCountByRepo.get(wt.repoName) ?? 0) + 1)
      }
    }

    const workspacesByRepo: RepoStorageEntry[] = wsRepoDirs.map((repoName) => {
      const full = path.join(workspacesRoot, repoName)
      const cached = !options?.forceRefresh ? this.diskCache[normalizeCacheKey(full)] : undefined
      return {
        repoName,
        path: full,
        worktreeCount: wtCountByRepo.get(repoName) ?? 0,
        sizeBytes: cached ? cached.sizeBytes : null,
        cached: Boolean(cached)
      }
    })

    const appDataTopDirs: AppDataDirEntry[] = appDataDirNames.map((name) => {
      const full = path.join(this.appDataRoot, name)
      const cls = classifyAppDataDir(name, this.getLocale())
      const cached = !options?.forceRefresh ? this.diskCache[normalizeCacheKey(full)] : undefined
      return {
        name,
        path: full,
        sizeBytes: cached ? cached.sizeBytes : null,
        cached: Boolean(cached),
        cleanable: cls.cleanable,
        protected: cls.protected,
        note: cls.note
      }
    })

    const diskGuard = evaluateLowDiskGuard(freeDiskBytes, DEFAULT_LOW_DISK_WARNING_GB)

    const storage: StorageOverview = {
      workspacesRoot,
      workspacesTotalBytes: sumKnownBytes(workspacesByRepo.map((r) => r.sizeBytes)),
      workspacesByRepo: sortByBytesDesc(workspacesByRepo),
      appDataRoot: this.appDataRoot,
      appDataTotalBytes: sumKnownBytes(appDataTopDirs.map((d) => d.sizeBytes)),
      appDataTopDirs: sortByBytesDesc(appDataTopDirs).slice(0, 20),
      orcaDatabases,
      freeDiskBytes,
      diskGuard,
      scanning: !options?.skipBackgroundScan,
      scannedAt: null,
      cacheHits: 0,
      cacheMisses: 0
    }

    const snapshot: HygieneSnapshot = {
      scanId,
      environment: 'local',
      isRemote: false,
      environments,
      scannedAt: this.now(),
      scanDurationMs: Math.max(0, this.now() - startedAt),
      worktrees,
      prunableEntries,
      counts: computeCounts(worktrees),
      storage,
      logs,
      warnings,
      archivedWorktrees,
      allTags: listAllTags(tagsState)
    }

    if (!options?.skipBackgroundScan) {
      this.startBackgroundSizeScan({
        scanId,
        worktrees,
        workspacesRoot,
        wsRepoDirs,
        wtCountByRepo,
        appDataDirNames,
        orcaDatabases,
        freeDiskBytes,
        forceRefresh: Boolean(options?.forceRefresh)
      })
    }

    return snapshot
  }

  private async scanPrunableWorktrees(
    rawWorktrees: readonly RawListWorktree[]
  ): Promise<PrunableWorktreeEntry[]> {
    // Deduplicate one probe root per repository (prefer main worktree checkout).
    const repoTargets = new Map<
      string,
      { repoName: string; repoPath: string; isMain: boolean; wslDistro?: string | null }
    >()
    for (const wt of rawWorktrees) {
      const repoName = deriveRepoName(wt.projectId, wt.path)
      const key = repoName.toLowerCase()
      const existing = repoTargets.get(key)
      if (!existing || (wt.isMainWorktree && !existing.isMain)) {
        repoTargets.set(key, {
          repoName,
          repoPath: wt.path,
          isMain: Boolean(wt.isMainWorktree),
          wslDistro: wt.wslDistro ?? null
        })
      }
    }

    const targets = [...repoTargets.values()]
    this.lastPrunableRepoDistros.clear()
    for (const target of targets) {
      if (target.wslDistro) {
        this.lastPrunableRepoDistros.set(normalizeFsPath(target.repoPath), target.wslDistro)
      }
    }
    if (targets.length === 0) return []

    const perRepo = await mapWithConcurrency(targets, 4, async (target) => {
      try {
        const res = await this.runner.runGit(
          target.repoPath,
          ['worktree', 'list', '--porcelain'],
          5_000,
          target.wslDistro ? { wslDistro: target.wslDistro } : undefined
        )
        if (res.exitCode !== 0 || !res.stdout) return []
        return parseGitWorktreeListPorcelain(res.stdout, target.repoName, target.repoPath)
      } catch {
        return []
      }
    })

    const deduped = new Map<string, PrunableWorktreeEntry>()
    for (const list of perRepo) {
      for (const entry of list) {
        const key = normalizeFsPath(entry.missingPath)
        if (!deduped.has(key)) {
          deduped.set(key, entry)
        }
      }
    }
    return [...deduped.values()]
  }

  /**
   * Read-only inspection of top-level SQLite DB files in Orca AppData via fs.stat ONLY.
   * NEVER opens SQLite connections, NEVER modifies, vacuums, or deletes any DB file.
   */
  private async inspectOrcaDatabases(nowMs: number): Promise<OrcaDatabaseEntry[]> {
    try {
      const entries = await this.fsAdapter.readdirWithTypes(this.appDataRoot)
      const dbFiles = entries.filter((e) => e.isFile() && isOrcaDatabaseFileName(e.name))
      if (dbFiles.length === 0) return []

      const results = await Promise.all(
        dbFiles.map(async (entry) => {
          const fullPath = path.join(this.appDataRoot, entry.name)
          try {
            const st = await this.fsAdapter.stat(fullPath)
            const idleDays = computeIdleDays(st.mtimeMs, nowMs)
            const cls = classifyOrcaDatabase({
              name: entry.name,
              sizeBytes: st.size,
              idleDays
            })
            return {
              name: entry.name,
              path: fullPath,
              sizeBytes: st.size,
              mtimeMs: st.mtimeMs,
              idleDays,
              isLegacyJournal: cls.isLegacyJournal,
              advisory: cls.advisory
            } satisfies OrcaDatabaseEntry
          } catch {
            return null
          }
        })
      )

      return results
        .filter((item): item is OrcaDatabaseEntry => item !== null)
        .sort((a, b) => b.sizeBytes - a.sizeBytes)
    } catch {
      return []
    }
  }

  private async inspectFreeDiskBytes(): Promise<number | null> {
    if (typeof this.fsAdapter.statfs !== 'function') {
      return null
    }
    try {
      const fsInfo = await this.fsAdapter.statfs(this.appDataRoot)
      const free = fsInfo.bavail * fsInfo.bsize
      if (Number.isFinite(free) && free >= 0 && fsInfo.bsize > 0) {
        return free
      }
      return null
    } catch {
      return null
    }
  }

  private async removeWorktreeWithLockRetry(
    rmArgs: readonly string[],
    isRemote: boolean,
    options?: { beforeRetry?: () => Promise<void> }
  ): Promise<{ branchDeleted: boolean | null; retried: boolean }> {
    const parseBranchDeleted = (res: { branchDeleted?: boolean } | undefined): boolean | null =>
      typeof res?.branchDeleted === 'boolean' ? res.branchDeleted : null

    try {
      const rmRes = await this.runner.runOrcaJson<{ branchDeleted?: boolean }>(rmArgs, 20_000)
      return { branchDeleted: parseBranchDeleted(rmRes), retried: false }
    } catch (err) {
      if (isRemote || !isTransientFileLockError(err)) {
        throw err
      }
      if (this.retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs))
      }
      if (options?.beforeRetry) {
        await options.beforeRetry()
      }
      try {
        const retryRes = await this.runner.runOrcaJson<{ branchDeleted?: boolean }>(rmArgs, 20_000)
        return { branchDeleted: parseBranchDeleted(retryRes), retried: true }
      } catch (retryErr) {
        if (isTransientFileLockError(retryErr)) {
          const m = getMessages(this.getLocale())
          const rawMsg = retryErr instanceof Error ? retryErr.message : String(retryErr)
          const hinted = new Error(m.deleteFileLockHint(rawMsg)) as Error & { code?: string }
          const existingCode = (retryErr as { code?: unknown })?.code
          hinted.code = typeof existingCode === 'string' && existingCode ? existingCode : 'file_locked'
          throw hinted
        }
        throw retryErr
      }
    }
  }

  async pruneGhostWorktrees(input?: {
    repoPaths?: string[]
  }): Promise<PruneGhostWorktreesResult> {
    const locale = this.getLocale()
    const m = getMessages(locale)

    const targetMap = new Map<string, { repoName: string; repoPath: string }>()
    if (Array.isArray(input?.repoPaths) && input.repoPaths.length > 0) {
      for (const rawPath of input.repoPaths) {
        if (typeof rawPath !== 'string' || !rawPath.trim()) continue
        const key = normalizeFsPath(rawPath)
        const known = this.lastPrunableEntries.find((e) => normalizeFsPath(e.repoPath) === key)
        targetMap.set(key, {
          repoName: known?.repoName ?? deriveRepoName(null, rawPath),
          repoPath: rawPath
        })
      }
    } else {
      for (const entry of this.lastPrunableEntries) {
        const key = normalizeFsPath(entry.repoPath)
        if (!targetMap.has(key)) {
          targetMap.set(key, { repoName: entry.repoName, repoPath: entry.repoPath })
        }
      }
    }

    const targets = [...targetMap.values()]
    if (targets.length === 0) {
      return {
        ok: true,
        totalRepos: 0,
        succeededRepos: 0,
        failedRepos: 0,
        totalPruned: 0,
        results: [],
        detail: m.ghostPruneNoneToPrune
      }
    }

    const results: PruneGhostRepoResult[] = []
    let succeededRepos = 0
    let failedRepos = 0
    let totalPruned = 0

    for (const target of targets) {
      const targetKey = normalizeFsPath(target.repoPath)
      const wslDistro =
        this.lastPrunableRepoDistros.get(targetKey) ??
        this.lastWorktrees.find((w) => normalizeFsPath(w.path) === targetKey)?.wslDistro ??
        null
      const gitOpts = wslDistro ? { wslDistro } : undefined

      const preList = await this.runner.runGit(
        target.repoPath,
        ['worktree', 'list', '--porcelain'],
        5_000,
        gitOpts
      )
      const beforeEntries =
        preList.exitCode === 0
          ? parseGitWorktreeListPorcelain(preList.stdout, target.repoName, target.repoPath)
          : []
      const expectedPruned = beforeEntries.length

      const pruneRes = await this.runner.runGit(
        target.repoPath,
        ['worktree', 'prune'],
        10_000,
        gitOpts
      )
      if (pruneRes.exitCode === 0) {
        succeededRepos += 1
        totalPruned += expectedPruned
        const detail = m.ghostPruneRepoSuccess(target.repoName, expectedPruned)
        results.push({
          repoName: target.repoName,
          repoPath: target.repoPath,
          ok: true,
          prunedCount: expectedPruned,
          detail
        })
        await this.appendLog({
          action: 'prune_ghost_worktrees',
          target: target.repoPath,
          ok: true,
          detail
        })
      } else {
        failedRepos += 1
        const errText = pruneRes.stderr.trim() || pruneRes.stdout.trim() || `exit ${pruneRes.exitCode}`
        const detail = m.ghostPruneRepoFailed(target.repoName, errText)
        results.push({
          repoName: target.repoName,
          repoPath: target.repoPath,
          ok: false,
          prunedCount: 0,
          detail
        })
        await this.appendLog({
          action: 'prune_ghost_worktrees',
          target: target.repoPath,
          ok: false,
          detail
        })
      }
    }

    const detail =
      failedRepos === 0
        ? m.ghostPruneSummarySuccess(totalPruned, succeededRepos)
        : m.ghostPruneSummaryPartial(totalPruned, succeededRepos, failedRepos)

    return {
      ok: failedRepos === 0,
      totalRepos: targets.length,
      succeededRepos,
      failedRepos,
      totalPruned,
      results,
      detail
    }
  }

  private startBackgroundSizeScan(params: {
    scanId: number
    worktrees: WorktreeItem[]
    workspacesRoot: string
    wsRepoDirs: string[]
    wtCountByRepo: Map<string, number>
    appDataDirNames: string[]
    orcaDatabases: OrcaDatabaseEntry[]
    freeDiskBytes: number | null
    forceRefresh: boolean
  }): void {
    const token = params.scanId
    void (async () => {
      let cacheHits = 0
      let cacheMisses = 0
      const worktreeSizes: Record<string, { sizeBytes: number; cached: boolean }> = {}
      const workspacesByRepoMap = new Map<string, RepoStorageEntry>()
      const appDataDirsMap = new Map<string, AppDataDirEntry>()

      for (const repoName of params.wsRepoDirs) {
        const full = path.join(params.workspacesRoot, repoName)
        const cached = !params.forceRefresh ? this.diskCache[normalizeCacheKey(full)] : undefined
        workspacesByRepoMap.set(repoName, {
          repoName,
          path: full,
          worktreeCount: params.wtCountByRepo.get(repoName) ?? 0,
          sizeBytes: cached ? cached.sizeBytes : null,
          cached: Boolean(cached)
        })
      }

      for (const name of params.appDataDirNames) {
        const full = path.join(this.appDataRoot, name)
        const cls = classifyAppDataDir(name, this.getLocale())
        const cached = !params.forceRefresh ? this.diskCache[normalizeCacheKey(full)] : undefined
        appDataDirsMap.set(name, {
          name,
          path: full,
          sizeBytes: cached ? cached.sizeBytes : null,
          cached: Boolean(cached),
          cleanable: cls.cleanable,
          protected: cls.protected,
          note: cls.note
        })
      }

      const emitProgress = (scanning: boolean): void => {
        if (token !== this.bgScanToken) return
        const sortedRepos = sortByBytesDesc([...workspacesByRepoMap.values()])
        const sortedAppData = sortByBytesDesc([...appDataDirsMap.values()])
        const storage: StorageOverview = {
          workspacesRoot: params.workspacesRoot,
          workspacesTotalBytes: sumKnownBytes(sortedRepos.map((r) => r.sizeBytes)),
          workspacesByRepo: sortedRepos,
          appDataRoot: this.appDataRoot,
          appDataTotalBytes: sumKnownBytes(sortedAppData.map((d) => d.sizeBytes)),
          appDataTopDirs: sortedAppData.slice(0, 20),
          orcaDatabases: params.orcaDatabases,
          freeDiskBytes: params.freeDiskBytes,
          scanning,
          scannedAt: scanning ? null : this.now(),
          cacheHits,
          cacheMisses
        }
        this.onSizesUpdated?.({ scanId: token, storage, worktreeSizes: { ...worktreeSizes } })
      }

      let lastEmitAt = this.now()
      const maybeEmit = async () => {
        const t = this.now()
        if (t - lastEmitAt >= 600) {
          lastEmitAt = t
          emitProgress(true)
          await this.persistCache()
        }
      }

      // 1. Scan non-main child worktrees first (focus on Orca workspaces)
      const childWorktrees = params.worktrees.filter((wt) => !wt.isMainWorktree)
      for (const wt of childWorktrees) {
        if (token !== this.bgScanToken) return
        const res = await getOrComputeDirSize(wt.path, this.diskCache, {
          fsAdapter: this.fsAdapter,
          forceRefresh: params.forceRefresh,
          nowMs: this.now()
        })
        if (res) {
          worktreeSizes[wt.id] = { sizeBytes: res.sizeBytes, cached: res.cached }
          if (res.cached) cacheHits += 1
          else cacheMisses += 1
        }
        await maybeEmit()
      }

      // 2. Scan workspaces repo roots
      for (const repoName of params.wsRepoDirs) {
        if (token !== this.bgScanToken) return
        const full = path.join(params.workspacesRoot, repoName)
        const res = await getOrComputeDirSize(full, this.diskCache, {
          fsAdapter: this.fsAdapter,
          forceRefresh: params.forceRefresh,
          nowMs: this.now()
        })
        if (res) {
          if (res.cached) cacheHits += 1
          else cacheMisses += 1
        }
        workspacesByRepoMap.set(repoName, {
          repoName,
          path: full,
          worktreeCount: params.wtCountByRepo.get(repoName) ?? 0,
          sizeBytes: res ? res.sizeBytes : 0,
          cached: res ? res.cached : false
        })
        await maybeEmit()
      }

      // 3. Scan %APPDATA%/orca top dirs
      for (const name of params.appDataDirNames) {
        if (token !== this.bgScanToken) return
        const full = path.join(this.appDataRoot, name)
        const cls = classifyAppDataDir(name, this.getLocale())
        const res = await getOrComputeDirSize(full, this.diskCache, {
          fsAdapter: this.fsAdapter,
          forceRefresh: params.forceRefresh,
          nowMs: this.now()
        })
        if (res) {
          if (res.cached) cacheHits += 1
          else cacheMisses += 1
        }
        appDataDirsMap.set(name, {
          name,
          path: full,
          sizeBytes: res ? res.sizeBytes : 0,
          cached: res ? res.cached : false,
          cleanable: cls.cleanable,
          protected: cls.protected,
          note: cls.note
        })
        await maybeEmit()
      }

      if (token !== this.bgScanToken) return
      await this.persistCache()
      emitProgress(false)
    })().catch((err) => {
      this.logFn?.(`background disk scan failed: ${String(err)}`)
    })
  }

  async getDirtyDetail(worktreeId: string, wtPath: string): Promise<DirtyDetail> {
    const knownWt = this.lastWorktrees.find(
      (w) => w.id === worktreeId || normalizeFsPath(w.path) === normalizeFsPath(wtPath)
    )
    const gitOpts = knownWt?.wslDistro ? { wslDistro: knownWt.wslDistro } : undefined
    const [statusRes, diffStatRes, cachedStatRes, diffRes, cachedDiffRes] = await Promise.all([
      this.runner.runGit(wtPath, ['status', '--porcelain'], 6_000, gitOpts),
      this.runner.runGit(wtPath, ['diff', '--stat'], 6_000, gitOpts),
      this.runner.runGit(wtPath, ['diff', '--cached', '--stat'], 6_000, gitOpts),
      this.runner.runGit(wtPath, ['diff', '--no-color'], 8_000, gitOpts),
      this.runner.runGit(wtPath, ['diff', '--cached', '--no-color'], 8_000, gitOpts)
    ])

    const parsed = parseGitPorcelain(statusRes.exitCode === 0 ? statusRes.stdout : '')
    const statParts = [
      cachedStatRes.stdout.trim() ? `# Staged\n${cachedStatRes.stdout.trim()}` : '',
      diffStatRes.stdout.trim() ? `# Unstaged\n${diffStatRes.stdout.trim()}` : ''
    ].filter(Boolean)

    const untrackedFiles = parsed.files
      .filter((f) => f.category === 'untracked')
      .map((f) => f.filePath)

    const combinedDiff = [cachedDiffRes.stdout.trim(), diffRes.stdout.trim()]
      .filter(Boolean)
      .join('\n\n')

    const rawLines = combinedDiff ? combinedDiff.split(/\r?\n/) : []
    let truncated = false
    let preview = combinedDiff
    if (rawLines.length > MAX_DIFF_PREVIEW_LINES) {
      preview = rawLines.slice(0, MAX_DIFF_PREVIEW_LINES).join('\n')
      truncated = true
    }
    if (preview.length > MAX_DIFF_PREVIEW_CHARS) {
      preview = preview.slice(0, MAX_DIFF_PREVIEW_CHARS)
      truncated = true
    }
    if (!preview && untrackedFiles.length > 0) {
      preview = untrackedFiles.map((f) => `?? ${f}`).join('\n')
    }

    const m = getMessages(this.getLocale())
    return {
      worktreeId,
      path: wtPath,
      files: parsed.files,
      diffStat:
        statParts.join('\n\n') ||
        (untrackedFiles.length > 0 ? m.untrackedFilesCount(untrackedFiles.length) : m.noDiffStat),
      diffPreview: preview || m.noDiffPreview,
      untrackedFiles,
      truncated
    }
  }

  private async exportPatchBackupWithFingerprint(
    wtPath: string,
    label: string,
    options?: { wslDistro?: string | null }
  ): Promise<{ patchPath: string; statusFingerprint: string }> {
    const res = await exportLosslessDirtyPatch(
      {
        worktreePath: wtPath,
        displayName: label,
        backupRoot: this.backupRoot,
        nowMs: this.now(),
        reportedDirty: true,
        wslDistro: options?.wslDistro ?? null
      },
      { runner: this.runner }
    )
    if (!res.ok || !res.patchPath) {
      const err = new Error(res.detail) as Error & { code?: string }
      err.code = 'backup_failed'
      throw err
    }
    return { patchPath: res.patchPath, statusFingerprint: res.statusFingerprint }
  }

  async exportPatchBackup(
    wtPath: string,
    label: string,
    options?: { wslDistro?: string | null }
  ): Promise<string> {
    const res = await this.exportPatchBackupWithFingerprint(wtPath, label, options)
    return res.patchPath
  }

  async deleteWorktree(input: DeleteWorktreeInput): Promise<DeleteWorktreeResult> {
    const locale = this.getLocale()
    const m = getMessages(locale)
    if (!input.worktreeId || !input.path) {
      const err = new Error(m.missingWorktreeIdOrPath) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }

    const environment = normalizeEnvironment(input.environment)
    const isRemote = environment !== 'local'
    const envArgs = buildEnvironmentArgs(environment)

    if (isRemote && input.backupPatchFirst) {
      const err = new Error(m.remotePatchUnsupported) as Error & {
        code?: string
      }
      err.code = 'not_permitted'
      throw err
    }

    // Fail closed if local pin/tag store is unreadable/corrupt OR if the target worktree is pinned.
    if (!isRemote) {
      const tagsState = await loadTagsStateStrict(this.storage)
      if (isWorktreePinned(tagsState, input.worktreeId)) {
        const err = new Error(m.batchPinnedBlocked) as Error & { code?: string }
        err.code = 'not_permitted'
        throw err
      }
    }

    // Re-verify against live Orca state: target MUST exist in `worktree list` (matching id + path
    // + local host), not be pinned, AND have an explicitly confirmed non-working row in `worktree ps`.
    const verifyLiveTarget = async (): Promise<RawListWorktree> => {
      const [listRes, psRes, liveTagsState] = await Promise.all([
        this.runner.runOrcaJson<{ worktrees?: RawListWorktree[] }>(
          ['worktree', 'list', '--json', ...envArgs],
          12_000
        ),
        this.runner.runOrcaJson<{ worktrees?: RawPsWorktree[] }>(
          ['worktree', 'ps', '--limit', '500', '--json', ...envArgs],
          12_000
        ),
        isRemote ? Promise.resolve({} as WorktreeTagsState) : loadTagsStateStrict(this.storage)
      ])
      if (!isRemote && isWorktreePinned(liveTagsState, input.worktreeId)) {
        const err = new Error(m.batchPinnedBlocked) as Error & { code?: string }
        err.code = 'not_permitted'
        throw err
      }

      const rawList = Array.isArray(listRes.worktrees) ? listRes.worktrees : []
      const targetList = rawList.find((w) => w.id === input.worktreeId)
      if (!targetList) {
        const err = new Error(
          `Worktree ${input.worktreeId} was not found in live worktree list; refusing deletion.`
        ) as Error & { code?: string }
        err.code = 'not_permitted'
        throw err
      }
      if (normalizeFsPath(targetList.path) !== normalizeFsPath(input.path)) {
        const err = new Error(
          `Worktree identity mismatch for ${input.worktreeId} (${input.path} vs ${targetList.path}); refusing deletion.`
        ) as Error & { code?: string }
        err.code = 'not_permitted'
        throw err
      }
      if (!isRemote) {
        assertLocalWorktreeHost(targetList)
      }

      const isMainWorktree =
        Boolean(targetList.isMainWorktree) ||
        this.lastWorktrees.some(
          (w) =>
            w.environment === environment &&
            (w.id === input.worktreeId ||
              normalizeFsPath(w.path) === normalizeFsPath(targetList.path)) &&
            w.isMainWorktree
        )
      if (isMainWorktree) {
        assertWorktreeDeleteAllowed(
          { isMainWorktree: true, isWorking: false, path: targetList.path },
          locale
        )
      }

      const targetPs = findStrictPsMatch(psRes.worktrees, targetList.id, targetList.path, isRemote)
      if (!targetPs) {
        const err = new Error(m.guardOccupancyUnknown) as Error & { code?: string }
        err.code = 'not_permitted'
        throw err
      }

      const occupancy = evaluateOccupancy(targetPs, isRemote ? null : 0, locale)
      assertWorktreeDeleteAllowed(
        {
          isMainWorktree,
          isWorking: occupancy.isWorking,
          path: targetList.path
        },
        locale
      )
      return targetList
    }

    const effectiveTarget = await verifyLiveTarget()

    let patchPath: string | null = null
    let backupStatusFingerprint: string | null = null
    const cachedMatch = this.lastWorktrees.find(
      (w) =>
        w.environment === environment &&
        (w.id === input.worktreeId || normalizeFsPath(w.path) === normalizeFsPath(input.path))
    )
    const wslDistro = effectiveTarget.wslDistro ?? cachedMatch?.wslDistro ?? null

    if (!isRemote && input.backupPatchFirst) {
      const label = effectiveTarget.displayName || path.basename(effectiveTarget.path)
      const backupRes = await this.exportPatchBackupWithFingerprint(effectiveTarget.path, label, {
        wslDistro
      })
      patchPath = backupRes.patchPath
      backupStatusFingerprint = backupRes.statusFingerprint
    }

    const verifyFingerprintIfBackedUp = async (): Promise<void> => {
      if (isRemote || !input.backupPatchFirst || backupStatusFingerprint === null) return
      const fpRes = await computeWorktreeContentFingerprint(
        { worktreePath: effectiveTarget.path, wslDistro, requireOnDisk: true },
        this.runner
      )
      if (!fpRes.ok || fpRes.fingerprint !== backupStatusFingerprint) {
        const err = new Error(
          fpRes.ok
            ? 'Worktree changed between backup and removal; aborting before --force to prevent silent data loss.'
            : `Worktree verification failed before --force (${fpRes.detail}); aborting to prevent silent data loss.`
        ) as Error & { code?: string }
        err.code = 'not_permitted'
        throw err
      }
    }

    // Re-verify worktree identity + dirty fingerprint right before invoking `rm --force`.
    if (!isRemote && input.backupPatchFirst) {
      await verifyLiveTarget()
      await verifyFingerprintIfBackedUp()
    }

    const rmArgs = ['worktree', 'rm', '--worktree', `id:${input.worktreeId}`, ...envArgs, '--json']
    if (!isRemote && input.backupPatchFirst) {
      rmArgs.push('--force')
    }
    if (input.deleteBranch) {
      rmArgs.push('--delete-branch')
    }

    let branchDeleted: boolean | null = null
    let retried = false
    try {
      const rmRes = await this.removeWorktreeWithLockRetry(rmArgs, isRemote, {
        beforeRetry: isRemote
          ? undefined
          : async () => {
              await verifyLiveTarget()
              await verifyFingerprintIfBackedUp()
            }
      })
      branchDeleted = rmRes.branchDeleted
      retried = rmRes.retried
    } catch (err) {
      const detail = m.deleteWorktreeFailed(environment, String(err))
      await this.appendLog({
        action: input.backupPatchFirst ? 'backup_and_delete' : 'delete_worktree',
        target: input.path,
        ok: false,
        detail: patchPath ? m.deleteFailedBackupKept(detail, patchPath) : detail
      })
      throw err
    }

    if (!isRemote) {
      delete this.diskCache[normalizeCacheKey(input.path)]
      await this.persistCache()
    }

    const detailParts = [m.worktreeRemoved(environment, path.basename(input.path))]
    if (retried) detailParts.push(m.deleteRetriedSuffix)
    if (patchPath) detailParts.push(m.backupLabel(patchPath))
    if (input.deleteBranch) {
      detailParts.push(branchDeleted === true ? m.branchDeletedSafely : m.branchKeptProtected)
    }
    const detail = detailParts.join('; ')

    await this.appendLog({
      action: input.backupPatchFirst ? 'backup_and_delete' : 'delete_worktree',
      target: input.path,
      ok: true,
      detail
    })

    return {
      ok: true,
      worktreeId: input.worktreeId,
      path: input.path,
      patchPath,
      branchDeleted,
      retried,
      detail
    }
  }

  async batchDeleteWorktrees(
    input: BatchDeleteWorktreesInput,
    onProgress?: (event: BatchDeleteProgressEvent) => void
  ): Promise<BatchDeleteWorktreesResult> {
    const locale = this.getLocale()
    const m = getMessages(locale)
    const environment = normalizeEnvironment(input.environment)
    if (environment !== 'local') {
      const err = new Error(m.batchRemoteUnsupported) as Error & {
        code?: string
      }
      err.code = 'not_permitted'
      throw err
    }

    const rawTargets = Array.isArray(input.targets) ? input.targets : []
    const seen = new Set<string>()
    const targets = rawTargets.filter((t) => {
      if (!t || !t.worktreeId || !t.path || seen.has(t.worktreeId)) return false
      seen.add(t.worktreeId)
      return true
    })
    if (targets.length === 0) {
      const err = new Error(m.batchListEmpty) as Error & { code?: string }
      err.code = 'invalid_params'
      throw err
    }

    const batchId =
      typeof input.batchId === 'string' && input.batchId.trim()
        ? input.batchId.trim()
        : `batch-${this.now()}-${Math.random().toString(36).slice(2, 7)}`
    const deleteBranch = input.deleteBranch ?? true

    const itemStatuses: Record<string, BatchDeleteItemStatus> = {}
    const itemErrors: Record<string, string> = {}
    for (const target of targets) {
      itemStatuses[target.worktreeId] = 'queued'
    }

    let completed = 0
    let succeeded = 0
    let failed = 0
    let freedBytes = 0
    let freedUnknownCount = 0
    const results: BatchDeleteItemResult[] = []

    const emit = (
      phase: BatchDeleteProgressEvent['phase'],
      currentWorktreeId: string | null,
      currentDisplayName: string | null,
      finalResults?: BatchDeleteItemResult[]
    ): void => {
      onProgress?.({
        batchId,
        environment: 'local',
        phase,
        total: targets.length,
        completed,
        succeeded,
        failed,
        freedBytes,
        freedHasUnknown: freedUnknownCount > 0,
        currentWorktreeId,
        currentDisplayName,
        itemStatuses: { ...itemStatuses },
        itemErrors: { ...itemErrors },
        results: finalResults
      })
    }

    emit('started', null, null)

    const localEnvArgs = buildEnvironmentArgs('local')
    // Fail closed immediately if tags/pins store or initial live occupancy/list query fails.
    const [initialListRes] = await Promise.all([
      this.runner.runOrcaJson<{ worktrees?: RawListWorktree[] }>(
        ['worktree', 'list', '--json', ...localEnvArgs],
        12_000
      ),
      this.runner.runOrcaJson<{ worktrees?: RawPsWorktree[] }>(
        ['worktree', 'ps', '--limit', '500', '--json', ...localEnvArgs],
        12_000
      ),
      loadTagsStateStrict(this.storage)
    ])
    for (const wt of initialListRes.worktrees ?? []) {
      assertLocalWorktreeHost(wt)
    }

    let cacheDirty = false

    for (const target of targets) {
      // Per-item fresh live verification: never reuse an older pre-loop list/ps/tags snapshot
      // across multiple deletions (an item may become working, pinned, or dirty mid-batch!).
      const [itemListRes, itemPsRes, itemTagsState] = await Promise.all([
        this.runner.runOrcaJson<{ worktrees?: RawListWorktree[] }>(
          ['worktree', 'list', '--json', ...localEnvArgs],
          12_000
        ),
        this.runner.runOrcaJson<{ worktrees?: RawPsWorktree[] }>(
          ['worktree', 'ps', '--limit', '500', '--json', ...localEnvArgs],
          12_000
        ),
        loadTagsStateStrict(this.storage)
      ])
      for (const wt of itemListRes.worktrees ?? []) {
        assertLocalWorktreeHost(wt)
      }

      const targetList = (itemListRes.worktrees ?? []).find(
        (w) =>
          w.id === target.worktreeId && normalizeFsPath(w.path) === normalizeFsPath(target.path)
      )
      const targetPs = targetList
        ? findStrictPsMatch(itemPsRes.worktrees, targetList.id, targetList.path, false)
        : undefined
      const cachedWt = this.lastWorktrees.find(
        (w) =>
          w.environment === 'local' &&
          (w.id === target.worktreeId || normalizeFsPath(w.path) === normalizeFsPath(target.path))
      )
      const displayName =
        target.displayName ||
        targetList?.displayName ||
        cachedWt?.displayName ||
        path.basename(target.path)
      const livePath = targetList?.path || target.path
      const knownSize =
        cachedWt?.sizeBytes ??
        this.diskCache[normalizeCacheKey(livePath)]?.sizeBytes ??
        target.sizeBytes ??
        null

      itemStatuses[target.worktreeId] = 'deleting'
      emit('item_deleting', target.worktreeId, displayName)

      const isMainWorktree = Boolean(targetList?.isMainWorktree) || Boolean(cachedWt?.isMainWorktree)
      const preliminaryOccupancy = evaluateOccupancy(targetPs, 0, locale)

      let dirtyCount: number | null = null
      let aheadCount: number | null = null
      let isSquashMerged = false
      const pinned = isWorktreePinned(itemTagsState, target.worktreeId)
      if (targetList && targetPs && !isMainWorktree && !preliminaryOccupancy.isWorking && !pinned) {
        const branch = stripRefsHeads(targetList.branch)
        const gitInfo = await this.inspectGitWorktree(livePath, branch, {
          wslDistro: targetList.wslDistro ?? cachedWt?.wslDistro ?? null,
          recordedBaseRef: targetList.baseRef ?? null
        })
        dirtyCount = gitInfo.dirtyCount
        aheadCount = gitInfo.aheadCount
        isSquashMerged = gitInfo.isSquashMerged
      }

      const guard = evaluateBatchDeleteGuard(
        {
          environment,
          existsInLiveList: Boolean(targetList),
          existsInLivePs: Boolean(targetPs),
          isMainWorktree,
          isWorking: preliminaryOccupancy.isWorking,
          dirtyCount,
          aheadCount,
          pinned,
          isSquashMerged
        },
        locale
      )

      if (!guard.allowed) {
        const reason = guard.reason || m.guardBlockedNoDelete
        itemStatuses[target.worktreeId] = 'failed'
        itemErrors[target.worktreeId] = reason
        failed += 1
        completed += 1
        results.push({
          worktreeId: target.worktreeId,
          path: livePath,
          displayName,
          status: 'failed',
          sizeBytes: knownSize,
          branchDeleted: null,
          detail: reason,
          error: reason
        })
        await this.appendLog({
          action: 'batch_delete_worktree',
          target: livePath,
          ok: false,
          detail: m.batchGuardBlockedLog(displayName, reason)
        })
        emit('item_failed', target.worktreeId, displayName)
        continue
      }

      const rmArgs = [
        'worktree',
        'rm',
        '--worktree',
        `id:${target.worktreeId}`,
        ...localEnvArgs,
        '--json'
      ]
      if (deleteBranch) {
        rmArgs.push('--delete-branch')
      }

      try {
        const rmRes = await this.removeWorktreeWithLockRetry(rmArgs, false, {
          beforeRetry: async () => {
            const [retryListRes, retryPsRes, retryTagsState] = await Promise.all([
              this.runner.runOrcaJson<{ worktrees?: RawListWorktree[] }>(
                ['worktree', 'list', '--json', ...localEnvArgs],
                12_000
              ),
              this.runner.runOrcaJson<{ worktrees?: RawPsWorktree[] }>(
                ['worktree', 'ps', '--limit', '500', '--json', ...localEnvArgs],
                12_000
              ),
              loadTagsStateStrict(this.storage)
            ])
            const liveRetryTarget = (retryListRes.worktrees ?? []).find(
              (w) => w.id === target.worktreeId && normalizeFsPath(w.path) === normalizeFsPath(livePath)
            )
            if (!liveRetryTarget || liveRetryTarget.isMainWorktree) {
              throw new Error(m.batchWorktreeMissing)
            }
            assertLocalWorktreeHost(liveRetryTarget)
            if (isWorktreePinned(retryTagsState, target.worktreeId)) {
              throw new Error(m.batchPinnedBlocked)
            }
            const liveRetryPs = findStrictPsMatch(
              retryPsRes.worktrees,
              liveRetryTarget.id,
              liveRetryTarget.path,
              false
            )
            if (!liveRetryPs) {
              throw new Error(m.guardOccupancyUnknown)
            }
            const liveRetryOcc = evaluateOccupancy(liveRetryPs, 0, locale)
            if (liveRetryOcc.isWorking) {
              throw new Error(m.guardActiveWorking)
            }
          }
        })
        const branchDeleted = rmRes.branchDeleted
        const retried = rmRes.retried

        delete this.diskCache[normalizeCacheKey(livePath)]
        cacheDirty = true

        if (typeof knownSize === 'number' && Number.isFinite(knownSize)) {
          freedBytes += knownSize
        } else {
          freedUnknownCount += 1
        }

        const detailParts = [m.batchReclaimedLog(displayName)]
        if (retried) detailParts.push(m.deleteRetriedSuffix)
        if (deleteBranch) {
          detailParts.push(
            branchDeleted === true ? m.branchDeletedSafely : m.branchKeptProtected
          )
        }
        const detail = detailParts.join('; ')

        itemStatuses[target.worktreeId] = 'deleted'
        succeeded += 1
        completed += 1
        results.push({
          worktreeId: target.worktreeId,
          path: livePath,
          displayName,
          status: 'deleted',
          sizeBytes: knownSize,
          branchDeleted,
          retried,
          detail,
          error: null
        })
        await this.appendLog({
          action: 'batch_delete_worktree',
          target: livePath,
          ok: true,
          detail
        })
        emit('item_deleted', target.worktreeId, displayName)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        itemStatuses[target.worktreeId] = 'failed'
        itemErrors[target.worktreeId] = errMsg
        failed += 1
        completed += 1
        results.push({
          worktreeId: target.worktreeId,
          path: livePath,
          displayName,
          status: 'failed',
          sizeBytes: knownSize,
          branchDeleted: null,
          detail: m.deleteFailedShort(errMsg),
          error: errMsg
        })
        await this.appendLog({
          action: 'batch_delete_worktree',
          target: livePath,
          ok: false,
          detail: m.batchReclaimFailedLog(displayName, errMsg)
        })
        emit('item_failed', target.worktreeId, displayName)
      }
    }

    if (cacheDirty) {
      await this.persistCache()
    }

    const freedText = formatFreedSpaceSummary(freedBytes, freedUnknownCount, locale)
    const detail =
      failed === 0
        ? m.batchSummarySuccess(succeeded, freedText)
        : m.batchSummaryPartial(succeeded, failed, freedText)

    emit('completed', null, null, results)

    return {
      batchId,
      ok: failed === 0,
      total: targets.length,
      succeeded,
      failed,
      freedBytes,
      freedHasUnknown: freedUnknownCount > 0,
      results,
      detail
    }
  }

  async cleanAppDataCache(dirName: string): Promise<CleanCacheResult> {
    const locale = this.getLocale()
    const m = getMessages(locale)
    assertAppDataCleanAllowed(dirName, locale)

    const resolvedRoot = path.resolve(this.appDataRoot)
    const targetDir = path.resolve(resolvedRoot, dirName)
    const rel = path.relative(resolvedRoot, targetDir)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel !== dirName) {
      const err = new Error(m.pathTraversalBlocked(dirName)) as Error & { code?: string }
      err.code = 'not_permitted'
      throw err
    }

    let beforeBytes = 0
    const measured = await getOrComputeDirSize(targetDir, this.diskCache, {
      fsAdapter: this.fsAdapter,
      forceRefresh: true,
      nowMs: this.now()
    })
    if (measured) {
      beforeBytes = measured.sizeBytes
    }

    let removedEntries = 0
    let skippedEntries = 0
    let entries: string[] = []
    try {
      entries = await fsp.readdir(targetDir)
    } catch {
      entries = []
    }

    for (const child of entries) {
      const childPath = path.join(targetDir, child)
      try {
        await fsp.rm(childPath, { recursive: true, force: true })
        removedEntries += 1
      } catch {
        skippedEntries += 1
      }
    }

    const afterMeasured = await getOrComputeDirSize(targetDir, this.diskCache, {
      fsAdapter: this.fsAdapter,
      forceRefresh: true,
      nowMs: this.now()
    })
    const afterBytes = afterMeasured ? afterMeasured.sizeBytes : 0
    const freedBytes = Math.max(0, beforeBytes - afterBytes)
    await this.persistCache()

    const detail = m.cacheCleanedDetail(dirName, removedEntries, skippedEntries)
    await this.appendLog({
      action: 'clean_cache',
      target: targetDir,
      ok: true,
      detail
    })

    return {
      ok: true,
      dirName,
      path: targetDir,
      freedBytes,
      removedEntries,
      skippedEntries,
      detail
    }
  }

  async openFolder(targetPath: string): Promise<{ ok: boolean; detail: string }> {
    const res = await this.runner.openFolder(targetPath)
    await this.appendLog({
      action: 'open_folder',
      target: targetPath,
      ok: res.ok,
      detail: res.detail
    })
    return res
  }

  private async loadLiveLocalWorktreeRefs(): Promise<ReintegrateWorktreeRef[]> {
    const locale = this.getLocale()
    const localEnvArgs = buildEnvironmentArgs('local')
    // Fail closed: never swallow `worktree ps` errors or omitted rows as idle (`isWorking: false`).
    const [listRes, psRes] = await Promise.all([
      this.runner.runOrcaJson<{ worktrees?: RawListWorktree[] }>(
        ['worktree', 'list', '--json', ...localEnvArgs],
        12_000
      ),
      this.runner.runOrcaJson<{ worktrees?: RawPsWorktree[] }>(
        ['worktree', 'ps', '--limit', '500', '--json', ...localEnvArgs],
        12_000
      )
    ])
    const psList = Array.isArray(psRes.worktrees) ? psRes.worktrees : []
    return (listRes.worktrees ?? []).map((raw) => {
      assertLocalWorktreeHost(raw)
      const ps = findStrictPsMatch(psList, raw.id, raw.path, false)
      const occupancy = evaluateOccupancy(ps, 0, locale)
      const wslTarget = detectWslTarget(raw.path, raw.wslDistro)
      return {
        id: raw.id,
        repoId: raw.repoId ?? null,
        path: raw.path,
        branch: stripRefsHeads(raw.branch),
        displayName: raw.displayName || path.basename(raw.path) || stripRefsHeads(raw.branch),
        isMainWorktree: Boolean(raw.isMainWorktree),
        isRemote: false,
        parentWorktreeId: raw.parentWorktreeId ?? null,
        baseRef: raw.baseRef ?? null,
        isWorking: occupancy.isWorking,
        occupancyVerified: Boolean(ps),
        wslDistro: wslTarget.isWsl ? wslTarget.distro : (raw.wslDistro ?? null)
      }
    })
  }

  private createWslRoutedRunner(refs: readonly { path: string; wslDistro?: string | null }[]): Pick<
    CommandRunner,
    'runGit' | 'runOrcaJson'
  > {
    const distroByPath = new Map<string, string>()
    for (const ref of refs) {
      if (ref.wslDistro) {
        distroByPath.set(normalizeFsPath(ref.path), ref.wslDistro)
      }
    }
    return {
      runOrcaJson: (args, timeoutMs) => this.runner.runOrcaJson(args, timeoutMs),
      runGit: (cwd, args, timeoutMs, options) => {
        const wslDistro = options?.wslDistro ?? distroByPath.get(normalizeFsPath(cwd)) ?? null
        const merged =
          wslDistro || options
            ? {
                ...(options ?? {}),
                ...(wslDistro ? { wslDistro } : {})
              }
            : undefined
        return this.runner.runGit(cwd, args, timeoutMs, merged)
      }
    }
  }

  async previewReintegrateWorktree(worktreeId: string): Promise<ReintegratePreview> {
    let refs: ReintegrateWorktreeRef[]
    try {
      refs = await this.loadLiveLocalWorktreeRefs()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        childId: worktreeId,
        childPath: '',
        childBranch: '',
        childHeadSha: null,
        parentWorktreeId: null,
        parentPath: null,
        parentBranch: null,
        parentDisplayName: null,
        parentHeadSha: null,
        aheadCount: 0,
        behindCount: 0,
        childDirtyCount: 0,
        parentDirtyCount: 0,
        childActive: false,
        parentActive: false,
        canFastForward: false,
        hasConflicts: false,
        conflictFiles: [],
        dryRunMethod: 'skipped',
        supportedModes: [],
        blockedReasons: [
          {
            code: 'git_error',
            message: `Failed to verify live worktree occupancy before preview (${msg}).`
          }
        ]
      }
    }
    const child = refs.find((r) => r.id === worktreeId)
    if (!child) {
      return {
        ok: false,
        childId: worktreeId,
        childPath: '',
        childBranch: '',
        childHeadSha: null,
        parentWorktreeId: null,
        parentPath: null,
        parentBranch: null,
        parentDisplayName: null,
        parentHeadSha: null,
        aheadCount: 0,
        behindCount: 0,
        childDirtyCount: 0,
        parentDirtyCount: 0,
        childActive: false,
        parentActive: false,
        canFastForward: false,
        hasConflicts: false,
        conflictFiles: [],
        dryRunMethod: 'skipped',
        supportedModes: [],
        blockedReasons: [{ code: 'no_parent', message: `Worktree not found: ${worktreeId}` }]
      }
    }
    const wslRunner = this.createWslRoutedRunner(refs)
    return previewReintegrate(child, refs, wslRunner)
  }

  async executeReintegrateWorktree(input: {
    worktreeId: string
    mode: ReintegrateMode
    squashMessage?: string
    cleanupChildAfterMerge?: boolean
    deleteChildBranch?: boolean
    expectedParentId?: string | null
    expectedChildHeadSha?: string | null
    expectedParentHeadSha?: string | null
  }): Promise<ReintegrateExecuteResult> {
    let refs: ReintegrateWorktreeRef[]
    try {
      refs = await this.loadLiveLocalWorktreeRefs()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        mode: input.mode,
        childId: input.worktreeId,
        parentWorktreeId: input.expectedParentId ?? '',
        childBranch: '',
        parentBranch: '',
        mergedCommitSha: null,
        childCleanedUp: false,
        branchDeleted: null,
        blockedCode: 'git_error',
        detail: `Failed to verify live worktree occupancy before reintegration (${msg}); aborted safely.`
      }
    }
    const child = refs.find((r) => r.id === input.worktreeId)
    if (!child) {
      return {
        ok: false,
        mode: input.mode,
        childId: input.worktreeId,
        parentWorktreeId: '',
        childBranch: '',
        parentBranch: '',
        mergedCommitSha: null,
        childCleanedUp: false,
        branchDeleted: null,
        blockedCode: 'no_parent',
        detail: `Worktree not found: ${input.worktreeId}`
      }
    }
    const parentRes = resolveParentWorktree(child, refs)
    const parent = parentRes.parentWorktreeId
      ? refs.find((r) => r.id === parentRes.parentWorktreeId)
      : undefined
    if (!parent) {
      return {
        ok: false,
        mode: input.mode,
        childId: child.id,
        parentWorktreeId: parentRes.parentWorktreeId ?? '',
        childBranch: child.branch,
        parentBranch: parentRes.parentBranch ?? '',
        mergedCommitSha: null,
        childCleanedUp: false,
        branchDeleted: null,
        blockedCode: parentRes.parentWorktreeId ? 'parent_missing' : 'no_parent',
        detail: 'Parent worktree could not be resolved'
      }
    }
    const wslRunner = this.createWslRoutedRunner(refs)
    const result = await executeReintegrate(
      {
        child,
        parent,
        mode: input.mode,
        squashMessage: input.squashMessage,
        cleanupChildAfterMerge: input.cleanupChildAfterMerge,
        deleteChildBranch: input.deleteChildBranch,
        expectedParentId: input.expectedParentId,
        expectedChildHeadSha: input.expectedChildHeadSha,
        expectedParentHeadSha: input.expectedParentHeadSha
      },
      refs,
      wslRunner
    )
    if (result.ok && result.childCleanedUp) {
      delete this.diskCache[normalizeCacheKey(child.path)]
      await this.persistCache()
    }
    await this.appendLog({
      action: 'reintegrate_worktree',
      target: child.path,
      ok: result.ok,
      detail: result.detail
    })
    return result
  }

  async archiveWorktreeById(input: {
    worktreeId: string
    note?: string | null
    backupPatch?: boolean
  }): Promise<ArchiveWorktreeResult> {
    const locale = this.getLocale()
    const m = getMessages(locale)
    const localEnvArgs = buildEnvironmentArgs('local')
    let listRes: { worktrees?: RawListWorktree[] }
    let psRes: { worktrees?: RawPsWorktree[] }
    try {
      ;[listRes, psRes] = await Promise.all([
        this.runner.runOrcaJson<{ worktrees?: RawListWorktree[] }>(
          ['worktree', 'list', '--json', ...localEnvArgs],
          12_000
        ),
        this.runner.runOrcaJson<{ worktrees?: RawPsWorktree[] }>(
          ['worktree', 'ps', '--limit', '500', '--json', ...localEnvArgs],
          12_000
        )
      ])
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: `Failed to verify live session occupancy before archiving (${msg}); archive aborted for safety.`
      }
    }
    const allRaw = listRes.worktrees ?? []
    const target = allRaw.find((w) => w.id === input.worktreeId)
    if (!target) {
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: `Worktree not found: ${input.worktreeId}`
      }
    }
    assertLocalWorktreeHost(target)
    const ps = findStrictPsMatch(psRes.worktrees, target.id, target.path, false)
    if (!ps) {
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: m.guardOccupancyUnknown
      }
    }
    let preTagsState: WorktreeTagsState
    try {
      preTagsState = await loadTagsStateStrict(this.storage)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: `Failed to verify pin/tag protection store (${msg}); archive aborted for safety.`
      }
    }
    if (isWorktreePinned(preTagsState, target.id)) {
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: `${m.batchPinnedBlocked} Unpin this worktree before archiving.`
      }
    }
    const occupancy = evaluateOccupancy(ps, 0, locale)
    const expectedBranch = stripRefsHeads(target.branch)
    const repoName = deriveRepoName(target.projectId, target.path)
    const mainWt = allRaw.find(
      (w) =>
        w.isMainWorktree &&
        ((target.repoId && w.repoId === target.repoId) ||
          deriveRepoName(w.projectId, w.path).toLowerCase() === repoName.toLowerCase())
    )
    const cachedWt = this.lastWorktrees.find((w) => w.id === target.id)
    const wslRunner = this.createWslRoutedRunner(
      allRaw.map((r) => ({ path: r.path, wslDistro: r.wslDistro ?? null }))
    )

    const result = await archiveWorktree(
      {
        worktreeId: target.id,
        repoId: target.repoId ?? null,
        repoName,
        repoRootPath: mainWt?.path ?? null,
        path: target.path,
        branch: expectedBranch,
        displayName: target.displayName || path.basename(target.path) || expectedBranch,
        parentWorktreeId: target.parentWorktreeId ?? null,
        wslDistro: target.wslDistro ?? cachedWt?.wslDistro ?? null,
        isMainWorktree: Boolean(target.isMainWorktree),
        isWorking: occupancy.isWorking,
        isRemote: false,
        dirtyCount: cachedWt?.dirtyCount ?? null,
        note: input.note ?? null,
        backupPatch: input.backupPatch ?? true,
        backupRoot: this.backupRoot
      },
      {
        storage: this.storage,
        runner: wslRunner,
        now: this.now,
        verifyLiveBeforeRm: async () => {
          const [liveListRes, livePsRes, liveTagsState] = await Promise.all([
            this.runner.runOrcaJson<{ worktrees?: RawListWorktree[] }>(
              ['worktree', 'list', '--json', ...localEnvArgs],
              12_000
            ),
            this.runner.runOrcaJson<{ worktrees?: RawPsWorktree[] }>(
              ['worktree', 'ps', '--limit', '500', '--json', ...localEnvArgs],
              12_000
            ),
            loadTagsStateStrict(this.storage)
          ])
          if (isWorktreePinned(liveTagsState, target.id)) {
            return {
              ok: false,
              detail: `${m.batchPinnedBlocked} Unpin this worktree before archiving.`
            }
          }
          const liveTarget = (liveListRes.worktrees ?? []).find(
            (w) => w.id === target.id && normalizeFsPath(w.path) === normalizeFsPath(target.path)
          )
          if (!liveTarget) {
            return {
              ok: false,
              detail: `Worktree ${target.id} is no longer present or path changed in live worktree list; archive aborted.`
            }
          }
          if (liveTarget.isMainWorktree) {
            return { ok: false, detail: m.guardMainRootProtected }
          }
          assertLocalWorktreeHost(liveTarget)
          const liveBranch = stripRefsHeads(liveTarget.branch)
          if (liveBranch !== expectedBranch) {
            return {
              ok: false,
              detail: `Worktree branch changed before archiving (expected '${expectedBranch}', got '${liveBranch}'); archive aborted safely.`
            }
          }
          const livePs = findStrictPsMatch(livePsRes.worktrees, liveTarget.id, liveTarget.path, false)
          if (!livePs) {
            return { ok: false, detail: m.guardOccupancyUnknown }
          }
          const liveOcc = evaluateOccupancy(livePs, 0, locale)
          if (liveOcc.isWorking) {
            return {
              ok: false,
              detail: 'Worktree became active (working) before removal; archive aborted safely.'
            }
          }
          return { ok: true }
        }
      }
    )

    if (result.ok) {
      delete this.diskCache[normalizeCacheKey(target.path)]
      await this.persistCache()
    }
    await this.appendLog({
      action: 'archive_worktree',
      target: target.path,
      ok: result.ok,
      detail: result.detail
    })
    return result
  }

  async restoreArchivedWorktreeById(input: {
    archiveId: string
    newName?: string
    reapplyPatch?: boolean
  }): Promise<RestoreWorktreeResult> {
    const result = await restoreArchivedWorktree(input, {
      storage: this.storage,
      runner: this.runner
    })
    await this.appendLog({
      action: 'restore_worktree',
      target: result.restoredPath || input.archiveId,
      ok: result.ok,
      detail: result.detail
    })
    return result
  }

  async removeArchivedWorktreeEntry(
    archiveId: string
  ): Promise<{ ok: boolean; removed: boolean; entries: ArchivedWorktreeEntry[] }> {
    return removeArchiveEntry(this.storage, archiveId)
  }

  async addTag(
    worktreeId: string,
    tag: string
  ): Promise<{
    ok: boolean
    added: string | null
    tags: string[]
    allTags: Array<{ tag: string; count: number }>
  }> {
    const current = await loadTagsStateStrict(this.storage)
    const { state, added } = addWorktreeTag(current, worktreeId, tag, this.now())
    if (added) {
      await saveTagsState(this.storage, state)
    }
    return {
      ok: added !== null,
      added,
      tags: getWorktreeTags(state, worktreeId),
      allTags: listAllTags(state)
    }
  }

  async removeTag(
    worktreeId: string,
    tag: string
  ): Promise<{
    ok: boolean
    tags: string[]
    allTags: Array<{ tag: string; count: number }>
  }> {
    const current = await loadTagsStateStrict(this.storage)
    const next = removeWorktreeTag(current, worktreeId, tag, this.now())
    await saveTagsState(this.storage, next)
    return {
      ok: true,
      tags: getWorktreeTags(next, worktreeId),
      allTags: listAllTags(next)
    }
  }

  async setPinned(
    worktreeId: string,
    pinned: boolean
  ): Promise<{ ok: boolean; worktreeId: string; pinned: boolean }> {
    const current = await loadTagsStateStrict(this.storage)
    const next = setWorktreePinned(current, worktreeId, pinned, this.now())
    await saveTagsState(this.storage, next)
    return {
      ok: true,
      worktreeId,
      pinned: isWorktreePinned(next, worktreeId)
    }
  }

  async reclaimRemoteWorktreeEntry(input: {
    environment: string
    worktreeId: string
    path: string
    isMainWorktree: boolean
    isWorking: boolean
    deleteBranch?: boolean
    force?: boolean
  }) {
    const res = await reclaimRemoteWorktree(input, this.runner)
    await this.appendLog({
      action: 'remote_reclaim_worktree',
      target: input.path,
      ok: res.ok,
      detail: res.detail
    })
    return res
  }
}

function sumKnownBytes(values: readonly (number | null)[]): number | null {
  let hasAny = false
  let sum = 0
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      hasAny = true
      sum += v
    }
  }
  return hasAny ? sum : null
}

function sortByBytesDesc<T extends { sizeBytes: number | null }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1))
}
