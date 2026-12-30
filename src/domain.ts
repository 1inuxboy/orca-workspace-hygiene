import type {
  DirtyFileEntry,
  EnvironmentOption,
  HygieneCounts,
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

export function normalizeFsPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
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
  return normalized === 'local' ? [] : ['--environment', normalized]
}

export function parseHostListEnvironments(
  rawHosts: readonly RawHostEntry[] | undefined,
  localPlatform: string | null = null
): EnvironmentOption[] {
  const options: EnvironmentOption[] = []
  const seen = new Set<string>(['local'])

  const localEntry = Array.isArray(rawHosts)
    ? rawHosts.find((h) => h.kind === 'local')
    : undefined
  options.push({
    id: 'local',
    label: '本机',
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
    return 'ahead_branch'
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
  status?: string
  isActive?: boolean
  liveTerminalCount?: number
  lastActivityAt?: number
  lastOutputAt?: number
  agents?: RawPsAgent[]
}

export function evaluateOccupancy(
  ps: RawPsWorktree | undefined,
  dirtyCount: number | null
): WorktreeOccupancy {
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
    conflictReason = `${activeSessionCount} 个活跃会话并行占用同一工作区`
  } else if (
    dirtyCount !== null &&
    dirtyCount > 0 &&
    ((activeSessionCount >= 1 && (sessions.length >= 2 || liveTerminalCount >= 1)) ||
      (liveTerminalCount >= 2 && sessions.length >= 1))
  ) {
    conflict = true
    conflictReason = `存在 ${dirtyCount} 项未提交改动且被多会话/终端交叉占用`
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

export function evaluateDeleteGuard(input: {
  isMainWorktree: boolean
  isWorking: boolean
}): { canDelete: boolean; reason: string | null } {
  if (input.isMainWorktree) {
    return { canDelete: false, reason: '主仓 Root 受保护，禁止删除' }
  }
  if (input.isWorking) {
    return { canDelete: false, reason: '当前工作区处于活跃占用状态（working），禁止删除' }
  }
  return { canDelete: true, reason: null }
}

export function assertWorktreeDeleteAllowed(input: {
  isMainWorktree: boolean
  isWorking: boolean
  path?: string
}): void {
  const guard = evaluateDeleteGuard(input)
  if (!guard.canDelete) {
    const err = new Error(guard.reason || '禁止删除受保护的工作区') as Error & { code?: string }
    err.code = 'not_permitted'
    throw err
  }
}

export function classifyAppDataDir(dirName: string): {
  cleanable: boolean
  protected: boolean
  note: string
} {
  if (CLEANABLE_APPDATA_DIRS.has(dirName)) {
    return {
      cleanable: true,
      protected: false,
      note: '无状态缓存目录，可安全清理'
    }
  }
  if (PROTECTED_APPDATA_DIRS.has(dirName)) {
    return {
      cleanable: false,
      protected: true,
      note: '核心会话/凭证/历史目录，强保护永不触碰'
    }
  }
  return {
    cleanable: false,
    protected: true,
    note: '默认只读展示（非白名单缓存）'
  }
}

export function assertAppDataCleanAllowed(dirName: string): void {
  if (!dirName || dirName.includes('/') || dirName.includes('\\') || dirName.includes('..')) {
    const err = new Error(`非法目录名：${dirName}`) as Error & { code?: string }
    err.code = 'invalid_params'
    throw err
  }
  if (PROTECTED_APPDATA_DIRS.has(dirName) || !CLEANABLE_APPDATA_DIRS.has(dirName)) {
    const err = new Error(
      `安全护栏拦截：目录 "${dirName}" 不在无状态缓存白名单内，禁止清理`
    ) as Error & { code?: string }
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
  options?: { scanning?: boolean }
): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return options?.scanning ? '计算中…' : '—'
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
  unknownCount: number
): string {
  if (unknownCount <= 0) {
    return formatBytes(Math.max(0, knownBytes))
  }
  if (knownBytes > 0) {
    return `${formatBytes(knownBytes)}（另有 ${unknownCount} 项未知）`
  }
  return `含 ${unknownCount} 项未知体积`
}

export function summarizeBatchSelection(
  items: readonly WorktreeItem[],
  selectedIds: ReadonlySet<string>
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
    selectedCount === 0 ? '0 B' : formatFreedSpaceSummary(knownBytes, unknownCount)
  return {
    selectedCount,
    knownBytes,
    unknownCount,
    formattedTotal
  }
}

export function evaluateBatchDeleteGuard(input: {
  environment: string
  existsInLiveList: boolean
  isMainWorktree: boolean
  isWorking: boolean
  dirtyCount: number | null
  aheadCount: number | null
}): { allowed: boolean; reason: string | null } {
  if (normalizeEnvironment(input.environment) !== 'local') {
    return { allowed: false, reason: '远端环境不支持批量一键回收，请逐项核验后删除' }
  }
  if (!input.existsInLiveList) {
    return { allowed: false, reason: '工作区已不存在或已被移除，已跳过' }
  }
  const baseGuard = evaluateDeleteGuard({
    isMainWorktree: input.isMainWorktree,
    isWorking: input.isWorking
  })
  if (!baseGuard.canDelete) {
    return { allowed: false, reason: baseGuard.reason }
  }
  if (input.dirtyCount === null) {
    return { allowed: false, reason: '无法确认工作区 Git 状态，安全拦截批量回收' }
  }
  if (input.dirtyCount > 0) {
    return {
      allowed: false,
      reason: `工作区存在 ${input.dirtyCount} 项未提交改动（Dirty），已移出批量回收保护范围`
    }
  }
  if (typeof input.aheadCount === 'number' && input.aheadCount > 0) {
    return {
      allowed: false,
      reason: `工作区存在 ${input.aheadCount} 个未推送提交（Ahead），已移出批量回收保护范围`
    }
  }
  return { allowed: true, reason: null }
}
