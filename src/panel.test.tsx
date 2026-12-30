import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { DirtyDetail, HygieneSnapshot, SizesUpdatedPayload } from './protocol.ts'

function buildSampleSnapshot(): HygieneSnapshot {
  return {
    scanId: 2,
    scannedAt: 1_798_600_000_000,
    scanDurationMs: 42,
    counts: {
      total: 2,
      mainRoots: 1,
      reclaimable: 0,
      dirtyZombie: 1,
      aheadBranch: 0,
      active: 1,
      conflicts: 1
    },
    worktrees: [
      {
        id: 'repo::main',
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

  const view = await mount(panel, { host })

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
