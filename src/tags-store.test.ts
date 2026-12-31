import { assert, test } from 'orca/testing'
import {
  addWorktreeTag,
  excludePinnedWorktreeIds,
  filterWorktreesByTag,
  getPinnedExplainReason,
  getWorktreeTags,
  groupWorktreesByTag,
  isWorktreePinned,
  listAllTags,
  loadTagsState,
  loadTagsStateStrict,
  MAX_TAG_LENGTH,
  MAX_TAGS_PER_WORKTREE,
  normalizeTag,
  removeWorktreeTag,
  sanitizeTagsState,
  saveTagsState,
  setWorktreePinned,
  type SimpleKeyValueStore,
  STORAGE_KEY_TAGS_PINS,
  UNTAGGED_GROUP_KEY,
  type WorktreeTagsState
} from './tags-store.ts'

function createMemoryStore(): SimpleKeyValueStore {
  const map = new Map<string, unknown>()
  return {
    async get(key: string) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key: string, value: unknown) {
      map.set(key, value)
    }
  }
}

test('normalizeTag cleans prefixes, case, whitespace, unicode, and enforces MAX_TAG_LENGTH', () => {
  assert.equal(normalizeTag('  #Frontend  '), 'frontend')
  assert.equal(normalizeTag('Release  v0.4'), 'release-v0.4')
  assert.equal(normalizeTag('核心分支'), '核心分支')
  assert.equal(normalizeTag('   '), null)
  assert.equal(normalizeTag('###---'), null)

  const longTag = normalizeTag('a'.repeat(50))
  assert.ok(longTag)
  assert.equal(longTag.length, MAX_TAG_LENGTH)
})

test('tag CRUD is immutable, deduplicates case-insensitively, enforces cap, and prunes empty entries', () => {
  let state: WorktreeTagsState = {}

  const r1 = addWorktreeTag(state, 'wt-1', ' #Backend ', 1000)
  assert.equal(r1.added, 'backend')
  assert.deepEqual(state, {}, 'original state must not be mutated')
  state = r1.state

  const dup = addWorktreeTag(state, 'wt-1', 'BACKEND', 1001)
  assert.equal(dup.added, null)
  assert.deepEqual(getWorktreeTags(dup.state, 'wt-1'), ['backend'])

  // Fill up to MAX_TAGS_PER_WORKTREE
  for (let i = 2; i <= MAX_TAGS_PER_WORKTREE; i += 1) {
    const res = addWorktreeTag(state, 'wt-1', `tag-${i}`, 1000 + i)
    assert.equal(res.added, `tag-${i}`)
    state = res.state
  }
  const overflow = addWorktreeTag(state, 'wt-1', 'overflow-tag', 2000)
  assert.equal(overflow.added, null)
  assert.equal(getWorktreeTags(state, 'wt-1').length, MAX_TAGS_PER_WORKTREE)

  // Remove tags; when last tag is removed and not pinned, entry is pruned.
  let small: WorktreeTagsState = {}
  small = addWorktreeTag(small, 'wt-2', 'urgent', 100).state
  assert.deepEqual(getWorktreeTags(small, 'wt-2'), ['urgent'])
  small = removeWorktreeTag(small, 'wt-2', 'URGENT', 200)
  assert.equal('wt-2' in small, false)
})

test('pin/protect toggle persists independently of tags, excludes pinned IDs from batch reclaim, and provides Explain reason', async () => {
  const storage = createMemoryStore()
  let state: WorktreeTagsState = {}

  state = addWorktreeTag(state, 'wt-a', 'release', 100).state
  state = setWorktreePinned(state, 'wt-a', true, 150)
  state = setWorktreePinned(state, 'wt-b', true, 200)

  assert.equal(isWorktreePinned(state, 'wt-a'), true)
  assert.equal(isWorktreePinned(state, 'wt-b'), true)
  assert.equal(isWorktreePinned(state, 'wt-c'), false)

  await saveTagsState(storage, state)
  const reloaded = await loadTagsState(storage)
  assert.equal(isWorktreePinned(reloaded, 'wt-a'), true)
  assert.deepEqual(getWorktreeTags(reloaded, 'wt-a'), ['release'])
  assert.equal(isWorktreePinned(reloaded, 'wt-b'), true)

  const exclusion = excludePinnedWorktreeIds(['wt-a', 'wt-c', 'wt-b', 'wt-d'], reloaded)
  assert.deepEqual(exclusion.allowedIds, ['wt-c', 'wt-d'])
  assert.deepEqual(exclusion.skippedPinnedIds, ['wt-a', 'wt-b'])

  // Removing tag keeps pinned entry; unpinning a tagless entry prunes it.
  const tagRemoved = removeWorktreeTag(reloaded, 'wt-a', 'release', 300)
  assert.equal(isWorktreePinned(tagRemoved, 'wt-a'), true)
  const unpinned = setWorktreePinned(tagRemoved, 'wt-a', false, 400)
  assert.equal(isWorktreePinned(unpinned, 'wt-a'), false)
  assert.equal('wt-a' in unpinned, false)

  assert.match(getPinnedExplainReason('en'), /pinned/i)
  assert.match(getPinnedExplainReason('zh-CN'), /置顶保护/)
})

