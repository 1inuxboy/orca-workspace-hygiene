// Plugin-managed Soft Workspace Archive Box (stablyai/orca#19673, #28144).
// Stores archived worktree metadata in plugin-owned storage (storage:own) and uses
// public `orca` / `git` CLI only (shell: false). Never deletes Git branches on archive
// and never mutates Orca private SQLite DBs or native sidebar state.
import * as crypto from 'node:crypto'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as zlib from 'node:zlib'
import { type CommandRunner, NodeCommandRunner, resolveDefaultBackupRoot } from './cli.ts'
import { detectWslTarget, isValidWslDistroName } from './wsl-git.ts'

export const STORAGE_KEY_ARCHIVE_BOX = 'hygiene.archiveBox.v1'
export const MAX_ARCHIVE_ENTRIES = 200
const MAX_NOTE_LENGTH = 280
const MAX_UNTRACKED_PATCH_BYTES = 64 * 1024
const UNREPLAYABLE_BINARY_LINE_RE = /^Binary files .+ differ$/m
const GIT_BASE85_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~'
// `ignoreBOM: true` ensures leading UTF-8 BOM bytes (0xEF 0xBB 0xBF / U+FEFF) are NEVER silently
// stripped from raw Git paths or file contents before validation/encoding.
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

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
  statusFingerprint: string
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

type ParsedTrackedEntry = {
  x: string
  y: string
  filePath: string
  oldPath?: string
}

type ParsedPorcelainStatus = {
  dirtyCount: number
  trackedDirtyCount: number
  trackedEntries: ParsedTrackedEntry[]
  untrackedFiles: string[]
  dualStateFiles: string[]
  unmergedFiles: string[]
  unsafePaths: string[]
}

const BOUNDARY_WHITESPACE_RE = /^[\s\u00A0\uFEFF]|[\s\u00A0\uFEFF]$/u
const ASCII_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

/**
 * Validates a Git-reported relative path. Git ALWAYS emits `/` as the directory separator on
 * every platform, so ANY empty path, leading/trailing whitespace (ASCII space/tab, U+00A0 NBSP,
 * U+3000, U+FEFF, or pure-whitespace names), ASCII control char (`[\x00-\x1f\x7f]`), literal
 * backslash (`\`), leading `/`, Windows drive prefix, or traversal segment (`.` / `..` / empty)
 * is strictly rejected to eliminate path-aliasing and truncation bugs permanently.
 */
export function validateGitRelativePath(
  relPath: string,
  options?: { allowTrailingSlash?: boolean }
): { ok: true } | { ok: false; reason: string } {
  if (relPath.length === 0) {
    return { ok: false, reason: 'empty path' }
  }
  if (relPath !== relPath.trim() || BOUNDARY_WHITESPACE_RE.test(relPath)) {
    return { ok: false, reason: 'leading/trailing or pure whitespace' }
  }
  if (ASCII_CONTROL_CHAR_RE.test(relPath)) {
    return { ok: false, reason: 'contains control character' }
  }
  if (relPath.includes('\\')) {
    return { ok: false, reason: 'contains literal backslash (\\)' }
  }
  if (relPath.startsWith('/')) {
    return { ok: false, reason: 'leading slash (absolute path)' }
  }
  if (/^[a-zA-Z]:/.test(relPath)) {
    return { ok: false, reason: 'Windows drive prefix' }
  }
  const trimmed =
    options?.allowTrailingSlash && relPath.endsWith('/') ? relPath.slice(0, -1) : relPath
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty path' }
  }
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      return { ok: false, reason: `invalid path segment "${seg}"` }
    }
    if (seg !== seg.trim() || BOUNDARY_WHITESPACE_RE.test(seg)) {
      return { ok: false, reason: `segment "${seg}" has leading/trailing or pure whitespace` }
    }
  }
  return { ok: true }
}

function joinValidatedGitRelativePath(baseDir: string, relPath: string): string {
  return path.join(baseDir, ...relPath.split('/'))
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

function unquoteGitPath(raw: string): { ok: true; value: string } | { ok: false; reason: string } {
  // NEVER call `.trim()` on raw Git paths: leading/trailing whitespace (including U+00A0 NBSP or
  // pure-whitespace filenames) must be preserved so validation rejects them instead of aliasing!
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    const inner = raw.slice(1, -1)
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
    try {
      return { ok: true, value: STRICT_UTF8_DECODER.decode(Uint8Array.from(bytes)) }
    } catch {
      return { ok: false, reason: 'invalid UTF-8 bytes in quoted Git path' }
    }
  }
  return { ok: true, value: raw }
}

function recordParsedPorcelainEntry(
  acc: {
    untrackedFiles: string[]
    trackedEntries: ParsedTrackedEntry[]
    dualStateFiles: string[]
    unmergedFiles: string[]
    unsafePaths: string[]
    dirtyCount: number
    trackedDirtyCount: number
  },
  x: string,
  y: string,
  filePath: string,
  oldPath?: string
): void {
  acc.dirtyCount += 1
  const isUntracked = x === '?' && y === '?'
  const filePathCheck = validateGitRelativePath(filePath, { allowTrailingSlash: isUntracked })
  if (!filePathCheck.ok) {
    acc.unsafePaths.push(`${JSON.stringify(filePath)} (${filePathCheck.reason})`)
  }
  if (oldPath !== undefined) {
    const oldPathCheck = validateGitRelativePath(oldPath)
    if (!oldPathCheck.ok) {
      acc.unsafePaths.push(`${JSON.stringify(oldPath)} (${oldPathCheck.reason})`)
    }
  }

  if (isUntracked) {
    acc.untrackedFiles.push(filePath)
    return
  }
  acc.trackedDirtyCount += 1
  acc.trackedEntries.push({ x, y, filePath, ...(oldPath !== undefined ? { oldPath } : {}) })

  const isUnmerged =
    x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
  if (isUnmerged) {
    acc.unmergedFiles.push(`${filePath} (${x}${y})`)
  } else if (x !== ' ' && y !== ' ') {
    // File has BOTH staged index and unstaged working-tree edits (MM, AM, AD, MD, RM, etc.).
    acc.dualStateFiles.push(`${filePath} (${x}${y})`)
  }
}

/**
 * Strictly parses raw NUL-delimited `git status --porcelain -z -uall` output bytes:
 * - Zero C-quoting, zero newline splitting, zero ` -> ` rename ambiguity, zero `.trim()`.
 * - Decodes every path with fatal UTF-8 (`TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`).
 * - Rejects malformed framing, missing NUL terminators, missing rename origPath, and unsafe paths.
 */
