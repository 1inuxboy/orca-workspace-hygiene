// Plugin-managed Soft Workspace Archive Box (stablyai/orca#19673, #28144).
// Stores archived worktree metadata in plugin-owned storage (storage:own) and uses
// public `orca` / `git` CLI only (shell: false). Never deletes Git branches on archive
// and never mutates Orca private SQLite DBs or native sidebar state.
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { type CommandRunner, resolveDefaultBackupRoot } from './cli.ts'

export const STORAGE_KEY_ARCHIVE_BOX = 'hygiene.archiveBox.v1'
const MAX_ARCHIVE_ENTRIES = 200
const MAX_NOTE_LENGTH = 280
const MAX_UNTRACKED_PATCH_BYTES = 64 * 1024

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
  isMainWorktree: boolean
  isWorking: boolean
  isRemote?: boolean
  dirtyCount?: number | null
  note?: string | null
  backupPatch?: boolean
  backupRoot?: string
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

async function buildArchivePatchContent(
  worktreePath: string,
  porcelain: ParsedPorcelainStatus,
  runner: Pick<CommandRunner, 'runGit'>
): Promise<{ patchContent: string; skippedFiles: string[]; diffFailed: boolean }> {
  const chunks: string[] = []
  const skippedFiles: string[] = []
  let diffFailed = false

  const diffHeadRes = await runner.runGit(worktreePath, ['diff', 'HEAD', '--no-color'], 10_000)
  if (diffHeadRes.exitCode === 0 && diffHeadRes.stdout.trim()) {
    chunks.push(diffHeadRes.stdout.endsWith('\n') ? diffHeadRes.stdout : `${diffHeadRes.stdout}\n`)
  } else if (porcelain.trackedDirtyCount > 0 || diffHeadRes.exitCode !== 0) {
    const [staged, unstaged] = await Promise.all([
      runner.runGit(worktreePath, ['diff', '--cached', '--no-color'], 8_000),
      runner.runGit(worktreePath, ['diff', '--no-color'], 8_000)
    ])
    if (diffHeadRes.exitCode !== 0 && (staged.exitCode !== 0 || unstaged.exitCode !== 0)) {
      diffFailed = true
    }
    if (staged.exitCode === 0 && staged.stdout.trim()) {
      chunks.push(staged.stdout.endsWith('\n') ? staged.stdout : `${staged.stdout}\n`)
    }
    if (unstaged.exitCode === 0 && unstaged.stdout.trim()) {
      chunks.push(unstaged.stdout.endsWith('\n') ? unstaged.stdout : `${unstaged.stdout}\n`)
    }
  }

  const expanded = await expandUntrackedFiles(worktreePath, porcelain.untrackedFiles)
  skippedFiles.push(...expanded.skipped)
  for (const relPath of expanded.files) {
    try {
      const fullPath = path.join(worktreePath, relPath)
      const st = await fsp.lstat(fullPath)
      if (!st.isFile()) {
        skippedFiles.push(`${relPath} (non-regular file)`)
        continue
      }
      if (st.size > MAX_UNTRACKED_PATCH_BYTES) {
        skippedFiles.push(`${relPath} (exceeds 64 KB patch limit)`)
        continue
      }
      const content = await fsp.readFile(fullPath, 'utf8')
      // Refuse binary files (NUL byte) so archiving never silently deletes binary untracked work.
      if (content.includes('\0')) {
        skippedFiles.push(`${relPath} (binary file)`)
        continue
      }
      chunks.push(buildUntrackedFileUnifiedDiff(relPath, content))
    } catch {
      skippedFiles.push(`${relPath} (unreadable)`)
    }
  }

  return {
    patchContent: chunks.join(''),
    skippedFiles,
    diffFailed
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
      environment: parseOptionalString(rec.environment) ?? 'local'
    })
  }

  entries.sort((a, b) => b.archivedAt - a.archivedAt)
  return entries.slice(0, MAX_ARCHIVE_ENTRIES)
}

