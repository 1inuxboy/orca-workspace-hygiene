import { getMessages, type SupportedLocale } from './i18n.ts'
import type {
  DirtyFileEntry,
  EnvironmentOption,
  HygieneCounts,
  OrcaDatabaseAdvisory,
  PrunableWorktreeEntry,
  SessionSummary,
  WorktreeBucket,
  WorktreeItem,
  WorktreeOccupancy,
  WorktreeSortBy
} from './protocol.ts'

export const DIRTY_ZOMBIE_IDLE_DAYS = 3

/** Explicit allowlist of stateless cache dirs under %APPDATA%/orca that may be cleaned. */
export const CLEANABLE_APPDATA_DIRS: ReadonlySet<string> = new Set([
  'logs',
  'acp-temp',
  'Cache',
  'Code Cache',
  'GPUCache'
])

/** Explicitly protected sensitive/stateful dirs under %APPDATA%/orca (never touched). */
export const PROTECTED_APPDATA_DIRS: ReadonlySet<string> = new Set([
  'agy-sessions',
  'ai-vault',
  'bot-memory-history',
  'antigravity-accounts',
  'codex-accounts',
  'codex-account-history',
  'profiles',
  'plugins-data',
  'plugins',
  'agent-session-runtimes',
  'agent-session-attachments',
  'codex-runtime-home',
  'IndexedDB',
  'Local Storage',
  'Session Storage'
])

export const ACTIVE_AGENT_STATES: ReadonlySet<string> = new Set([
  'working',
  'permission',
  'blocked',
  'waiting',
  'running'
])

/**
 * Host- and case-aware path normalization:
 * - Windows drive paths (`C:\...`) and UNC paths (`\\server\...`) are lowercased (case-insensitive FS).
 * - POSIX / Linux / WSL paths (`/home/dev/Repo` vs `/home/dev/repo`) preserve exact case.
 */
export function normalizeFsPath(p: string): string {
  const normalized = p.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized) return ''
  // Windows drive letter path (e.g., C:/foo or C:)
  if (/^[a-zA-Z]:(?:\/|$)/.test(normalized)) {
    return normalized.toLowerCase()
  }
  // Windows UNC path (e.g., //wsl.localhost/Ubuntu/home/dev/Repo or //server/share)
  if (normalized.startsWith('//')) {
    const wslMatch = normalized.match(/^\/\/(wsl\.localhost|wsl\$)\/([^/]+)(\/.*)?$/i)
    if (wslMatch) {
      const host = wslMatch[1].toLowerCase()
      const distro = wslMatch[2]
      const linuxPart = wslMatch[3] || '/'
      return `//${host}/${distro}${linuxPart === '/' ? '' : linuxPart}`
    }
    return normalized.toLowerCase()
  }
  // POSIX / Linux path: preserve case strictly!
  return normalized
}