export function parsePorcelainStatusZBytes(rawBytes: Uint8Array): ParsedPorcelainStatus {
  const acc = {
    untrackedFiles: [] as string[],
    trackedEntries: [] as ParsedTrackedEntry[],
    dualStateFiles: [] as string[],
    unmergedFiles: [] as string[],
    unsafePaths: [] as string[],
    dirtyCount: 0,
    trackedDirtyCount: 0
  }

  if (rawBytes.length === 0) {
    return acc
  }

  // Split strictly on 0x00; valid non-empty `-z` output MUST end with 0x00.
  if (rawBytes[rawBytes.length - 1] !== 0x00) {
    acc.dirtyCount += 1
    acc.unsafePaths.push('(malformed -z status output: missing trailing NUL byte)')
    return acc
  }

  const records: Uint8Array[] = []
  let start = 0
  for (let i = 0; i < rawBytes.length; i += 1) {
    if (rawBytes[i] === 0x00) {
      records.push(rawBytes.subarray(start, i))
      start = i + 1
    }
  }

  for (let idx = 0; idx < records.length; idx += 1) {
    const rec = records[idx]
    if (rec.length < 4 || rec[2] !== 0x20) {
      acc.dirtyCount += 1
      acc.unsafePaths.push(`(malformed -z status record #${idx})`)
      continue
    }
    const x = String.fromCharCode(rec[0])
    const y = String.fromCharCode(rec[1])
    let filePath: string
    try {
      filePath = STRICT_UTF8_DECODER.decode(rec.subarray(3))
    } catch {
      acc.dirtyCount += 1
      acc.unsafePaths.push(`(invalid UTF-8 filename bytes in -z status record #${idx})`)
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        idx += 1
      }
      continue
    }

    let oldPath: string | undefined
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      idx += 1
      if (idx >= records.length) {
        acc.dirtyCount += 1
        acc.unsafePaths.push(`${JSON.stringify(filePath)} (missing rename/copy origin record)`)
        continue
      }
      try {
        oldPath = STRICT_UTF8_DECODER.decode(records[idx])
      } catch {
        acc.dirtyCount += 1
        acc.unsafePaths.push(`${JSON.stringify(filePath)} (invalid UTF-8 bytes in rename/copy origin)`)
        continue
      }
    }

    recordParsedPorcelainEntry(acc, x, y, filePath, oldPath)
  }

  return acc
}

function parsePorcelainStatus(stdout: string): ParsedPorcelainStatus {
  const acc = {
    untrackedFiles: [] as string[],
    trackedEntries: [] as ParsedTrackedEntry[],
    dualStateFiles: [] as string[],
    unmergedFiles: [] as string[],
    unsafePaths: [] as string[],
    dirtyCount: 0,
    trackedDirtyCount: 0
  }

  if (stdout.length === 0) {
    return acc
  }

  const lines = stdout.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    // Strip ONLY a single trailing `\r` from CRLF line endings; NEVER `.trim()`!
    const rawLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i]
    if (rawLine.length === 0) {
      // Ignore only the trailing empty element after final `\n`.
      if (i === lines.length - 1) continue
      acc.dirtyCount += 1
      acc.unsafePaths.push(`(blank status line #${i + 1})`)
      continue
    }
    if (rawLine.startsWith('## ')) continue
    if (rawLine.length < 4 || rawLine[2] !== ' ') {
      acc.dirtyCount += 1
      acc.unsafePaths.push(`(malformed status line: ${JSON.stringify(rawLine)})`)
      continue
    }
    const x = rawLine[0]
    const y = rawLine[1]
    const rawPathSpec = rawLine.slice(3)

    let filePath: string
    let oldPath: string | undefined
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && rawPathSpec.includes(' -> ')) {
      const sepIdx = rawPathSpec.indexOf(' -> ')
      const oldDecoded = unquoteGitPath(rawPathSpec.slice(0, sepIdx))
      const newDecoded = unquoteGitPath(rawPathSpec.slice(sepIdx + 4))
      if (!oldDecoded.ok || !newDecoded.ok) {
        acc.dirtyCount += 1
        acc.unsafePaths.push(
          `${JSON.stringify(rawPathSpec)} (${!oldDecoded.ok ? oldDecoded.reason : (!newDecoded.ok ? newDecoded.reason : 'invalid')})`
        )
        continue
      }
      oldPath = oldDecoded.value
      filePath = newDecoded.value
    } else {
      const decoded = unquoteGitPath(rawPathSpec)
      if (!decoded.ok) {
        acc.dirtyCount += 1
        acc.unsafePaths.push(`${JSON.stringify(rawPathSpec)} (${decoded.reason})`)
        continue
      }
      filePath = decoded.value
    }

    recordParsedPorcelainEntry(acc, x, y, filePath, oldPath)
  }

  return acc
}

function parsePorcelainStatusResult(statusRes: {
  stdout: string
  stdoutBuffer?: Uint8Array
}): { porcelain: ParsedPorcelainStatus; rawStatusBytes: Uint8Array } {
  // Production `NodeCommandRunner` with `rawStdout: true` ALWAYS populates `stdoutBuffer` with raw `-z` bytes.
  if (statusRes.stdoutBuffer !== undefined) {
    return {
      porcelain: parsePorcelainStatusZBytes(statusRes.stdoutBuffer),
      rawStatusBytes: statusRes.stdoutBuffer
    }
  }
  const utf8Bytes = Buffer.from(statusRes.stdout, 'utf8')
  if (statusRes.stdout.includes('\0')) {
    return {
      porcelain: parsePorcelainStatusZBytes(utf8Bytes),
      rawStatusBytes: utf8Bytes
    }
  }
  return {
    porcelain: parsePorcelainStatus(statusRes.stdout),
    rawStatusBytes: utf8Bytes
  }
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
    const cleanRel = rel.endsWith('/') ? rel.slice(0, -1) : rel
    if (cleanRel.length === 0) {
      skipped.push('(empty untracked path)')
      continue
    }
    const pathCheck = validateGitRelativePath(cleanRel)
    if (!pathCheck.ok) {
      skipped.push(`${JSON.stringify(cleanRel)} (${pathCheck.reason})`)
      continue
    }
    const full = joinValidatedGitRelativePath(worktreePath, cleanRel)
    try {
      const st = await fsp.lstat(full)
      if (st.isSymbolicLink()) {
        skipped.push(`${cleanRel} (symlink)`)
        continue
      }
      if (st.isDirectory()) {
        const children = await fsp.readdir(full)
        for (const child of children) {
          if (
            child.length === 0 ||
            child === '.' ||
            child === '..' ||
            child.includes('\\') ||
            child.includes('/') ||
            ASCII_CONTROL_CHAR_RE.test(child) ||
            child !== child.trim() ||
            BOUNDARY_WHITESPACE_RE.test(child)
          ) {
            skipped.push(`${cleanRel}/${JSON.stringify(child)} (unsafe directory entry name)`)
            continue
          }
          queue.push(path.posix.join(cleanRel, child))
        }
      } else if (st.isFile()) {
        files.push(cleanRel)
      } else {
        skipped.push(`${cleanRel} (non-regular file)`)
      }
    } catch {
      skipped.push(`${cleanRel} (unreadable or missing on disk)`)
    }
  }
  return { files, skipped }
}