export async function loadArchivedWorktrees(
  storage: SimpleKeyValueStore
): Promise<ArchivedWorktreeEntry[]> {
  try {
    const raw = await storage.get(STORAGE_KEY_ARCHIVE_BOX)
    return sanitizeArchiveBox(raw)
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

  const nowMs = (deps.now ?? (() => Date.now()))()
  const writePatch = deps.writePatchFile ?? defaultWritePatchFile

  const [headRes, statusRes] = await Promise.all([
    deps.runner.runGit(wtPath, ['rev-parse', 'HEAD'], 8_000),
    deps.runner.runGit(wtPath, ['-c', 'core.quotepath=false', 'status', '--porcelain'], 8_000)
  ])

  if (statusRes.exitCode !== 0) {
    const errDetail = statusRes.stderr.trim() || statusRes.stdout.trim() || `exit ${statusRes.exitCode}`
    return {
      ok: false,
      entry: null,
      patchPath: null,
      detail: `Failed to inspect Git working tree status (${errDetail}); archive aborted to prevent silent data loss.`
    }
  }

  const headSha = headRes.exitCode === 0 ? parseOptionalString(headRes.stdout) : null
  const porcelain = parsePorcelainStatus(statusRes.stdout)

  const reportedDirty = typeof input.dirtyCount === 'number' && input.dirtyCount > 0
  const hasDirty = porcelain.dirtyCount > 0 || reportedDirty

  if (hasDirty && input.backupPatch === false) {
    return {
      ok: false,
      entry: null,
      patchPath: null,
      detail: 'Worktree has uncommitted changes; enable patch backup or commit changes before archiving.'
    }
  }

  let patchPath: string | null = null
  if (hasDirty) {
    const patchBuild = await buildArchivePatchContent(wtPath, porcelain, deps.runner)
    if (patchBuild.diffFailed) {
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: 'Failed to export Git diff for uncommitted changes; archive aborted so uncommitted work stays intact.'
      }
    }
    if (patchBuild.skippedFiles.length > 0) {
      const preview = patchBuild.skippedFiles.slice(0, 5).join(', ')
      const more =
        patchBuild.skippedFiles.length > 5 ? ` (+${patchBuild.skippedFiles.length - 5} more)` : ''
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: `Cannot safely back up all untracked files into .patch (${preview}${more}); commit or move them manually before archiving.`
      }
    }
    if (!patchBuild.patchContent.trim()) {
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: 'Dirty worktree produced an empty .patch backup; archive aborted to avoid removing uncommitted changes without backup.'
      }
    }

    const backupRoot = input.backupRoot?.trim() || resolveDefaultBackupRoot()
    const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
    const label = sanitizeFileSegment(input.displayName || branch)
    const targetPatchPath = path.join(backupRoot, `archive-${label}-${stamp}.patch`)
    try {
      await writePatch(targetPatchPath, patchBuild.patchContent)
      patchPath = targetPatchPath
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: `Failed to save dirty patch backup (${errMsg}); archive aborted so uncommitted work stays intact.`
      }
    }
  }

  // HARD INVARIANT: Soft archive MUST NEVER pass `--delete-branch` to `orca worktree rm`.
  const rmArgs: string[] = ['worktree', 'rm', '--worktree', `id:${worktreeId}`]
  if (hasDirty) {
    rmArgs.push('--force')
  }
  rmArgs.push('--json')

  try {
    await deps.runner.runOrcaJson<Record<string, unknown>>(rmArgs, 15_000)
  } catch (err) {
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

  const existing = await loadArchivedWorktrees(deps.storage)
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
  const entry: ArchivedWorktreeEntry = {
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
    environment: 'local'
  }

  await saveArchivedWorktrees(deps.storage, [entry, ...existing])

  const detail = patchPath
    ? `Archived "${displayName}" (branch ${branch} preserved; patch backup saved to ${patchPath}).`
    : `Archived "${displayName}" (branch ${branch} preserved).`

  return {
    ok: true,
    entry,
    patchPath,
    detail
  }
}

export async function restoreArchivedWorktree(
  input: RestoreWorktreeInput,
  deps: {
    storage: SimpleKeyValueStore
    runner: Pick<CommandRunner, 'runOrcaJson' | 'runGit'>
    readPatchFile?: (filePath: string) => Promise<string | null>
  }
): Promise<RestoreWorktreeResult> {
  const archiveId = (input.archiveId ?? '').trim()
  const entries = await loadArchivedWorktrees(deps.storage)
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
    const args: string[] = ['worktree', 'create', '--name', restoreName]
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
      patchWarning = `Worktree restored without a local checkout path; patch backup kept at ${entry.patchPath}.`
    } else {
      const readPatch = deps.readPatchFile ?? defaultReadPatchFile
      const patchContent = await readPatch(entry.patchPath)
      if (!patchContent || !patchContent.trim()) {
        patchWarning = `Saved patch file is missing or empty (${entry.patchPath}); worktree restored cleanly without patch.`
      } else {
        const checkRes = await deps.runner.runGit(
          restoredPath,
          ['apply', '--check', entry.patchPath],
          10_000
        )
        if (checkRes.exitCode !== 0) {
          const reason = checkRes.stderr.trim() || checkRes.stdout.trim() || 'patch conflict'
          patchWarning = `Patch check failed (${reason}); worktree restored cleanly and backup kept at ${entry.patchPath}.`
        } else {
          const applyRes = await deps.runner.runGit(
            restoredPath,
            ['apply', entry.patchPath],
            10_000
          )
          if (applyRes.exitCode === 0) {
            patchReapplied = true
          } else {
            const reason = applyRes.stderr.trim() || applyRes.stdout.trim() || 'git apply failed'
            patchWarning = `Patch apply failed (${reason}); worktree restored cleanly and backup kept at ${entry.patchPath}.`
          }
        }
      }
    }
  }

  const remaining = entries.filter((e) => e.id !== entry.id)
  await saveArchivedWorktrees(deps.storage, remaining)

  const detailParts = [`Restored "${restoreName}" on branch ${restoredBranch}`]
  if (patchReapplied) {
    detailParts.push('saved patch reapplied')
  } else if (patchWarning) {
    detailParts.push('patch skipped with warning')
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
}

export async function removeArchiveEntry(
  storage: SimpleKeyValueStore,
  archiveId: string
): Promise<{ ok: boolean; removed: boolean; entries: ArchivedWorktreeEntry[] }> {
  const targetId = (archiveId ?? '').trim()
  const existing = await loadArchivedWorktrees(storage)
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
}
