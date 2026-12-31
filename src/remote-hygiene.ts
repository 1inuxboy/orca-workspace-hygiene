// Remote environment cleanup evaluation and safe two-step confirmed reclaim (stablyai/orca#72303).
// Uses ONLY public Orca CLI commands with `--environment <env>` (`shell: false`).
// Never uses custom SSH transport, never probes remote disks directly, and never fabricates local FS data.

import type { CommandRunner } from './cli.ts'
import {
  buildEnvironmentArgs,
  DEFAULT_BATCH_MIN_IDLE_DAYS,
  normalizeEnvironment,
  normalizeFsPath
} from './domain.ts'

export type RemoteCleanupEvaluation = {
  worktreeId: string
  path: string
  eligible: boolean
  source: 'orca_cleanup_preview' | 'occupancy_fallback'
  reason: string
  idleDays: number
}

export type RemoteCleanupSummary = {
  environment: string
  previewSupported: boolean
  previewWarning: string | null
  evaluationsById: Record<string, RemoteCleanupEvaluation>
  evaluationsByPath: Record<string, RemoteCleanupEvaluation>
  reclaimableCandidateCount: number
}

export type RemoteReclaimInput = {
  environment: string
  worktreeId: string
  path: string
  isMainWorktree: boolean
  isWorking: boolean
  deleteBranch?: boolean
  force?: boolean
}

export type RemoteReclaimResult = {
  ok: boolean
  environment: string
  worktreeId: string
  path: string
  branchDeleted: boolean | null
  detail: string
}

export type ParsedCleanupPreviewRow = {
  worktreeId?: string
  path?: string
  action: 'remove' | 'keep'
  reason: string
}

const CONTROL_CHARS_RE = /[\0\r\n]/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractPreviewRowsArray(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) {
    return raw
  }
  if (!isRecord(raw)) {
    return null
  }
  if (Array.isArray(raw.rows)) {
    return raw.rows
  }
  if (Array.isArray(raw.items)) {
    return raw.items
  }
  if (Array.isArray(raw.worktrees)) {
    return raw.worktrees
  }
  if (isRecord(raw.result)) {
    return extractPreviewRowsArray(raw.result)
  }
  return null
}

function formatPreviewReason(
  action: 'remove' | 'keep',
  cause: string | undefined,
  reason: string | undefined
): string {
  if (cause && reason && cause !== reason) {
    return `${cause} (${reason})`
  }
  if (cause) return cause
  if (reason) return reason
  return action === 'remove' ? 'cleanup rule matched' : 'kept by host cleanup policy'
}

/**
 * Parses `orca workspace cleanup preview --json` payloads into normalized remove/keep entries.
 * Supports Orca's `{ evaluatedAt, rows: [{ worktreeId, path, evaluation: { action, cause, reason } }] }`
 * structure (normalizing both `remove` and `delete` actions to `'remove'`), and defaults unknown actions
 * safely to `'keep'`.
 */
export function parseOrcaCleanupPreview(raw: unknown): ParsedCleanupPreviewRow[] {
  const rows = extractPreviewRowsArray(raw)
  if (!rows) {
    return []
  }

  const parsed: ParsedCleanupPreviewRow[] = []
  for (const row of rows) {
    if (!isRecord(row)) continue

    const worktreeId = asNonEmptyString(row.worktreeId) ?? asNonEmptyString(row.id)
    const rowPath = asNonEmptyString(row.path)
    if (!worktreeId && !rowPath) continue

    const evaluation = isRecord(row.evaluation) ? row.evaluation : row
    const rawAction = asNonEmptyString(evaluation.action)?.toLowerCase()
    const action: 'remove' | 'keep' =
      rawAction === 'remove' || rawAction === 'delete' ? 'remove' : 'keep'

    const cause = asNonEmptyString(evaluation.cause)
    const rawReason = asNonEmptyString(evaluation.reason)
    const reason = formatPreviewReason(action, cause, rawReason)

    const entry: ParsedCleanupPreviewRow = { action, reason }
    if (worktreeId) entry.worktreeId = worktreeId
    if (rowPath) entry.path = rowPath
    parsed.push(entry)
  }

  return parsed
}