function encodeGitBase85(buf: Uint8Array): string {
  let out = ''
  for (let i = 0; i < buf.length; i += 4) {
    let acc =
      (buf[i] ?? 0) * 16_777_216 +
      (buf[i + 1] ?? 0) * 65_536 +
      (buf[i + 2] ?? 0) * 256 +
      (buf[i + 3] ?? 0)
    const chars = new Array<string>(5)
    for (let j = 4; j >= 0; j -= 1) {
      chars[j] = GIT_BASE85_ALPHABET[acc % 85]
      acc = Math.floor(acc / 85)
    }
    out += chars.join('')
  }
  return out
}

/**
 * Emits a pure 7-bit ASCII `GIT binary patch` literal for any new file whose raw bytes
 * contain non-UTF-8 sequences or CR (`0x0d`), guaranteeing 100% byte-for-byte replay via `git apply`.
 */
function buildUntrackedFileBinaryPatch(relPath: string, rawBuf: Uint8Array): string {
  const check = validateGitRelativePath(relPath)
  if (!check.ok) {
    throw new Error(`Unsafe Git relative path "${relPath}": ${check.reason}`)
  }
  const deflated = zlib.deflateSync(rawBuf)
  const blobHeader = Buffer.from(`blob ${rawBuf.length}\0`, 'ascii')
  const sha = crypto.createHash('sha1').update(blobHeader).update(rawBuf).digest('hex')

  const lines: string[] = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    `index 0000000000000000000000000000000000000000..${sha}`,
    'GIT binary patch',
    `literal ${rawBuf.length}`
  ]
  for (let off = 0; off < deflated.length; off += 52) {
    const chunk = deflated.subarray(off, Math.min(off + 52, deflated.length))
    const lenChar =
      chunk.length <= 26
        ? String.fromCharCode(64 + chunk.length)
        : String.fromCharCode(96 + chunk.length - 26)
    lines.push(lenChar + encodeGitBase85(chunk))
  }
  lines.push('', 'literal 0', 'HcmV?d00001', '', '')
  return lines.join('\n')
}

function buildUntrackedFileUnifiedDiff(relPath: string, content: string): string {
  const check = validateGitRelativePath(relPath)
  if (!check.ok) {
    throw new Error(`Unsafe Git relative path "${relPath}": ${check.reason}`)
  }
  const hasTrailingNewline = content.endsWith('\n')
  const body = hasTrailingNewline ? content.slice(0, -1) : content
  const lines = body.length === 0 && !hasTrailingNewline ? [] : body.split('\n')

  if (lines.length === 0) {
    return [
      `diff --git a/${relPath} b/${relPath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${relPath}`,
      ''
    ].join('\n')
  }

  const hunkLines = lines.map((line) => `+${line}`)
  if (!hasTrailingNewline) {
    hunkLines.push('\\ No newline at end of file')
  }

  return [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...hunkLines,
    ''
  ].join('\n')
}

function encodeUntrackedFileByteExactPatch(relPath: string, rawBuf: Uint8Array): string {
  // Never strip CRLF (\r) or decode lossy UTF-8. Use human-readable unified diff ONLY for
  // strict valid UTF-8 without CR bytes; use lossless pure-ASCII GIT binary patch otherwise.
  const hasCr = Buffer.from(rawBuf).includes(0x0d)
  if (!hasCr) {
    try {
      const strictUtf8 = STRICT_UTF8_DECODER.decode(rawBuf)
      return buildUntrackedFileUnifiedDiff(relPath, strictUtf8)
    } catch {
      // Invalid UTF-8 (e.g., Latin-1): fall through to byte-exact GIT binary patch.
    }
  }
  return buildUntrackedFileBinaryPatch(relPath, rawBuf)
}

async function defaultWritePatchFile(filePath: string, content: string | Uint8Array): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  if (typeof content === 'string') {
    await fsp.writeFile(filePath, content, 'utf8')
  } else {
    await fsp.writeFile(filePath, content)
  }
}

async function defaultReadPatchFile(filePath: string): Promise<string | null> {
  try {
    return await fsp.readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

async function defaultReadPatchBytes(filePath: string): Promise<Uint8Array | null> {
  try {
    return await fsp.readFile(filePath)
  } catch {
    return null
  }
}

function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function appendTrailingNewlineBuffer(buf: Uint8Array): Uint8Array {
  if (buf.length === 0) return buf
  if (buf[buf.length - 1] === 0x0a) return buf
  return Buffer.concat([buf, Buffer.from('\n', 'ascii')])
}

function bufferHasText(buf: Uint8Array): boolean {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i]
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      return true
    }
  }
  return false
}

function hasUnreplayableBinaryLine(buf: Uint8Array): boolean {
  return UNREPLAYABLE_BINARY_LINE_RE.test(Buffer.from(buf).toString('latin1'))
}

async function directoryExistsOnDisk(dirPath: string): Promise<boolean> {
  try {
    const st = await fsp.stat(dirPath)
    return st.isDirectory()
  } catch {
    return false
  }
}

/**
 * Verifies a written `.patch` byte payload by replaying it in an isolated temporary Git directory
 * populated with exact `HEAD` baseline blobs and comparing SHA-256 of every touched/untracked file
 * byte-for-byte against the live worktree (and confirming deleted files are absent).
 */
