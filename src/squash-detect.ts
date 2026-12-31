// Pure-local, zero-network squash-merged detection via Git plumbing (stablyai/orca#94166).
// Never touches external APIs, never runs `gh`, and never mutates refs, index, or working trees.

import type { CommandResult } from './cli.ts'

export const SQUASH_MERGED_REASON = 'squash-merged (local patch match)'

export const DEFAULT_SQUASH_BASE_REFS: readonly string[] = [
  'origin/main',
  'origin/master',
  'main',
  'master'
]

export type GitExecFn = (
  cwd: string,
  args: readonly string[],
  timeoutMs?: number
) => Promise<CommandResult>

export type SquashDetectResult = {
  isSquashMerged: boolean
  checkedBaseRef: string | null
  virtualCommitSha: string | null
  matchedLine: string | null
  method: 'git-cherry-virtual-commit' | 'skipped'
  reason: string | null
}

const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i
const CHERRY_MATCHED_RE = /^-\s+([0-9a-f]{7,64})(?:\s|$)/i
const CHERRY_UNMATCHED_RE = /^\+\s+([0-9a-f]{7,64})(?:\s|$)/i
const IDENTITY_ERROR_RE = /tell me who you are|author identity unknown|unable to auto-detect/i

function isSafeGitRef(ref: string): boolean {
  if (!ref || ref.startsWith('-')) return false
  if (/[\s\0~^:?*[\\]/.test(ref)) return false
  if (ref.includes('..') || ref.includes('@{')) return false
  return true
}

function normalizeBranchRef(rawBranch: string): string {
  const trimmed = rawBranch.trim()
  if (!trimmed) return ''
  return trimmed.replace(/^refs\/heads\//, '')
}

function isSameBranchOrOwnTrackingRef(candidate: string, branch: string): boolean {
  if (candidate === branch) return true
  if (candidate === `refs/heads/${branch}`) return true
  if (candidate === `origin/${branch}`) return true
  if (candidate === `refs/remotes/origin/${branch}`) return true
  return false
}

function buildCandidateBaseRefs(
  branch: string,
  baseRef?: string | null,
  candidateBaseRefs?: readonly string[]
): string[] {
  const rawList: string[] = []
  if (typeof baseRef === 'string' && baseRef.trim()) {
    rawList.push(baseRef.trim().replace(/^refs\/heads\//, ''))
  }
  const fallbacks = candidateBaseRefs ?? DEFAULT_SQUASH_BASE_REFS
  for (const ref of fallbacks) {
    if (typeof ref === 'string' && ref.trim()) {
      rawList.push(ref.trim().replace(/^refs\/heads\//, ''))
    }
  }

  const seen = new Set<string>()
  const result: string[] = []
  for (const ref of rawList) {
    if (seen.has(ref)) continue
    seen.add(ref)
    if (!isSafeGitRef(ref)) continue
    if (isSameBranchOrOwnTrackingRef(ref, branch)) continue
    result.push(ref)
  }
  return result
}

function skippedResult(): SquashDetectResult {
  return {
    isSquashMerged: false,
    checkedBaseRef: null,
    virtualCommitSha: null,
    matchedLine: null,
    method: 'skipped',
    reason: null
  }
}

/**
 * Parses `git cherry <baseRef> <virtualCommit>` output.
 * A leading `- <sha>` line indicates a patch-equivalent commit already exists on `<baseRef>`.
 */
export function parseGitCherryOutput(stdout: string): { matched: boolean; line: string | null } {
  if (typeof stdout !== 'string' || !stdout) {
    return { matched: false, line: null }
  }
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  let firstUnmatched: string | null = null
  for (const line of lines) {
    if (CHERRY_MATCHED_RE.test(line)) {
      return { matched: true, line }
    }
    if (firstUnmatched === null && CHERRY_UNMATCHED_RE.test(line)) {
      firstUnmatched = line
    }
  }
  return { matched: false, line: firstUnmatched }
}

/**
 * Pure-local heuristic to detect whether a clean, ahead branch has already been squash-merged
 * into a local default branch or local remote-tracking ref (`origin/main`, etc.).
 *
 * Uses Git plumbing only:
 *   1. `git merge-base <baseRef> <branch>`
 *   2. `git rev-parse <branch>^{tree}`
 *   3. `git commit-tree <tree> -p <mergeBase> -m squash-check` (creates a detached loose object only; never mutates refs/index/worktree)
 *   4. `git cherry <baseRef> <virtualCommit>` (`- <sha>` confirms patch equivalence)
 */
export async function detectLocalSquashMerged(
  input: {
    worktreePath: string
    branch: string
    baseRef?: string | null
    candidateBaseRefs?: readonly string[]
    aheadCount?: number | null
    dirtyCount?: number | null
  },
  runGit: GitExecFn
): Promise<SquashDetectResult> {
  const worktreePath = typeof input.worktreePath === 'string' ? input.worktreePath.trim() : ''
  const branch = normalizeBranchRef(typeof input.branch === 'string' ? input.branch : '')

  // Guardrails: never claim squash-merged on dirty worktrees, non-ahead branches, or detached/invalid refs.
  if (!worktreePath || !branch || branch === 'HEAD' || branch === '(detached)' || !isSafeGitRef(branch)) {
    return skippedResult()
  }
  if (typeof input.dirtyCount === 'number' && input.dirtyCount > 0) {
    return skippedResult()
  }
  if (typeof input.aheadCount === 'number' && input.aheadCount <= 0) {
    return skippedResult()
  }

  const candidateRefs = buildCandidateBaseRefs(branch, input.baseRef, input.candidateBaseRefs)
  if (candidateRefs.length === 0) {
    return skippedResult()
  }

  let cachedTreeSha: string | null = null
  const virtualCommitByMergeBase = new Map<string, string>()
  let firstChecked: SquashDetectResult | null = null

  for (const candidateRef of candidateRefs) {
    const mergeBaseRes = await runGit(worktreePath, ['merge-base', candidateRef, branch], 4_000)
    if (mergeBaseRes.exitCode !== 0) {
      continue
    }
    const mergeBase = mergeBaseRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
    if (!HEX_SHA_RE.test(mergeBase)) {
      continue
    }

    if (cachedTreeSha === null) {
      const treeRes = await runGit(worktreePath, ['rev-parse', `${branch}^{tree}`], 4_000)
      if (treeRes.exitCode !== 0) {
        return firstChecked ?? skippedResult()
      }
      const treeSha = treeRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
      if (!HEX_SHA_RE.test(treeSha)) {
        return firstChecked ?? skippedResult()
      }
      cachedTreeSha = treeSha
    }

    let virtualCommitSha = virtualCommitByMergeBase.get(mergeBase) ?? null
    if (!virtualCommitSha) {
      let commitTreeRes = await runGit(
        worktreePath,
        ['commit-tree', cachedTreeSha, '-p', mergeBase, '-m', 'squash-check'],
        4_000
      )
      if (
        commitTreeRes.exitCode !== 0 &&
        IDENTITY_ERROR_RE.test(`${commitTreeRes.stderr}\n${commitTreeRes.stdout}`)
      ) {
        commitTreeRes = await runGit(
          worktreePath,
          [
            '-c',
            'user.name=orca-hygiene',
            '-c',
            'user.email=hygiene@local',
            'commit-tree',
            cachedTreeSha,
            '-p',
            mergeBase,
            '-m',
            'squash-check'
          ],
          4_000
        )
      }
      if (commitTreeRes.exitCode !== 0) {
        continue
      }
      const parsedSha = commitTreeRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? ''
      if (!HEX_SHA_RE.test(parsedSha)) {
        continue
      }
      virtualCommitSha = parsedSha
      virtualCommitByMergeBase.set(mergeBase, virtualCommitSha)
    }

    const cherryRes = await runGit(worktreePath, ['cherry', candidateRef, virtualCommitSha], 5_000)
    if (cherryRes.exitCode !== 0) {
      continue
    }

    const parsedCherry = parseGitCherryOutput(cherryRes.stdout)
    if (parsedCherry.matched) {
      return {
        isSquashMerged: true,
        checkedBaseRef: candidateRef,
        virtualCommitSha,
        matchedLine: parsedCherry.line,
        method: 'git-cherry-virtual-commit',
        reason: SQUASH_MERGED_REASON
      }
    }

    if (firstChecked === null) {
      firstChecked = {
        isSquashMerged: false,
        checkedBaseRef: candidateRef,
        virtualCommitSha,
        matchedLine: parsedCherry.line,
        method: 'git-cherry-virtual-commit',
        reason: null
      }
    }
  }

  return firstChecked ?? skippedResult()
}