function createCodedError(message: string, code: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

function pathBasename(targetPath: string): string {
  const normalized = targetPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) || normalized : normalized
}

/**
 * Evaluates cleanup eligibility for worktrees on a remote Orca `--environment <env>`.
 * Attempts `orca workspace cleanup preview --json --environment <env>` first, and falls back
 * gracefully to honest occupancy-based evaluation if the remote host does not support preview
 * or times out. Main roots and active/working worktrees are ALWAYS marked non-eligible.
 */
export async function evaluateRemoteCleanup(input: {
  environment: string
  worktrees: ReadonlyArray<{
    id: string
    path: string
    isMainWorktree: boolean
    isWorking: boolean
    idleDays: number
    branch?: string
  }>
  runner: Pick<CommandRunner, 'runOrcaJson'>
  timeoutMs?: number
}): Promise<RemoteCleanupSummary> {
  const environment = normalizeEnvironment(input.environment)
  const envArgs = buildEnvironmentArgs(environment)

  let previewSupported = false
  let previewWarning: string | null = null
  const previewById = new Map<string, ParsedCleanupPreviewRow>()
  const previewByPath = new Map<string, ParsedCleanupPreviewRow>()

  if (environment === 'local') {
    previewWarning = 'Remote cleanup evaluation requires a non-local environment.'
  } else {
    try {
      const rawPreview = await input.runner.runOrcaJson<unknown>(
        ['workspace', 'cleanup', 'preview', '--json', ...envArgs],
        input.timeoutMs ?? 15_000
      )
      const rowsArray = extractPreviewRowsArray(rawPreview)
      if (rowsArray === null) {
        previewSupported = false
        previewWarning = `Remote cleanup preview returned an unexpected payload on "${environment}"; using occupancy fallback.`
      } else {
        previewSupported = true
        const parsedRows = parseOrcaCleanupPreview(rawPreview)
        for (const row of parsedRows) {
          if (row.worktreeId) {
            previewById.set(row.worktreeId, row)
          }
          if (row.path) {
            previewByPath.set(normalizeFsPath(row.path), row)
          }
        }
      }
    } catch (err) {
      previewSupported = false
      const detail = err instanceof Error ? err.message : String(err)
      previewWarning = `Remote cleanup preview unavailable on "${environment}" (${detail}); using occupancy fallback.`
    }
  }

  const evaluationsById: Record<string, RemoteCleanupEvaluation> = {}
  const evaluationsByPath: Record<string, RemoteCleanupEvaluation> = {}
  let reclaimableCandidateCount = 0

  for (const wt of input.worktrees) {
    const normPath = normalizeFsPath(wt.path)
    const idleDays = Math.max(0, Math.floor(Number.isFinite(wt.idleDays) ? wt.idleDays : 0))
    const previewMatch = previewSupported
      ? previewById.get(wt.id) ?? previewByPath.get(normPath)
      : undefined

    let evaluation: RemoteCleanupEvaluation

    if (wt.isMainWorktree) {
      evaluation = {
        worktreeId: wt.id,
        path: wt.path,
        eligible: false,
        source: previewMatch ? 'orca_cleanup_preview' : 'occupancy_fallback',
        reason: 'Protected main worktree root',
        idleDays
      }
    } else if (wt.isWorking) {
      evaluation = {
        worktreeId: wt.id,
        path: wt.path,
        eligible: false,
        source: previewMatch ? 'orca_cleanup_preview' : 'occupancy_fallback',
        reason: 'Active remote agent session or terminal',
        idleDays
      }
    } else if (previewMatch) {
      const eligible = previewMatch.action === 'remove'
      evaluation = {
        worktreeId: wt.id,
        path: wt.path,
        eligible,
        source: 'orca_cleanup_preview',
        reason: eligible
          ? `Remote cleanup preview: ${previewMatch.reason}`
          : `Kept by remote preview: ${previewMatch.reason}`,
        idleDays
      }
    } else if (idleDays >= DEFAULT_BATCH_MIN_IDLE_DAYS) {
      evaluation = {
        worktreeId: wt.id,
        path: wt.path,
        eligible: true,
        source: 'occupancy_fallback',
        reason: `Idle ${idleDays}d with no active remote sessions (Git status unverified; host rm enforces clean check)`,
        idleDays
      }
    } else {
      evaluation = {
        worktreeId: wt.id,
        path: wt.path,
        eligible: false,
        source: 'occupancy_fallback',
        reason: 'Recently active on remote host (<1d idle; remote cleanup preview unavailable)',
        idleDays
      }
    }

    evaluationsById[wt.id] = evaluation
    evaluationsByPath[normPath] = evaluation
    if (evaluation.eligible) {
      reclaimableCandidateCount += 1
    }
  }

  return {
    environment,
    previewSupported,
    previewWarning,
    evaluationsById,
    evaluationsByPath,
    reclaimableCandidateCount
  }
}