export async function verifyIsolatedPatchReplay(input: {
  worktreePath: string
  hostWorktreePath: string
  patchBytes: Uint8Array
  trackedEntries: readonly ParsedTrackedEntry[]
  untrackedFiles: readonly string[]
  wslDistro?: string | null
  runner: Pick<CommandRunner, 'runGit'>
}): Promise<{ ok: boolean; detail: string }> {
  const localGit = new NodeCommandRunner()
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-patch-verify-'))
  const gitOpts = input.wslDistro ? { wslDistro: input.wslDistro } : undefined

  try {
    const initRes = await localGit.runGit(tmpDir, ['init'], 10_000)
    if (initRes.exitCode !== 0) {
      return { ok: false, detail: `Isolated git init failed: ${initRes.stderr.trim()}` }
    }

    // Populate exact HEAD baseline blobs for all touched tracked paths (if present in HEAD).
    const baselinePaths = new Set<string>()
    for (const entry of input.trackedEntries) {
      if (entry.oldPath) {
        baselinePaths.add(entry.oldPath)
      } else if (entry.x !== 'A') {
        baselinePaths.add(entry.filePath)
      }
    }

    for (const relPath of baselinePaths) {
      const pathCheck = validateGitRelativePath(relPath)
      if (!pathCheck.ok) {
        return { ok: false, detail: `Unsafe baseline path rejected ("${relPath}": ${pathCheck.reason})` }
      }
      const catRes = await input.runner.runGit(
        input.worktreePath,
        ['cat-file', 'blob', `HEAD:${relPath}`],
        8_000,
        { ...gitOpts, rawStdout: true }
      )
      if (catRes.exitCode === 0) {
        const blobBytes = catRes.stdoutBuffer ?? Buffer.from(catRes.stdout, 'utf8')
        const dest = joinValidatedGitRelativePath(tmpDir, relPath)
        await fsp.mkdir(path.dirname(dest), { recursive: true })
        await fsp.writeFile(dest, blobBytes)
      }
    }

    const checkRes = await localGit.runGit(
      tmpDir,
      ['-c', 'core.autocrlf=false', 'apply', '--check', '-'],
      10_000,
      { stdin: input.patchBytes }
    )
    if (checkRes.exitCode !== 0) {
      const reason = checkRes.stderr.trim() || checkRes.stdout.trim() || `exit ${checkRes.exitCode}`
      return { ok: false, detail: `Isolated git apply --check failed (${reason})` }
    }

    const applyRes = await localGit.runGit(
      tmpDir,
      ['-c', 'core.autocrlf=false', 'apply', '-'],
      10_000,
      { stdin: input.patchBytes }
    )
    if (applyRes.exitCode !== 0) {
      const reason = applyRes.stderr.trim() || applyRes.stdout.trim() || `exit ${applyRes.exitCode}`
      return { ok: false, detail: `Isolated git apply failed (${reason})` }
    }

    // Compare SHA-256 byte-for-byte for every live modified/added/renamed/untracked file.
    const expectedPresent = new Set<string>()
    const expectedAbsent = new Set<string>()

    for (const entry of input.trackedEntries) {
      if (entry.x === 'D' || entry.y === 'D') {
        expectedAbsent.add(entry.filePath)
      } else {
        expectedPresent.add(entry.filePath)
        if (entry.oldPath && entry.oldPath !== entry.filePath && entry.x !== 'C') {
          expectedAbsent.add(entry.oldPath)
        }
      }
    }
    for (const rel of input.untrackedFiles) {
      expectedPresent.add(rel)
    }

    for (const relPath of expectedPresent) {
      const pathCheck = validateGitRelativePath(relPath)
      if (!pathCheck.ok) {
        return { ok: false, detail: `Unsafe relative path rejected during replay ("${relPath}": ${pathCheck.reason})` }
      }
      const liveFull = joinValidatedGitRelativePath(input.hostWorktreePath, relPath)
      const replayedFull = joinValidatedGitRelativePath(tmpDir, relPath)
      let liveBuf: Uint8Array
      let replayedBuf: Uint8Array
      try {
        liveBuf = await fsp.readFile(liveFull)
      } catch {
        return { ok: false, detail: `Live worktree file unreadable during verification: ${relPath}` }
      }
      try {
        replayedBuf = await fsp.readFile(replayedFull)
      } catch {
        return { ok: false, detail: `Replayed patch did not materialize file: ${relPath}` }
      }
      if (liveBuf.length !== replayedBuf.length || sha256Hex(liveBuf) !== sha256Hex(replayedBuf)) {
        return {
          ok: false,
          detail: `Byte-for-byte SHA-256 verification mismatch on "${relPath}" (live ${liveBuf.length}B vs replayed ${replayedBuf.length}B)`
        }
      }
    }

    for (const relPath of expectedAbsent) {
      const pathCheck = validateGitRelativePath(relPath)
      if (!pathCheck.ok) {
        return { ok: false, detail: `Unsafe deleted path rejected during replay ("${relPath}": ${pathCheck.reason})` }
      }
      const replayedFull = joinValidatedGitRelativePath(tmpDir, relPath)
      try {
        await fsp.lstat(replayedFull)
        return {
          ok: false,
          detail: `Deleted file "${relPath}" remained present after isolated patch replay`
        }
      } catch {
        // Expected ENOENT: file was cleanly deleted by patch replay.
      }
    }

    return { ok: true, detail: 'Isolated replay and byte-for-byte SHA-256 verification passed.' }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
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

const FULL_COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

function parseFullCommitSha(stdout: string): string | null {
  const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return FULL_COMMIT_SHA_RE.test(firstLine) ? firstLine : null
}

async function verifyLiveGitHeadAndBranch(
  worktreePath: string,
  expectedBranch: string,
  gitOpts: { wslDistro?: string } | undefined,
  runner: Pick<CommandRunner, 'runGit'>
): Promise<{ ok: true; headSha: string } | { ok: false; detail: string }> {
  const [headRes, symRes] = await Promise.all([
    runner.runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], 8_000, gitOpts),
    runner.runGit(worktreePath, ['symbolic-ref', '-q', 'HEAD'], 8_000, gitOpts)
  ])
  const headSha = headRes.exitCode === 0 ? parseFullCommitSha(headRes.stdout) : null
  if (!headSha) {
    const errDetail = headRes.stderr.trim() || headRes.stdout.trim() || `exit ${headRes.exitCode}`
    return {
      ok: false,
      detail: `Failed to resolve full HEAD commit SHA (${errDetail}); refusing to remove worktree without verified commit identity.`
    }
  }
  const liveSym = symRes.exitCode === 0 ? symRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '' : ''
  const expectedSym = `refs/heads/${expectedBranch}`
  if (liveSym !== expectedSym) {
    return {
      ok: false,
      detail: `Worktree branch HEAD ref mismatch (expected '${expectedSym}', got '${liveSym || 'detached/unknown'}'); refusing to archive under mismatched branch.`
    }
  }
  return { ok: true, headSha }
}

/**
 * Computes a deterministic TOCTOU fingerprint of a worktree's state from an already-fetched
 * `status --porcelain -uall` output (so pre-build patch generation and baseline fingerprinting
 * share the exact same porcelain snapshot with zero gap).
 */