export function stripRefsHeads(branch: string | null | undefined): string {
  if (!branch) {
    return '(detached)'
  }
  return branch.replace(/^refs\/heads\//, '')
}

export function deriveRepoName(projectId?: string | null, worktreePath?: string | null): string {
  if (projectId && projectId.trim()) {
    const cleaned = projectId.replace(/\.git$/i, '').replace(/\/+$/, '')
    const parts = cleaned.split(/[/:]/).filter(Boolean)
    if (parts.length > 0) {
      return parts[parts.length - 1]
    }
  }
  if (worktreePath && worktreePath.trim()) {
    const normalized = worktreePath.replace(/\\/g, '/').replace(/\/+$/, '')
    const parts = normalized.split('/').filter(Boolean)
    const wsIndex = parts.findIndex((seg) => seg.toLowerCase() === 'workspaces')
    if (wsIndex >= 0 && parts.length > wsIndex + 1) {
      return parts[wsIndex + 1]
    }
    if (parts.length > 0) {
      return parts[parts.length - 1]
    }
  }
  return 'unknown-repo'
}

export function parseGitPorcelain(stdout: string): {
  dirtyCount: number
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  aheadFromBranchHeader: number | null
  upstreamFromBranchHeader: string | null
  files: DirtyFileEntry[]
} {
  const files: DirtyFileEntry[] = []
  let stagedCount = 0
  let unstagedCount = 0
  let untrackedCount = 0
  let aheadFromBranchHeader: number | null = null
  let upstreamFromBranchHeader: string | null = null

  const lines = stdout.split(/\r?\n/)
  for (const rawLine of lines) {
    if (rawLine.startsWith('## ')) {
      const trackMatch = rawLine.match(/\.\.\.([^\s\[]+)/)
      if (trackMatch?.[1]) {
        upstreamFromBranchHeader = trackMatch[1]
        const aheadMatch = rawLine.match(/\[[^\]]*ahead\s+(\d+)/i)
        aheadFromBranchHeader = aheadMatch ? Number.parseInt(aheadMatch[1], 10) : 0
      }
      continue
    }
    if (rawLine.length < 3) {
      continue
    }
    const x = rawLine[0]
    const y = rawLine[1]
    const filePath = rawLine.slice(3).trim()
    if (!filePath) {
      continue
    }
    if (x === '?' && y === '?') {
      untrackedCount += 1
      files.push({ status: '??', filePath, category: 'untracked' })
      continue
    }
    const hasStaged = x !== ' ' && x !== '?'
    const hasUnstaged = y !== ' ' && y !== '?'
    if (hasStaged) {
      stagedCount += 1
    }
    if (hasUnstaged) {
      unstagedCount += 1
    }
    files.push({
      status: `${x}${y}`.trim() || 'M',
      filePath,
      category: hasStaged && !hasUnstaged ? 'staged' : 'unstaged'
    })
  }

  return {
    dirtyCount: files.length,
    stagedCount,
    unstagedCount,
    untrackedCount,
    aheadFromBranchHeader,
    upstreamFromBranchHeader,
    files
  }
}

export function computeIdleDays(lastActivityAt: number, nowMs: number): number {
  if (!Number.isFinite(lastActivityAt) || lastActivityAt <= 0) {
    return 0
  }
  const diffMs = Math.max(0, nowMs - lastActivityAt)
  return Math.floor(diffMs / 86_400_000)
}

export type RawHostEntry = {
  kind?: string
  name?: string
  id?: string
  selector?: string
  platform?: string | null
  machineName?: string
}

export function normalizeEnvironment(env?: string | null): string {
  const trimmed = (env ?? '').trim()
  if (!trimmed || trimmed.toLowerCase() === 'local') {
    return 'local'
  }
  return trimmed
}

export function buildEnvironmentArgs(env?: string | null): string[] {
  const normalized = normalizeEnvironment(env)
  return ['--environment', normalized]
}

/**
 * Strips remote-target env overrides (`ORCA_ENVIRONMENT`, `ORCA_PAIRING_CODE`) so local
 * `orca` CLI commands never silently redirect to a remote paired host.
 */
export function sanitizeLocalOrcaEnv(
  baseEnv: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(baseEnv)) {
    const upper = k.toUpperCase()
    if (upper === 'ORCA_ENVIRONMENT' || upper === 'ORCA_PAIRING_CODE') {
      continue
    }
    out[k] = v
  }
  return out
}

/**
 * Verifies a worktree record returned by a local `orca` query actually belongs to `local`.
 */
export function assertLocalWorktreeHost(wt: {
  id?: string
  hostId?: string | null
  identity?: { executionHostId?: string | null } | null
}): void {
  const candidates = [wt.hostId, wt.identity?.executionHostId]
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim() && raw.trim().toLowerCase() !== 'local') {
      const err = new Error(
        `Host identity mismatch: expected local worktree, got host "${raw.trim()}" for ${wt.id ?? 'unknown'}.`
      ) as Error & { code?: string }
      err.code = 'host_mismatch'
      throw err
    }
  }
}

export function parseHostListEnvironments(
  rawHosts: readonly RawHostEntry[] | undefined,
  localPlatform: string | null = null,
  locale: SupportedLocale = 'en'
): EnvironmentOption[] {
  const m = getMessages(locale)
  const options: EnvironmentOption[] = []
  const seen = new Set<string>(['local'])

  const localEntry = Array.isArray(rawHosts)
    ? rawHosts.find((h) => h.kind === 'local')
    : undefined
  options.push({
    id: 'local',
    label: m.localEnvLabel,
    isRemote: false,
    platform: localEntry?.platform ?? localPlatform
  })

  if (!Array.isArray(rawHosts)) {
    return options
  }

  for (const host of rawHosts) {
    if (host.kind !== 'environment') continue
    let envId = (host.name ?? '').trim()
    if (typeof host.selector === 'string') {
      const match = host.selector.match(/--environment\s+([^\s]+)/)
      if (match?.[1]) {
        envId = match[1].trim()
      }
    }
    if (!envId) {
      envId = (host.id ?? '').trim()
    }
    if (!envId || seen.has(envId.toLowerCase())) continue
    seen.add(envId.toLowerCase())
    const platformTag = host.platform ? ` (${host.platform})` : ''
    options.push({
      id: envId,
      label: `${host.name || envId}${platformTag}`,
      isRemote: true,
      platform: host.platform ?? null
    })
  }

  return options
}

