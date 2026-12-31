// Deterministic 1-line classification explainer for Worktree cards.
// Pure zero-I/O, zero-token logic explaining why each worktree falls into its bucket.
import { getMessages, type SupportedLocale } from './i18n.ts'
import type { WorktreeItem } from './protocol.ts'

export type ExplainKind =
  | 'main_root'
  | 'remote'
  | 'remote_reclaimable'
  | 'active'
  | 'pinned'
  | 'dirty_zombie'
  | 'ahead_branch'
  | 'squash_merged'
  | 'reclaimable'

export type WorktreeExplanation = {
  kind: ExplainKind
  text: string
}

export function explainWorktree(
  wt: WorktreeItem,
  locale: SupportedLocale = 'en'
): WorktreeExplanation {
  const m = getMessages(locale)

  if (wt.isMainWorktree) {
    return { kind: 'main_root', text: m.explainMainRoot }
  }

  if (wt.isRemote || wt.bucket === 'remote') {
    if (wt.remoteCleanup) {
      if (wt.remoteCleanup.eligible) {
        return {
          kind: 'remote_reclaimable',
          text: m.explainRemoteCandidate(wt.remoteCleanup.reason)
        }
      }
      return {
        kind: 'remote',
        text: m.explainRemoteEvaluated(wt.remoteCleanup.reason)
      }
    }
    return { kind: 'remote', text: m.explainRemote }
  }

  if (wt.bucket === 'active') {
    const activeSessions = wt.occupancy.activeSessionCount
    const liveTerminals = wt.occupancy.liveTerminalCount
    if (activeSessions > 0 || liveTerminals > 0) {
      return {
        kind: 'active',
        text: m.explainActive(activeSessions, liveTerminals)
      }
    }
    return { kind: 'active', text: m.explainActiveFallback }
  }

  if (wt.pinned) {
    return { kind: 'pinned', text: m.explainPinned }
  }

  if (wt.bucket === 'dirty_zombie') {
    const untracked = Math.max(0, wt.untrackedCount ?? 0)
    const dirtyTotal = Math.max(0, wt.dirtyCount ?? 0)
    const modified =
      wt.stagedCount !== null || wt.unstagedCount !== null
        ? Math.max(0, dirtyTotal - untracked)
        : dirtyTotal
    return {
      kind: 'dirty_zombie',
      text: m.explainDirty(modified, untracked, wt.idleDays)
    }
  }

  if (wt.bucket === 'ahead_branch') {
    const ahead = Math.max(1, wt.aheadCount ?? 1)
    const baseRef = wt.baseRef || 'main'
    return {
      kind: 'ahead_branch',
      text: m.explainAhead(ahead, baseRef)
    }
  }

  if (wt.isSquashMerged) {
    const baseRef = wt.squashMergedBaseRef || wt.baseRef || 'main'
    return {
      kind: 'squash_merged',
      text: m.explainSquashMerged(baseRef, wt.idleDays)
    }
  }

  return {
    kind: 'reclaimable',
    text: m.explainReclaimable(wt.idleDays)
  }
}