async function hashWorktreeStateFromPorcelain(
  hostWorktreePath: string,
  rawStatusBytes: Uint8Array,
  porcelain: ParsedPorcelainStatus,
  requireOnDisk: boolean
): Promise<{ ok: true; fingerprint: string } | { ok: false; detail: string }> {
  if (porcelain.unsafePaths.length > 0) {
    return {
      ok: false,
      detail: `Unsafe Git path(s) rejected (${porcelain.unsafePaths.slice(0, 5).join(', ')})`
    }
  }
  if (porcelain.dirtyCount === 0 && !requireOnDisk) {
    return { ok: true, fingerprint: sha256Hex(rawStatusBytes) }
  }
  const onDisk = await directoryExistsOnDisk(hostWorktreePath)
  if (!onDisk) {
    return {
      ok: false,
      detail: `Worktree directory is unreadable on host filesystem (${hostWorktreePath}); refusing unverified fingerprint.`
    }
  }
  const hash = crypto.createHash('sha256')
  hash.update('PORCELAIN_Z\0')
  hash.update(rawStatusBytes)
  const paths = new Set<string>()
  for (const entry of porcelain.trackedEntries) {
    if (entry.x !== 'D' && entry.y !== 'D') {
      paths.add(entry.filePath)
    }
  }
  const expanded = await expandUntrackedFiles(hostWorktreePath, porcelain.untrackedFiles)
  if (expanded.skipped.length > 0) {
    return {
      ok: false,
      detail: `Unable to read all untracked entries for fingerprint (${expanded.skipped.slice(0, 3).join(', ')})`
    }
  }
  for (const rel of expanded.files) {
    paths.add(rel)
  }
  for (const rel of Array.from(paths).sort()) {
    const pathCheck = validateGitRelativePath(rel)
    if (!pathCheck.ok) {
      return {
        ok: false,
        detail: `Unsafe Git path "${rel}" rejected during fingerprint verification (${pathCheck.reason})`
      }
    }
    hash.update('\0FILE\0')
    hash.update(rel, 'utf8')
    hash.update('\0')
    try {
      const buf = await fsp.readFile(joinValidatedGitRelativePath(hostWorktreePath, rel))
      hash.update(sha256Hex(buf), 'ascii')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        detail: `Failed to read dirty file "${rel}" on disk during fingerprint verification (${msg})`
      }
    }
  }
  return { ok: true, fingerprint: hash.digest('hex') }
}

/**
 * Computes a deterministic TOCTOU fingerprint of a worktree's state:
 * - Captures raw NUL-delimited `git status --porcelain -z -uall` (`rawStdout: true`) so quoting,
 *   newlines, whitespace, and non-UTF-8 filename bytes are never silently mangled.
 * - For dirty worktrees (or when `requireOnDisk` is true), requires host filesystem readability
 *   and hashes the exact raw bytes of every dirty/untracked file — failing closed on ANY disk or
 *   file read error (zero status-text-only production fallback).
 */
export async function computeWorktreeContentFingerprint(
  input: { worktreePath: string; wslDistro?: string | null; requireOnDisk?: boolean },
  runner: Pick<CommandRunner, 'runGit'>
): Promise<
  | { ok: true; fingerprint: string; porcelainStdout: string }
  | { ok: false; detail: string }
> {
  const gitOpts = input.wslDistro
    ? { wslDistro: input.wslDistro, rawStdout: true }
    : { rawStdout: true }
  const statusRes = await runner.runGit(
    input.worktreePath,
    ['status', '--porcelain', '-z', '-uall'],
    8_000,
    gitOpts
  )
  if (statusRes.exitCode !== 0) {
    const errDetail = statusRes.stderr.trim() || statusRes.stdout.trim() || `exit ${statusRes.exitCode}`
    return { ok: false, detail: errDetail }
  }
  const { porcelain, rawStatusBytes } = parsePorcelainStatusResult(statusRes)
  const hostWorktreePath = resolveHostFsPath(input.worktreePath, input.wslDistro)
  const hashed = await hashWorktreeStateFromPorcelain(
    hostWorktreePath,
    rawStatusBytes,
    porcelain,
    Boolean(input.requireOnDisk)
  )
  if (!hashed.ok) {
    return hashed
  }
  return { ok: true, fingerprint: hashed.fingerprint, porcelainStdout: statusRes.stdout }
}