export function classifyWorktreeBucket(input: {
  isWorking: boolean
  dirtyCount: number | null
  aheadCount: number | null
  idleDays: number
  isRemote?: boolean
  isSquashMerged?: boolean
}): WorktreeBucket {
  if (input.isWorking) {
    return 'active'
  }
  if (input.isRemote || input.dirtyCount === null || input.aheadCount === null) {
    return 'remote'
  }
  if (input.dirtyCount > 0) {
    return input.idleDays >= DIRTY_ZOMBIE_IDLE_DAYS ? 'dirty_zombie' : 'active'
  }
  if (input.aheadCount > 0) {
    return input.isSquashMerged ? 'reclaimable' : 'ahead_branch'
  }
  return 'reclaimable'
}

export type RawPsAgent = {
  state?: string | null
  agentType?: string | null
  conversationName?: string | null
  displayName?: string | null
  taskTitle?: string | null
}

export type RawPsWorktree = {
  worktreeId?: string
  path?: string
  hostId?: string | null
  identity?: { executionHostId?: string | null } | null
  status?: string
  isActive?: boolean
  liveTerminalCount?: number
  lastActivityAt?: number
  lastOutputAt?: number
  agents?: RawPsAgent[]
}

/**
 * Strictly matches a target worktree's occupancy row in a `worktree ps` payload.
 * Never aliases across conflicting worktreeIds, and verifies local host identity when `!isRemote`.
 */
export function findStrictPsMatch(
  psWorktrees: readonly RawPsWorktree[] | undefined,
  targetId: string,
  targetPath: string,
  isRemote: boolean
): RawPsWorktree | undefined {
  if (!Array.isArray(psWorktrees) || psWorktrees.length === 0) {
    return undefined
  }
  const byId = psWorktrees.find((p) => p.worktreeId === targetId)
  const normTargetPath = normalizeFsPath(targetPath)
  const byPath = !byId
    ? psWorktrees.find(
        (p) =>
          (!p.worktreeId || p.worktreeId === targetId) &&
          Boolean(p.path) &&
          normalizeFsPath(p.path!) === normTargetPath
      )
    : undefined
  const matched = byId ?? byPath
  if (matched && !isRemote) {
    assertLocalWorktreeHost({
      id: matched.worktreeId ?? targetId,
      hostId: matched.hostId,
      identity: matched.identity
    })
  }
  return matched
}

export function evaluateOccupancy(
  ps: RawPsWorktree | undefined,
  dirtyCount: number | null,
  locale: SupportedLocale = 'en'
): WorktreeOccupancy {
  const m = getMessages(locale)
  if (!ps) {
    return {
      status: 'inactive',
      isWorking: false,
      liveTerminalCount: 0,
      activeSessionCount: 0,
      totalSessionCount: 0,
      sessions: [],
      conflict: false,
      conflictReason: null
    }
  }

  const rawAgents = Array.isArray(ps.agents) ? ps.agents : []
  const sessions: SessionSummary[] = rawAgents.map((agent, idx) => ({
    label:
      agent.conversationName ||
      agent.displayName ||
      agent.taskTitle ||
      `${agent.agentType || 'agent'} #${idx + 1}`,
    agentType: agent.agentType || 'agent',
    state: agent.state || 'unknown'
  }))

  const activeAgents = sessions.filter((s) => ACTIVE_AGENT_STATES.has(s.state.toLowerCase()))
  const activeSessionCount = activeAgents.length
  const liveTerminalCount = typeof ps.liveTerminalCount === 'number' ? ps.liveTerminalCount : 0
  const status = (ps.status || 'inactive').toLowerCase()
  const isWorking =
    status === 'working' ||
    status === 'permission' ||
    activeSessionCount > 0

  let conflict = false
  let conflictReason: string | null = null

  if (activeSessionCount >= 2) {
    conflict = true
    conflictReason = m.conflictActiveSessions(activeSessionCount)
  } else if (
    dirtyCount !== null &&
    dirtyCount > 0 &&
    ((activeSessionCount >= 1 && (sessions.length >= 2 || liveTerminalCount >= 1)) ||
      (liveTerminalCount >= 2 && sessions.length >= 1))
  ) {
    conflict = true
    conflictReason = m.conflictDirtyCrossOccupancy(dirtyCount)
  }

  return {
    status,
    isWorking,
    liveTerminalCount,
    activeSessionCount,
    totalSessionCount: sessions.length,
    sessions,
    conflict,
    conflictReason
  }
}

