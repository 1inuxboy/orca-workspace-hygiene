// Plugin-managed Soft Workspace Archive Box (stablyai/orca#19673, #28144).
// Stores archived worktree metadata in plugin-owned storage (storage:own) and uses
// public `orca` / `git` CLI only (shell: false). Never deletes Git branches on archive
// and never mutates Orca private SQLite DBs or native sidebar state.
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { type CommandRunner, resolveDefaultBackupRoot } from './cli.ts'
import { detectWslTarget, isValidWslDistroName } from './wsl-git.ts'

export const STORAGE_KEY_ARCHIVE_BOX = 'hygiene.archiveBox.v1'
const MAX_ARCHIVE_ENTRIES = 200
const MAX_NOTE_LENGTH = 280
const MAX_UNTRACKED_PATCH_BYTES = 64 * 1024
const UNREPLAYABLE_BINARY_LINE_RE = /^Binary files .+ differ$/m

const archiveLocks = new WeakMap<SimpleKeyValueStore, Promise<void>>()

async function withArchiveLock<T>(
  storage: SimpleKeyValueStore,
  fn: () => Promise<T>
): Promise<T> {
  const prev = archiveLocks.get(storage) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => next)
  archiveLocks.set(storage, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (archiveLocks.get(storage) === tail) {
      archiveLocks.delete(storage)
    }
  }
}

export interface SimpleKeyValueStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type ArchivedWorktreeEntry = {
  id: string
  originalWorktreeId: string
  repoId: string | null
  repoName: string
  repoRootPath: string | null
  originalPath: string
  branch: string
  headSha: string | null
  parentWorktreeId: string | null
  displayName: string
  note: string | null
  archivedAt: number
  patchPath: string | null
  hadDirtyChanges: boolean
  environment: string
  wslDistro?: string | null
  pending?: boolean
}

export type ArchiveWorktreeInput = {
  worktreeId: string
  repoId?: string | null
  repoName: string
  repoRootPath?: string | null
  path: string
  branch: string
  displayName: string
  parentWorktreeId?: string | null
  wslDistro?: string | null
  isMainWorktree: boolean
  isWorking: boolean
  isRemote?: boolean
  dirtyCount?: number | null
  note?: string | null
  backupPatch?: boolean
  backupRoot?: string
}

export type LosslessDirtyBackupInput = {
  worktreePath: string
  displayName: string
  backupRoot?: string
  prefix?: string
  nowMs?: number
  reportedDirty?: boolean
  wslDistro?: string | null
}

export type LosslessDirtyBackupResult = {
  ok: boolean
  hasDirty: boolean
  dirtyCount: number
  patchPath: string | null
  patchContent: string
  detail: string
}

export type ArchiveWorktreeResult = {
  ok: boolean
  entry: ArchivedWorktreeEntry | null
  patchPath: string | null
  detail: string
}

export type RestoreWorktreeInput = {
  archiveId: string
  newName?: string
  reapplyPatch?: boolean
}

export type RestoreWorktreeResult = {
  ok: boolean
  archiveId: string
  restoredPath: string | null
  branch: string
  patchReapplied: boolean
  patchWarning: string | null
  detail: string
}

type ParsedPorcelainStatus = {
  dirtyCount: number
  trackedDirtyCount: number
  untrackedFiles: string[]
}

function normalizeBranchName(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^refs\/heads\//, '')
}

function isDetachedOrInvalidBranch(branch: string): boolean {
  if (!branch) return true
  const lower = branch.toLowerCase()
  return (
    lower === 'head' ||
    lower === '(detached)' ||
    lower === 'detached' ||
    branch.startsWith('(')
  )
}

function sanitizeFileSegment(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'worktree'
}

function deriveRepoIdFromWorktreeId(worktreeId: string): string | null {
  const sep = worktreeId.indexOf('::')
  if (sep > 0) {
    const candidate = worktreeId.slice(0, sep).trim()
    return candidate || null
  }
  return null
}

function parseOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1)
    const bytes: number[] = []
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const oct = inner.slice(i + 1, i + 4)
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(Number.parseInt(oct, 8))
          i += 3
          continue
        }
        const next = inner[i + 1]
        i += 1
        if (next === 'n') bytes.push(0x0a)
        else if (next === 'r') bytes.push(0x0d)
        else if (next === 't') bytes.push(0x09)
        else if (next === 'b') bytes.push(0x08)
        else if (next === 'f') bytes.push(0x0c)
        else if (next === 'v') bytes.push(0x0b)
        else if (next === 'a') bytes.push(0x07)
        else {
          for (const b of Buffer.from(next, 'utf8')) bytes.push(b)
        }
        continue
      }
      for (const b of Buffer.from(inner[i], 'utf8')) bytes.push(b)
    }
    return Buffer.from(bytes).toString('utf8')
  }
  return trimmed
}

