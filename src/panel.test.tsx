import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type {
  BatchDeleteProgressEvent,
  BatchDeleteWorktreesResult,
  DailyReminderState,
  DirtyDetail,
  HygieneSnapshot,
  SizesUpdatedPayload,
  WorktreeItem
} from './protocol.ts'

function buildSampleSnapshot(): HygieneSnapshot {
  return {
    scanId: 2,
    environment: 'local',
    isRemote: false,
    environments: [
      { id: 'local', label: '本机', isRemote: false, platform: 'win32' },
      { id: 'remote-dev', label: 'remote-dev (linux)', isRemote: true, platform: 'linux' }
    ],
    scannedAt: 1_798_600_000_000,
    scanDurationMs: 42,
    counts: {
      total: 2,
      mainRoots: 1,
      reclaimable: 0,
      dirtyZombie: 1,
      aheadBranch: 0,
      active: 1,
      remote: 0,
      conflicts: 1
    },
    worktrees: [
      {
        id: 'repo::main',
        environment: 'local',
        isRemote: false,
        repoName: 'demo-repo',
        displayName: 'main',
        path: 'E:/code/demo-repo',
        branch: 'main',
        isMainWorktree: true,
        isArchived: false,
        bucket: 'reclaimable',
        dirtyCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        aheadCount: 0,
        baseRef: 'origin/main',
        idleDays: 8,
        lastActivityAt: 1_797_900_000_000,
        sizeBytes: 120 * 1024 * 1024,
        sizeCached: true,
        occupancy: {
          status: 'inactive',
          isWorking: false,
          liveTerminalCount: 0,
          activeSessionCount: 0,
          totalSessionCount: 0,
          sessions: [],
          conflict: false,
          conflictReason: null
        },
        canDelete: false,
        deleteBlockedReason: '主仓 Root 受保护，禁止删除'
      },
      {
        id: 'repo::zombie',
        environment: 'local',
        isRemote: false,
        repoName: 'demo-repo',
        displayName: 'old-dirty',
        path: 'C:/Users/Admin/orca/workspaces/demo-repo/old-dirty',
        branch: 'feat/old-dirty',
        isMainWorktree: false,
        isArchived: false,
        bucket: 'dirty_zombie',
        dirtyCount: 2,
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 1,
        aheadCount: 0,
        baseRef: 'origin/main',
        idleDays: 6,
        lastActivityAt: 1_798_000_000_000,
        sizeBytes: null,
        sizeCached: false,
        occupancy: {
          status: 'inactive',
          isWorking: false,
          liveTerminalCount: 0,
          activeSessionCount: 0,
          totalSessionCount: 1,
          sessions: [{ label: 'Old Agent', agentType: 'codex', state: 'done' }],
          conflict: false,
          conflictReason: null
        },
        canDelete: true,
        deleteBlockedReason: null
      },
      {
        id: 'repo::active',
        environment: 'local',
        isRemote: false,
        repoName: 'demo-repo',
        displayName: 'hot-branch',
        path: 'C:/Users/Admin/orca/workspaces/demo-repo/hot-branch',
        branch: 'feat/hot',
        isMainWorktree: false,
        isArchived: false,
        bucket: 'active',
        dirtyCount: 1,
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        aheadCount: 2,
        baseRef: 'origin/main',
        idleDays: 0,
        lastActivityAt: 1_798_600_000_000,
        sizeBytes: 85 * 1024 * 1024,
        sizeCached: true,
        occupancy: {
          status: 'working',
          isWorking: true,
          liveTerminalCount: 1,
          activeSessionCount: 2,
          totalSessionCount: 2,
          sessions: [
            { label: 'Worker A', agentType: 'antigravity', state: 'working' },
            { label: 'Worker B', agentType: 'codex', state: 'working' }
          ],
          conflict: true,
          conflictReason: '2 个活跃会话并行占用同一工作区'
        },
        canDelete: false,
        deleteBlockedReason: '当前工作区处于活跃占用状态（working），禁止删除'
      }
    ],
    storage: {
      workspacesRoot: 'C:/Users/Admin/orca/workspaces',
      workspacesTotalBytes: 205 * 1024 * 1024,
      workspacesByRepo: [
        {
          repoName: 'demo-repo',
          path: 'C:/Users/Admin/orca/workspaces/demo-repo',
          worktreeCount: 2,
          sizeBytes: 205 * 1024 * 1024,
          cached: true
        }
      ],
      appDataRoot: 'C:/Users/Admin/AppData/Roaming/orca',
      appDataTotalBytes: 600 * 1024 * 1024,
      appDataTopDirs: [
        {
          name: 'agy-sessions',
          path: 'C:/Users/Admin/AppData/Roaming/orca/agy-sessions',
          sizeBytes: 500 * 1024 * 1024,
          cached: true,
          cleanable: false,
          protected: true,
          note: '核心会话/凭证/历史目录，强保护永不触碰'
        },
        {
          name: 'logs',
          path: 'C:/Users/Admin/AppData/Roaming/orca/logs',
          sizeBytes: 100 * 1024 * 1024,
          cached: true,
          cleanable: true,
          protected: false,
          note: '无状态缓存目录，可安全清理'
        }
      ],
      scanning: false,
      scannedAt: 1_798_600_000_000,
      cacheHits: 4,
      cacheMisses: 1
    },
    logs: [],
    warnings: []
  }
}

