import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import type { CommandRunner } from './cli.ts'
import {
  type RawPsWorktree,
  assertLocalWorktreeHost,
  deriveRepoName,
  evaluateOccupancy,
  findStrictPsMatch,
  normalizeFsPath,
  parseGitPorcelain,
  stripRefsHeads
} from './domain.ts'
import { detectWslTarget, isValidWslDistroName } from './wsl-git.ts'

export type ReintegrateMode = 'ff-only' | 'merge' | 'squash'

export type ReintegrateBlockReasonCode =
  | 'no_parent'
  | 'same_branch'
  | 'detached_head'
  | 'child_dirty'
  | 'parent_dirty'
  | 'child_active'
  | 'parent_active'
  | 'parent_missing'
  | 'remote_unsupported'
  | 'cross_repo'
  | 'stale_preview'
  | 'merge_conflict'
  | 'not_ff_possible'
  | 'nothing_to_merge'
  | 'git_error'

export type ReintegrateWorktreeRef = {
  id: string
  repoId?: string | null
  path: string
  branch: string
  displayName: string
  isMainWorktree: boolean
  isRemote?: boolean
  parentWorktreeId?: string | null
  baseRef?: string | null
  isWorking?: boolean
  occupancyVerified?: boolean
  wslDistro?: string | null
}

export type ParentResolution = {
  childId: string
  parentWorktreeId: string | null
  parentPath: string | null
  parentBranch: string | null
  parentDisplayName: string | null
  parentIsWorking: boolean
  source: 'orca_parent_id' | 'main_worktree_fallback' | 'none'
}

export type ReintegratePreview = {
  ok: boolean
  childId: string
  childPath: string
  childBranch: string
  childHeadSha?: string | null
  parentWorktreeId: string | null
  parentPath: string | null
  parentBranch: string | null
  parentDisplayName: string | null
  parentHeadSha?: string | null
  aheadCount: number
  behindCount: number
  childDirtyCount: number
  parentDirtyCount: number
  childActive: boolean
  parentActive: boolean
  canFastForward: boolean
  hasConflicts: boolean
  conflictFiles: string[]
  dryRunMethod: 'merge-tree-write-tree' | 'merge-tree-legacy' | 'skipped'
  supportedModes: ReintegrateMode[]
  blockedReasons: Array<{ code: ReintegrateBlockReasonCode; message: string }>
}

export type ReintegrateExecuteInput = {
  child: ReintegrateWorktreeRef
  parent: ReintegrateWorktreeRef
  mode: ReintegrateMode
  squashMessage?: string
  cleanupChildAfterMerge?: boolean
  deleteChildBranch?: boolean
  expectedParentId?: string | null
  expectedChildHeadSha?: string | null
  expectedParentHeadSha?: string | null
}

export type ReintegrateExecuteResult = {
  ok: boolean
  mode: ReintegrateMode
  childId: string
  parentWorktreeId: string
  childBranch: string
  parentBranch: string
  mergedCommitSha: string | null
  childCleanedUp: boolean
  branchDeleted: boolean | null
  blockedCode?: ReintegrateBlockReasonCode
  conflictFiles?: string[]
  detail: string
}

export type ReintegrateRunner = Pick<CommandRunner, 'runGit' | 'runOrcaJson'>

const HEX_OID_RE = /^[0-9a-f]{40,64}$/i
const STAGE_LINE_RE = /^[0-7]{6}\s+[0-9a-f]{40,64}\s+[123]\t(.+)$/
const LEGACY_ENTRY_RE = /^\s+(base|our|their|result)\s+[0-7]{6}\s+([0-9a-f]{40,64})\s+(.+)$/
const LEGACY_HEADERS = new Set([
  'changed in both',
  'added in both',
  'removed in remote',
  'removed in local',
  'added in remote',
  'added in local',
  'removed in both',
  'merged'
])

function normalizeBranchName(branch: string | null | undefined): string {
  const trimmed = (branch ?? '').trim()
  if (!trimmed) return '(detached)'
  const stripped = stripRefsHeads(trimmed).trim()
  if (!stripped || stripped === 'HEAD' || stripped === '(detached)') {
    return '(detached)'
  }
  return stripped
}

function normalizeBaseRefName(baseRef: string | null | undefined): string | null {
  const trimmed = (baseRef ?? '').trim()
  if (!trimmed) return null
  const stripped = trimmed
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/[^/]+\//, '')
    .replace(/^origin\//, '')
    .trim()
  return stripped || null
}

function isDetachedBranch(branch: string | null | undefined): boolean {
  const normalized = normalizeBranchName(branch)
  return (
    normalized === '(detached)' ||
    normalized === 'HEAD' ||
    /^detached\b/i.test(normalized) ||
    /^\(head detached/i.test(normalized) ||
    /^\(no branch/i.test(normalized)
  )
}

function isSafeGitBranchName(branch: string): boolean {
  if (!branch || isDetachedBranch(branch)) return false
  if (branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')) {
    return false
  }
  if (branch.endsWith('.lock') || branch.includes('..') || branch.includes('@{')) {
    return false
  }
  if (/[\x00-\x1f\x7f\s~^:?*\\[]/.test(branch)) {
    return false
  }
  return true
}

function extractRepoKey(wt: ReintegrateWorktreeRef): string | null {
  if (wt.repoId && wt.repoId.trim()) {
    return wt.repoId.trim()
  }
  const sepIdx = wt.id.indexOf('::')
  if (sepIdx > 0) {
    const prefix = wt.id.slice(0, sepIdx).trim()
    if (prefix) return prefix
  }
  return null
}

function isSameWorktree(a: ReintegrateWorktreeRef, b: ReintegrateWorktreeRef): boolean {
  return a.id === b.id || normalizeFsPath(a.path) === normalizeFsPath(b.path)
}

function isMissingPathError(stderr: string): boolean {
  return /enoent|no such file or directory|cannot find the path|cannot change to|unable to read current working directory|not a git repository/i.test(
    stderr
  )
}

function isMergeTreeWriteTreeUnsupported(res: { exitCode: number; stderr: string; stdout: string }): boolean {
  if (res.exitCode === 0) return false
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode === 129) return true
  return /unknown option|unrecognized option|usage:\s*git merge-tree\s+<base-tree>/i.test(combined)
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.replace(/\r$/, '').trim()
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return trimmed
  }
  const inner = trimmed.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]
      if (next >= '0' && next <= '7') {
        const oct = inner.slice(i + 1, i + 4)
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(Number.parseInt(oct, 8))
          i += 3
          continue
        }
      }
      i += 1
      switch (next) {
        case 't':
          bytes.push(0x09)
          break
        case 'n':
          bytes.push(0x0a)
          break
        case 'r':
          bytes.push(0x0d)
          break
        case '"':
          bytes.push(0x22)
          break
        case '\\':
          bytes.push(0x5c)
          break
        default: {
          const encoded = Buffer.from(next, 'utf8')
          for (const b of encoded) bytes.push(b)
          break
        }
      }
    } else {
      const encoded = Buffer.from(ch, 'utf8')
      for (const b of encoded) bytes.push(b)
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

function extractConflictPathsFromMessages(text: string): string[] {
  const files = new Set<string>()
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('CONFLICT')) continue

    const mergeIn = line.match(/^CONFLICT\s*\([^)]+\):\s*Merge conflict in\s+(.+)$/)
    if (mergeIn?.[1]) {
      files.add(unquoteGitPath(mergeIn[1]))
      continue
    }

    const binary = line.match(/^CONFLICT\s*\([^)]+\):\s*Cannot merge binary files:\s+(.+?)(?:\s+\([^)]+\))?$/)
    if (binary?.[1]) {
      files.add(unquoteGitPath(binary[1]))
      continue
    }

    const modDel = line.match(/^CONFLICT\s*\((?:modify\/delete|rename\/delete)\):\s+(.+?)\s+deleted in\b/)
    if (modDel?.[1]) {
      files.add(unquoteGitPath(modDel[1]))
      continue
    }

    const dirFile = line.match(
      /^CONFLICT\s*\((?:file\/directory|directory\/file)\):\s*(?:directory in the way of\s+|There is a directory with name\s+)(.+?)\s+(?:from|in)\b/
    )
    if (dirFile?.[1]) {
      files.add(unquoteGitPath(dirFile[1]))
      continue
    }

    const renameRename = line.match(/^CONFLICT\s*\(rename\/rename\):\s*(?:Rename\s+)?(.+?)(?:->|\s+renamed\s+)/)
    if (renameRename?.[1]) {
      files.add(unquoteGitPath(renameRename[1]))
    }
  }
  return Array.from(files)
}