function parsePorcelainStatus(stdout: string): ParsedPorcelainStatus {
  const untrackedFiles: string[] = []
  let dirtyCount = 0
  let trackedDirtyCount = 0

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith('## ')) continue
    if (rawLine.length < 3) continue
    const x = rawLine[0]
    const y = rawLine[1]
    const filePath = unquoteGitPath(rawLine.slice(3))
    if (!filePath) continue
    dirtyCount += 1
    if (x === '?' && y === '?') {
      untrackedFiles.push(filePath)
    } else {
      trackedDirtyCount += 1
    }
  }

  return { dirtyCount, trackedDirtyCount, untrackedFiles }
}

const MAX_UNTRACKED_FILES_COUNT = 100

async function expandUntrackedFiles(
  worktreePath: string,
  entries: readonly string[]
): Promise<{ files: string[]; skipped: string[] }> {
  const files: string[] = []
  const skipped: string[] = []
  const queue = [...entries]
  while (queue.length > 0) {
    if (files.length >= MAX_UNTRACKED_FILES_COUNT) {
      skipped.push(`(more than ${MAX_UNTRACKED_FILES_COUNT} untracked files)`)
      break
    }
    const rel = queue.shift()!
    const cleanRel = rel.replace(/\/+$/, '')
    if (!cleanRel) continue
    const full = path.join(worktreePath, cleanRel)
    try {
      const st = await fsp.lstat(full)
      if (st.isSymbolicLink()) {
        skipped.push(`${cleanRel} (symlink)`)
        continue
      }
      if (st.isDirectory()) {
        const children = await fsp.readdir(full)
        for (const child of children) {
          queue.push(path.posix.join(cleanRel.replace(/\\/g, '/'), child))
        }
      } else if (st.isFile()) {
        files.push(cleanRel.replace(/\\/g, '/'))
      } else {
        skipped.push(`${cleanRel} (non-regular file)`)
      }
    } catch {
      skipped.push(`${cleanRel} (unreadable or missing on disk)`)
    }
  }
  return { files, skipped }
}

