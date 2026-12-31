// Cross-repo per-worktree custom tags and explicit Pin/Protect store (stablyai/orca#22803).
// Pure deterministic TypeScript persisted in plugin-owned storage (storage:own).
// Never mutates Orca private state or native sidebar metadata.

export const STORAGE_KEY_TAGS_PINS = 'hygiene.tagsAndPins.v1'
export const MAX_TAG_LENGTH = 32
export const MAX_TAGS_PER_WORKTREE = 8
export const UNTAGGED_GROUP_KEY = 'untagged'

export interface SimpleKeyValueStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type WorktreeTagMeta = {
  tags: string[]
  pinned: boolean
  updatedAt: number
}

export type WorktreeTagsState = Record<string, WorktreeTagMeta>

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function normalizeTag(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .replace(/^#+/, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, MAX_TAG_LENGTH)
    .replace(/-+$/g, '')

  return cleaned.length > 0 ? cleaned : null
}

export function sanitizeTagsState(raw: unknown): WorktreeTagsState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }

  const out: WorktreeTagsState = {}
  for (const [rawId, rawMeta] of Object.entries(raw as Record<string, unknown>)) {
    const id = rawId.trim()
    if (!id || FORBIDDEN_KEYS.has(id)) continue
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) continue

    const rec = rawMeta as Record<string, unknown>
    const tags: string[] = []
    const seen = new Set<string>()
    if (Array.isArray(rec.tags)) {
      for (const candidate of rec.tags) {
        if (tags.length >= MAX_TAGS_PER_WORKTREE) break
        const normalized = typeof candidate === 'string' ? normalizeTag(candidate) : null
        if (!normalized || seen.has(normalized)) continue
        seen.add(normalized)
        tags.push(normalized)
      }
    }

    const pinned = Boolean(rec.pinned)
    if (tags.length === 0 && !pinned) continue

    const updatedAt =
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt >= 0
        ? Math.trunc(rec.updatedAt)
        : 0

    out[id] = { tags, pinned, updatedAt }
  }

  return out
}

function makeCorruptTagsError(detail: string): Error & { code: string } {
  const err = new Error(
    `Corrupt tags/pins store payload (${detail}); refusing to assume unpinned state.`
  ) as Error & { code: string }
  err.code = 'corrupt_storage'
  return err
}

/**
 * Strict fail-closed loader used by destructive paths (batch/single delete & mutations).
 * Strictly validates EVERY key and nested entry (never silently drops malformed entries)
 * so callers fail closed instead of assuming an unpinned state or overwriting existing data.
 */
export async function loadTagsStateStrict(storage: SimpleKeyValueStore): Promise<WorktreeTagsState> {
  const raw = await storage.get(STORAGE_KEY_TAGS_PINS)
  if (raw === null || raw === undefined) {
    return {}
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeCorruptTagsError('root value must be an object')
  }

  const out: WorktreeTagsState = {}
  for (const [rawId, rawMeta] of Object.entries(raw as Record<string, unknown>)) {
    const id = rawId.trim()
    if (!id || id !== rawId || FORBIDDEN_KEYS.has(id)) {
      throw makeCorruptTagsError(`invalid worktree key "${rawId}"`)
    }
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
      throw makeCorruptTagsError(`entry for "${id}" must be an object`)
    }
    const rec = rawMeta as Record<string, unknown>
    if (typeof rec.pinned !== 'boolean') {
      throw makeCorruptTagsError(`entry "${id}" has non-boolean pinned flag`)
    }
    if (!Array.isArray(rec.tags)) {
      throw makeCorruptTagsError(`entry "${id}" has non-array tags field`)
    }
    if (rec.tags.length > MAX_TAGS_PER_WORKTREE) {
      throw makeCorruptTagsError(`entry "${id}" exceeds max tags limit`)
    }
    if (
      rec.updatedAt !== undefined &&
      (typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt) || rec.updatedAt < 0)
    ) {
      throw makeCorruptTagsError(`entry "${id}" has invalid updatedAt`)
    }

    const tags: string[] = []
    const seen = new Set<string>()
    for (const candidate of rec.tags) {
      if (typeof candidate !== 'string') {
        throw makeCorruptTagsError(`entry "${id}" contains non-string tag`)
      }
      const normalized = normalizeTag(candidate)
      if (!normalized) {
        throw makeCorruptTagsError(`entry "${id}" contains empty/invalid tag "${candidate}"`)
      }
      if (seen.has(normalized)) {
        throw makeCorruptTagsError(`entry "${id}" contains duplicate tag "${normalized}"`)
      }
      seen.add(normalized)
      tags.push(normalized)
    }

    if (tags.length === 0 && !rec.pinned) {
      throw makeCorruptTagsError(`entry "${id}" has neither tags nor pinned flag`)
    }

    out[id] = {
      tags,
      pinned: rec.pinned,
      updatedAt: typeof rec.updatedAt === 'number' ? Math.trunc(rec.updatedAt) : 0
    }
  }

  return out
}

export async function loadTagsState(storage: SimpleKeyValueStore): Promise<WorktreeTagsState> {
  try {
    const raw = await storage.get(STORAGE_KEY_TAGS_PINS)
    return sanitizeTagsState(raw)
  } catch {
    return {}
  }
}