export function evaluateDeleteGuard(
  input: {
    isMainWorktree: boolean
    isWorking: boolean
  },
  locale: SupportedLocale = 'en'
): { canDelete: boolean; reason: string | null } {
  const m = getMessages(locale)
  if (input.isMainWorktree) {
    return { canDelete: false, reason: m.guardMainRootProtected }
  }
  if (input.isWorking) {
    return { canDelete: false, reason: m.guardActiveWorking }
  }
  return { canDelete: true, reason: null }
}

export function assertWorktreeDeleteAllowed(
  input: {
    isMainWorktree: boolean
    isWorking: boolean
    path?: string
  },
  locale: SupportedLocale = 'en'
): void {
  const guard = evaluateDeleteGuard(input, locale)
  if (!guard.canDelete) {
    const err = new Error(guard.reason || getMessages(locale).guardProtectedFallback) as Error & {
      code?: string
    }
    err.code = 'not_permitted'
    throw err
  }
}

export function classifyAppDataDir(
  dirName: string,
  locale: SupportedLocale = 'en'
): {
  cleanable: boolean
  protected: boolean
  note: string
} {
  const m = getMessages(locale)
  if (CLEANABLE_APPDATA_DIRS.has(dirName)) {
    return {
      cleanable: true,
      protected: false,
      note: m.cacheStatelessNote
    }
  }
  if (PROTECTED_APPDATA_DIRS.has(dirName)) {
    return {
      cleanable: false,
      protected: true,
      note: m.cacheProtectedNote
    }
  }
  return {
    cleanable: false,
    protected: true,
    note: m.cacheReadOnlyNote
  }
}

export function assertAppDataCleanAllowed(
  dirName: string,
  locale: SupportedLocale = 'en'
): void {
  const m = getMessages(locale)
  if (!dirName || dirName.includes('/') || dirName.includes('\\') || dirName.includes('..')) {
    const err = new Error(m.invalidDirName(dirName)) as Error & { code?: string }
    err.code = 'invalid_params'
    throw err
  }
  if (PROTECTED_APPDATA_DIRS.has(dirName) || !CLEANABLE_APPDATA_DIRS.has(dirName)) {
    const err = new Error(m.guardCacheNotWhitelisted(dirName)) as Error & { code?: string }
    err.code = 'not_permitted'
    throw err
  }
}

export function computeCounts(worktrees: readonly WorktreeItem[]): HygieneCounts {
  let total = 0
  let mainRoots = 0
  let reclaimable = 0
  let dirtyZombie = 0
  let aheadBranch = 0
  let active = 0
  let remote = 0
  let conflicts = 0
  for (const wt of worktrees) {
    if (wt.occupancy.conflict) conflicts += 1
    if (wt.isMainWorktree) {
      mainRoots += 1
      continue
    }
    total += 1
    if (wt.bucket === 'reclaimable') reclaimable += 1
    else if (wt.bucket === 'dirty_zombie') dirtyZombie += 1
    else if (wt.bucket === 'ahead_branch') aheadBranch += 1
    else if (wt.bucket === 'remote') remote += 1
    else active += 1
  }
  return {
    total,
    mainRoots,
    reclaimable,
    dirtyZombie,
    aheadBranch,
    active,
    remote,
    conflicts
  }
}

export function sortWorktrees(
  worktrees: readonly WorktreeItem[],
  sortBy: WorktreeSortBy
): WorktreeItem[] {
  return [...worktrees].sort((a, b) => {
    if (sortBy === 'size') {
      const sa = a.sizeBytes ?? -1
      const sb = b.sizeBytes ?? -1
      if (sb !== sa) return sb - sa
      return b.idleDays - a.idleDays
    }
    if (b.idleDays !== a.idleDays) return b.idleDays - a.idleDays
    return (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1)
  })
}