function parseLegacyMergeTreeOutput(stdout: string): {
  isLegacyOutput: boolean
  hasConflicts: boolean
  conflictFiles: string[]
} {
  const lines = stdout.split(/\r?\n/)
  let isLegacyOutput = false
  let currentHeader: string | null = null
  let currentFile: string | null = null
  let baseOid: string | null = null
  let ourOid: string | null = null
  let theirOid: string | null = null
  let sawStartMarker = false
  let sawEndMarker = false
  let hasConflicts = false
  const conflictFiles = new Set<string>()

  const flushSection = () => {
    if (!currentHeader) return
    const hasMarkers = sawStartMarker && sawEndMarker
    let sectionConflicted = hasMarkers

    if (!sectionConflicted && currentHeader === 'added in both') {
      if (ourOid && theirOid && ourOid !== theirOid) {
        sectionConflicted = true
      }
    } else if (!sectionConflicted && currentHeader === 'removed in remote') {
      if (baseOid && ourOid && baseOid !== ourOid) {
        sectionConflicted = true
      }
    } else if (!sectionConflicted && currentHeader === 'removed in local') {
      if (baseOid && theirOid && baseOid !== theirOid) {
        sectionConflicted = true
      }
    }

    if (sectionConflicted) {
      hasConflicts = true
      if (currentFile) {
        conflictFiles.add(currentFile)
      }
    }
  }

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    if (LEGACY_HEADERS.has(line)) {
      flushSection()
      isLegacyOutput = true
      currentHeader = line
      currentFile = null
      baseOid = null
      ourOid = null
      theirOid = null
      sawStartMarker = false
      sawEndMarker = false
      continue
    }

    if (!currentHeader) continue

    const entryMatch = line.match(LEGACY_ENTRY_RE)
    if (entryMatch) {
      const slot = entryMatch[1]
      const oid = entryMatch[2]
      const filePath = unquoteGitPath(entryMatch[3])
      if (!currentFile && filePath) currentFile = filePath
      if (slot === 'base') baseOid = oid
      else if (slot === 'our') ourOid = oid
      else if (slot === 'their') theirOid = oid
      continue
    }

    if (/^\+?<{7}(?:\s|$)/.test(line)) {
      sawStartMarker = true
    } else if (/^\+?>{7}(?:\s|$)/.test(line)) {
      sawEndMarker = true
    }
  }

  flushSection()

  return {
    isLegacyOutput,
    hasConflicts,
    conflictFiles: Array.from(conflictFiles)
  }
}

function formatConflictBlockedMessage(conflictFiles: readonly string[]): string {
  if (conflictFiles.length === 0) {
    return 'Merge dry-run detected conflicts. Resolve conflicts manually in Git before reintegrating.'
  }
  const sample = conflictFiles.slice(0, 3).join(', ')
  const suffix = conflictFiles.length > 3 ? ` (+${conflictFiles.length - 3} more)` : ''
  return `Merge dry-run detected ${conflictFiles.length} conflicting file(s): ${sample}${suffix}. Resolve conflicts manually in Git before reintegrating.`
}

function formatErrorSnippet(stderr: string, stdout = ''): string {
  const raw = stderr.trim() || stdout.trim()
  if (!raw) return 'unknown git error'
  return raw.split(/\r?\n/)[0].trim().slice(0, 220)
}

export function resolveParentWorktree(
  child: ReintegrateWorktreeRef,
  allWorktrees: readonly ReintegrateWorktreeRef[]
): ParentResolution {
  const explicitParentId = child.parentWorktreeId?.trim() || null
  if (explicitParentId) {
    if (explicitParentId === child.id) {
      return {
        childId: child.id,
        parentWorktreeId: null,
        parentPath: null,
        parentBranch: null,
        parentDisplayName: null,
        parentIsWorking: false,
        source: 'none'
      }
    }

    const explicitMatch = allWorktrees.find(
      (w) => w.id === explicitParentId && !isSameWorktree(w, child)
    )
    if (explicitMatch) {
      return {
        childId: child.id,
        parentWorktreeId: explicitMatch.id,
        parentPath: explicitMatch.path,
        parentBranch: normalizeBranchName(explicitMatch.branch),
        parentDisplayName: explicitMatch.displayName,
        parentIsWorking: Boolean(explicitMatch.isWorking),
        source: 'orca_parent_id'
      }
    }

    // Explicit parentWorktreeId was recorded by Orca, but the parent worktree is missing.
    return {
      childId: child.id,
      parentWorktreeId: explicitParentId,
      parentPath: null,
      parentBranch: null,
      parentDisplayName: null,
      parentIsWorking: false,
      source: 'orca_parent_id'
    }
  }

  if (child.isMainWorktree) {
    return {
      childId: child.id,
      parentWorktreeId: null,
      parentPath: null,
      parentBranch: null,
      parentDisplayName: null,
      parentIsWorking: false,
      source: 'none'
    }
  }

  const childRepoKey = extractRepoKey(child)
  const childIsRemote = Boolean(child.isRemote)

  const sameRepoMainCandidates = allWorktrees.filter((w) => {
    if (!w.isMainWorktree) return false
    if (isSameWorktree(w, child)) return false
    if (Boolean(w.isRemote) !== childIsRemote) return false
    const candidateRepoKey = extractRepoKey(w)
    if (childRepoKey !== null) {
      return candidateRepoKey === childRepoKey
    }
    return candidateRepoKey === null
  })

  let chosen: ReintegrateWorktreeRef | null = null
  if (sameRepoMainCandidates.length === 1) {
    chosen = sameRepoMainCandidates[0]
  } else if (sameRepoMainCandidates.length > 1) {
    const childRepoName = deriveRepoName(null, child.path).toLowerCase()
    const byRepoName = sameRepoMainCandidates.filter(
      (w) => deriveRepoName(null, w.path).toLowerCase() === childRepoName
    )
    if (byRepoName.length === 1) {
      chosen = byRepoName[0]
    } else {
      const normalizedBase = normalizeBaseRefName(child.baseRef)
      if (normalizedBase) {
        const byBase = (byRepoName.length > 0 ? byRepoName : sameRepoMainCandidates).filter(
          (w) => normalizeBranchName(w.branch) === normalizedBase
        )
        if (byBase.length === 1) {
          chosen = byBase[0]
        }
      }
    }
  }

  if (!chosen) {
    return {
      childId: child.id,
      parentWorktreeId: null,
      parentPath: null,
      parentBranch: null,
      parentDisplayName: null,
      parentIsWorking: false,
      source: 'none'
    }
  }

  return {
    childId: child.id,
    parentWorktreeId: chosen.id,
    parentPath: chosen.path,
    parentBranch: normalizeBranchName(chosen.branch),
    parentDisplayName: chosen.displayName,
    parentIsWorking: Boolean(chosen.isWorking),
    source: 'main_worktree_fallback'
  }
}