export async function saveTagsState(
  storage: SimpleKeyValueStore,
  state: WorktreeTagsState
): Promise<void> {
  await storage.set(STORAGE_KEY_TAGS_PINS, sanitizeTagsState(state))
}

export function addWorktreeTag(
  state: WorktreeTagsState,
  worktreeId: string,
  rawTag: string,
  nowMs: number = Date.now()
): { state: WorktreeTagsState; added: string | null } {
  const id = (worktreeId ?? '').trim()
  if (!id || FORBIDDEN_KEYS.has(id)) {
    return { state, added: null }
  }

  const tag = normalizeTag(rawTag)
  if (!tag) {
    return { state, added: null }
  }

  const existing = state[id]
  const currentTags = existing ? existing.tags : []
  if (currentTags.includes(tag) || currentTags.length >= MAX_TAGS_PER_WORKTREE) {
    return { state, added: null }
  }

  const nextState: WorktreeTagsState = {
    ...state,
    [id]: {
      tags: [...currentTags, tag],
      pinned: existing ? existing.pinned : false,
      updatedAt: nowMs
    }
  }
  return { state: nextState, added: tag }
}

export function removeWorktreeTag(
  state: WorktreeTagsState,
  worktreeId: string,
  rawTag: string,
  nowMs: number = Date.now()
): WorktreeTagsState {
  const id = (worktreeId ?? '').trim()
  if (!id || !state[id]) {
    return state
  }

  const tag = normalizeTag(rawTag)
  if (!tag) {
    return state
  }

  const existing = state[id]
  const nextTags = existing.tags.filter((t) => t !== tag)
  if (nextTags.length === existing.tags.length) {
    return state
  }

  if (nextTags.length === 0 && !existing.pinned) {
    const nextState: WorktreeTagsState = { ...state }
    delete nextState[id]
    return nextState
  }

  return {
    ...state,
    [id]: {
      tags: nextTags,
      pinned: existing.pinned,
      updatedAt: nowMs
    }
  }
}

export function setWorktreePinned(
  state: WorktreeTagsState,
  worktreeId: string,
  pinned: boolean,
  nowMs: number = Date.now()
): WorktreeTagsState {
  const id = (worktreeId ?? '').trim()
  if (!id || FORBIDDEN_KEYS.has(id)) {
    return state
  }

  const existing = state[id]
  const currentTags = existing ? existing.tags : []

  if (!pinned && currentTags.length === 0) {
    if (!existing) return state
    const nextState: WorktreeTagsState = { ...state }
    delete nextState[id]
    return nextState
  }

  if (existing && existing.pinned === pinned) {
    return state
  }

  return {
    ...state,
    [id]: {
      tags: [...currentTags],
      pinned,
      updatedAt: nowMs
    }
  }
}

export function isWorktreePinned(state: WorktreeTagsState, worktreeId: string): boolean {
  const id = (worktreeId ?? '').trim()
  if (!id) return false
  return Boolean(state[id]?.pinned)
}

export function getWorktreeTags(state: WorktreeTagsState, worktreeId: string): string[] {
  const id = (worktreeId ?? '').trim()
  if (!id || !state[id]) return []
  return [...state[id].tags]
}

export function listAllTags(state: WorktreeTagsState): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>()
  for (const meta of Object.values(state)) {
    if (!meta || !Array.isArray(meta.tags)) continue
    for (const tag of meta.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  return Array.from(counts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.tag.localeCompare(b.tag)))
}

export function filterWorktreesByTag<T extends { id: string }>(
  items: readonly T[],
  state: WorktreeTagsState,
  tag: string | null
): T[] {
  if (tag === null || !tag.trim()) {
    return [...items]
  }
  const normalized = normalizeTag(tag)
  if (!normalized) {
    return [...items]
  }
  return items.filter((item) => Boolean(state[item.id]?.tags.includes(normalized)))
}

export function groupWorktreesByTag<T extends { id: string }>(
  items: readonly T[],
  state: WorktreeTagsState
): Record<string, T[]> {
  const groups: Record<string, T[]> = {}
  for (const item of items) {
    const tags = getWorktreeTags(state, item.id)
    if (tags.length === 0) {
      if (!groups[UNTAGGED_GROUP_KEY]) {
        groups[UNTAGGED_GROUP_KEY] = []
      }
      groups[UNTAGGED_GROUP_KEY].push(item)
      continue
    }
    for (const tag of tags) {
      if (!groups[tag]) {
        groups[tag] = []
      }
      groups[tag].push(item)
    }
  }
  return groups
}

export function excludePinnedWorktreeIds(
  ids: readonly string[],
  state: WorktreeTagsState
): { allowedIds: string[]; skippedPinnedIds: string[] } {
  const allowedIds: string[] = []
  const skippedPinnedIds: string[] = []
  for (const id of ids) {
    if (isWorktreePinned(state, id)) {
      skippedPinnedIds.push(id)
    } else {
      allowedIds.push(id)
    }
  }
  return { allowedIds, skippedPinnedIds }
}

export function getPinnedExplainReason(locale: 'en' | 'zh-CN' = 'en'): string {
  return locale === 'zh-CN'
    ? '已置顶保护 — 已从批量回收预选中排除'
    : 'Pinned / protected — excluded from smart batch reclaim'
}