function buildUntrackedFileUnifiedDiff(relPath: string, content: string): string {
  const normalizedPath = relPath.replace(/\\/g, '/')
  const normalizedContent = content.replace(/\r\n/g, '\n')
  const hasTrailingNewline = normalizedContent.endsWith('\n')
  const body = hasTrailingNewline ? normalizedContent.slice(0, -1) : normalizedContent
  const lines = body.length === 0 && !hasTrailingNewline ? [] : body.split('\n')

  if (lines.length === 0) {
    return [
      `diff --git a/${normalizedPath} b/${normalizedPath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${normalizedPath}`,
      ''
    ].join('\n')
  }

  const hunkLines = lines.map((line) => `+${line}`)
  if (!hasTrailingNewline) {
    hunkLines.push('\\ No newline at end of file')
  }

  return [
    `diff --git a/${normalizedPath} b/${normalizedPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${normalizedPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...hunkLines,
    ''
  ].join('\n')
}

async function defaultWritePatchFile(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  await fsp.writeFile(filePath, content, 'utf8')
}

async function defaultReadPatchFile(filePath: string): Promise<string | null> {
  try {
    return await fsp.readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

function resolveHostFsPath(worktreePath: string, wslDistro?: string | null): string {
  if (
    process.platform === 'win32' &&
    wslDistro &&
    isValidWslDistroName(wslDistro) &&
    worktreePath.startsWith('/')
  ) {
    const trimmed = worktreePath.replace(/^\/+/, '').replace(/\//g, '\\')
    return trimmed
      ? `\\\\wsl.localhost\\${wslDistro}\\${trimmed}`
      : `\\\\wsl.localhost\\${wslDistro}`
  }
  return worktreePath
}

async function buildArchivePatchContent(
  worktreePath: string,
  porcelain: ParsedPorcelainStatus,
  runner: Pick<CommandRunner, 'runGit'>,
  options?: { wslDistro?: string | null; reportedDirty?: boolean }
): Promise<{
  patchContent: string
  skippedFiles: string[]
  diffFailed: boolean
  unreplayableBinary: boolean
}> {
  const chunks: string[] = []
  const skippedFiles: string[] = []
  let diffFailed = false
  let unreplayableBinary = false
  const gitOpts = options?.wslDistro ? { wslDistro: options.wslDistro } : undefined

  const needTrackedDiff = porcelain.trackedDirtyCount > 0 || Boolean(options?.reportedDirty)
  if (needTrackedDiff) {
    const diffHeadRes = await runner.runGit(
      worktreePath,
      ['diff', '--binary', 'HEAD', '--no-color'],
      10_000,
      gitOpts
    )
    if (diffHeadRes.exitCode === 0) {
      if (diffHeadRes.stdout.trim()) {
        if (UNREPLAYABLE_BINARY_LINE_RE.test(diffHeadRes.stdout)) {
          unreplayableBinary = true
        }
        chunks.push(
          diffHeadRes.stdout.endsWith('\n') ? diffHeadRes.stdout : `${diffHeadRes.stdout}\n`
        )
      }
    } else {
      // Unborn HEAD or diff HEAD failure: fall back to staged + unstaged binary diffs, failing closed if either fails.
      const [staged, unstaged] = await Promise.all([
        runner.runGit(worktreePath, ['diff', '--binary', '--cached', '--no-color'], 8_000, gitOpts),
        runner.runGit(worktreePath, ['diff', '--binary', '--no-color'], 8_000, gitOpts)
      ])
      if (staged.exitCode !== 0 || unstaged.exitCode !== 0) {
        diffFailed = true
      }
      if (staged.exitCode === 0 && staged.stdout.trim()) {
        if (UNREPLAYABLE_BINARY_LINE_RE.test(staged.stdout)) {
          unreplayableBinary = true
        }
        chunks.push(staged.stdout.endsWith('\n') ? staged.stdout : `${staged.stdout}\n`)
      }
      if (unstaged.exitCode === 0 && unstaged.stdout.trim()) {
        if (UNREPLAYABLE_BINARY_LINE_RE.test(unstaged.stdout)) {
          unreplayableBinary = true
        }
        chunks.push(unstaged.stdout.endsWith('\n') ? unstaged.stdout : `${unstaged.stdout}\n`)
      }
    }
  }

  const hostWorktreePath = resolveHostFsPath(worktreePath, options?.wslDistro)
  const expanded = await expandUntrackedFiles(hostWorktreePath, porcelain.untrackedFiles)
  skippedFiles.push(...expanded.skipped)
  for (const relPath of expanded.files) {
    try {
      const fullPath = path.join(hostWorktreePath, relPath)
      const st = await fsp.lstat(fullPath)
      if (!st.isFile()) {
        skippedFiles.push(`${relPath} (non-regular file)`)
        continue
      }
      if (st.size > MAX_UNTRACKED_PATCH_BYTES) {
        skippedFiles.push(`${relPath} (exceeds 64 KB patch limit)`)
        continue
      }
      const rawBuf = await fsp.readFile(fullPath)
      // Refuse binary untracked files (NUL byte) so archiving/deleting never silently discards them.
      if (rawBuf.includes(0)) {
        skippedFiles.push(`${relPath} (binary file)`)
        continue
      }
      chunks.push(buildUntrackedFileUnifiedDiff(relPath, rawBuf.toString('utf8')))
    } catch {
      skippedFiles.push(`${relPath} (unreadable)`)
    }
  }

  return {
    patchContent: chunks.join(''),
    skippedFiles,
    diffFailed,
    unreplayableBinary
  }
}

/**
 * Shared fail-closed, lossless dirty-worktree backup exporter used by BOTH
 * Soft Archive (`archiveWorktree`) and Backup & Delete (`HygieneService.deleteWorktree`).
 * Guarantees `--force` deletion NEVER proceeds unless a replayable `.patch` covering
 * all tracked (including binary via `--binary`) and untracked text changes was written
 * and validated by `git apply --stat -`.
 */
export async function exportLosslessDirtyPatch(
  input: LosslessDirtyBackupInput,
  deps: {
    runner: Pick<CommandRunner, 'runGit'>
    writePatchFile?: (filePath: string, content: string) => Promise<void>
  }
): Promise<LosslessDirtyBackupResult> {
  const gitOpts = input.wslDistro ? { wslDistro: input.wslDistro } : undefined
  const statusRes = await deps.runner.runGit(
    input.worktreePath,
    ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'],
    8_000,
    gitOpts
  )

  if (statusRes.exitCode !== 0) {
    const errDetail = statusRes.stderr.trim() || statusRes.stdout.trim() || `exit ${statusRes.exitCode}`
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: 0,
      patchPath: null,
      patchContent: '',
      detail: `Failed to inspect Git working tree status (${errDetail}); operation aborted to prevent silent data loss.`
    }
  }

  const porcelain = parsePorcelainStatus(statusRes.stdout)
  const hasDirty = porcelain.dirtyCount > 0 || Boolean(input.reportedDirty)
  if (!hasDirty) {
    return {
      ok: true,
      hasDirty: false,
      dirtyCount: 0,
      patchPath: null,
      patchContent: '',
      detail: 'Working tree is clean.'
    }
  }

  const patchBuild = await buildArchivePatchContent(input.worktreePath, porcelain, deps.runner, {
    wslDistro: input.wslDistro,
    reportedDirty: input.reportedDirty
  })

  if (patchBuild.diffFailed) {
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      detail: 'Failed to export lossless Git diff for uncommitted changes; operation aborted so uncommitted work stays intact.'
    }
  }

  if (patchBuild.unreplayableBinary) {
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      detail: 'Detected unreplayable binary diff output ("Binary files ... differ"); refusing destructive removal without lossless binary patch.'
    }
  }

  if (patchBuild.skippedFiles.length > 0) {
    const preview = patchBuild.skippedFiles.slice(0, 5).join(', ')
    const more =
      patchBuild.skippedFiles.length > 5 ? ` (+${patchBuild.skippedFiles.length - 5} more)` : ''
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      detail: `Cannot safely back up all untracked files into .patch (${preview}${more}); commit or move them manually first.`
    }
  }

  if (!patchBuild.patchContent.trim()) {
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      detail: 'Dirty worktree produced an empty .patch backup; operation aborted to avoid removing uncommitted changes without backup.'
    }
  }

  // Validate replayability through Git's own patch parser without mutating index/worktree.
  const verifyRes = await deps.runner.runGit(
    input.worktreePath,
    ['apply', '--stat', '-'],
    8_000,
    { wslDistro: input.wslDistro ?? undefined, stdin: patchBuild.patchContent }
  )
  if (verifyRes.exitCode !== 0) {
    const reason = verifyRes.stderr.trim() || verifyRes.stdout.trim() || `exit ${verifyRes.exitCode}`
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      detail: `Generated .patch failed git apply validation (${reason}); operation aborted so uncommitted work stays intact.`
    }
  }

  const nowMs = input.nowMs ?? Date.now()
  const writePatch = deps.writePatchFile ?? defaultWritePatchFile
  const backupRoot = input.backupRoot?.trim() || resolveDefaultBackupRoot()
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
  const label = sanitizeFileSegment(input.displayName || 'worktree')
  const filePrefix = input.prefix ? `${sanitizeFileSegment(input.prefix)}-` : ''
  const targetPatchPath = path.join(backupRoot, `${filePrefix}${label}-${stamp}.patch`)

  try {
    await writePatch(targetPatchPath, patchBuild.patchContent)
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      detail: `Failed to save dirty patch backup (${errMsg}); operation aborted so uncommitted work stays intact.`
    }
  }

  return {
    ok: true,
    hasDirty: true,
    dirtyCount: porcelain.dirtyCount,
    patchPath: targetPatchPath,
    patchContent: patchBuild.patchContent,
    detail: `Verified lossless patch backup saved to ${targetPatchPath}.`
  }
}

function extractRestoredWorktreeInfo(
  raw: unknown,
  fallbackBranch: string
): { restoredPath: string | null; branch: string } {
  if (!raw || typeof raw !== 'object') {
    return { restoredPath: null, branch: fallbackBranch }
  }
  const obj = raw as Record<string, unknown>
  const nested =
    obj.worktree && typeof obj.worktree === 'object'
      ? (obj.worktree as Record<string, unknown>)
      : null
  const restoredPath =
    parseOptionalString(nested?.path) ?? parseOptionalString(obj.path) ?? null
  const rawBranch =
    parseOptionalString(nested?.branch) ?? parseOptionalString(obj.branch) ?? fallbackBranch
  return {
    restoredPath,
    branch: normalizeBranchName(rawBranch) || fallbackBranch
  }
}

function isMissingParentError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /parent/i.test(msg) && /(not found|missing|unknown|does not exist|invalid)/i.test(msg)
}

export function sanitizeArchiveBox(raw: unknown): ArchivedWorktreeEntry[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const seen = new Set<string>()
  const entries: ArchivedWorktreeEntry[] = []

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = parseOptionalString(rec.id)
    const originalWorktreeId = parseOptionalString(rec.originalWorktreeId)
    const originalPath = parseOptionalString(rec.originalPath)
    const branch = normalizeBranchName(typeof rec.branch === 'string' ? rec.branch : '')
    if (!id || !originalWorktreeId || !originalPath || !branch) continue
    if (seen.has(id)) continue
    seen.add(id)

    const archivedAt =
      typeof rec.archivedAt === 'number' && Number.isFinite(rec.archivedAt) && rec.archivedAt >= 0
        ? Math.trunc(rec.archivedAt)
        : 0
    const rawNote = parseOptionalString(rec.note)
    entries.push({
      id,
      originalWorktreeId,
      repoId: parseOptionalString(rec.repoId),
      repoName: parseOptionalString(rec.repoName) ?? 'unknown-repo',
      repoRootPath: parseOptionalString(rec.repoRootPath),
      originalPath,
      branch,
      headSha: parseOptionalString(rec.headSha),
      parentWorktreeId: parseOptionalString(rec.parentWorktreeId),
      displayName: parseOptionalString(rec.displayName) ?? branch,
      note: rawNote ? rawNote.slice(0, MAX_NOTE_LENGTH) : null,
      archivedAt,
      patchPath: parseOptionalString(rec.patchPath),
      hadDirtyChanges: Boolean(rec.hadDirtyChanges),
      environment: parseOptionalString(rec.environment) ?? 'local',
      ...(parseOptionalString(rec.wslDistro) ? { wslDistro: parseOptionalString(rec.wslDistro) } : {}),
      ...(rec.pending === true ? { pending: true } : {})
    })
  }

  entries.sort((a, b) => b.archivedAt - a.archivedAt)
  return entries.slice(0, MAX_ARCHIVE_ENTRIES)
}

/**
 * Strict fail-closed archive loader used by all mutating operations so storage read errors
 * or corrupt payloads NEVER overwrite existing archive records with an empty array.
 */
export async function loadArchivedWorktreesStrict(
  storage: SimpleKeyValueStore
): Promise<ArchivedWorktreeEntry[]> {
  const raw = await storage.get(STORAGE_KEY_ARCHIVE_BOX)
  if (raw === null || raw === undefined) {
    return []
  }
  if (!Array.isArray(raw)) {
    const err = new Error(
      'Corrupt archive box storage payload; refusing to overwrite existing records.'
    ) as Error & { code?: string }
    err.code = 'corrupt_storage'
    throw err
  }
  return sanitizeArchiveBox(raw)
}

export async function loadArchivedWorktrees(
  storage: SimpleKeyValueStore
): Promise<ArchivedWorktreeEntry[]> {
  try {
    return await loadArchivedWorktreesStrict(storage)
  } catch {
    return []
  }
}

export async function saveArchivedWorktrees(
  storage: SimpleKeyValueStore,
  entries: readonly ArchivedWorktreeEntry[]
): Promise<void> {
  const sanitized = sanitizeArchiveBox(entries)
  await storage.set(STORAGE_KEY_ARCHIVE_BOX, sanitized)
}

export async function archiveWorktree(
  input: ArchiveWorktreeInput,
  deps: {
    storage: SimpleKeyValueStore
    runner: Pick<CommandRunner, 'runOrcaJson' | 'runGit'>
    now?: () => number
    writePatchFile?: (filePath: string, content: string) => Promise<void>
  }
): Promise<ArchiveWorktreeResult> {
  const worktreeId = (input.worktreeId ?? '').trim()
  const wtPath = (input.path ?? '').trim()
  const branch = normalizeBranchName(input.branch)

  if (!worktreeId || !wtPath) {
    return {
      ok: false,
      entry: null,
      patchPath: null,
      detail: 'Missing worktreeId or path.'
    }
  }
  if (input.isMainWorktree) {
    return {
      ok: false,
      entry: null,
      patchPath: null,
      detail: 'Cannot archive the main repository root worktree.'
    }
  }
  if (input.isWorking) {
    return {
      ok: false,
      entry: null,
      patchPath: null,
      detail: 'Cannot archive an active worktree with running sessions or terminals.'
    }
  }
  if (input.isRemote) {
    return {
      ok: false,
      entry: null,
      patchPath: null,
      detail: 'Soft Archive Box only supports local worktrees.'
    }
  }
  if (isDetachedOrInvalidBranch(branch)) {
    return {
      ok: false,
      entry: null,
      patchPath: null,
      detail: 'Cannot archive a worktree with a detached HEAD; create a branch first to preserve commits.'
    }
  }

  return withArchiveLock(deps.storage, async () => {
    const nowMs = (deps.now ?? (() => Date.now()))()
    const wslTarget = detectWslTarget(wtPath, input.wslDistro)
    const resolvedWslDistro = wslTarget.isWsl ? wslTarget.distro : (input.wslDistro ?? null)
    const gitOpts = resolvedWslDistro ? { wslDistro: resolvedWslDistro } : undefined

    // Fail closed if existing archive storage cannot be read safely before mutating anything.
    let existing: ArchivedWorktreeEntry[]
    try {
      existing = await loadArchivedWorktreesStrict(deps.storage)
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: `Failed to read archive storage (${errMsg}); archive aborted without touching worktree.`
      }
    }

    const headRes = await deps.runner.runGit(wtPath, ['rev-parse', 'HEAD'], 8_000, gitOpts)
    const headSha = headRes.exitCode === 0 ? parseOptionalString(headRes.stdout) : null

    // If backupPatch === false, still verify live status (fail-closed) and refuse if dirty.
    let hasDirty = false
    let patchPath: string | null = null
    if (input.backupPatch === false) {
      const statusRes = await deps.runner.runGit(
        wtPath,
        ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'],
        8_000,
        gitOpts
      )
      if (statusRes.exitCode !== 0) {
        const errDetail =
          statusRes.stderr.trim() || statusRes.stdout.trim() || `exit ${statusRes.exitCode}`
        return {
          ok: false,
          entry: null,
          patchPath: null,
          detail: `Failed to inspect Git working tree status (${errDetail}); archive aborted to prevent silent data loss.`
        }
      }
      const porcelain = parsePorcelainStatus(statusRes.stdout)
      const reportedDirty = typeof input.dirtyCount === 'number' && input.dirtyCount > 0
      hasDirty = porcelain.dirtyCount > 0 || reportedDirty
      if (hasDirty) {
        return {
          ok: false,
          entry: null,
          patchPath: null,
          detail: 'Worktree has uncommitted changes; enable patch backup or commit changes before archiving.'
        }
      }
    } else {
      const backupRes = await exportLosslessDirtyPatch(
        {
          worktreePath: wtPath,
          displayName: input.displayName || branch,
          backupRoot: input.backupRoot,
          prefix: 'archive',
          nowMs,
          reportedDirty: typeof input.dirtyCount === 'number' && input.dirtyCount > 0,
          wslDistro: resolvedWslDistro
        },
        {
          runner: deps.runner,
          writePatchFile: deps.writePatchFile
        }
      )
      if (!backupRes.ok) {
        return {
          ok: false,
          entry: null,
          patchPath: null,
          detail: backupRes.detail.replace(/operation aborted/i, 'archive aborted')
        }
      }
      hasDirty = backupRes.hasDirty
      patchPath = backupRes.patchPath
    }

    const displayName = input.displayName?.trim() || branch
    const baseId = `arch-${nowMs}-${sanitizeFileSegment(displayName)}`
    let id = baseId
    let suffix = 2
    const existingIds = new Set(existing.map((e) => e.id))
    while (existingIds.has(id)) {
      id = `${baseId}-${suffix}`
      suffix += 1
    }

    const rawNote = parseOptionalString(input.note)
    const entryBase: ArchivedWorktreeEntry = {
      id,
      originalWorktreeId: worktreeId,
      repoId: parseOptionalString(input.repoId) ?? deriveRepoIdFromWorktreeId(worktreeId),
      repoName: input.repoName?.trim() || 'unknown-repo',
      repoRootPath: parseOptionalString(input.repoRootPath),
      originalPath: wtPath,
      branch,
      headSha,
      parentWorktreeId: parseOptionalString(input.parentWorktreeId),
      displayName,
      note: rawNote ? rawNote.slice(0, MAX_NOTE_LENGTH) : null,
      archivedAt: nowMs,
      patchPath,
      hadDirtyChanges: hasDirty,
      environment: 'local',
      ...(resolvedWslDistro ? { wslDistro: resolvedWslDistro } : {})
    }

    // Pre-persist pending archive record BEFORE deleting the local worktree checkout so
    // a storage failure never leaves an untracked deleted checkout behind.
    const pendingEntry: ArchivedWorktreeEntry = { ...entryBase, pending: true }
    try {
      await saveArchivedWorktrees(deps.storage, [pendingEntry, ...existing])
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      const detail = patchPath
        ? `Failed to persist pending archive record (${errMsg}); worktree was NOT removed and patch backup is kept at ${patchPath}.`
        : `Failed to persist pending archive record (${errMsg}); worktree was NOT removed.`
      return {
        ok: false,
        entry: null,
        patchPath,
        detail
      }
    }

    // HARD INVARIANT: Soft archive MUST NEVER pass `--delete-branch` to `orca worktree rm`.
    const rmArgs: string[] = [
      'worktree',
      'rm',
      '--worktree',
      `id:${worktreeId}`,
      '--environment',
      'local'
    ]
    if (hasDirty) {
      rmArgs.push('--force')
    }
    rmArgs.push('--json')

    try {
      await deps.runner.runOrcaJson<Record<string, unknown>>(rmArgs, 15_000)
    } catch (err) {
      // Worktree was NOT removed: roll back pending record cleanly.
      try {
        await saveArchivedWorktrees(deps.storage, existing)
      } catch {
        // Best-effort rollback of pending entry.
      }
      const errMsg = err instanceof Error ? err.message : String(err)
      const detail = patchPath
        ? `Failed to archive worktree (${errMsg}); patch backup preserved at ${patchPath}.`
        : `Failed to archive worktree (${errMsg}).`
      return {
        ok: false,
        entry: null,
        patchPath,
        detail
      }
    }

    // Finalize persisted record (clear pending flag).
    try {
      await saveArchivedWorktrees(deps.storage, [entryBase, ...existing])
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      const recovery = patchPath
        ? `Branch "${branch}" is preserved and patch backup is at ${patchPath}; pending archive record remains in storage.`
        : `Branch "${branch}" is preserved; pending archive record remains in storage.`
      return {
        ok: false,
        entry: pendingEntry,
        patchPath,
        detail: `Worktree was removed, but finalizing archive metadata failed (${errMsg}). ${recovery}`
      }
    }

    const detail = patchPath
      ? `Archived "${displayName}" (branch ${branch} preserved; patch backup saved to ${patchPath}).`
      : `Archived "${displayName}" (branch ${branch} preserved).`

    return {
      ok: true,
      entry: entryBase,
      patchPath,
      detail
    }
  })
}

export async function restoreArchivedWorktree(
  input: RestoreWorktreeInput,
  deps: {
    storage: SimpleKeyValueStore
    runner: Pick<CommandRunner, 'runOrcaJson' | 'runGit'>
    readPatchFile?: (filePath: string) => Promise<string | null>
  }
): Promise<RestoreWorktreeResult> {
  return withArchiveLock(deps.storage, async () => {
    const archiveId = (input.archiveId ?? '').trim()
    let entries: ArchivedWorktreeEntry[]
    try {
      entries = await loadArchivedWorktreesStrict(deps.storage)
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        archiveId,
        restoredPath: null,
        branch: '',
        patchReapplied: false,
        patchWarning: null,
        detail: `Failed to read archive storage (${errMsg}); restore aborted.`
      }
    }

    const entry = entries.find((e) => e.id === archiveId)
    if (!entry) {
      return {
        ok: false,
        archiveId,
        restoredPath: null,
        branch: '',
        patchReapplied: false,
        patchWarning: null,
        detail: `Archive entry not found: ${archiveId}`
      }
    }

    const restoreName = input.newName?.trim() || entry.displayName || entry.branch
    const buildCreateArgs = (includeParent: boolean): string[] => {
      const args: string[] = [
        'worktree',
        'create',
        '--name',
        restoreName,
        '--environment',
        'local'
      ]
      if (entry.repoId) {
        args.push('--repo', `id:${entry.repoId}`)
      } else if (entry.repoRootPath) {
        args.push('--repo', `path:${entry.repoRootPath}`)
      } else if (entry.repoName && entry.repoName !== 'unknown-repo') {
        args.push('--repo', `name:${entry.repoName}`)
      }
      args.push('--branch', entry.branch, '--base-branch', entry.branch)
      if (includeParent && entry.parentWorktreeId) {
        args.push('--parent-worktree', `worktree:${entry.parentWorktreeId}`)
      } else {
        args.push('--no-parent')
      }
      args.push('--json')
      return args
    }

    let createRes: unknown
    try {
      createRes = await deps.runner.runOrcaJson<unknown>(
        buildCreateArgs(Boolean(entry.parentWorktreeId)),
        20_000
      )
    } catch (err) {
      if (entry.parentWorktreeId && isMissingParentError(err)) {
        try {
          createRes = await deps.runner.runOrcaJson<unknown>(buildCreateArgs(false), 20_000)
        } catch (retryErr) {
          const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr)
          return {
            ok: false,
            archiveId: entry.id,
            restoredPath: null,
            branch: entry.branch,
            patchReapplied: false,
            patchWarning: null,
            detail: `Failed to restore archived worktree "${entry.displayName}": ${retryMsg}`
          }
        }
      } else {
        const errMsg = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          archiveId: entry.id,
          restoredPath: null,
          branch: entry.branch,
          patchReapplied: false,
          patchWarning: null,
          detail: `Failed to restore archived worktree "${entry.displayName}": ${errMsg}`
        }
      }
    }

    const { restoredPath, branch: restoredBranch } = extractRestoredWorktreeInfo(
      createRes,
      entry.branch
    )

    let patchReapplied = false
    let patchWarning: string | null = null
    const shouldReapply = Boolean(entry.patchPath) && input.reapplyPatch !== false

    if (shouldReapply && entry.patchPath) {
      if (!restoredPath) {
        patchWarning = `Worktree restored without a local checkout path; archive entry and patch backup kept at ${entry.patchPath}.`
      } else {
        const readPatch = deps.readPatchFile ?? defaultReadPatchFile
        const patchContent = await readPatch(entry.patchPath)
        if (!patchContent || !patchContent.trim()) {
          patchWarning = `Saved patch file is missing or empty (${entry.patchPath}); worktree restored cleanly and archive entry retained.`
        } else {
          const wslTarget = detectWslTarget(restoredPath, entry.wslDistro)
          const applyGitOpts = {
            wslDistro: wslTarget.isWsl ? wslTarget.distro : (entry.wslDistro ?? undefined),
            stdin: patchContent
          }
          // Feed patch content via stdin (`git apply --check -` / `git apply -`) so both
          // native host checkouts and WSL distros apply cleanly without Windows path translation issues.
          const checkRes = await deps.runner.runGit(
            restoredPath,
            ['apply', '--check', '-'],
            10_000,
            applyGitOpts
          )
          if (checkRes.exitCode !== 0) {
            const reason = checkRes.stderr.trim() || checkRes.stdout.trim() || 'patch conflict'
            patchWarning = `Patch check failed (${reason}); worktree restored cleanly, backup kept at ${entry.patchPath}, and archive entry retained.`
          } else {
            const applyRes = await deps.runner.runGit(
              restoredPath,
              ['apply', '-'],
              10_000,
              applyGitOpts
            )
            if (applyRes.exitCode === 0) {
              patchReapplied = true
            } else {
              const reason = applyRes.stderr.trim() || applyRes.stdout.trim() || 'git apply failed'
              patchWarning = `Patch apply failed (${reason}); worktree restored cleanly, backup kept at ${entry.patchPath}, and archive entry retained.`
            }
          }
        }
      }
    }

    // Only drop the archive entry once restore (and any requested patch reapply) succeeded cleanly.
    if (!patchWarning) {
      const remaining = entries.filter((e) => e.id !== entry.id)
      await saveArchivedWorktrees(deps.storage, remaining)
    }

    const detailParts = [`Restored "${restoreName}" on branch ${restoredBranch}`]
    if (patchReapplied) {
      detailParts.push('saved patch reapplied')
    } else if (patchWarning) {
      detailParts.push('patch skipped with warning (archive entry retained)')
    } else if (entry.patchPath && input.reapplyPatch === false) {
      detailParts.push(`patch backup kept at ${entry.patchPath}`)
    }

    return {
      ok: true,
      archiveId: entry.id,
      restoredPath,
      branch: restoredBranch,
      patchReapplied,
      patchWarning,
      detail: `${detailParts.join('; ')}.`
    }
  })
}

export async function removeArchiveEntry(
  storage: SimpleKeyValueStore,
  archiveId: string
): Promise<{ ok: boolean; removed: boolean; entries: ArchivedWorktreeEntry[] }> {
  return withArchiveLock(storage, async () => {
    const targetId = (archiveId ?? '').trim()
    const existing = await loadArchivedWorktreesStrict(storage)
    const next = existing.filter((e) => e.id !== targetId)
    const removed = next.length !== existing.length
    if (removed) {
      await saveArchivedWorktrees(storage, next)
    }
    return {
      ok: true,
      removed,
      entries: next
    }
  })
}