async function buildArchivePatchContent(
  worktreePath: string,
  porcelain: ParsedPorcelainStatus,
  runner: Pick<CommandRunner, 'runGit'>,
  options?: { wslDistro?: string | null; reportedDirty?: boolean }
): Promise<{
  patchBytes: Uint8Array
  patchContent: string
  expandedUntrackedFiles: string[]
  skippedFiles: string[]
  diffFailed: boolean
  unreplayableBinary: boolean
}> {
  const chunks: Uint8Array[] = []
  const skippedFiles: string[] = []
  let diffFailed = false
  let unreplayableBinary = false
  const gitOpts = options?.wslDistro
    ? { wslDistro: options.wslDistro, rawStdout: true }
    : { rawStdout: true }

  const needTrackedDiff = porcelain.trackedDirtyCount > 0 || Boolean(options?.reportedDirty)
  if (needTrackedDiff) {
    const diffHeadRes = await runner.runGit(
      worktreePath,
      ['diff', '--binary', 'HEAD', '--no-color'],
      10_000,
      gitOpts
    )
    if (diffHeadRes.exitCode === 0) {
      const rawDiff = diffHeadRes.stdoutBuffer ?? Buffer.from(diffHeadRes.stdout, 'utf8')
      if (bufferHasText(rawDiff)) {
        if (hasUnreplayableBinaryLine(rawDiff)) {
          unreplayableBinary = true
        }
        chunks.push(appendTrailingNewlineBuffer(rawDiff))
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
      if (staged.exitCode === 0) {
        const rawStaged = staged.stdoutBuffer ?? Buffer.from(staged.stdout, 'utf8')
        if (bufferHasText(rawStaged)) {
          if (hasUnreplayableBinaryLine(rawStaged)) unreplayableBinary = true
          chunks.push(appendTrailingNewlineBuffer(rawStaged))
        }
      }
      if (unstaged.exitCode === 0) {
        const rawUnstaged = unstaged.stdoutBuffer ?? Buffer.from(unstaged.stdout, 'utf8')
        if (bufferHasText(rawUnstaged)) {
          if (hasUnreplayableBinaryLine(rawUnstaged)) unreplayableBinary = true
          chunks.push(appendTrailingNewlineBuffer(rawUnstaged))
        }
      }
    }
  }

  const hostWorktreePath = resolveHostFsPath(worktreePath, options?.wslDistro)
  const expanded = await expandUntrackedFiles(hostWorktreePath, porcelain.untrackedFiles)
  skippedFiles.push(...expanded.skipped)
  for (const relPath of expanded.files) {
    const pathCheck = validateGitRelativePath(relPath)
    if (!pathCheck.ok) {
      skippedFiles.push(`${relPath} (${pathCheck.reason})`)
      continue
    }
    try {
      const fullPath = joinValidatedGitRelativePath(hostWorktreePath, relPath)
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
      chunks.push(Buffer.from(encodeUntrackedFileByteExactPatch(relPath, rawBuf), 'utf8'))
    } catch {
      skippedFiles.push(`${relPath} (unreadable)`)
    }
  }

  const patchBytes = Buffer.concat(chunks)
  return {
    patchBytes,
    patchContent: Buffer.from(patchBytes).toString('utf8'),
    expandedUntrackedFiles: expanded.files,
    skippedFiles,
    diffFailed,
    unreplayableBinary
  }
}

/**
 * Shared fail-closed, byte-exact lossless dirty-worktree backup exporter used by BOTH
 * Soft Archive (`archiveWorktree`) and Backup & Delete (`HygieneService.deleteWorktree`).
 * Guarantees `--force` deletion NEVER proceeds unless:
 *  1. No file has dual staged+unstaged (`MM`/`AM`/etc.) or unmerged (`UU`/`AA`/`DD`) state,
 *  2. All tracked (`--binary`) and untracked changes are encoded byte-exactly,
 *  3. The written `.patch` passes isolated temp-dir `git apply --check -` + `git apply -`
 *     and SHA-256 byte-for-byte verification against the live worktree.
 */
export async function exportLosslessDirtyPatch(
  input: LosslessDirtyBackupInput,
  deps: {
    runner: Pick<CommandRunner, 'runGit'>
    writePatchFile?: (filePath: string, content: string) => Promise<void>
    /** Test-only replay verifier override; production ALWAYS runs `verifyIsolatedPatchReplay`. */
    verifyReplay?: typeof verifyIsolatedPatchReplay
  }
): Promise<LosslessDirtyBackupResult> {
  const gitOpts = input.wslDistro
    ? { wslDistro: input.wslDistro, rawStdout: true }
    : { rawStdout: true }
  const statusRes = await deps.runner.runGit(
    input.worktreePath,
    ['status', '--porcelain', '-z', '-uall'],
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
      statusFingerprint: '',
      detail: `Failed to inspect Git working tree status (${errDetail}); operation aborted to prevent silent data loss.`
    }
  }

  const { porcelain, rawStatusBytes } = parsePorcelainStatusResult(statusRes)
  if (porcelain.unsafePaths.length > 0) {
    const preview = porcelain.unsafePaths.slice(0, 5).join(', ')
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      statusFingerprint: '',
      detail: `Unsafe Git path(s) detected (${preview}); refusing backup+removal to prevent path aliasing or data loss.`
    }
  }

  const hasDirty = porcelain.dirtyCount > 0 || Boolean(input.reportedDirty)
  if (!hasDirty) {
    return {
      ok: true,
      hasDirty: false,
      dirtyCount: 0,
      patchPath: null,
      patchContent: '',
      statusFingerprint: sha256Hex(rawStatusBytes),
      detail: 'Working tree is clean.'
    }
  }

  if (porcelain.unmergedFiles.length > 0) {
    const preview = porcelain.unmergedFiles.slice(0, 5).join(', ')
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      statusFingerprint: '',
      detail: `Worktree has unmerged conflict entries (${preview}); resolve conflicts before backup+removal.`
    }
  }

  if (porcelain.dualStateFiles.length > 0) {
    const preview = porcelain.dualStateFiles.slice(0, 5).join(', ')
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      statusFingerprint: '',
      detail: `File(s) have both staged index and unstaged worktree edits (${preview}); commit or unstage first so intermediate index state is never lost.`
    }
  }

  // Capture SINGLE pre-build canonical fingerprint strictly from this initial porcelain snapshot
  // BEFORE building the patch (and verify post-build fingerprint matches it verbatim after replay!).
  const hostWorktreePath = resolveHostFsPath(input.worktreePath, input.wslDistro)
  const preBuildFpRes = await hashWorktreeStateFromPorcelain(
    hostWorktreePath,
    rawStatusBytes,
    porcelain,
    true
  )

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
      statusFingerprint: '',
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
      statusFingerprint: '',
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
      statusFingerprint: '',
      detail: `Cannot safely back up all untracked files into .patch (${preview}${more}); commit or move them manually first.`
    }
  }

  if (!bufferHasText(patchBuild.patchBytes)) {
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      statusFingerprint: '',
      detail: 'Dirty worktree produced an empty .patch backup; operation aborted to avoid removing uncommitted changes without backup.'
    }
  }

  // Fail closed if pre-build on-disk fingerprint failed (ZERO production fallback).
  if (!preBuildFpRes.ok) {
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      statusFingerprint: '',
      detail: `Failed to verify dirty worktree files on disk (${preBuildFpRes.detail}); operation aborted so uncommitted work stays intact.`
    }
  }
  const preBuildFingerprint = preBuildFpRes.fingerprint

  const nowMs = input.nowMs ?? Date.now()
  const backupRoot = input.backupRoot?.trim() || resolveDefaultBackupRoot()
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
  const label = sanitizeFileSegment(input.displayName || 'worktree')
  const filePrefix = input.prefix ? `${sanitizeFileSegment(input.prefix)}-` : ''
  const targetPatchPath = path.join(backupRoot, `${filePrefix}${label}-${stamp}.patch`)

  try {
    if (deps.writePatchFile) {
      await deps.writePatchFile(targetPatchPath, patchBuild.patchContent)
    } else {
      await defaultWritePatchFile(targetPatchPath, patchBuild.patchBytes)
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      statusFingerprint: preBuildFingerprint,
      detail: `Failed to save dirty patch backup (${errMsg}); operation aborted so uncommitted work stays intact.`
    }
  }

  // Mandatory isolated replay & byte-for-byte SHA-256 verification BEFORE returning ok=true.
  // ZERO `--stat` fallback: if read-back or isolated replay fails for any reason, fail closed!
  const readBackBytes = deps.writePatchFile
    ? patchBuild.patchBytes
    : await defaultReadPatchBytes(targetPatchPath)
  if (!readBackBytes || !bufferHasText(readBackBytes)) {
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      statusFingerprint: preBuildFingerprint,
      detail: `Failed to read back written .patch backup (${targetPatchPath}) for replay verification; operation aborted so uncommitted work stays intact.`
    }
  }

  const runVerifyReplay = deps.verifyReplay ?? verifyIsolatedPatchReplay
  const replayCheck = await runVerifyReplay({
    worktreePath: input.worktreePath,
    hostWorktreePath,
    patchBytes: readBackBytes,
    trackedEntries: porcelain.trackedEntries,
    untrackedFiles: patchBuild.expandedUntrackedFiles,
    wslDistro: input.wslDistro,
    runner: deps.runner
  })
  if (!replayCheck.ok) {
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      statusFingerprint: preBuildFingerprint,
      detail: `Backup patch replay verification failed (${replayCheck.detail}); operation aborted so uncommitted work stays intact.`
    }
  }

  // Post-build & post-replay invariance check: assert NOTHING changed between pre-build baseline
  // and post-replay completion (catches status sequences like ['A', 'A+B', 'A+B']!).
  const postBuildFpRes = await computeWorktreeContentFingerprint(
    { worktreePath: input.worktreePath, wslDistro: input.wslDistro, requireOnDisk: true },
    deps.runner
  )
  if (!postBuildFpRes.ok || postBuildFpRes.fingerprint !== preBuildFingerprint) {
    const reason = postBuildFpRes.ok
      ? 'worktree changed while building/verifying patch backup'
      : postBuildFpRes.detail
    return {
      ok: false,
      hasDirty: true,
      dirtyCount: porcelain.dirtyCount,
      patchPath: null,
      patchContent: '',
      statusFingerprint: preBuildFingerprint,
      detail: `Backup invariance verification failed (${reason}); operation aborted so uncommitted work stays intact.`
    }
  }

  return {
    ok: true,
    hasDirty: true,
    dirtyCount: porcelain.dirtyCount,
    patchPath: targetPatchPath,
    patchContent: patchBuild.patchContent,
    statusFingerprint: preBuildFingerprint,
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

function makeCorruptArchiveError(detail: string): Error & { code: string } {
  const err = new Error(
    `Corrupt archive box storage payload (${detail}); refusing to overwrite existing records.`
  ) as Error & { code: string }
  err.code = 'corrupt_storage'
  return err
}

function assertNullableStringField(val: unknown, field: string, idx: number): string | null {
  if (val === null || val === undefined) return null
  if (typeof val !== 'string') {
    throw makeCorruptArchiveError(`entry[${idx}].${field} must be string or null`)
  }
  const trimmed = val.trim()
  return trimmed ? trimmed : null
}

/**
 * Strict fail-closed archive loader used by all mutating operations.
 * Validates EVERY element's required schema fields strictly (never silently dropping corrupt entries)
 * so storage read errors or corrupt items NEVER overwrite existing archive records.
 */
export async function loadArchivedWorktreesStrict(
  storage: SimpleKeyValueStore
): Promise<ArchivedWorktreeEntry[]> {
  const raw = await storage.get(STORAGE_KEY_ARCHIVE_BOX)
  if (raw === null || raw === undefined) {
    return []
  }
  if (!Array.isArray(raw)) {
    throw makeCorruptArchiveError('root value must be an array')
  }

  const seen = new Set<string>()
  const entries: ArchivedWorktreeEntry[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw makeCorruptArchiveError(`entry[${i}] must be an object`)
    }
    const rec = item as Record<string, unknown>
    const id = parseOptionalString(rec.id)
    const originalWorktreeId = parseOptionalString(rec.originalWorktreeId)
    const originalPath = parseOptionalString(rec.originalPath)
    const branch = normalizeBranchName(typeof rec.branch === 'string' ? rec.branch : '')
    if (!id || !originalWorktreeId || !originalPath || !branch) {
      throw makeCorruptArchiveError(`entry[${i}] missing required id/originalWorktreeId/originalPath/branch`)
    }
    if (seen.has(id)) {
      throw makeCorruptArchiveError(`duplicate archive id "${id}"`)
    }
    seen.add(id)

    if (
      typeof rec.archivedAt !== 'number' ||
      !Number.isFinite(rec.archivedAt) ||
      rec.archivedAt < 0
    ) {
      throw makeCorruptArchiveError(`entry[${i}].archivedAt must be a non-negative number`)
    }
    if (typeof rec.hadDirtyChanges !== 'boolean') {
      throw makeCorruptArchiveError(`entry[${i}].hadDirtyChanges must be boolean`)
    }
    if (rec.pending !== undefined && typeof rec.pending !== 'boolean') {
      throw makeCorruptArchiveError(`entry[${i}].pending must be boolean`)
    }
    const repoName = assertNullableStringField(rec.repoName, 'repoName', i) ?? 'unknown-repo'
    const displayName = assertNullableStringField(rec.displayName, 'displayName', i) ?? branch
    const environment = assertNullableStringField(rec.environment, 'environment', i) ?? 'local'
    const rawNote = assertNullableStringField(rec.note, 'note', i)
    const wslDistro = assertNullableStringField(rec.wslDistro, 'wslDistro', i)

    entries.push({
      id,
      originalWorktreeId,
      repoId: assertNullableStringField(rec.repoId, 'repoId', i),
      repoName,
      repoRootPath: assertNullableStringField(rec.repoRootPath, 'repoRootPath', i),
      originalPath,
      branch,
      headSha: assertNullableStringField(rec.headSha, 'headSha', i),
      parentWorktreeId: assertNullableStringField(rec.parentWorktreeId, 'parentWorktreeId', i),
      displayName,
      note: rawNote ? rawNote.slice(0, MAX_NOTE_LENGTH) : null,
      archivedAt: Math.trunc(rec.archivedAt),
      patchPath: assertNullableStringField(rec.patchPath, 'patchPath', i),
      hadDirtyChanges: rec.hadDirtyChanges,
      environment,
      ...(wslDistro ? { wslDistro } : {}),
      ...(rec.pending === true ? { pending: true } : {})
    })
  }

  entries.sort((a, b) => b.archivedAt - a.archivedAt)
  return entries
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
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    const err = new Error(
      `Archive box capacity exceeded (${entries.length}/${MAX_ARCHIVE_ENTRIES}); refusing silent eviction.`
    ) as Error & { code: string }
    err.code = 'archive_full'
    throw err
  }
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
    /** Optional in-lock live identity + `worktree ps` + tags-store verifier invoked before backup and immediately before `orca worktree rm`. */
    verifyLiveBeforeRm?: () => Promise<{ ok: true } | { ok: false; detail: string }>
    /** Test-only replay verifier override; production ALWAYS runs `verifyIsolatedPatchReplay`. */
    verifyReplay?: typeof verifyIsolatedPatchReplay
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

    // Never silently evict existing archived records once at MAX_ARCHIVE_ENTRIES capacity.
    if (existing.length >= MAX_ARCHIVE_ENTRIES) {
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: `Archive box is full (${existing.length}/${MAX_ARCHIVE_ENTRIES} entries; code: archive_full). Restore or remove older archive entries before archiving more.`
      }
    }

    if (deps.verifyLiveBeforeRm) {
      try {
        const liveCheck = await deps.verifyLiveBeforeRm()
        if (!liveCheck.ok) {
          return {
            ok: false,
            entry: null,
            patchPath: null,
            detail: liveCheck.detail
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          entry: null,
          patchPath: null,
          detail: `Live worktree verification failed inside archive lock (${errMsg}); archive aborted for safety.`
        }
      }
    }

    // Mandatory full commit SHA + symbolic-ref HEAD verification BEFORE backup/persist
    // (never accept null === null or detached/mismatched branch).
    const preHeadCheck = await verifyLiveGitHeadAndBranch(wtPath, branch, gitOpts, deps.runner)
    if (!preHeadCheck.ok) {
      return {
        ok: false,
        entry: null,
        patchPath: null,
        detail: preHeadCheck.detail
      }
    }
    const headSha = preHeadCheck.headSha

    // If backupPatch === false, still verify live status (fail-closed) and refuse if dirty.
    let hasDirty = false
    let patchPath: string | null = null
    let expectedStatusFingerprint: string | null = null
    if (input.backupPatch === false) {
      const statusRes = await deps.runner.runGit(
        wtPath,
        ['status', '--porcelain', '-z', '-uall'],
        8_000,
        { ...(gitOpts ?? {}), rawStdout: true }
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
      const { porcelain, rawStatusBytes } = parsePorcelainStatusResult(statusRes)
      if (porcelain.unsafePaths.length > 0) {
        const preview = porcelain.unsafePaths.slice(0, 5).join(', ')
        return {
          ok: false,
          entry: null,
          patchPath: null,
          detail: `Unsafe Git path(s) detected (${preview}); archive aborted to prevent path aliasing or data loss.`
        }
      }
      expectedStatusFingerprint = sha256Hex(rawStatusBytes)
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
          writePatchFile: deps.writePatchFile,
          verifyReplay: deps.verifyReplay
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
      expectedStatusFingerprint = backupRes.statusFingerprint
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

    const rollbackPendingBeforeRm = async (): Promise<void> => {
      try {
        await saveArchivedWorktrees(deps.storage, existing)
      } catch {
        // Best-effort rollback when `orca worktree rm` was never invoked.
      }
    }

    // Post-pending, pre-rm in-lock re-verification:
    // 1. Re-verify live identity + `worktree ps` non-working occupancy + strict tags store.
    // 2. Re-verify HEAD SHA matches `headSha` recorded in pendingEntry.
    // 3. Strictly re-verify `computeWorktreeContentFingerprint` (fail-closed on disk/file read error).
    if (deps.verifyLiveBeforeRm) {
      try {
        const liveCheck = await deps.verifyLiveBeforeRm()
        if (!liveCheck.ok) {
          await rollbackPendingBeforeRm()
          return {
            ok: false,
            entry: null,
            patchPath,
            detail: liveCheck.detail
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        await rollbackPendingBeforeRm()
        return {
          ok: false,
          entry: null,
          patchPath,
          detail: `Live worktree verification failed before removal (${errMsg}); archive aborted without removing worktree.`
        }
      }
    }

    const postPendingHeadCheck = await verifyLiveGitHeadAndBranch(
      wtPath,
      branch,
      gitOpts,
      deps.runner
    )
    if (!postPendingHeadCheck.ok) {
      await rollbackPendingBeforeRm()
      return {
        ok: false,
        entry: null,
        patchPath,
        detail: `${postPendingHeadCheck.detail} Archive aborted before removal.`
      }
    }
    if (postPendingHeadCheck.headSha.toLowerCase() !== headSha.toLowerCase()) {
      await rollbackPendingBeforeRm()
      return {
        ok: false,
        entry: null,
        patchPath,
        detail: `Worktree HEAD changed after backup (${headSha.slice(0, 8)} -> ${postPendingHeadCheck.headSha.slice(0, 8)}); archive aborted before removal.`
      }
    }

    if (expectedStatusFingerprint !== null) {
      const recheckFp = await computeWorktreeContentFingerprint(
        { worktreePath: wtPath, wslDistro: resolvedWslDistro, requireOnDisk: hasDirty },
        deps.runner
      )
      if (!recheckFp.ok || recheckFp.fingerprint !== expectedStatusFingerprint) {
        await rollbackPendingBeforeRm()
        const reason = recheckFp.ok ? 'worktree changed between backup and removal' : recheckFp.detail
        return {
          ok: false,
          entry: null,
          patchPath,
          detail: `Worktree verification failed before removal (${reason}); archive aborted before --force to prevent silent data loss.`
        }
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

    const hostWtPath = resolveHostFsPath(wtPath, resolvedWslDistro)

    try {
      await deps.runner.runOrcaJson<Record<string, unknown>>(rmArgs, 15_000)
    } catch (err) {
      // STRICT ROLLBACK INVARIANT: Only roll back `pending: true` if BOTH:
      //  (a) fresh `worktree list` confirms `worktreeId` is still registered, AND
      //  (b) `fs.stat(hostWtPath)` positively succeeds with `isDirectory() === true`.
      // If the directory does not exist, `fs.stat` fails/is unreadable, or registration vanished,
      // RETAIN the `pending: true` archive record so branch & patch metadata are never lost.
      let confirmedStillPresent = false
      try {
        const [verifyList, dirStillExists] = await Promise.all([
          deps.runner.runOrcaJson<{ worktrees?: Array<{ id?: string; path?: string }> }>(
            ['worktree', 'list', '--json', '--environment', 'local'],
            8_000
          ),
          directoryExistsOnDisk(hostWtPath)
        ])
        const registered = Array.isArray(verifyList?.worktrees)
          ? verifyList.worktrees.some((w) => w.id === worktreeId)
          : false
        confirmedStillPresent = registered && dirStillExists
      } catch {
        confirmedStillPresent = false
      }

      const errMsg = err instanceof Error ? err.message : String(err)
      if (confirmedStillPresent) {
        try {
          await saveArchivedWorktrees(deps.storage, existing)
        } catch {
          // Best-effort rollback when worktree is confirmed still intact.
        }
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

      const detail = patchPath
        ? `Worktree removal returned an ambiguous/uncertain error (${errMsg}); pending archive record retained for safety (branch ${branch} preserved; patch backup at ${patchPath}).`
        : `Worktree removal returned an ambiguous/uncertain error (${errMsg}); pending archive record retained for safety (branch ${branch} preserved).`
      return {
        ok: false,
        entry: pendingEntry,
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
        const patchPayload: string | Uint8Array | null = deps.readPatchFile
          ? await deps.readPatchFile(entry.patchPath)
          : await defaultReadPatchBytes(entry.patchPath)
        const hasPayload =
          typeof patchPayload === 'string'
            ? patchPayload.trim().length > 0
            : patchPayload !== null && bufferHasText(patchPayload)
        if (!patchPayload || !hasPayload) {
          patchWarning = `Saved patch file is missing or empty (${entry.patchPath}); worktree restored cleanly and archive entry retained.`
        } else {
          const wslTarget = detectWslTarget(restoredPath, entry.wslDistro)
          const applyGitOpts = {
            wslDistro: wslTarget.isWsl ? wslTarget.distro : (entry.wslDistro ?? undefined),
            stdin: patchPayload
          }
          // Feed exact raw patch bytes via stdin (`git apply --check -` / `git apply -`) so both
          // native host checkouts and WSL distros apply losslessly without path or UTF-8 corruption.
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