test('listAllTags, filterWorktreesByTag, and groupWorktreesByTag work across repos', () => {
  let state: WorktreeTagsState = {}
  state = addWorktreeTag(state, 'repo1::wt1', 'sprint-4', 10).state
  state = addWorktreeTag(state, 'repo1::wt1', 'backend', 11).state
  state = addWorktreeTag(state, 'repo2::wt2', 'sprint-4', 12).state
  state = addWorktreeTag(state, 'repo2::wt3', 'frontend', 13).state

  assert.deepEqual(listAllTags(state), [
    { tag: 'sprint-4', count: 2 },
    { tag: 'backend', count: 1 },
    { tag: 'frontend', count: 1 }
  ])

  const items = [
    { id: 'repo1::wt1', repo: 'repo1' },
    { id: 'repo2::wt2', repo: 'repo2' },
    { id: 'repo2::wt3', repo: 'repo2' },
    { id: 'repo3::wt4', repo: 'repo3' }
  ]

  assert.equal(filterWorktreesByTag(items, state, null).length, 4)
  assert.deepEqual(
    filterWorktreesByTag(items, state, ' #SPRINT-4 ').map((i) => i.id),
    ['repo1::wt1', 'repo2::wt2']
  )

  const grouped = groupWorktreesByTag(items, state)
  assert.deepEqual(
    grouped['sprint-4'].map((i) => i.id),
    ['repo1::wt1', 'repo2::wt2']
  )
  assert.deepEqual(
    grouped['backend'].map((i) => i.id),
    ['repo1::wt1']
  )
  assert.deepEqual(
    grouped['frontend'].map((i) => i.id),
    ['repo2::wt3']
  )
  assert.deepEqual(
    grouped[UNTAGGED_GROUP_KEY].map((i) => i.id),
    ['repo3::wt4']
  )
})

test('sanitizeTagsState strips malformed entries, empty no-ops, and forbidden prototype keys', async () => {
  const storage = createMemoryStore()
  await storage.set(STORAGE_KEY_TAGS_PINS, {
    constructor: { tags: ['evil'], pinned: true, updatedAt: 1 },
    empty: { tags: ['   '], pinned: false, updatedAt: 1 },
    valid: { tags: [' #API ', 'api', 123, 'ops'], pinned: false, updatedAt: 42 }
  })

  const loaded = await loadTagsState(storage)
  assert.deepEqual(Object.keys(loaded), ['valid'])
  assert.deepEqual(loaded.valid, { tags: ['api', 'ops'], pinned: false, updatedAt: 42 })
  assert.deepEqual(sanitizeTagsState(null), {})
  assert.deepEqual(sanitizeTagsState(['bad']), {})
})

test('Codex R2 P1 #5: loadTagsStateStrict rejects every malformed nested entry instead of silently dropping', async () => {
  const corruptPayloads: unknown[] = [
    'not-an-object',
    ['array-not-object'],
    { 'wt-1': null },
    { 'wt-1': { pinned: 'yes', tags: [] } },
    { 'wt-1': { pinned: true, tags: 'not-an-array' } },
    { 'wt-1': { pinned: false, tags: [123] } },
    { 'wt-1': { pinned: false, tags: ['   '] } },
    { 'wt-1': { pinned: false, tags: ['ops', 'OPS'] } },
    { 'wt-1': { pinned: false, tags: [] } },
    { 'wt-1': { pinned: true, tags: [], updatedAt: -1 } },
    { '  wt-1 ': { pinned: true, tags: [], updatedAt: 1 } },
    { constructor: { pinned: true, tags: [], updatedAt: 1 } },
    {
      'wt-1': {
        pinned: false,
        tags: Array.from({ length: MAX_TAGS_PER_WORKTREE + 1 }, (_, i) => `t${i}`),
        updatedAt: 1
      }
    }
  ]

  for (const payload of corruptPayloads) {
    const storage = createMemoryStore()
    await storage.set(STORAGE_KEY_TAGS_PINS, payload)
    await assert.rejects(
      () => loadTagsStateStrict(storage),
      (err: unknown) => (err as { code?: string })?.code === 'corrupt_storage'
    )
  }

  // Valid strict state succeeds cleanly
  const validStorage = createMemoryStore()
  await validStorage.set(STORAGE_KEY_TAGS_PINS, {
    'wt-ok': { pinned: true, tags: ['release'], updatedAt: 123 }
  })
  const loaded = await loadTagsStateStrict(validStorage)
  assert.deepEqual(loaded['wt-ok'], { pinned: true, tags: ['release'], updatedAt: 123 })
})