export function parseMergeTreeConflicts(
  stdout: string,
  stderr: string,
  exitCode: number
): { hasConflicts: boolean; conflictFiles: string[] } {
  const trimmedStdout = stdout.trim()
  const trimmedStderr = stderr.trim()

  if (exitCode === 0) {
    if (!trimmedStdout || HEX_OID_RE.test(trimmedStdout)) {
      return { hasConflicts: false, conflictFiles: [] }
    }

    const legacy = parseLegacyMergeTreeOutput(stdout)
    if (legacy.isLegacyOutput) {
      return {
        hasConflicts: legacy.hasConflicts,
        conflictFiles: legacy.conflictFiles
      }
    }

    const msgFiles = extractConflictPathsFromMessages(`${stdout}\n${stderr}`)
    if (msgFiles.length > 0 || /^CONFLICT\s*\(/m.test(stdout) || /^CONFLICT\s*\(/m.test(stderr)) {
      return { hasConflicts: true, conflictFiles: msgFiles }
    }
    return { hasConflicts: false, conflictFiles: [] }
  }

  if (exitCode !== 1) {
    // Non-1 error codes (e.g. 128 fatal error, 129 usage error) are not merge conflicts.
    return { hasConflicts: false, conflictFiles: [] }
  }

  // Defensive check: exitCode === 1 with empty stdout and fatal/usage stderr is an error, not a conflict.
  if (
    !trimmedStdout &&
    /^(?:fatal:|error:|usage:)/im.test(trimmedStderr) &&
    !/CONFLICT\s*\(/i.test(trimmedStderr)
  ) {
    return { hasConflicts: false, conflictFiles: [] }
  }

  const conflictFiles = new Set<string>()
  const lines = stdout.split(/\r?\n/)

  // 1. Authoritative unmerged stage entries from `git merge-tree --write-tree`.
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    const match = line.match(STAGE_LINE_RE)
    if (match?.[1]) {
      conflictFiles.add(unquoteGitPath(match[1]))
    }
  }

  // 2. `--name-only` header lines (between leading tree OID and first blank line).
  if (conflictFiles.size === 0 && lines.length > 1 && HEX_OID_RE.test(lines[0].trim())) {
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i].replace(/\r$/, '')
      if (line.trim() === '') break
      if (
        line.startsWith('CONFLICT') ||
        line.startsWith('Auto-merging ') ||
        line.startsWith('fatal:') ||
        line.startsWith('error:')
      ) {
        break
      }
      const unquoted = unquoteGitPath(line)
      if (unquoted) {
        conflictFiles.add(unquoted)
      }
    }
  }

  // 3. Fallback: parse `CONFLICT (...)` informational lines if stage/name-only entries were absent.
  if (conflictFiles.size === 0) {
    for (const file of extractConflictPathsFromMessages(`${stdout}\n${stderr}`)) {
      conflictFiles.add(file)
    }
  }

  return {
    hasConflicts: true,
    conflictFiles: Array.from(conflictFiles)
  }
}

function parseHeadSha(stdout: string): string | null {
  const raw = stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(raw) ? raw : null
}

function normalizePosixPathCaseSensitive(p: string): string {
  const normalized = path.posix.normalize(p.replace(/\\/g, '/'))
  if (normalized === '/') return '/'
  return normalized.replace(/\/+$/, '') || '/'
}