test('renders KPI strip, conflict banner, lazy dirty detail, two-step delete, and storage tab', async () => {
  const snap = buildSampleSnapshot()
  let deleteCalled = false
  let cleanedDir = ''

  const host = mockHost({
    requests: {
      'hygiene.scan': () => snap,
      'hygiene.dirtyDetail': ({ worktreeId, path }): DirtyDetail => ({
        worktreeId,
        path,
        files: [
          { status: 'M', filePath: 'src/app.ts', category: 'unstaged' },
          { status: '??', filePath: 'temp.md', category: 'untracked' }
        ],
        diffStat: 'src/app.ts | 3 +++',
        diffPreview: '+console.log("dirty")',
        untrackedFiles: ['temp.md'],
        truncated: false
      }),
      'hygiene.deleteWorktree': (input) => {
        deleteCalled = Boolean(input.backupPatchFirst)
        return {
          ok: true,
          worktreeId: input.worktreeId,
          path: input.path,
          patchPath: 'C:/backups/old-dirty.patch',
          branchDeleted: false,
          detail: '已移除工作区 old-dirty；备份：C:/backups/old-dirty.patch'
        }
      },
      'hygiene.cleanAppDataCache': ({ dirName }) => {
        cleanedDir = dirName
        return {
          ok: true,
          dirName,
          path: `C:/Users/Admin/AppData/Roaming/orca/${dirName}`,
          freedBytes: 100 * 1024 * 1024,
          removedEntries: 12,
          skippedEntries: 0,
          detail: '清理 logs：删除 12 项'
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })

  // Heading, conflict callout, and child guardrail visible; main root hidden by default
  assert.ok(view.find({ text: /Workspace Hygiene/ }))
  assert.ok(view.find({ text: /存在多活跃会话或带脏改动交叉占用/ }))
  assert.equal(view.find({ text: /主仓 Root 受保护，禁止删除/ }), null)
  assert.ok(view.find({ text: /当前工作区处于活跃占用状态/ }))

  // Toggle "包含主仓 Root" switch to reveal main root card (still delete-protected)
  await view.toggle({ label: /包含主仓 Root/ })
  assert.ok(view.find({ text: /主仓 Root 受保护，禁止删除/ }))
  await view.toggle({ label: /包含主仓 Root/ })
  assert.equal(view.find({ text: /主仓 Root 受保护，禁止删除/ }), null)

  // Stale scanId size update must be ignored; matching/newer scanId updates pending size
  await view.post('hygiene.sizesUpdated', {
    scanId: 1,
    storage: snap.storage,
    worktreeSizes: {
      'repo::zombie': { sizeBytes: 999 * 1024 * 1024, cached: false }
    }
  } as SizesUpdatedPayload)
  assert.equal(view.find({ text: /999 MB/ }), null)

  const sizeUpdate: SizesUpdatedPayload = {
    scanId: 2,
    storage: snap.storage,
    worktreeSizes: {
      'repo::zombie': { sizeBytes: 48 * 1024 * 1024, cached: false }
    }
  }
  await view.post('hygiene.sizesUpdated', sizeUpdate)
  assert.ok(view.find({ text: /48\.0 MB/ }))

  // Filtered-empty state shows reset action and restores list
  await view.press({ text: '可回收 0' })
  assert.ok(view.find({ text: /当前筛选无匹配/ }))
  await view.press({ text: '重置筛选' })

  // Expand dirty card on demand
  await view.press({ text: '脏改动 (2)' })
  assert.ok(view.find({ text: /脏文件清单（2 项）/ }))

  // Two-step confirm for backup + delete
  await view.press({ text: '备份并删' })
  assert.ok(view.find({ text: /目标路径：C:\/Users\/Admin\/orca\/workspaces\/demo-repo\/old-dirty/ }))
  await view.press({ text: '确认导出并删除' })
  assert.equal(deleteCalled, true)

  // Switch to Radar tab and verify conflict detail
  await view.select({ label: '体检模块' }, 'radar')
  assert.ok(view.find({ text: /2 个活跃会话并行占用同一工作区/ }))

  // Switch to Storage tab and verify whitelist cache clean + protected dir
  await view.select({ label: '体检模块' }, 'storage')
  assert.ok(view.find({ text: 'agy-sessions' }))
  assert.ok(view.find({ text: '只读保护' }))
  await view.press({ text: '安全清理' })
  await view.press({ text: '确认清理缓存' })
  assert.equal(cleanedDir, 'logs')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('remote environment switching shows honest degradation, strong delete warning, and guards stale responses', async () => {
  const localSnap = buildSampleSnapshot()
  const remoteSnap: HygieneSnapshot = {
    scanId: 3,
    environment: 'remote-dev',
    isRemote: true,
    environments: localSnap.environments,
    scannedAt: 1_798_600_010_000,
    scanDurationMs: 120,
    counts: {
      total: 1,
      mainRoots: 0,
      reclaimable: 0,
      dirtyZombie: 0,
      aheadBranch: 0,
      active: 0,
      remote: 1,
      conflicts: 0
    },
    worktrees: [
      {
        id: 'remote::feat-1',
        environment: 'remote-dev',
        isRemote: true,
        repoName: 'sample-app',
        displayName: 'feat-remote',
        path: '/home/dev/orca/workspaces/sample-app/feat-remote',
        branch: 'feat/remote',
        isMainWorktree: false,
        isArchived: false,
        bucket: 'remote',
        dirtyCount: null,
        stagedCount: null,
        unstagedCount: null,
        untrackedCount: null,
        aheadCount: null,
        baseRef: null,
        idleDays: 4,
        lastActivityAt: 1_798_200_000_000,
        sizeBytes: null,
        sizeCached: false,
        occupancy: {
          status: 'inactive',
          isWorking: false,
          liveTerminalCount: 0,
          activeSessionCount: 0,
          totalSessionCount: 0,
          sessions: [],
          conflict: false,
          conflictReason: null
        },
        canDelete: true,
        deleteBlockedReason: null
      }
    ],
    storage: {
      workspacesRoot: '',
      workspacesTotalBytes: null,
      workspacesByRepo: [],
      appDataRoot: '',
      appDataTotalBytes: null,
      appDataTopDirs: [],
      scanning: false,
      scannedAt: null,
      cacheHits: 0,
      cacheMisses: 0
    },
    logs: [],
    warnings: []
  }

  let deletedEnv = ''
  const host = mockHost({
    requests: {
      'hygiene.scan': (input) => (input?.environment === 'remote-dev' ? remoteSnap : localSnap),
      'hygiene.deleteWorktree': (input) => {
        deletedEnv = input.environment ?? ''
        return {
          ok: true,
          worktreeId: input.worktreeId,
          path: input.path,
          patchPath: null,
          branchDeleted: false,
          detail: '[remote-dev] 已移除工作区 feat-remote'
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })
  // Environment selector is visible and switches to remote-dev
  await view.select({ label: '运行环境' }, 'remote-dev')
  await view.settled()

  assert.ok(view.find({ text: /远端环境（remote-dev）不支持直读远端磁盘/ }))
  assert.ok(view.find({ text: /体积 —/ }))
  assert.equal(view.find({ text: '打开' }), null)

  // Remote delete confirmation shows mandatory strong warning
  await view.press({ text: '删除' })
  assert.ok(view.find({ text: /远端环境未探测本地未提交改动，请确认无未保存工作后再删除/ }))
  await view.press({ text: '确认删除' })
  assert.equal(deletedEnv, 'remote-dev')

  // Storage tab shows honest remote degradation
  await view.select({ label: '体检模块' }, 'storage')
  assert.ok(view.find({ text: /远端环境不支持本地存储体检/ }))

  // Remote mode must NEVER show batch reclaim controls
  await view.select({ label: '体检模块' }, 'worktrees')
  assert.equal(view.find({ text: /一键回收/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('batch safe reclaim: smart preselection, manual toggle, two-step manifest, streaming progress, and partial failure retention', async () => {
  const mkReclaimable = (
    id: string,
    displayName: string,
    idleDays: number,
    sizeBytes: number | null
  ) => ({
    id,
    environment: 'local',
    isRemote: false,
    repoName: 'demo-repo',
    displayName,
    path: `C:/ws/demo-repo/${displayName}`,
    branch: `feat/${displayName}`,
    isMainWorktree: false,
    isArchived: false,
    bucket: 'reclaimable' as const,
    dirtyCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    aheadCount: 0,
    baseRef: 'origin/main',
    idleDays,
    lastActivityAt: 1_798_000_000_000,
    sizeBytes,
    sizeCached: sizeBytes !== null,
    occupancy: {
      status: 'inactive',
      isWorking: false,
      liveTerminalCount: 0,
      activeSessionCount: 0,
      totalSessionCount: 0,
      sessions: [],
      conflict: false,
      conflictReason: null
    },
    canDelete: true,
    deleteBlockedReason: null
  })

  const wtOld1 = mkReclaimable('r1', 'elephantfish', 5, 2 * 1024 * 1024 * 1024)
  const wtOld2 = mkReclaimable('r2', 'silverfox', 2, null)
  const wtFresh = mkReclaimable('r3', 'fresh-today', 0, 512 * 1024 * 1024)

  const initialSnap: HygieneSnapshot = {
    scanId: 10,
    environment: 'local',
    isRemote: false,
    environments: [{ id: 'local', label: '本机', isRemote: false, platform: 'win32' }],
    scannedAt: 1_798_600_000_000,
    scanDurationMs: 28,
    counts: {
      total: 3,
      mainRoots: 0,
      reclaimable: 3,
      dirtyZombie: 0,
      aheadBranch: 0,
      active: 0,
      remote: 0,
      conflicts: 0
    },
    worktrees: [wtOld1, wtOld2, wtFresh],
    storage: {
      workspacesRoot: 'C:/ws',
      workspacesTotalBytes: 2.5 * 1024 * 1024 * 1024,
      workspacesByRepo: [],
      appDataRoot: 'C:/appdata',
      appDataTotalBytes: 1024,
      appDataTopDirs: [],
      scanning: false,
      scannedAt: 1_798_600_000_000,
      cacheHits: 2,
      cacheMisses: 0
    },
    logs: [],
    warnings: []
  }

  let capturedDeleteBranch: boolean | undefined

  const host = mockHost({
    requests: {
      'hygiene.scan': () => initialSnap,
      'hygiene.batchDeleteWorktrees': (input) => {
        capturedDeleteBranch = input.deleteBranch
        return {
          batchId: 'b1',
          ok: false,
          total: 2,
          succeeded: 1,
          failed: 1,
          freedBytes: 2 * 1024 * 1024 * 1024,
          freedHasUnknown: false,
          detail: '回收完成：成功 1 项，失败 1 项，已释放 2.0 GB',
          results: [
            {
              worktreeId: 'r1',
              path: wtOld1.path,
              displayName: 'elephantfish',
              status: 'deleted',
              sizeBytes: wtOld1.sizeBytes,
              branchDeleted: true,
              detail: '[batch] 已回收 elephantfish',
              error: null
            },
            {
              worktreeId: 'r2',
              path: wtOld2.path,
              displayName: 'silverfox',
              status: 'failed',
              sizeBytes: null,
              branchDeleted: null,
              detail: '工作区存在 1 项未提交改动（Dirty），已移出批量回收保护范围',
              error: '工作区存在 1 项未提交改动（Dirty），已移出批量回收保护范围'
            }
          ]
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })
  await view.settled()

  // In "all" bucket, batch reclaim bar is hidden
  assert.equal(view.find({ text: /一键回收/ }), null)

  // Switch to "可回收" bucket -> smart preselection activates (2 idle >=1d selected, 1 fresh 0d skipped)
  await view.press({ text: '可回收 3' })
  assert.ok(view.find({ text: /已选 2\/3 项 · 已跳过 1 个今日新建 · 预计释放 2\.0 GB（另有 1 项未知）/ }))
  assert.ok(view.find({ text: '一键回收 (2)' }))

  // Select all includes fresh 0-day item
  await view.press({ text: '全选 (3)' })
  assert.ok(view.find({ text: /已选 3\/3 项 · 含 1 个今日新建 · 预计释放 2\.5 GB（另有 1 项未知）/ }))

  // Restore idle >=1d selection
  await view.press({ text: '仅选闲置≥1天' })
  assert.ok(view.find({ text: '一键回收 (2)' }))

  // Clear selection disables CTA, then re-select via idle>=1d + manual checkbox toggle
  await view.press({ text: '清空' })
  assert.ok(view.find({ text: '一键回收 (0)' }))
  await view.press({ text: '仅选闲置≥1天' })
  await view.toggle({ label: 'demo-repo / fresh-today' })
  assert.ok(view.find({ text: '一键回收 (3)' }))
  await view.toggle({ label: 'demo-repo / fresh-today' })
  assert.ok(view.find({ text: '一键回收 (2)' }))

  // Open two-step confirmation manifest
  await view.press({ text: '一键回收 (2)' })
  assert.ok(view.find({ text: '确认批量回收 2 个可回收工作区' }))
  assert.ok(view.find({ label: /同步删除本地分支/ }))

  // Cancel closes confirmation manifest
  await view.press({ text: '取消' })
  assert.equal(view.find({ text: '确认批量回收 2 个可回收工作区' }), null)

  // Verify streaming progress events drive deterministic progress bar, per-card badges, and global lock
  const ev1: BatchDeleteProgressEvent = {
    batchId: 'b1',
    environment: 'local',
    phase: 'item_deleting',
    total: 2,
    completed: 0,
    succeeded: 0,
    failed: 0,
    freedBytes: 0,
    freedHasUnknown: false,
    currentWorktreeId: 'r1',
    currentDisplayName: 'elephantfish',
    itemStatuses: { r1: 'deleting', r2: 'queued' },
    itemErrors: {}
  }
  await view.post('hygiene.batchDeleteProgress', ev1)
  assert.ok(view.find({ text: /正在回收 1\/2 · elephantfish/ }))
  assert.ok(view.find({ text: '回收中…' }))
  assert.ok(view.find({ text: '排队中' }))
  assert.equal(view.find({ text: '可回收 3' })?.disabled, true)

  const ev2: BatchDeleteProgressEvent = {
    batchId: 'b1',
    environment: 'local',
    phase: 'item_failed',
    total: 2,
    completed: 2,
    succeeded: 1,
    failed: 1,
    freedBytes: 2 * 1024 * 1024 * 1024,
    freedHasUnknown: false,
    currentWorktreeId: 'r2',
    currentDisplayName: 'silverfox',
    itemStatuses: { r1: 'deleted', r2: 'failed' },
    itemErrors: { r2: '工作区存在 1 项未提交改动（Dirty），已移出批量回收保护范围' }
  }
  await view.post('hygiene.batchDeleteProgress', ev2)
  assert.ok(view.find({ text: '已回收 ✓' }))
  assert.ok(view.find({ text: '失败 ✕' }))

  await view.post('hygiene.batchDeleteProgress', {
    ...ev2,
    phase: 'completed',
    currentWorktreeId: null,
    currentDisplayName: null
  })
  assert.equal(view.find({ text: '可回收 3' })?.disabled, false)

  // Re-open and confirm batch delete RPC
  await view.press({ text: '一键回收 (2)' })
  await view.press({ text: '确认批量回收 (2)' })
  assert.equal(capturedDeleteBranch, true)

  // Push refreshed snapshot (r1 removed, r2 & r3 retained)
  await view.post('hygiene.snapshotUpdated', {
    ...initialSnap,
    scanId: 11,
    counts: { ...initialSnap.counts, total: 2, reclaimable: 2 },
    worktrees: [wtOld2, wtFresh]
  })

  // Result summary lists failed item reason & keeps failed item visible in list
  assert.ok(view.find({ text: /回收完成：成功 1 项，失败 1 项，已释放 2\.0 GB/ }))
  assert.ok(view.find({ text: /✕ silverfox[:：]\s*工作区存在 1 项未提交改动/ }))
  assert.ok(view.find({ text: '可回收 2' }))

  // Dismiss result summary
  await view.press({ text: '关闭汇总' })
  assert.equal(view.find({ text: /回收完成：成功 1 项，失败 1 项，已释放 2\.0 GB/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('daily reminder banner: renders compact strip, routes actions, dismisses, and updates in place on events', async () => {
  const initialReminder: DailyReminderState = {
    visible: true,
    dateKey: '2026-12-30',
    tone: 'accent',
    summary: '2 个可回收 · 1 个 Dirty 僵尸（体积估算中…）',
    actionKind: 'reclaimable',
    actionLabel: '去回收',
    reclaimableCount: 2,
    dirtyZombieCount: 1,
    reclaimableBytes: null,
    cacheCleanableBytes: 0,
    estimatingSizes: true,
    dismissedToday: false,
    dismissReason: null
  }

  const snap: HygieneSnapshot = {
    ...buildSampleSnapshot(),
    reminder: initialReminder
  }

  let dismissCalled = 0
  const host = mockHost({
    requests: {
      'hygiene.scan': snap,
      'hygiene.dismissDailyReminder': () => {
        dismissCalled += 1
        return {
          ...initialReminder,
          visible: false,
          dismissedToday: true,
          dismissReason: 'user_dismissed'
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'zh-CN' })

  // Conflict banner and daily reminder banner both render; reminder appears below conflict callout
  assert.ok(view.find({ text: /占用冲突预警：1 个工作区/ }))
  assert.ok(view.find({ text: '今日提醒' }))
  assert.ok(view.find({ text: /2 个可回收 · 1 个 Dirty 僵尸（体积估算中…）/ }))

  // Primary action button routes to worktrees + reclaimable filter and clears search query
  await view.type({ label: '搜索工作区' }, 'old-dirty')
  await view.press({ text: '去回收' })
  assert.equal(view.valueOf({ label: '体检模块' }), 'worktrees')
  assert.equal(view.valueOf({ label: '搜索工作区' }), '')

  // Async sizesUpdated updates reminder summary in place without flicker
  await view.post('hygiene.sizesUpdated', {
    scanId: 2,
    storage: { ...snap.storage, scanning: false },
    worktreeSizes: {
      'repo::zombie': { sizeBytes: 42 * 1024 * 1024, cached: false }
    },
    reminder: {
      ...initialReminder,
      reclaimableBytes: 320 * 1024 * 1024,
      estimatingSizes: false,
      summary: '2 个可回收 · 1 个 Dirty 僵尸（约可释放 320 MB）'
    }
  })
  assert.ok(view.find({ text: /约可释放 320 MB/ }))

  // Live reminderUpdated event switches to storage action and routes to storage tab
  await view.post('hygiene.reminderUpdated', {
    ...initialReminder,
    actionKind: 'storage',
    actionLabel: '去清理',
    summary: '白名单本地缓存约 512 MB 可清理'
  })
  assert.ok(view.find({ text: /白名单本地缓存约 512 MB 可清理/ }))
  await view.press({ text: '去清理' })
  assert.equal(view.valueOf({ label: '体检模块' }), 'storage')

  // Clicking 今日不再提醒 calls RPC and hides banner immediately
  await view.press({ text: '今日不再提醒' })
  assert.equal(dismissCalled, 1)
  assert.equal(view.find({ text: '今日提醒' }), null)
  assert.equal(view.find({ text: '今日不再提醒' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('daily reminder banner: hidden when reminder.visible is false, on remote environment, or on scan error', async () => {
  const hiddenSnap: HygieneSnapshot = {
    ...buildSampleSnapshot(),
    reminder: {
      visible: false,
      dateKey: '2026-12-30',
      tone: 'accent',
      summary: '',
      actionKind: 'reclaimable',
      actionLabel: '去回收',
      reclaimableCount: 0,
      dirtyZombieCount: 0,
      reclaimableBytes: 0,
      cacheCleanableBytes: 0,
      estimatingSizes: false,
      dismissedToday: false,
      dismissReason: null
    }
  }

  const hostHidden = mockHost({
    requests: {
      'hygiene.scan': hiddenSnap
    }
  })
  const viewHidden = await mount(panel, { host: hostHidden })
  assert.equal(viewHidden.find({ text: '今日提醒' }), null)
  assert.deepEqual(viewHidden.errors, [])
  await viewHidden.unmount()

  // Scan error hides banner completely
  const hostError = mockHost({
    requests: {
      'hygiene.scan': () => {
        throw new Error('scan exploded')
      }
    }
  })
  const viewError = await mount(panel, { host: hostError, locale: 'zh-CN' })
  assert.ok(viewError.find({ text: /scan exploded/ }))
  assert.equal(viewError.find({ text: '今日提醒' }), null)
  await viewError.unmount()
})

test('i18n: en-US renders zero CJK characters across tabs, zh-CN renders Chinese, and language setting overrides host locale', async () => {
  const CJK_RE = /[\u4e00-\u9fff]/
  const enSnap: HygieneSnapshot = {
    scanId: 10,
    environment: 'local',
    isRemote: false,
    environments: [
      { id: 'local', label: 'Local', isRemote: false, platform: 'win32' },
      { id: 'remote-dev', label: 'remote-dev (linux)', isRemote: true, platform: 'linux' }
    ],
    scannedAt: 1_798_600_000_000,
    scanDurationMs: 18,
    counts: {
      total: 2,
      mainRoots: 1,
      reclaimable: 1,
      dirtyZombie: 1,
      aheadBranch: 0,
      active: 0,
      remote: 0,
      conflicts: 1
    },
    worktrees: [
      {
        id: 'en::clean',
        environment: 'local',
        isRemote: false,
        repoName: 'acme/web-console',
        displayName: 'feat-clean',
        path: '/ws/acme/feat-clean',
        branch: 'feat/clean',
        isMainWorktree: false,
        isArchived: false,
        bucket: 'reclaimable',
        dirtyCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        aheadCount: 0,
        baseRef: 'origin/main',
        idleDays: 5,
        lastActivityAt: 1_798_000_000_000,
        sizeBytes: 512 * 1024 * 1024,
        sizeCached: true,
        occupancy: {
          status: 'inactive',
          isWorking: false,
          liveTerminalCount: 0,
          activeSessionCount: 0,
          totalSessionCount: 0,
          sessions: [],
          conflict: false,
          conflictReason: null
        },
        canDelete: true,
        deleteBlockedReason: null
      },
      {
        id: 'en::dirty',
        environment: 'local',
        isRemote: false,
        repoName: 'acme/api-gateway',
        displayName: 'exp-dirty',
        path: '/ws/acme/exp-dirty',
        branch: 'exp/dirty',
        isMainWorktree: false,
        isArchived: false,
        bucket: 'dirty_zombie',
        dirtyCount: 2,
        stagedCount: 1,
        unstagedCount: 1,
        untrackedCount: 0,
        aheadCount: 0,
        baseRef: 'origin/main',
        idleDays: 7,
        lastActivityAt: 1_797_800_000_000,
        sizeBytes: 256 * 1024 * 1024,
        sizeCached: true,
        occupancy: {
          status: 'working',
          isWorking: true,
          liveTerminalCount: 1,
          activeSessionCount: 2,
          totalSessionCount: 2,
          sessions: [{ agentType: 'codex', label: 'worker-1', state: 'working' }],
          conflict: true,
          conflictReason: '2 active sessions concurrently occupying this worktree'
        },
        canDelete: false,
        deleteBlockedReason: 'Worktree is actively occupied (working) and cannot be deleted'
      }
    ],
    storage: {
      workspacesRoot: '/ws',
      workspacesTotalBytes: 768 * 1024 * 1024,
      workspacesByRepo: [
        {
          repoName: 'acme/web-console',
          path: '/ws/acme/web-console',
          sizeBytes: 512 * 1024 * 1024,
          worktreeCount: 1,
          cached: true
        }
      ],
      appDataRoot: '/appdata/orca',
      appDataTotalBytes: 120 * 1024 * 1024,
      appDataTopDirs: [
        {
          name: 'Cache',
          path: '/appdata/orca/Cache',
          sizeBytes: 120 * 1024 * 1024,
          cleanable: true,
          protected: false,
          note: 'Stateless cache directory, safe to clean',
          cached: true
        }
      ],
      scanning: false,
      scannedAt: 1_798_600_000_000,
      cacheHits: 1,
      cacheMisses: 0
    },
    logs: [],
    warnings: [],
    reminder: {
      visible: true,
      dateKey: '2026-12-30',
      tone: 'accent',
      summary: '1 reclaimable (~512.0 MB reclaimable)',
      actionKind: 'reclaimable',
      actionLabel: 'Reclaim',
      reclaimableCount: 1,
      dirtyZombieCount: 1,
      reclaimableBytes: 512 * 1024 * 1024,
      cacheCleanableBytes: 120 * 1024 * 1024,
      estimatingSizes: false,
      dismissedToday: false,
      dismissReason: null
    }
  }

  // 1. en-US: zero CJK characters across Hygiene, Batch Reclaim, Radar, and Storage tabs
  let receivedScanLocale: string | undefined
  const hostEn = mockHost({
    settings: { language: 'auto' },
    requests: {
      'hygiene.scan': (input) => {
        receivedScanLocale = input?.locale
        return enSnap
      }
    }
  })
  const viewEn = await mount(panel, { host: hostEn, locale: 'en-US' })
  assert.equal(receivedScanLocale, 'en-US')
  assert.equal(CJK_RE.test(JSON.stringify(viewEn.tree())), false)
  assert.ok(viewEn.find({ text: 'Daily Check' }))
  assert.ok(viewEn.find({ text: 'Reclaimable 1' }))

  await viewEn.press({ text: 'Reclaimable 1' })
  assert.equal(CJK_RE.test(JSON.stringify(viewEn.tree())), false)
  assert.ok(viewEn.find({ text: 'Batch Reclaim (1)' }))

  await viewEn.select({ label: 'Hygiene Modules' }, 'radar')
  assert.equal(CJK_RE.test(JSON.stringify(viewEn.tree())), false)

  await viewEn.select({ label: 'Hygiene Modules' }, 'storage')
  assert.equal(CJK_RE.test(JSON.stringify(viewEn.tree())), false)
  assert.deepEqual(viewEn.errors, [])
  await viewEn.unmount()

  // 2. zh-CN: renders Chinese UI automatically under language='auto'
  const hostZh = mockHost({
    settings: { language: 'auto' },
    requests: { 'hygiene.scan': enSnap }
  })
  const viewZh = await mount(panel, { host: hostZh, locale: 'zh-CN' })
  assert.ok(viewZh.find({ text: '今日提醒' }))
  assert.ok(viewZh.find({ text: '存储体检' }))
  await viewZh.unmount()

  // 3. language='en' override under zh-CN host locale forces pure English (zero CJK)
  const hostForceEn = mockHost({
    settings: { language: 'en' },
    requests: { 'hygiene.scan': enSnap }
  })
  const viewForceEn = await mount(panel, { host: hostForceEn, locale: 'zh-CN' })
  assert.equal(CJK_RE.test(JSON.stringify(viewForceEn.tree())), false)
  assert.ok(viewForceEn.find({ text: 'Daily Check' }))
  await viewForceEn.unmount()

  // 4. language='zh-CN' override under en-US host locale forces Chinese
  const hostForceZh = mockHost({
    settings: { language: 'zh-CN' },
    requests: { 'hygiene.scan': enSnap }
  })
  const viewForceZh = await mount(panel, { host: hostForceZh, locale: 'en-US' })
  assert.ok(viewForceZh.find({ text: '今日提醒' }))
  assert.ok(viewForceZh.find({ text: '存储体检' }))
  await viewForceZh.unmount()
})

test('v0.3 panel: explain reasons, ghost prune two-step flow, read-only SQLite DBs (zero delete buttons), and low-disk states', async () => {
  const CJK_RE = /[\u4e00-\u9fff]/
  const GB = 1024 * 1024 * 1024
  const MB = 1024 * 1024

  const v03Snap: HygieneSnapshot = {
    scanId: 30,
    environment: 'local',
    isRemote: false,
    environments: [{ id: 'local', label: 'Local', isRemote: false, platform: 'win32' }],
    scannedAt: 1_798_600_000_000,
    scanDurationMs: 25,
    counts: {
      total: 3,
      mainRoots: 1,
      reclaimable: 1,
      dirtyZombie: 1,
      aheadBranch: 1,
      active: 0,
      remote: 0,
      conflicts: 0
    },
    prunableEntries: [
      {
        repoName: 'acme-web',
        repoPath: '/repos/acme-web',
        missingPath: '/ws/acme-web/deleted-wt',
        reason: 'gitdir file points to non-existent location'
      }
    ],
    worktrees: [
      {
        id: 'wt-clean',
        environment: 'local',
        isRemote: false,
        repoName: 'acme-web',
        displayName: 'feat-clean',
        path: '/ws/acme-web/feat-clean',
        branch: 'feat/clean',
        isMainWorktree: false,
        isArchived: false,
        bucket: 'reclaimable',
        dirtyCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        aheadCount: 0,
        baseRef: 'origin/main',
        idleDays: 5,
        lastActivityAt: 1_798_000_000_000,
        sizeBytes: 120 * MB,
        sizeCached: true,
        occupancy: {
          status: 'inactive',
          isWorking: false,
          liveTerminalCount: 0,
          activeSessionCount: 0,
          totalSessionCount: 0,
          sessions: [],
          conflict: false,
          conflictReason: null
        },
        canDelete: true,
        deleteBlockedReason: null
      },
      {
        id: 'wt-dirty',
        environment: 'local',
        isRemote: false,
        repoName: 'acme-web',
        displayName: 'exp-dirty',
        path: '/ws/acme-web/exp-dirty',
        branch: 'exp/dirty',
        isMainWorktree: false,
        isArchived: false,
        bucket: 'dirty_zombie',
        dirtyCount: 3,
        stagedCount: 1,
        unstagedCount: 1,
        untrackedCount: 1,
        aheadCount: 0,
        baseRef: 'origin/main',
        idleDays: 4,
        lastActivityAt: 1_798_100_000_000,
        sizeBytes: 64 * MB,
        sizeCached: true,
        occupancy: {
          status: 'inactive',
          isWorking: false,
          liveTerminalCount: 0,
          activeSessionCount: 0,
          totalSessionCount: 0,
          sessions: [],
          conflict: false,
          conflictReason: null
        },
        canDelete: true,
        deleteBlockedReason: null
      },
      {
        id: 'wt-ahead',
        environment: 'local',
        isRemote: false,
        repoName: 'acme-web',
        displayName: 'feat-ahead',
        path: '/ws/acme-web/feat-ahead',
        branch: 'feat/ahead',
        isMainWorktree: false,
        isArchived: false,
        bucket: 'ahead_branch',
        dirtyCount: 0,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        aheadCount: 2,
        baseRef: 'origin/main',
        idleDays: 2,
        lastActivityAt: 1_798_400_000_000,
        sizeBytes: 48 * MB,
        sizeCached: true,
        occupancy: {
          status: 'inactive',
          isWorking: false,
          liveTerminalCount: 0,
          activeSessionCount: 0,
          totalSessionCount: 0,
          sessions: [],
          conflict: false,
          conflictReason: null
        },
        canDelete: true,
        deleteBlockedReason: null
      }
    ],
    storage: {
      workspacesRoot: '/ws',
      workspacesTotalBytes: 232 * MB,
      workspacesByRepo: [],
      appDataRoot: '/appdata/orca',
      appDataTotalBytes: 900 * MB,
      appDataTopDirs: [],
      orcaDatabases: [
        {
          name: 'agent-session-domain.db',
          path: '/appdata/orca/agent-session-domain.db',
          sizeBytes: 640 * MB,
          mtimeMs: 1_798_500_000_000,
          idleDays: 1,
          isLegacyJournal: false,
          advisory: 'large'
        },
        {
          name: 'agent-session-journal.db',
          path: '/appdata/orca/agent-session-journal.db',
          sizeBytes: 260 * MB,
          mtimeMs: 1_797_000_000_000,
          idleDays: 18,
          isLegacyJournal: true,
          advisory: 'stale_journal'
        }
      ],
      freeDiskBytes: 10 * GB,
      lowDiskWarningGB: 15,
      lowDiskWarningActive: true,
      scanning: false,
      scannedAt: 1_798_600_000_000,
      cacheHits: 1,
      cacheMisses: 0
    },
    logs: [],
    warnings: []
  }

  let pruneCalledWith: { repoPaths?: string[] } | undefined
  const host = mockHost({
    settings: { language: 'en' },
    requests: {
      'hygiene.scan': () => v03Snap,
      'hygiene.pruneGhostWorktrees': (input) => {
        pruneCalledWith = input
        return {
          ok: true,
          totalRepos: 1,
          succeededRepos: 1,
          failedRepos: 0,
          totalPruned: 1,
          results: [{ repoName: 'acme-web', repoPath: '/repos/acme-web', ok: true, prunedCount: 1, detail: 'ok' }],
          detail: 'Pruned 1 ghost entry across 1 repo'
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  try {
    // 1. Explain reasons rendered on all cards with zero CJK
    assert.equal(CJK_RE.test(JSON.stringify(view.tree())), false)
    assert.ok(view.find({ text: 'Clean · 0 unpushed · no live agent · idle 5d' }))
    assert.ok(view.find({ text: '2 modified, 1 untracked · idle 4d · .patch backup recommended' }))
    assert.ok(view.find({ text: '+2 unpushed commits vs origin/main · protected from batch reclaim' }))

    // 2. Ghost notice bar expands and requires two-step confirmation before calling RPC
    assert.ok(view.find({ text: '1 ghost worktree across 1 repo' }))
    await view.press({ text: 'Details' })
    assert.ok(view.find({ text: 'acme-web · /ws/acme-web/deleted-wt' }))
    await view.press({ text: 'Prune Ghosts' })
    assert.equal(pruneCalledWith, undefined)
    assert.ok(view.find({ text: 'Confirm Prune' }))
    assert.equal(CJK_RE.test(JSON.stringify(view.tree())), false)
    await view.press({ text: 'Confirm Prune' })
    assert.deepEqual(pruneCalledWith, { repoPaths: ['/repos/acme-web'] })
    assert.equal(JSON.stringify(view.tree()).includes('Ghost worktrees pruned'), true)

    // 3. Storage tab: Free Disk Space + Low Disk warning + Read-Only SQLite DBs with ZERO delete buttons
    await view.select({ label: 'Hygiene Modules' }, 'storage')
    const storageTreeJson = JSON.stringify(view.tree())
    assert.equal(CJK_RE.test(storageTreeJson), false)
    assert.equal(storageTreeJson.includes('Free Disk Space'), true)
    assert.equal(storageTreeJson.includes('10.0 GB'), true)
    assert.equal(
      storageTreeJson.includes('Low free disk space: 10.0 GB left (below 15 GB threshold)'),
      true
    )
    assert.ok(view.find({ text: 'Orca Databases (Read-Only)' }))
    assert.ok(view.find({ text: 'agent-session-domain.db' }))
    assert.ok(view.find({ text: 'Large DB' }))
    assert.ok(view.find({ text: 'agent-session-journal.db' }))
    assert.ok(view.find({ text: 'Stale Journal' }))
    // Strictly zero destructive buttons on DB rows (and appDataTopDirs is empty here)
    assert.equal(view.findAll({ type: 'Button', text: 'Delete' }).length, 0)
    assert.equal(view.findAll({ type: 'Button', text: 'Safe Clean' }).length, 0)
    assert.equal(view.findAll({ type: 'Button', text: 'Vacuum' }).length, 0)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }

  // 4. Hidden ghost bar when empty, unknown freeDiskBytes renders '—' (never '0 B'), and lowDiskWarningGB=0 suppresses warning
  const degradedSnap: HygieneSnapshot = {
    ...v03Snap,
    prunableEntries: [],
    storage: {
      ...v03Snap.storage,
      freeDiskBytes: null,
      lowDiskWarningGB: 15,
      lowDiskWarningActive: false
    }
  }
  const hostDegraded = mockHost({
    settings: { language: 'en' },
    requests: { 'hygiene.scan': () => degradedSnap }
  })
  const viewDegraded = await mount(panel, { host: hostDegraded, locale: 'en-US' })
  try {
    assert.equal(viewDegraded.findAll({ text: 'Prune Ghosts' }).length, 0)
    await viewDegraded.select({ label: 'Hygiene Modules' }, 'storage')
    const degradedTreeJson = JSON.stringify(viewDegraded.tree())
    assert.equal(degradedTreeJson.includes('Free Disk Space'), true)
    assert.equal(degradedTreeJson.includes('"value":"—"'), true)
    assert.equal(degradedTreeJson.includes('"value":"0 B"'), false)
    assert.equal(degradedTreeJson.includes('Low free disk space'), false)
  } finally {
    await viewDegraded.unmount()
  }

  // 5. lowDiskWarningGB = 0 suppresses warning even when freeDiskBytes is 10 GB
  const disabledWarnSnap: HygieneSnapshot = {
    ...v03Snap,
    prunableEntries: [],
    storage: {
      ...v03Snap.storage,
      freeDiskBytes: 10 * GB,
      lowDiskWarningGB: 0,
      lowDiskWarningActive: false
    }
  }
  const hostDisabled = mockHost({
    settings: { language: 'en' },
    requests: { 'hygiene.scan': () => disabledWarnSnap }
  })
  const viewDisabled = await mount(panel, { host: hostDisabled, locale: 'en-US' })
  try {
    await viewDisabled.select({ label: 'Hygiene Modules' }, 'storage')
    const disabledTreeJson = JSON.stringify(viewDisabled.tree())
    assert.equal(disabledTreeJson.includes('10.0 GB'), true)
    assert.equal(disabledTreeJson.includes('Low free disk space'), false)
  } finally {
    await viewDisabled.unmount()
  }
})

test('v0.4 panel: top low-disk banner, tags/pin, squash+WSL badges, reintegrate drawer, soft archive & restore tab (zero CJK in en-US)', async () => {
  const CJK_RE = /[\u4e00-\u9fff]/
  const GB = 1024 * 1024 * 1024

  const wtSquash: WorktreeItem = {
    id: 'r1::/ws/acme/feat-squash',
    repoId: 'r1',
    parentWorktreeId: 'r1::/repos/acme',
    wslDistro: 'Ubuntu-24.04',
    environment: 'local',
    isRemote: false,
    repoName: 'acme-web',
    displayName: 'feat-squash',
    path: '/ws/acme/feat-squash',
    branch: 'feat/squash',
    isMainWorktree: false,
    isArchived: false,
    bucket: 'reclaimable',
    dirtyCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    aheadCount: 2,
    baseRef: 'origin/main',
    isSquashMerged: true,
    squashMergedBaseRef: 'origin/main',
    pinned: false,
    tags: ['release'],
    idleDays: 4,
    lastActivityAt: 1_798_200_000_000,
    sizeBytes: 320 * 1024 * 1024,
    sizeCached: true,
    occupancy: {
      status: 'inactive',
      isWorking: false,
      liveTerminalCount: 0,
      activeSessionCount: 0,
      totalSessionCount: 0,
      sessions: [],
      conflict: false,
      conflictReason: null
    },
    canDelete: true,
    deleteBlockedReason: null
  }

  const v04Snap: HygieneSnapshot = {
    scanId: 1,
    environment: 'local',
    isRemote: false,
    environments: [{ id: 'local', label: 'Local', isRemote: false, platform: 'win32' }],
    scannedAt: 1_798_600_000_000,
    scanDurationMs: 28,
    worktrees: [wtSquash],
    prunableEntries: [],
    counts: {
      total: 1,
      mainRoots: 1,
      reclaimable: 1,
      dirtyZombie: 0,
      aheadBranch: 0,
      active: 0,
      remote: 0,
      conflicts: 0
    },
    storage: {
      workspacesRoot: '/ws',
      workspacesTotalBytes: 320 * 1024 * 1024,
      workspacesByRepo: [],
      appDataRoot: '/appdata',
      appDataTotalBytes: 100 * 1024 * 1024,
      appDataTopDirs: [],
      orcaDatabases: [],
      freeDiskBytes: 4 * GB,
      lowDiskWarningGB: 10,
      lowDiskWarningActive: true,
      diskGuard: {
        enabled: true,
        thresholdGB: 10,
        thresholdBytes: 10 * GB,
        freeDiskBytes: 4 * GB,
        freeDiskGB: 4,
        severity: 'critical',
        isLow: true,
        isCritical: true,
        deficitBytes: 6 * GB
      },
      scanning: false,
      scannedAt: 1_798_600_000_000,
      cacheHits: 1,
      cacheMisses: 0
    },
    logs: [],
    warnings: [],
    allTags: [{ tag: 'release', count: 1 }],
    archivedWorktrees: [
      {
        id: 'arch-1',
        originalWorktreeId: 'r1::/ws/acme/paused-feature',
        repoId: 'r1',
        repoName: 'acme-web',
        repoRootPath: '/repos/acme',
        originalPath: '/ws/acme/paused-feature',
        branch: 'feat/paused',
        headSha: 'abc1234deadbeef',
        parentWorktreeId: 'r1::/repos/acme',
        displayName: 'paused-feature',
        note: 'Waiting on review',
        archivedAt: 1_798_500_000_000,
        patchPath: '/backups/paused.patch',
        hadDirtyChanges: true,
        environment: 'local'
      }
    ]
  }

  let pinnedCalled: boolean | null = null
  let mergedCalled = false
  let archivedCalled = false
  let restoredId: string | null = null

  const host = mockHost({
    settings: { language: 'en' },
    requests: {
      'hygiene.scan': () => v04Snap,
      'hygiene.setPinned': (input) => {
        pinnedCalled = input.pinned
        return { ok: true, worktreeId: input.worktreeId, pinned: input.pinned }
      },
      'hygiene.previewReintegrate': () => ({
        ok: true,
        childId: wtSquash.id,
        childPath: wtSquash.path,
        childBranch: 'feat/squash',
        parentWorktreeId: 'r1::/repos/acme',
        parentPath: '/repos/acme',
        parentBranch: 'main',
        parentDisplayName: 'main',
        aheadCount: 2,
        behindCount: 0,
        childDirtyCount: 0,
        parentDirtyCount: 0,
        childActive: false,
        parentActive: false,
        canFastForward: true,
        hasConflicts: false,
        conflictFiles: [],
        dryRunMethod: 'merge-tree-write-tree',
        supportedModes: ['ff-only', 'merge', 'squash'],
        blockedReasons: []
      }),
      'hygiene.executeReintegrate': () => {
        mergedCalled = true
        return {
          ok: true,
          mode: 'ff-only',
          childId: wtSquash.id,
          parentWorktreeId: 'r1::/repos/acme',
          childBranch: 'feat/squash',
          parentBranch: 'main',
          mergedCommitSha: '9999999',
          childCleanedUp: false,
          branchDeleted: null,
          detail: 'Fast-forwarded main to feat/squash'
        }
      },
      'hygiene.archiveWorktree': () => {
        archivedCalled = true
        return {
          ok: true,
          entry: v04Snap.archivedWorktrees![0],
          patchPath: null,
          detail: 'Archived cleanly without deleting branch'
        }
      },
      'hygiene.restoreWorktree': (input) => {
        restoredId = input.archiveId
        return {
          ok: true,
          archiveId: input.archiveId,
          restoredPath: '/ws/acme/paused-feature',
          branch: 'feat/paused',
          patchReapplied: true,
          patchWarning: null,
          detail: 'Restored feat/paused'
        }
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  try {
    const initialJson = JSON.stringify(view.tree())
    assert.equal(CJK_RE.test(initialJson), false)
    assert.ok(view.find({ text: /Critical low disk: 4\.0 GB free/ }))
    assert.ok(view.find({ text: 'Squash-merged' }))
    assert.ok(view.find({ text: 'WSL · Ubuntu-24.04' }))
    assert.ok(view.find({ text: 'All tags' }))
    assert.ok(view.find({ text: '#release (1)' }))

    // Pin toggle
    await view.press({ text: 'Pin' })
    assert.equal(pinnedCalled, true, 'expected pin RPC to be called')

    // Reintegrate preview + confirm execution (with pre-op low-disk warning)
    await view.press({ text: 'Merge' })
    assert.ok(view.find({ text: /Clean dry-run \(0 conflicts via git merge-tree\)/ }), 'expected clean dry-run text')
    assert.equal(
      JSON.stringify(view.tree()).includes('Low free disk space warning'),
      true,
      `expected pre-op low-disk warning; errors=${JSON.stringify(view.errors)} refusals=${JSON.stringify(view.refusals)}`
    )
    assert.ok(view.find({ text: /Only 4\.0 GB free \(below 10 GB threshold\)/ }), 'expected low-disk detail text')
    await view.press({ text: 'Confirm Merge' })
    assert.equal(
      mergedCalled,
      true,
      `expected executeReintegrate RPC; errors=${JSON.stringify(view.errors)} refusals=${JSON.stringify(view.refusals)}`
    )

    // Soft Archive two-step confirm
    await view.press({ text: 'Archive', type: 'Button' })
    assert.ok(view.find({ text: /strictly preserving Git branch "feat\/squash"/ }))
    await view.press({ text: 'Confirm Archive' })
    assert.equal(archivedCalled, true)

    // Archive Tab -> Restore + zero CJK
    await view.select({ label: 'Hygiene Modules' }, 'archive')
    const archiveJson = JSON.stringify(view.tree())
    assert.equal(CJK_RE.test(archiveJson), false)
    assert.ok(view.find({ text: 'Branch kept' }))
    assert.ok(view.find({ text: '.patch saved' }))
    assert.ok(view.find({ text: 'Waiting on review' }))
    await view.press({ text: 'Restore' })
    assert.equal(restoredId, 'arch-1')

    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})