export function formatBytes(
  bytes: number | null | undefined,
  options?: { scanning?: boolean; locale?: SupportedLocale }
): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return options?.scanning ? getMessages(options.locale).calculatingSize : '—'
  }
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unitIdx = 0
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024
    unitIdx += 1
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIdx]}`
}

export function formatClockTime(tsMs: number | null | undefined): string {
  if (!tsMs || !Number.isFinite(tsMs)) {
    return '—'
  }
  const d = new Date(tsMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export const DEFAULT_BATCH_MIN_IDLE_DAYS = 1

export function isBatchReclaimEligible(wt: WorktreeItem): boolean {
  return (
    !wt.isRemote &&
    !wt.isMainWorktree &&
    !wt.pinned &&
    wt.bucket === 'reclaimable' &&
    wt.canDelete &&
    !wt.occupancy.isWorking
  )
}

export type SmartPreselectionResult = {
  selectedIds: string[]
  eligibleIds: string[]
  skippedFreshCount: number
  freshIds: string[]
}

export function computeSmartBatchPreselection(
  items: readonly WorktreeItem[],
  minIdleDays = DEFAULT_BATCH_MIN_IDLE_DAYS
): SmartPreselectionResult {
  const eligible = items.filter(isBatchReclaimEligible)
  const selectedIds: string[] = []
  const freshIds: string[] = []
  for (const wt of eligible) {
    if (wt.idleDays >= minIdleDays) {
      selectedIds.push(wt.id)
    } else {
      freshIds.push(wt.id)
    }
  }
  return {
    selectedIds,
    eligibleIds: eligible.map((wt) => wt.id),
    skippedFreshCount: freshIds.length,
    freshIds
  }
}

export type BatchSelectionSummary = {
  selectedCount: number
  knownBytes: number
  unknownCount: number
  formattedTotal: string
}

export function formatFreedSpaceSummary(
  knownBytes: number,
  unknownCount: number,
  locale: SupportedLocale = 'en'
): string {
  const m = getMessages(locale)
  if (unknownCount <= 0) {
    return formatBytes(Math.max(0, knownBytes), { locale })
  }
  if (knownBytes > 0) {
    return m.freedSpaceWithUnknown(formatBytes(knownBytes, { locale }), unknownCount)
  }
  return m.freedSpaceAllUnknown(unknownCount)
}

export function summarizeBatchSelection(
  items: readonly WorktreeItem[],
  selectedIds: ReadonlySet<string>,
  locale: SupportedLocale = 'en'
): BatchSelectionSummary {
  let selectedCount = 0
  let knownBytes = 0
  let unknownCount = 0
  for (const wt of items) {
    if (!selectedIds.has(wt.id) || !isBatchReclaimEligible(wt)) continue
    selectedCount += 1
    if (typeof wt.sizeBytes === 'number' && Number.isFinite(wt.sizeBytes)) {
      knownBytes += wt.sizeBytes
    } else {
      unknownCount += 1
    }
  }
  const formattedTotal =
    selectedCount === 0 ? '0 B' : formatFreedSpaceSummary(knownBytes, unknownCount, locale)
  return {
    selectedCount,
    knownBytes,
    unknownCount,
    formattedTotal
  }
}

export function evaluateBatchDeleteGuard(
  input: {
    environment: string
    existsInLiveList: boolean
    existsInLivePs?: boolean
    isMainWorktree: boolean
    isWorking: boolean
    dirtyCount: number | null
    aheadCount: number | null
    pinned?: boolean
    isSquashMerged?: boolean
  },
  locale: SupportedLocale = 'en'
): { allowed: boolean; reason: string | null } {
  const m = getMessages(locale)
  if (normalizeEnvironment(input.environment) !== 'local') {
    return { allowed: false, reason: m.batchRemoteUnsupported }
  }
  if (!input.existsInLiveList) {
    return { allowed: false, reason: m.batchWorktreeMissing }
  }
  if (input.isMainWorktree) {
    return { allowed: false, reason: m.guardMainRootProtected }
  }
  if (input.pinned) {
    return { allowed: false, reason: m.batchPinnedBlocked }
  }
  if (input.existsInLivePs === false) {
    return { allowed: false, reason: m.guardOccupancyUnknown }
  }
  const baseGuard = evaluateDeleteGuard(
    {
      isMainWorktree: input.isMainWorktree,
      isWorking: input.isWorking
    },
    locale
  )
  if (!baseGuard.canDelete) {
    return { allowed: false, reason: baseGuard.reason }
  }
  if (input.dirtyCount === null) {
    return { allowed: false, reason: m.batchGitStatusUnknown }
  }
  if (input.dirtyCount > 0) {
    return {
      allowed: false,
      reason: m.batchDirtyBlocked(input.dirtyCount)
    }
  }
  if (typeof input.aheadCount === 'number' && input.aheadCount > 0 && !input.isSquashMerged) {
    return {
      allowed: false,
      reason: m.batchAheadBlocked(input.aheadCount)
    }
  }
  return { allowed: true, reason: null }
}

// --- v0.3: Ghost prunable worktrees, Windows file-lock detection, Read-Only SQLite & Free Disk ---

export const ORCA_DB_LARGE_THRESHOLD_BYTES = 500 * 1024 * 1024
export const ORCA_LEGACY_JOURNAL_THRESHOLD_BYTES = 200 * 1024 * 1024
export const ORCA_LEGACY_JOURNAL_STALE_DAYS = 7
export const DEFAULT_LOW_DISK_WARNING_GB = 15

/**
 * Parses `git worktree list --porcelain` output and returns entries marked `prunable`.
 */
export function parseGitWorktreeListPorcelain(
  stdout: string,
  repoName: string,
  repoPath: string
): PrunableWorktreeEntry[] {
  const entries: PrunableWorktreeEntry[] = []
  const blocks = stdout.split(/\r?\n\r?\n/)
  for (const rawBlock of blocks) {
    const lines = rawBlock
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    if (lines.length === 0) continue

    let worktreePath = ''
    let prunableReason: string | null = null

    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length).trim()
      } else if (line === 'prunable') {
        prunableReason = 'gitdir file points to non-existent location'
      } else if (line.startsWith('prunable ')) {
        prunableReason = line.slice('prunable '.length).trim() || 'prunable'
      }
    }

    if (worktreePath && prunableReason !== null) {
      entries.push({
        repoName,
        repoPath,
        missingPath: worktreePath,
        reason: prunableReason
      })
    }
  }
  return entries
}

const TRANSIENT_FILE_LOCK_PATTERNS: readonly RegExp[] = [
  /\bEBUSY\b/i,
  /\bEPERM\b/i,
  /\bEACCES\b/i,
  /permission denied/i,
  /unable to unlink/i,
  /git_remove/i,
  /being used by another process/i,
  /directory not empty/i,
  /resource busy/i
]

export function isTransientFileLockError(err: unknown): boolean {
  const text =
    err instanceof Error
      ? `${err.message} ${String((err as { stderr?: unknown }).stderr ?? '')}`
      : String(err ?? '')
  return TRANSIENT_FILE_LOCK_PATTERNS.some((pattern) => pattern.test(text))
}

const ORCA_DB_FILE_PATTERN = /\.(db|db-wal|db-shm)$/i

export function isOrcaDatabaseFileName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return false
  return ORCA_DB_FILE_PATTERN.test(trimmed)
}

export function classifyOrcaDatabase(entry: {
  name: string
  sizeBytes: number
  idleDays: number
}): { isLegacyJournal: boolean; advisory: OrcaDatabaseAdvisory } {
  const isLegacyJournal = entry.name.toLowerCase() === 'agent-session-journal.db'
  if (
    isLegacyJournal &&
    entry.sizeBytes >= ORCA_LEGACY_JOURNAL_THRESHOLD_BYTES &&
    entry.idleDays >= ORCA_LEGACY_JOURNAL_STALE_DAYS
  ) {
    return { isLegacyJournal: true, advisory: 'stale_journal' }
  }
  if (entry.sizeBytes >= ORCA_DB_LARGE_THRESHOLD_BYTES) {
    return { isLegacyJournal, advisory: 'large' }
  }
  return { isLegacyJournal, advisory: 'none' }
}

export function isLowFreeDisk(
  freeDiskBytes: number | null | undefined,
  thresholdGB: number
): boolean {
  if (!Number.isFinite(thresholdGB) || thresholdGB <= 0) {
    return false
  }
  if (typeof freeDiskBytes !== 'number' || !Number.isFinite(freeDiskBytes) || freeDiskBytes < 0) {
    return false
  }
  return freeDiskBytes < thresholdGB * 1024 * 1024 * 1024
}