/**
 * Safely reclaims a single remote worktree after explicit two-step user confirmation.
 * Strictly refuses `local`, protected main roots, and active/working worktrees, then delegates
 * to public `orca worktree rm --worktree id:<worktreeId> --environment <env> [--force] [--delete-branch] --json`.
 */
export async function reclaimRemoteWorktree(
  input: RemoteReclaimInput,
  runner: Pick<CommandRunner, 'runOrcaJson'>
): Promise<RemoteReclaimResult> {
  const environment = normalizeEnvironment(input.environment)
  if (environment === 'local') {
    throw createCodedError(
      'Refusing remote reclaim for local environment; specify a remote --environment.',
      'not_permitted'
    )
  }
  if (CONTROL_CHARS_RE.test(environment)) {
    throw createCodedError('Invalid remote environment selector.', 'invalid_params')
  }

  const worktreeId = typeof input.worktreeId === 'string' ? input.worktreeId.trim() : ''
  const targetPath = typeof input.path === 'string' ? input.path.trim() : ''
  if (!worktreeId || !targetPath || CONTROL_CHARS_RE.test(worktreeId)) {
    throw createCodedError('Missing or invalid worktreeId or path for remote reclaim.', 'invalid_params')
  }

  if (input.isMainWorktree) {
    throw createCodedError(
      'Refusing to remove protected main worktree root on remote environment.',
      'not_permitted'
    )
  }

  if (input.isWorking) {
    throw createCodedError(
      'Refusing to remove remote worktree while agent sessions or terminals are active.',
      'not_permitted'
    )
  }

  const selector = worktreeId.startsWith('id:') ? worktreeId : `id:${worktreeId}`
  const rmArgs = ['worktree', 'rm', '--worktree', selector, '--environment', environment]
  if (input.force) {
    rmArgs.push('--force')
  }
  if (input.deleteBranch) {
    rmArgs.push('--delete-branch')
  }
  rmArgs.push('--json')

  const rmRes = await runner.runOrcaJson<{ branchDeleted?: boolean }>(rmArgs, 20_000)
  const branchDeleted = typeof rmRes?.branchDeleted === 'boolean' ? rmRes.branchDeleted : null

  const label = pathBasename(targetPath)
  const detailParts = [`Removed remote worktree on ${environment} (${label})`]
  if (input.deleteBranch) {
    detailParts.push(
      branchDeleted === true ? 'branch deleted safely' : 'branch kept (protected or unverified)'
    )
  }

  return {
    ok: true,
    environment,
    worktreeId,
    path: targetPath,
    branchDeleted,
    detail: detailParts.join('; ')
  }
}