function resolveHostFsPathForGit(worktreePath: string, wslDistro?: string | null): string {
  const wsl = detectWslTarget(worktreePath, wslDistro)
  if (
    process.platform === 'win32' &&
    wsl.isWsl &&
    wsl.distro &&
    wsl.linuxPath &&
    isValidWslDistroName(wsl.distro) &&
    wsl.linuxPath.startsWith('/')
  ) {
    const trimmed = wsl.linuxPath.replace(/^\/+/, '').replace(/\//g, '\\')
    return trimmed
      ? `\\\\wsl.localhost\\${wsl.distro}\\${trimmed}`
      : `\\\\wsl.localhost\\${wsl.distro}`
  }
  return worktreePath
}

async function pathExistsOnDisk(fsPath: string): Promise<boolean> {
  try {
    await fsp.lstat(fsPath)
    return true
  } catch {
    return false
  }
}

/**
 * Host- and case-aware canonicalization of `git rev-parse --git-common-dir`:
 * - WSL checkouts -> `wsl:<distro.toLowerCase()>:<case-sensitive-linux-path>`
 * - Windows drive / non-WSL UNC -> `win:<lowercased-windows-path>`
 * - Native POSIX -> `posix:<case-sensitive-posix-path>`
 * Never folds distinct POSIX/WSL cases (`/home/dev/Repo` vs `/home/dev/repo`) or distinct WSL distros.
 */
export function normalizeCommonDir(
  rawOut: string,
  worktreePath: string,
  wslDistro?: string | null
): string {
  const firstLine = rawOut.trim().split(/\r?\n/)[0]?.trim() ?? ''
  if (!firstLine) return ''

  const wtWsl = detectWslTarget(worktreePath, wslDistro)
  const outWsl = detectWslTarget(firstLine, null)

  if (outWsl.isWsl && outWsl.distro && outWsl.linuxPath) {
    return `wsl:${outWsl.distro.toLowerCase()}:${normalizePosixPathCaseSensitive(outWsl.linuxPath)}`
  }
  if (wtWsl.isWsl && wtWsl.distro && wtWsl.linuxPath) {
    const resolvedLinux = firstLine.startsWith('/')
      ? normalizePosixPathCaseSensitive(firstLine)
      : normalizePosixPathCaseSensitive(path.posix.resolve(wtWsl.linuxPath, firstLine))
    return `wsl:${wtWsl.distro.toLowerCase()}:${resolvedLinux}`
  }

  const isWinAbs =
    /^[a-zA-Z]:[\\/]/.test(firstLine) ||
    firstLine.startsWith('\\\\') ||
    firstLine.startsWith('//')
  const isWtWin =
    /^[a-zA-Z]:[\\/]/.test(worktreePath) ||
    worktreePath.startsWith('\\\\') ||
    worktreePath.startsWith('//')

  if (isWinAbs) {
    return `win:${normalizeFsPath(firstLine)}`
  }
  if (firstLine.startsWith('/')) {
    return `posix:${normalizePosixPathCaseSensitive(firstLine)}`
  }
  if (isWtWin) {
    return `win:${normalizeFsPath(path.win32.resolve(worktreePath, firstLine))}`
  }
  return `posix:${normalizePosixPathCaseSensitive(path.posix.resolve(worktreePath, firstLine))}`
}

async function resolveCanonicalGitCommonDir(
  worktreePath: string,
  runner: Pick<CommandRunner, 'runGit'>,
  wslDistro?: string | null
): Promise<{ ok: true; commonDir: string } | { ok: false; error: string }> {
  const absRes = await runner.runGit(
    worktreePath,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    8_000
  )
  if (absRes.exitCode === 0 && absRes.stdout.trim()) {
    return { ok: true, commonDir: normalizeCommonDir(absRes.stdout, worktreePath, wslDistro) }
  }
  // Fallback for Git < 2.31 where --path-format=absolute is unsupported.
  const relRes = await runner.runGit(worktreePath, ['rev-parse', '--git-common-dir'], 8_000)
  if (relRes.exitCode === 0 && relRes.stdout.trim()) {
    return { ok: true, commonDir: normalizeCommonDir(relRes.stdout, worktreePath, wslDistro) }
  }
  return {
    ok: false,
    error: formatErrorSnippet(
      relRes.stderr || absRes.stderr,
      relRes.stdout || absRes.stdout
    )
  }
}

async function checkSquashMsgExistsOnDisk(
  worktreePath: string,
  wslDistro: string | null | undefined,
  runner: Pick<CommandRunner, 'runGit'>
): Promise<{ status: 'exists' } | { status: 'absent' } | { status: 'unreadable'; reason: string }> {
  const hostWt = resolveHostFsPathForGit(worktreePath, wslDistro)
  if (!(await pathExistsOnDisk(hostWt))) {
    return {
      status: 'unreadable',
      reason: `parent worktree path is unreadable on host filesystem (${hostWt})`
    }
  }
  const gpRes = await runner.runGit(worktreePath, ['rev-parse', '--git-path', 'SQUASH_MSG'], 8_000)
  if (gpRes.exitCode !== 0) {
    return {
      status: 'unreadable',
      reason: `git rev-parse --git-path SQUASH_MSG failed (${formatErrorSnippet(gpRes.stderr, gpRes.stdout)})`
    }
  }
  const relOrAbs = gpRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
  if (!relOrAbs) {
    return { status: 'unreadable', reason: 'git rev-parse --git-path SQUASH_MSG returned empty path' }
  }
  const wtWsl = detectWslTarget(worktreePath, wslDistro)
  let resolvedHost: string
  if (wtWsl.isWsl && wtWsl.distro && wtWsl.linuxPath) {
    const linuxTarget = relOrAbs.startsWith('/')
      ? relOrAbs
      : path.posix.resolve(wtWsl.linuxPath, relOrAbs)
    resolvedHost = resolveHostFsPathForGit(linuxTarget, wtWsl.distro)
  } else if (path.isAbsolute(relOrAbs)) {
    resolvedHost = relOrAbs
  } else {
    resolvedHost = path.resolve(hostWt, relOrAbs)
  }
  try {
    const parentGitDirStat = await fsp.stat(path.dirname(resolvedHost))
    if (!parentGitDirStat.isDirectory()) {
      return { status: 'unreadable', reason: `parent .git directory is not a directory (${path.dirname(resolvedHost)})` }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { status: 'unreadable', reason: `parent .git directory is unreadable (${msg})` }
  }
  try {
    await fsp.lstat(resolvedHost)
    return { status: 'exists' }
  } catch (err) {
    const code = (err as { code?: string })?.code
    if (code === 'ENOENT') {
      return { status: 'absent' }
    }
    const msg = err instanceof Error ? err.message : String(err)
    return { status: 'unreadable', reason: `failed to stat SQUASH_MSG (${msg})` }
  }
}

async function detectPreExistingInProgressGitOps(
  parentPath: string,
  wslDistro: string | null | undefined,
  runner: Pick<CommandRunner, 'runGit'>
): Promise<{ ops: string[]; unreadableReason: string | null }> {
  const [mergeHead, cherryPickHead, rebaseHead, squashMsg] = await Promise.all([
    runner.runGit(parentPath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], 8_000),
    runner.runGit(parentPath, ['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], 8_000),
    runner.runGit(parentPath, ['rev-parse', '-q', '--verify', 'REBASE_HEAD'], 8_000),
    checkSquashMsgExistsOnDisk(parentPath, wslDistro, runner)
  ])
  const ops: string[] = []
  if (mergeHead.exitCode === 0 && parseHeadSha(mergeHead.stdout)) ops.push('MERGE_HEAD')
  if (cherryPickHead.exitCode === 0 && parseHeadSha(cherryPickHead.stdout)) {
    ops.push('CHERRY_PICK_HEAD')
  }
  if (rebaseHead.exitCode === 0 && parseHeadSha(rebaseHead.stdout)) ops.push('REBASE_HEAD')
  if (squashMsg.status === 'exists') ops.push('SQUASH_MSG')

  if (mergeHead.exitCode !== 0 && mergeHead.exitCode !== 1) {
    return { ops, unreadableReason: `unable to inspect MERGE_HEAD (${formatErrorSnippet(mergeHead.stderr, mergeHead.stdout)})` }
  }
  if (cherryPickHead.exitCode !== 0 && cherryPickHead.exitCode !== 1) {
    return { ops, unreadableReason: `unable to inspect CHERRY_PICK_HEAD (${formatErrorSnippet(cherryPickHead.stderr, cherryPickHead.stdout)})` }
  }
  if (rebaseHead.exitCode !== 0 && rebaseHead.exitCode !== 1) {
    return { ops, unreadableReason: `unable to inspect REBASE_HEAD (${formatErrorSnippet(rebaseHead.stderr, rebaseHead.stdout)})` }
  }
  if (squashMsg.status === 'unreadable') {
    return { ops, unreadableReason: squashMsg.reason }
  }
  return { ops, unreadableReason: null }
}

export async function previewReintegrate(
  child: ReintegrateWorktreeRef,
  allWorktrees: readonly ReintegrateWorktreeRef[],
  runner: Pick<CommandRunner, 'runGit'>
): Promise<ReintegratePreview> {
  const childBranch = normalizeBranchName(child.branch)
  const resolution = resolveParentWorktree(child, allWorktrees)
  const parentRef = resolution.parentWorktreeId
    ? allWorktrees.find((w) => w.id === resolution.parentWorktreeId) ?? null
    : null

  const blockedReasons: Array<{ code: ReintegrateBlockReasonCode; message: string }> = []
  const addBlock = (code: ReintegrateBlockReasonCode, message: string) => {
    if (!blockedReasons.some((b) => b.code === code)) {
      blockedReasons.push({ code, message })
    }
  }

  const baseResult = (overrides?: Partial<ReintegratePreview>): ReintegratePreview => ({
    ok: blockedReasons.length === 0,
    childId: child.id,
    childPath: child.path,
    childBranch,
    childHeadSha: null,
    parentWorktreeId: resolution.parentWorktreeId,
    parentPath: resolution.parentPath,
    parentBranch: resolution.parentBranch,
    parentDisplayName: resolution.parentDisplayName,
    parentHeadSha: null,
    aheadCount: 0,
    behindCount: 0,
    childDirtyCount: 0,
    parentDirtyCount: 0,
    childActive: Boolean(child.isWorking),
    parentActive: resolution.parentIsWorking,
    canFastForward: false,
    hasConflicts: false,
    conflictFiles: [],
    dryRunMethod: 'skipped',
    supportedModes: [],
    blockedReasons,
    ...overrides
  })

  if (child.isRemote || parentRef?.isRemote) {
    addBlock(
      'remote_unsupported',
      'Local Git reintegration is unavailable for remote Orca environments.'
    )
    return baseResult()
  }

  if (resolution.source === 'none') {
    addBlock(
      'no_parent',
      child.isMainWorktree
        ? 'Main root worktree has no parent worktree to reintegrate into.'
        : 'No parent worktree could be resolved for this worktree.'
    )
    return baseResult()
  }

  if (!resolution.parentPath || !resolution.parentWorktreeId) {
    addBlock(
      'parent_missing',
      `Parent worktree '${resolution.parentWorktreeId ?? 'unknown'}' is missing or no longer registered.`
    )
    return baseResult()
  }

  const parentPath = resolution.parentPath
  const parentBranch = resolution.parentBranch ?? '(detached)'

  if (isDetachedBranch(child.branch) || isDetachedBranch(parentBranch)) {
    const which = isDetachedBranch(child.branch) ? 'Child' : 'Parent'
    addBlock(
      'detached_head',
      `${which} worktree is in detached HEAD state. Check out a named branch before reintegrating.`
    )
    return baseResult()
  }

  if (!isSafeGitBranchName(childBranch) || !isSafeGitBranchName(parentBranch)) {
    addBlock('git_error', 'Invalid Git branch name detected; refusing to invoke Git.')
    return baseResult()
  }

  if (childBranch === parentBranch || normalizeFsPath(child.path) === normalizeFsPath(parentPath)) {
    addBlock(
      'same_branch',
      `Child and parent worktrees are on the same branch ('${childBranch}').`
    )
    return baseResult()
  }

  if (child.occupancyVerified === false) {
    addBlock(
      'git_error',
      'Live occupancy for child worktree could not be confirmed (omitted from worktree ps); reintegration blocked for safety.'
    )
  }

  if (parentRef?.occupancyVerified === false) {
    addBlock(
      'git_error',
      'Live occupancy for parent worktree could not be confirmed (omitted from worktree ps); reintegration blocked for safety.'
    )
  }

  if (Boolean(child.isWorking)) {
    addBlock(
      'child_active',
      'Child worktree has an active session running. Wait for it to finish before reintegrating.'
    )
  }

  if (resolution.parentIsWorking) {
    addBlock(
      'parent_active',
      'Parent worktree has an active session running. Wait for it to finish before reintegrating.'
    )
  }

  const [
    childStatusRes,
    parentStatusRes,
    childCommonRes,
    parentCommonRes,
    childHeadRes,
    parentHeadRes,
    childInProgressOps,
    parentInProgressOps
  ] = await Promise.all([
    runner.runGit(child.path, ['status', '--porcelain'], 10_000),
    runner.runGit(parentPath, ['status', '--porcelain'], 10_000),
    resolveCanonicalGitCommonDir(child.path, runner, child.wslDistro),
    resolveCanonicalGitCommonDir(parentPath, runner, parentRef?.wslDistro),
    runner.runGit(child.path, ['rev-parse', 'HEAD'], 8_000),
    runner.runGit(parentPath, ['rev-parse', 'HEAD'], 8_000),
    detectPreExistingInProgressGitOps(child.path, child.wslDistro, runner),
    detectPreExistingInProgressGitOps(parentPath, parentRef?.wslDistro, runner)
  ])

  const childHeadSha = childHeadRes.exitCode === 0 ? parseHeadSha(childHeadRes.stdout) : null
  const parentHeadSha = parentHeadRes.exitCode === 0 ? parseHeadSha(parentHeadRes.stdout) : null

  if (childInProgressOps.ops.length > 0) {
    addBlock(
      'git_error',
      `Child worktree already has an in-progress Git operation (${childInProgressOps.ops.join(', ')}); finish or abort it before reintegrating.`
    )
  }
  if (parentInProgressOps.ops.length > 0) {
    addBlock(
      'git_error',
      `Parent worktree already has an in-progress Git operation (${parentInProgressOps.ops.join(', ')}); finish or abort it before reintegrating.`
    )
  }

  if (!childHeadSha) {
    addBlock(
      'git_error',
      `Failed to resolve child worktree HEAD commit SHA (${formatErrorSnippet(childHeadRes.stderr, childHeadRes.stdout)}); reintegration blocked for safety.`
    )
  }
  if (!parentHeadSha) {
    addBlock(
      'git_error',
      `Failed to resolve parent worktree HEAD commit SHA (${formatErrorSnippet(parentHeadRes.stderr, parentHeadRes.stdout)}); reintegration blocked for safety.`
    )
  }

  let childDirtyCount = 0
  let parentDirtyCount = 0

  if (parentStatusRes.exitCode !== 0) {
    if (isMissingPathError(parentStatusRes.stderr)) {
      addBlock(
        'parent_missing',
        `Parent worktree path is missing or inaccessible: ${formatErrorSnippet(parentStatusRes.stderr)}`
      )
    } else {
      addBlock(
        'git_error',
        `Failed to inspect parent worktree status: ${formatErrorSnippet(parentStatusRes.stderr, parentStatusRes.stdout)}`
      )
    }
    return baseResult({ childDirtyCount, parentDirtyCount, childHeadSha, parentHeadSha })
  }

  parentDirtyCount = parseGitPorcelain(parentStatusRes.stdout).dirtyCount
  if (parentDirtyCount > 0) {
    addBlock(
      'parent_dirty',
      `Parent worktree has ${parentDirtyCount} uncommitted change(s). Commit or stash them before reintegrating.`
    )
  }

  if (childStatusRes.exitCode !== 0) {
    addBlock(
      'git_error',
      `Failed to inspect child worktree status: ${formatErrorSnippet(childStatusRes.stderr, childStatusRes.stdout)}`
    )
  } else {
    childDirtyCount = parseGitPorcelain(childStatusRes.stdout).dirtyCount
    if (childDirtyCount > 0) {
      addBlock(
        'child_dirty',
        `Child worktree has ${childDirtyCount} uncommitted change(s). Commit or stash them before reintegrating.`
      )
    }
  }

  // Verify child and parent share the exact same canonical Git common-dir (blocks cross-repo explicit parentWorktreeId).
  if (!childCommonRes.ok || !parentCommonRes.ok) {
    const errMsg = !childCommonRes.ok ? childCommonRes.error : (!parentCommonRes.ok ? parentCommonRes.error : 'unknown')
    addBlock('git_error', `Failed to verify shared Git repository (git-common-dir): ${errMsg}`)
    return baseResult({ childDirtyCount, parentDirtyCount, childHeadSha, parentHeadSha })
  }
  if (childCommonRes.commonDir !== parentCommonRes.commonDir) {
    addBlock(
      'cross_repo',
      'Child and parent worktrees belong to different Git repositories (git-common-dir mismatch); refusing cross-repo merge.'
    )
    return baseResult({ childDirtyCount, parentDirtyCount, childHeadSha, parentHeadSha })
  }

  if (!childHeadSha || !parentHeadSha) {
    return baseResult({ childDirtyCount, parentDirtyCount, childHeadSha, parentHeadSha })
  }

  // Verify exact branch refs before dry-run (blocks detached/mismatched parent HEAD or tag collision on child branch).
  const [parentSymRes, childRefRes] = await Promise.all([
    runner.runGit(parentPath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
    runner.runGit(parentPath, ['rev-parse', '--verify', `refs/heads/${childBranch}^{commit}`], 8_000)
  ])
  const expectedParentSym = `refs/heads/${parentBranch}`
  const liveParentSym = parentSymRes.exitCode === 0 ? parentSymRes.stdout.trim() : ''
  if (liveParentSym !== expectedParentSym) {
    addBlock(
      'git_error',
      `Parent worktree HEAD symbolic ref mismatch (expected '${expectedParentSym}', got '${liveParentSym || 'detached/unknown'}').`
    )
    return baseResult({ childDirtyCount, parentDirtyCount, childHeadSha, parentHeadSha })
  }
  const childBranchRefSha = childRefRes.exitCode === 0 ? parseHeadSha(childRefRes.stdout) : null
  if (!childBranchRefSha || childBranchRefSha.toLowerCase() !== childHeadSha.toLowerCase()) {
    addBlock(
      'git_error',
      `Child branch ref 'refs/heads/${childBranch}' does not match child worktree HEAD (${childHeadSha.slice(0, 8)} vs ${childBranchRefSha?.slice(0, 8) ?? 'missing'}).`
    )
    return baseResult({ childDirtyCount, parentDirtyCount, childHeadSha, parentHeadSha })
  }

  const revListRes = await runner.runGit(
    parentPath,
    ['rev-list', '--left-right', '--count', `${parentHeadSha}...${childHeadSha}`],
    10_000
  )

  if (revListRes.exitCode !== 0) {
    addBlock(
      'git_error',
      `Failed to compute ahead/behind counts: ${formatErrorSnippet(revListRes.stderr, revListRes.stdout)}`
    )
    return baseResult({ childDirtyCount, parentDirtyCount, childHeadSha, parentHeadSha })
  }

  const countMatch = revListRes.stdout.trim().match(/^(\d+)\s+(\d+)$/)
  if (!countMatch) {
    addBlock(
      'git_error',
      `Unexpected rev-list output: ${formatErrorSnippet(revListRes.stderr, revListRes.stdout)}`
    )
    return baseResult({ childDirtyCount, parentDirtyCount, childHeadSha, parentHeadSha })
  }

  const behindCount = Number.parseInt(countMatch[1], 10)
  const aheadCount = Number.parseInt(countMatch[2], 10)

  if (aheadCount === 0) {
    addBlock(
      'nothing_to_merge',
      `Branch '${childBranch}' has no commits ahead of '${parentBranch}'.`
    )
    return baseResult({
      aheadCount,
      behindCount,
      childDirtyCount,
      parentDirtyCount,
      childHeadSha,
      parentHeadSha
    })
  }

  let dryRunMethod: 'merge-tree-write-tree' | 'merge-tree-legacy' | 'skipped' = 'skipped'
  let hasConflicts = false
  let conflictFiles: string[] = []

  // Run dry-run against exact verified commit SHAs (never short branch names that could collide with tags).
  const mtRes = await runner.runGit(
    parentPath,
    ['merge-tree', '--write-tree', parentHeadSha, childHeadSha],
    15_000
  )

  if (mtRes.exitCode === 0) {
    dryRunMethod = 'merge-tree-write-tree'
    const parsed = parseMergeTreeConflicts(mtRes.stdout, mtRes.stderr, mtRes.exitCode)
    hasConflicts = parsed.hasConflicts
    conflictFiles = parsed.conflictFiles
  } else if (isMergeTreeWriteTreeUnsupported(mtRes)) {
    const mbRes = await runner.runGit(parentPath, ['merge-base', parentHeadSha, childHeadSha], 10_000)
    const baseSha = mbRes.exitCode === 0 ? mbRes.stdout.trim().split(/\r?\n/)[0].trim() : ''
    if (!baseSha) {
      addBlock(
        'git_error',
        `Legacy merge dry-run failed to find merge-base: ${formatErrorSnippet(mbRes.stderr, mbRes.stdout)}`
      )
    } else {
      const legacyRes = await runner.runGit(
        parentPath,
        ['merge-tree', baseSha, parentHeadSha, childHeadSha],
        15_000
      )
      if (legacyRes.exitCode !== 0 && legacyRes.exitCode !== 1) {
        addBlock(
          'git_error',
          `Legacy merge dry-run failed: ${formatErrorSnippet(legacyRes.stderr, legacyRes.stdout)}`
        )
      } else {
        dryRunMethod = 'merge-tree-legacy'
        const parsed = parseMergeTreeConflicts(legacyRes.stdout, legacyRes.stderr, legacyRes.exitCode)
        hasConflicts = parsed.hasConflicts
        conflictFiles = parsed.conflictFiles
      }
    }
  } else if (mtRes.exitCode === 1) {
    const parsed = parseMergeTreeConflicts(mtRes.stdout, mtRes.stderr, mtRes.exitCode)
    if (parsed.hasConflicts) {
      dryRunMethod = 'merge-tree-write-tree'
      hasConflicts = true
      conflictFiles = parsed.conflictFiles
    } else {
      addBlock(
        'git_error',
        `Merge dry-run failed: ${formatErrorSnippet(mtRes.stderr, mtRes.stdout)}`
      )
    }
  } else {
    addBlock(
      'git_error',
      `Merge dry-run failed: ${formatErrorSnippet(mtRes.stderr, mtRes.stdout)}`
    )
  }

  if (hasConflicts) {
    addBlock('merge_conflict', formatConflictBlockedMessage(conflictFiles))
  }

  const canFastForward =
    aheadCount > 0 && behindCount === 0 && !hasConflicts && dryRunMethod !== 'skipped'
  const ok = blockedReasons.length === 0
  const supportedModes: ReintegrateMode[] = ok
    ? canFastForward
      ? ['ff-only', 'merge', 'squash']
      : ['merge', 'squash']
    : []

  return baseResult({
    ok,
    aheadCount,
    behindCount,
    childDirtyCount,
    parentDirtyCount,
    childHeadSha,
    parentHeadSha,
    canFastForward,
    hasConflicts,
    conflictFiles,
    dryRunMethod,
    supportedModes
  })
}

export async function executeReintegrate(
  input: ReintegrateExecuteInput,
  allWorktrees: readonly ReintegrateWorktreeRef[],
  runner: ReintegrateRunner
): Promise<ReintegrateExecuteResult> {
  const mode = input.mode
  const initialChildBranch = normalizeBranchName(input.child.branch)
  const initialParentBranch = normalizeBranchName(input.parent.branch)

  const fail = (
    blockedCode: ReintegrateBlockReasonCode,
    detail: string,
    extra?: {
      childBranch?: string
      parentBranch?: string
      conflictFiles?: string[]
    }
  ): ReintegrateExecuteResult => ({
    ok: false,
    mode,
    childId: input.child.id,
    parentWorktreeId: input.parent.id,
    childBranch: extra?.childBranch ?? initialChildBranch,
    parentBranch: extra?.parentBranch ?? initialParentBranch,
    mergedCommitSha: null,
    childCleanedUp: false,
    branchDeleted: null,
    blockedCode,
    ...(extra?.conflictFiles && extra.conflictFiles.length > 0
      ? { conflictFiles: extra.conflictFiles }
      : {}),
    detail
  })

  if (mode !== 'ff-only' && mode !== 'merge' && mode !== 'squash') {
    return fail('git_error', `Unsupported reintegrate mode: ${String(mode)}`)
  }

  if (input.child.isRemote || input.parent.isRemote) {
    return fail(
      'remote_unsupported',
      'Local Git reintegration is unavailable for remote Orca environments.'
    )
  }

  if (isSameWorktree(input.child, input.parent)) {
    return fail('same_branch', 'Cannot reintegrate a worktree into itself.')
  }

  const freshParent = allWorktrees.find((w) => isSameWorktree(w, input.parent))
  if (!freshParent) {
    return fail(
      'parent_missing',
      `Parent worktree '${input.parent.id}' is missing or no longer registered.`
    )
  }

  const freshChild = allWorktrees.find((w) => isSameWorktree(w, input.child))

  if (freshParent.isRemote || freshChild?.isRemote) {
    return fail(
      'remote_unsupported',
      'Local Git reintegration is unavailable for remote Orca environments.'
    )
  }

  const effectiveParent: ReintegrateWorktreeRef = {
    ...input.parent,
    ...freshParent,
    isWorking: Boolean(input.parent.isWorking || freshParent.isWorking),
    occupancyVerified:
      input.parent.occupancyVerified === false || freshParent.occupancyVerified === false
        ? false
        : (freshParent.occupancyVerified ?? input.parent.occupancyVerified)
  }

  const effectiveChild: ReintegrateWorktreeRef = {
    ...input.child,
    ...(freshChild ?? {}),
    isWorking: Boolean(input.child.isWorking || freshChild?.isWorking),
    occupancyVerified:
      input.child.occupancyVerified === false || freshChild?.occupancyVerified === false
        ? false
        : (freshChild?.occupancyVerified ?? input.child.occupancyVerified),
    parentWorktreeId: effectiveParent.id
  }

  const effectiveWorktrees = allWorktrees.map((w) => {
    if (isSameWorktree(w, effectiveParent)) return effectiveParent
    if (isSameWorktree(w, effectiveChild)) return effectiveChild
    return w
  })

  if (
    input.expectedParentId &&
    input.expectedParentId.trim() &&
    input.expectedParentId.trim() !== effectiveParent.id
  ) {
    return fail(
      'stale_preview',
      `Parent worktree changed since preview (expected '${input.expectedParentId}', got '${effectiveParent.id}'). Re-run preview before merging.`
    )
  }

  // Always re-verify against fresh read-only preview before any mutation.
  const preview = await previewReintegrate(effectiveChild, effectiveWorktrees, runner)
  const resolvedChildBranch = preview.childBranch
  const resolvedParentBranch = preview.parentBranch ?? normalizeBranchName(effectiveParent.branch)

  if (!preview.ok) {
    const primary = preview.blockedReasons[0]
    return fail(
      primary?.code ?? 'git_error',
      preview.blockedReasons.map((b) => b.message).join(' '),
      {
        childBranch: resolvedChildBranch,
        parentBranch: resolvedParentBranch,
        conflictFiles: preview.conflictFiles
      }
    )
  }

  const expectedChildHeadSha = parseHeadSha(input.expectedChildHeadSha ?? '')
  if (!expectedChildHeadSha) {
    return fail(
      'stale_preview',
      'Missing verified child HEAD SHA from preview. Re-run preview before merging.',
      { childBranch: resolvedChildBranch, parentBranch: resolvedParentBranch }
    )
  }

  const expectedParentHeadSha = parseHeadSha(input.expectedParentHeadSha ?? '')
  if (!expectedParentHeadSha) {
    return fail(
      'stale_preview',
      'Missing verified parent HEAD SHA from preview. Re-run preview before merging.',
      { childBranch: resolvedChildBranch, parentBranch: resolvedParentBranch }
    )
  }

  if (
    !preview.childHeadSha ||
    preview.childHeadSha.toLowerCase() !== expectedChildHeadSha.toLowerCase()
  ) {
    return fail(
      'stale_preview',
      `Child worktree HEAD changed since preview (expected ${expectedChildHeadSha.slice(0, 8)}, got ${preview.childHeadSha?.slice(0, 8) ?? 'unknown'}). Re-run preview before merging.`,
      { childBranch: resolvedChildBranch, parentBranch: resolvedParentBranch }
    )
  }

  if (
    !preview.parentHeadSha ||
    preview.parentHeadSha.toLowerCase() !== expectedParentHeadSha.toLowerCase()
  ) {
    return fail(
      'stale_preview',
      `Parent worktree HEAD changed since preview (expected ${expectedParentHeadSha.slice(0, 8)}, got ${preview.parentHeadSha?.slice(0, 8) ?? 'unknown'}). Re-run preview before merging.`,
      { childBranch: resolvedChildBranch, parentBranch: resolvedParentBranch }
    )
  }

  if (mode === 'ff-only' && !preview.canFastForward) {
    return fail(
      'not_ff_possible',
      `Fast-forward is not possible because '${resolvedParentBranch}' is ${preview.behindCount} commit(s) ahead of '${resolvedChildBranch}' base. Choose 'merge' or 'squash' instead.`,
      {
        childBranch: resolvedChildBranch,
        parentBranch: resolvedParentBranch
      }
    )
  }

  const parentPath = effectiveParent.path

  // Pre-mutation guard #1: re-verify parent symbolic ref, parent HEAD SHA, and child branch ref SHA
  // immediately before mutating so neither branch moved nor collided with a tag.
  const [liveParentSymRes, liveParentHeadCheck, liveChildRefCheck] = await Promise.all([
    runner.runGit(parentPath, ['symbolic-ref', '-q', 'HEAD'], 8_000),
    runner.runGit(parentPath, ['rev-parse', 'HEAD'], 8_000),
    runner.runGit(parentPath, ['rev-parse', '--verify', `refs/heads/${resolvedChildBranch}^{commit}`], 8_000)
  ])
  const liveParentSym = liveParentSymRes.exitCode === 0 ? liveParentSymRes.stdout.trim() : ''
  if (liveParentSym !== `refs/heads/${resolvedParentBranch}`) {
    return fail(
      'stale_preview',
      `Parent worktree HEAD ref changed before merge (expected 'refs/heads/${resolvedParentBranch}', got '${liveParentSym || 'detached/unknown'}'). Re-run preview before merging.`,
      { childBranch: resolvedChildBranch, parentBranch: resolvedParentBranch }
    )
  }
  const liveParentHeadSha = liveParentHeadCheck.exitCode === 0 ? parseHeadSha(liveParentHeadCheck.stdout) : null
  if (!liveParentHeadSha || liveParentHeadSha.toLowerCase() !== expectedParentHeadSha.toLowerCase()) {
    return fail(
      'stale_preview',
      `Parent worktree HEAD changed before merge (expected ${expectedParentHeadSha.slice(0, 8)}, got ${liveParentHeadSha?.slice(0, 8) ?? 'unknown'}). Re-run preview before merging.`,
      { childBranch: resolvedChildBranch, parentBranch: resolvedParentBranch }
    )
  }
  const liveChildRefSha = liveChildRefCheck.exitCode === 0 ? parseHeadSha(liveChildRefCheck.stdout) : null
  if (!liveChildRefSha || liveChildRefSha.toLowerCase() !== expectedChildHeadSha.toLowerCase()) {
    return fail(
      'stale_preview',
      `Child branch ref 'refs/heads/${resolvedChildBranch}' changed before merge (expected ${expectedChildHeadSha.slice(0, 8)}, got ${liveChildRefSha?.slice(0, 8) ?? 'unknown'}). Re-run preview before merging.`,
      { childBranch: resolvedChildBranch, parentBranch: resolvedParentBranch }
    )
  }

  // Pre-mutation guard #2: refuse to start merge/squash if EITHER child or parent already has an
  // in-progress Git operation (MERGE_HEAD, SQUASH_MSG, CHERRY_PICK_HEAD, or REBASE_HEAD) OR if `.git` metadata is unreadable.
  const [preExistingChild, preExistingParent] = await Promise.all([
    detectPreExistingInProgressGitOps(effectiveChild.path, effectiveChild.wslDistro, runner),
    detectPreExistingInProgressGitOps(parentPath, effectiveParent.wslDistro, runner)
  ])
  if (preExistingChild.ops.length > 0) {
    return fail(
      'git_error',
      `Child worktree already has an in-progress Git operation (${preExistingChild.ops.join(', ')}); refusing to merge or modify existing Git state.`,
      {
        childBranch: resolvedChildBranch,
        parentBranch: resolvedParentBranch
      }
    )
  }
  if (preExistingParent.ops.length > 0) {
    return fail(
      'git_error',
      `Parent worktree already has an in-progress Git operation (${preExistingParent.ops.join(', ')}); refusing to merge or modify existing Git state.`,
      {
        childBranch: resolvedChildBranch,
        parentBranch: resolvedParentBranch
      }
    )
  }
  if (preExistingParent.unreadableReason) {
    return fail(
      'git_error',
      `Unable to verify parent .git state before merge (${preExistingParent.unreadableReason}); refusing to mutate parent worktree.`,
      {
        childBranch: resolvedChildBranch,
        parentBranch: resolvedParentBranch
      }
    )
  }
  if (preExistingChild.unreadableReason) {
    return fail(
      'git_error',
      `Unable to verify child .git state before merge (${preExistingChild.unreadableReason}); refusing to mutate parent worktree.`,
      {
        childBranch: resolvedChildBranch,
        parentBranch: resolvedParentBranch
      }
    )
  }

  // Merge strictly by exact verified 40-char commit SHA (never by short branch name that could collide with tags).
  const targetCommitSha = expectedChildHeadSha

  if (mode === 'ff-only') {
    const mergeRes = await runner.runGit(parentPath, ['merge', '--ff-only', targetCommitSha], 30_000)
    if (mergeRes.exitCode !== 0) {
      const combined = `${mergeRes.stderr}\n${mergeRes.stdout}`
      const code: ReintegrateBlockReasonCode = /not possible to fast-forward/i.test(combined)
        ? 'not_ff_possible'
        : 'git_error'
      return fail(
        code,
        `Fast-forward merge failed: ${formatErrorSnippet(mergeRes.stderr, mergeRes.stdout)}`,
        {
          childBranch: resolvedChildBranch,
          parentBranch: resolvedParentBranch
        }
      )
    }
  } else if (mode === 'merge') {
    const mergeRes = await runner.runGit(
      parentPath,
      ['merge', '--no-ff', '--no-edit', targetCommitSha],
      30_000
    )
    if (mergeRes.exitCode !== 0) {
      const combined = `${mergeRes.stdout}\n${mergeRes.stderr}`
      const files = extractConflictPathsFromMessages(combined)
      const isConflict =
        files.length > 0 || /CONFLICT\s*\(|Automatic merge failed/i.test(combined)
      const errSnippet = formatErrorSnippet(mergeRes.stderr, mergeRes.stdout)

      // Ownership-verified rollback: ONLY run `git merge --abort` if MERGE_HEAD equals the exact
      // verified targetCommitSha we just merged; if MERGE_HEAD check is unreadable, refuse rollback!
      const mergeHeadCheck = await runner.runGit(
        parentPath,
        ['rev-parse', '-q', '--verify', 'MERGE_HEAD'],
        8_000
      )
      const liveMergeHead =
        mergeHeadCheck.exitCode === 0 ? parseHeadSha(mergeHeadCheck.stdout) : null
      let recoveryText = 'no in-progress MERGE_HEAD was left.'
      if (mergeHeadCheck.exitCode === 0) {
        if (
          !liveMergeHead ||
          liveMergeHead.toLowerCase() !== targetCommitSha.toLowerCase()
        ) {
          recoveryText = `AUTOMATIC ROLLBACK REFUSED (MERGE_HEAD ${liveMergeHead?.slice(0, 8) ?? 'unknown'} does not match expected child HEAD ${targetCommitSha.slice(0, 8)}). Inspect ${parentPath} manually before running 'git merge --abort'.`
        } else {
          const abortRes = await runner.runGit(parentPath, ['merge', '--abort'], 15_000)
          if (abortRes.exitCode === 0) {
            recoveryText = 'merge was cleanly aborted.'
          } else {
            const abortErr = formatErrorSnippet(abortRes.stderr, abortRes.stdout)
            recoveryText = `ROLLBACK FAILED (git merge --abort failed: ${abortErr}). Inspect and run 'git merge --abort' manually in ${parentPath}.`
          }
        }
      } else if (mergeHeadCheck.exitCode !== 1) {
        recoveryText = `AUTOMATIC ROLLBACK REFUSED (unable to read MERGE_HEAD state: ${formatErrorSnippet(mergeHeadCheck.stderr, mergeHeadCheck.stdout)}). Inspect ${parentPath} manually.`
      }

      return fail(
        isConflict ? 'merge_conflict' : 'git_error',
        isConflict
          ? `Unexpected merge conflict occurred (${errSnippet}); ${recoveryText}`
          : `Merge failed (${errSnippet}); ${recoveryText}`,
        {
          childBranch: resolvedChildBranch,
          parentBranch: resolvedParentBranch,
          conflictFiles: files
        }
      )
    }
  } else {
    // mode === 'squash'
    const rollbackSquashIfOwned = async (): Promise<string> => {
      const [liveHeadRes, liveMergeHeadRes, postStatus, squashMsgCheck] = await Promise.all([
        runner.runGit(parentPath, ['rev-parse', 'HEAD'], 8_000),
        runner.runGit(parentPath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], 8_000),
        runner.runGit(parentPath, ['status', '--porcelain'], 8_000),
        checkSquashMsgExistsOnDisk(parentPath, effectiveParent.wslDistro, runner)
      ])
      const liveHead = liveHeadRes.exitCode === 0 ? parseHeadSha(liveHeadRes.stdout) : null
      if (!liveHead || liveHead.toLowerCase() !== expectedParentHeadSha.toLowerCase()) {
        return `AUTOMATIC ROLLBACK REFUSED (parent HEAD changed from ${expectedParentHeadSha.slice(0, 8)} to ${liveHead?.slice(0, 8) ?? 'unknown'}). Inspect ${parentPath} manually before resetting.`
      }
      if (liveMergeHeadRes.exitCode === 0 && parseHeadSha(liveMergeHeadRes.stdout)) {
        return `AUTOMATIC ROLLBACK REFUSED (unexpected MERGE_HEAD present in ${parentPath}). Inspect ${parentPath} manually.`
      }
      if (liveMergeHeadRes.exitCode !== 0 && liveMergeHeadRes.exitCode !== 1) {
        return `AUTOMATIC ROLLBACK REFUSED (unable to read MERGE_HEAD state in ${parentPath}). Inspect ${parentPath} manually.`
      }
      // Fail-closed ownership: NEVER fall back to dirty status when `.git` / SQUASH_MSG is unreadable!
      if (squashMsgCheck.status === 'unreadable') {
        return `AUTOMATIC ROLLBACK REFUSED (unable to verify SQUASH_MSG ownership: ${squashMsgCheck.reason}). Inspect ${parentPath} manually before running 'git reset --merge'.`
      }
      if (postStatus.exitCode !== 0) {
        return `ROLLBACK STATUS UNKNOWN (git status failed: ${formatErrorSnippet(postStatus.stderr, postStatus.stdout)}). Inspect ${parentPath} and run 'git reset --merge' if needed.`
      }
      const hasDirtyStatus = Boolean(postStatus.stdout.trim())
      if (!hasDirtyStatus && squashMsgCheck.status === 'absent') {
        return 'parent worktree remained clean (no reset needed).'
      }
      if (squashMsgCheck.status !== 'exists') {
        return `AUTOMATIC ROLLBACK REFUSED (no SQUASH_MSG owned by this operation was found; refusing to reset potential user edits). Inspect ${parentPath} manually.`
      }

      const resetRes = await runner.runGit(parentPath, ['reset', '--merge'], 15_000)
      if (resetRes.exitCode !== 0) {
        return `ROLLBACK FAILED (git reset --merge failed: ${formatErrorSnippet(resetRes.stderr, resetRes.stdout)}). Inspect and run 'git reset --merge' manually in ${parentPath}.`
      }
      const verifyClean = await runner.runGit(parentPath, ['status', '--porcelain'], 8_000)
      if (verifyClean.exitCode !== 0 || verifyClean.stdout.trim()) {
        return `ROLLBACK INCOMPLETE (parent worktree is still dirty after reset). Inspect ${parentPath} manually.`
      }
      return 'parent worktree was cleanly restored.'
    }

    const squashRes = await runner.runGit(parentPath, ['merge', '--squash', targetCommitSha], 30_000)
    if (squashRes.exitCode !== 0) {
      const recoveryText = await rollbackSquashIfOwned()
      const combined = `${squashRes.stdout}\n${squashRes.stderr}`
      const files = extractConflictPathsFromMessages(combined)
      const isConflict =
        files.length > 0 || /CONFLICT\s*\(|Automatic merge failed/i.test(combined)
      return fail(
        isConflict ? 'merge_conflict' : 'git_error',
        isConflict
          ? `Unexpected squash conflict occurred (${formatErrorSnippet(squashRes.stderr, squashRes.stdout)}); ${recoveryText}`
          : `Squash merge failed (${formatErrorSnippet(squashRes.stderr, squashRes.stdout)}); ${recoveryText}`,
        {
          childBranch: resolvedChildBranch,
          parentBranch: resolvedParentBranch,
          conflictFiles: files
        }
      )
    }

    const commitMessage =
      input.squashMessage?.trim() ||
      `Squash merge '${resolvedChildBranch}' into '${resolvedParentBranch}'`
    const commitRes = await runner.runGit(parentPath, ['commit', '-m', commitMessage], 30_000)
    if (commitRes.exitCode !== 0) {
      const recoveryText = await rollbackSquashIfOwned()
      return fail(
        'git_error',
        `Squash commit failed (${formatErrorSnippet(commitRes.stderr, commitRes.stdout)}); ${recoveryText}`,
        {
          childBranch: resolvedChildBranch,
          parentBranch: resolvedParentBranch
        }
      )
    }
  }

  const headRes = await runner.runGit(parentPath, ['rev-parse', 'HEAD'], 10_000)
  const mergedCommitSha = headRes.exitCode === 0 ? parseHeadSha(headRes.stdout) : null

  let childCleanedUp = false
  let branchDeleted: boolean | null = null
  let cleanupNote = ''

  if (input.cleanupChildAfterMerge === true && !effectiveChild.isMainWorktree) {
    // Re-verify live child identity in `worktree list` (with local host check), explicit presence
    // & idle occupancy in `worktree ps`, AND clean Git working tree immediately before `orca worktree rm`.
    let cleanupBlockedReason: string | null = null
    try {
      const [liveListRes, livePsRes, liveChildStatus] = await Promise.all([
        runner.runOrcaJson<{
          worktrees?: Array<{
            id?: string
            path?: string
            isMainWorktree?: boolean
            hostId?: string | null
            identity?: { executionHostId?: string | null } | null
          }>
        }>(['worktree', 'list', '--json', '--environment', 'local'], 10_000),
        runner.runOrcaJson<{ worktrees?: RawPsWorktree[] }>(
          ['worktree', 'ps', '--limit', '500', '--json', '--environment', 'local'],
          10_000
        ),
        runner.runGit(effectiveChild.path, ['status', '--porcelain'], 8_000)
      ])
      const liveChildListEntry = (liveListRes?.worktrees ?? []).find(
        (w) =>
          w.id === effectiveChild.id &&
          Boolean(w.path) &&
          normalizeFsPath(w.path!) === normalizeFsPath(effectiveChild.path)
      )
      if (!liveChildListEntry) {
        cleanupBlockedReason = 'child worktree is missing from live worktree list'
      } else if (liveChildListEntry.isMainWorktree) {
        cleanupBlockedReason = 'child worktree is marked as protected main root'
      } else {
        assertLocalWorktreeHost(liveChildListEntry)
        const childPs = findStrictPsMatch(
          livePsRes?.worktrees,
          effectiveChild.id,
          effectiveChild.path,
          false
        )
        if (!childPs) {
          cleanupBlockedReason = 'live occupancy could not be confirmed (child omitted from worktree ps)'
        } else {
          const liveOccupancy = evaluateOccupancy(childPs, 0, 'en')
          if (liveOccupancy.isWorking) {
            cleanupBlockedReason = 'child worktree became active during merge'
          } else if (liveChildStatus.exitCode !== 0) {
            cleanupBlockedReason = `could not verify child git status (${formatErrorSnippet(liveChildStatus.stderr, liveChildStatus.stdout)})`
          } else if (parseGitPorcelain(liveChildStatus.stdout).dirtyCount > 0) {
            cleanupBlockedReason = 'child worktree has uncommitted changes'
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      cleanupBlockedReason = `could not verify live worktree identity/occupancy (${msg})`
    }

    if (cleanupBlockedReason) {
      cleanupNote = ` Child worktree cleanup refused safely (${cleanupBlockedReason}).`
    } else {
      const rmArgs = [
        'worktree',
        'rm',
        '--worktree',
        `id:${effectiveChild.id}`,
        '--environment',
        'local'
      ]
      if (input.deleteChildBranch) {
        rmArgs.push('--delete-branch')
      }
      rmArgs.push('--json')

      try {
        const rmRes = await runner.runOrcaJson<{ branchDeleted?: boolean | null }>(rmArgs, 20_000)
        childCleanedUp = true
        branchDeleted = typeof rmRes?.branchDeleted === 'boolean' ? rmRes.branchDeleted : null
        cleanupNote =
          branchDeleted === true
            ? ' Child worktree removed and branch deleted.'
            : ' Child worktree removed.'
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        cleanupNote = ` Child worktree cleanup failed (retry manually): ${msg}`
      }
    }
  }

  const shortSha = mergedCommitSha ? ` (${mergedCommitSha.slice(0, 8)})` : ''
  const detail = `Reintegrated '${resolvedChildBranch}' into '${resolvedParentBranch}' via ${mode}${shortSha}.${cleanupNote}`

  return {
    ok: true,
    mode,
    childId: effectiveChild.id,
    parentWorktreeId: effectiveParent.id,
    childBranch: resolvedChildBranch,
    parentBranch: resolvedParentBranch,
    mergedCommitSha,
    childCleanedUp,
    branchDeleted,
    detail
  }
}
