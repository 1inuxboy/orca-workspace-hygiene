import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { CommandResult, CommandRunner } from './cli.ts'
import {
  type DiskSizeCacheMap,
  getOrComputeDirSize,
  normalizeCacheKey
} from './disk-cache.ts'
import {
  assertAppDataCleanAllowed,
  assertWorktreeDeleteAllowed,
  buildEnvironmentArgs,
  classifyWorktreeBucket,
  computeCounts,
  computeSmartBatchPreselection,
  evaluateOccupancy,
  formatBytes,
  parseGitPorcelain,
  parseHostListEnvironments,
  sortWorktrees,
  summarizeBatchSelection
} from './domain.ts'
import { HygieneService, STORAGE_KEY_OP_LOGS } from './hygiene-service.ts'
import {
  type BatchDeleteProgressEvent,
  COMMAND_OPEN_HYGIENE,
  PANEL_ID,
  type WorktreeItem
} from './protocol.ts'
import * as main from './worker.ts'

function createMemoryStore() {
  const map = new Map<string, unknown>()
  return {
    async get(key: string) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key: string, value: unknown) {
      map.set(key, value)
    },
    dump() {
      return Object.fromEntries(map.entries())
    }
  }
}

test('four-bucket classification, occupancy conflicts, and sorting', () => {
  assert.equal(
    classifyWorktreeBucket({ isWorking: false, dirtyCount: 0, aheadCount: 0, idleDays: 5 }),
    'reclaimable'
  )
  assert.equal(
    classifyWorktreeBucket({ isWorking: false, dirtyCount: 2, aheadCount: 0, idleDays: 3 }),
    'dirty_zombie'
  )
  assert.equal(
    classifyWorktreeBucket({ isWorking: false, dirtyCount: 0, aheadCount: 4, idleDays: 10 }),
    'ahead_branch'
  )
  assert.equal(
    classifyWorktreeBucket({ isWorking: true, dirtyCount: 0, aheadCount: 0, idleDays: 0 }),
    'active'
  )

  const multiActive = evaluateOccupancy(
    {
      status: 'working',
      liveTerminalCount: 1,
      agents: [
        { agentType: 'antigravity', state: 'working', conversationName: 'A' },
        { agentType: 'codex', state: 'permission', conversationName: 'B' }
      ]
    },
    0
  )
  assert.equal(multiActive.conflict, true)
  assert.equal(multiActive.activeSessionCount, 2)

  const dirtyCross = evaluateOccupancy(
    {
      status: 'working',
      liveTerminalCount: 1,
      agents: [{ agentType: 'codex', state: 'working', conversationName: 'C' }]
    },
    3
  )
  assert.equal(dirtyCross.conflict, true)

  const cleanSingle = evaluateOccupancy(
    {
      status: 'inactive',
      liveTerminalCount: 0,
      agents: [{ agentType: 'codex', state: 'done', conversationName: 'D' }]
    },
    0
  )
  assert.equal(cleanSingle.conflict, false)
  assert.equal(cleanSingle.isWorking, false)

  const sample = [
    { id: 'a', sizeBytes: 100, idleDays: 10 } as WorktreeItem,
    { id: 'b', sizeBytes: 500, idleDays: 2 } as WorktreeItem
  ]
  assert.deepEqual(
    sortWorktrees(sample, 'size').map((x) => x.id),
    ['b', 'a']
  )
  assert.deepEqual(
    sortWorktrees(sample, 'idleDays').map((x) => x.id),
    ['a', 'b']
  )
})

test('git porcelain parsing handles staged, unstaged, untracked, and --branch ahead header', () => {
  const parsed = parseGitPorcelain(
    '## feat/demo...origin/feat/demo [ahead 3]\nM  src/a.ts\n M src/b.ts\n?? notes.txt\n'
  )
  assert.equal(parsed.dirtyCount, 3)
  assert.equal(parsed.stagedCount, 1)
  assert.equal(parsed.unstagedCount, 1)
  assert.equal(parsed.untrackedCount, 1)
  assert.equal(parsed.aheadFromBranchHeader, 3)
  assert.equal(parsed.upstreamFromBranchHeader, 'origin/feat/demo')
  assert.deepEqual(
    parsed.files.map((f) => f.category),
    ['staged', 'unstaged', 'untracked']
  )
})

test('computeCounts excludes main root worktrees from reclaimable/dirtyZombie/aheadBranch/active counts', () => {
  const counts = computeCounts([
    {
      id: 'main-clean',
      isMainWorktree: true,
      bucket: 'reclaimable',
      occupancy: { conflict: false }
    } as WorktreeItem,
    {
      id: 'main-dirty',
      isMainWorktree: true,
      bucket: 'dirty_zombie',
      occupancy: { conflict: true }
    } as WorktreeItem,
    {
      id: 'main-ahead',
      isMainWorktree: true,
      bucket: 'ahead_branch',
      occupancy: { conflict: false }
    } as WorktreeItem,
    {
      id: 'child-reclaimable',
      isMainWorktree: false,
      bucket: 'reclaimable',
      occupancy: { conflict: false }
    } as WorktreeItem,
    {
      id: 'child-zombie',
      isMainWorktree: false,
      bucket: 'dirty_zombie',
      occupancy: { conflict: false }
    } as WorktreeItem,
    {
      id: 'child-ahead',
      isMainWorktree: false,
      bucket: 'ahead_branch',
      occupancy: { conflict: false }
    } as WorktreeItem,
    {
      id: 'child-active',
      isMainWorktree: false,
      bucket: 'active',
      occupancy: { conflict: false }
    } as WorktreeItem
  ])
  assert.equal(counts.total, 4)
  assert.equal(counts.mainRoots, 3)
  assert.equal(counts.reclaimable, 1)
  assert.equal(counts.dirtyZombie, 1)
  assert.equal(counts.aheadBranch, 1)
  assert.equal(counts.active, 1)
  assert.equal(counts.conflicts, 1)
})

test('formatBytes distinguishes normal zero, loading, and unknown em-dash', () => {
  assert.equal(formatBytes(0, { scanning: false }), '0 B')
  assert.equal(formatBytes(null, { scanning: true }), '计算中…')
  assert.equal(formatBytes(null, { scanning: false }), '—')
  assert.equal(formatBytes(undefined, { scanning: false }), '—')
  assert.equal(formatBytes(1536), '1.5 KB')
})

test('parseHostListEnvironments and buildEnvironmentArgs parse paired remote Orca servers', () => {
  const envs = parseHostListEnvironments(
    [
      { kind: 'local', name: 'this machine', id: 'local', platform: 'win32' },
      { kind: 'ssh', name: 'raw-ssh-host', id: 'ssh-1', selector: '--host ssh:ssh-1' },
      {
        kind: 'environment',
        name: 'remote-linux',
        id: 'env-1',
        platform: 'linux',
        selector: '--environment remote-linux'
      },
      {
        kind: 'environment',
        name: 'remote-mac',
        id: 'env-2',
        platform: 'darwin',
        selector: '--environment remote-mac'
      }
    ],
    'win32'
  )
  assert.deepEqual(
    envs.map((e) => ({ id: e.id, isRemote: e.isRemote })),
    [
      { id: 'local', isRemote: false },
      { id: 'remote-linux', isRemote: true },
      { id: 'remote-mac', isRemote: true }
    ]
  )
  assert.deepEqual(buildEnvironmentArgs('local'), [])
  assert.deepEqual(buildEnvironmentArgs(''), [])
  assert.deepEqual(buildEnvironmentArgs('remote-linux'), ['--environment', 'remote-linux'])
})

test('safety guardrails block main root, working worktree, and protected AppData dirs', () => {
  assert.throws(
    () => assertWorktreeDeleteAllowed({ isMainWorktree: true, isWorking: false }),
    /主仓 Root/
  )
  assert.throws(
    () => assertWorktreeDeleteAllowed({ isMainWorktree: false, isWorking: true }),
    /活跃占用/
  )
  assert.doesNotThrow(() =>
    assertWorktreeDeleteAllowed({ isMainWorktree: false, isWorking: false })
  )

  for (const protectedDir of [
    'agy-sessions',
    'ai-vault',
    'bot-memory-history',
    'antigravity-accounts',
    'codex-accounts',
    '../logs',
    'logs/sub'
  ]) {
    assert.throws(() => assertAppDataCleanAllowed(protectedDir))
  }

  for (const allowed of ['logs', 'acp-temp', 'Cache', 'Code Cache', 'GPUCache']) {
    assert.doesNotThrow(() => assertAppDataCleanAllowed(allowed))
  }
})

test('async disk size cache hits on unchanged mtime and invalidates on change', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-cache-'))
  try {
    const fileA = path.join(tmpDir, 'a.txt')
    await fsp.writeFile(fileA, '1234567890', 'utf8')

    const cache: DiskSizeCacheMap = {}
    const first = await getOrComputeDirSize(tmpDir, cache, { nowMs: 1_000 })
    assert.ok(first !== null)
    assert.equal(first.cached, false)
    assert.equal(first.sizeBytes, 10)

    const second = await getOrComputeDirSize(tmpDir, cache, { nowMs: 2_000 })
    assert.ok(second !== null)
    assert.equal(second.cached, true)
    assert.equal(second.sizeBytes, 10)

    // Simulate directory mtime change by creating a new file and advancing stored mtime signature
    const fileB = path.join(tmpDir, 'b.txt')
    await fsp.writeFile(fileB, 'abcdefghij', 'utf8')
    const key = normalizeCacheKey(tmpDir)
    cache[key] = { ...cache[key], mtimeMs: cache[key].mtimeMs - 5_000 }

    const third = await getOrComputeDirSize(tmpDir, cache, { nowMs: 3_000 })
    assert.ok(third !== null)
    assert.equal(third.cached, false)
    assert.equal(third.sizeBytes, 20)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('HygieneService: dirty detail, patch backup + delete, guardrails, and AppData cache clean in temp dirs', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-svc-'))
  const wtDirty = path.join(tmpRoot, 'workspaces', 'demo', 'zombie-wt')
  const wtMain = path.join(tmpRoot, 'main-repo')
  const wtWorking = path.join(tmpRoot, 'workspaces', 'demo', 'active-wt')
  const appDataDir = path.join(tmpRoot, 'appdata-orca')
  const backupDir = path.join(tmpRoot, 'backups')

  try {
    await fsp.mkdir(wtDirty, { recursive: true })
    await fsp.mkdir(wtMain, { recursive: true })
    await fsp.mkdir(wtWorking, { recursive: true })
    await fsp.mkdir(path.join(appDataDir, 'logs'), { recursive: true })
    await fsp.mkdir(path.join(appDataDir, 'agy-sessions'), { recursive: true })
    await fsp.writeFile(path.join(wtDirty, 'untracked.txt'), 'hello untracked', 'utf8')
    await fsp.writeFile(path.join(appDataDir, 'logs', 'app.log'), 'x'.repeat(256), 'utf8')
    await fsp.writeFile(path.join(appDataDir, 'agy-sessions', 'secret.json'), '{}', 'utf8')

    const orcaCalls: string[][] = []
    const nowMs = Date.UTC(2026, 11, 30)
    const fiveDaysAgo = nowMs - 5 * 86_400_000

    const mockRunner: CommandRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        orcaCalls.push([...args])
        if (args[0] === 'host' && args[1] === 'list') {
          return {
            hosts: [{ kind: 'local', name: 'this machine', id: 'local', platform: 'win32' }]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [
              {
                id: 'repo::main',
                projectId: 'git:demo',
                path: wtMain,
                branch: 'refs/heads/main',
                isMainWorktree: true,
                displayName: 'main',
                lastActivityAt: fiveDaysAgo
              },
              {
                id: 'repo::zombie',
                projectId: 'git:demo',
                path: wtDirty,
                branch: 'refs/heads/feat/zombie',
                isMainWorktree: false,
                displayName: 'zombie-wt',
                lastActivityAt: fiveDaysAgo
              },
              {
                id: 'repo::working',
                projectId: 'git:demo',
                path: wtWorking,
                branch: 'refs/heads/feat/active',
                isMainWorktree: false,
                displayName: 'active-wt',
                lastActivityAt: nowMs
              }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            worktrees: [
              {
                worktreeId: 'repo::working',
                path: wtWorking,
                status: 'working',
                liveTerminalCount: 1,
                agents: [{ agentType: 'antigravity', state: 'working', conversationName: 'Worker' }]
              }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'rm') {
          return { branchDeleted: true } as T
        }
        throw new Error(`Unexpected orca args: ${args.join(' ')}`)
      },
      async runGit(cwd: string, args: readonly string[]): Promise<CommandResult> {
        if (cwd === wtDirty && args[0] === 'status') {
          return { stdout: ' M index.ts\n?? untracked.txt\n', stderr: '', exitCode: 0 }
        }
        if (cwd === wtDirty && args[0] === 'diff' && args[1] === '--stat') {
          return { stdout: ' index.ts | 2 +-\n 1 file changed', stderr: '', exitCode: 0 }
        }
        if (cwd === wtDirty && args[0] === 'diff') {
          return { stdout: 'diff --git a/index.ts b/index.ts\n+const ok = true', stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-list') {
          return { stdout: '0\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
      async openFolder(targetPath: string) {
        return { ok: true, detail: `opened ${targetPath}` }
      }
    }

    const store = createMemoryStore()
    const svc = new HygieneService({
      runner: mockRunner,
      storage: store,
      appDataRoot: appDataDir,
      workspacesRoot: path.join(tmpRoot, 'workspaces'),
      backupRoot: backupDir,
      now: () => nowMs
    })

    const snap = await svc.scanFast({ skipBackgroundScan: true })
    assert.equal(snap.worktrees.length, 3)
    assert.equal(snap.counts.total, 2)
    assert.equal(snap.counts.mainRoots, 1)
    assert.equal(snap.counts.dirtyZombie, 1)
    assert.equal(snap.counts.active, 1)
    assert.equal(snap.counts.reclaimable, 0)

    const detail = await svc.getDirtyDetail('repo::zombie', wtDirty)
    assert.equal(detail.files.length, 2)
    assert.ok(detail.diffPreview.includes('+const ok = true'))
    assert.deepEqual(detail.untrackedFiles, ['untracked.txt'])

    // Guardrail: main root and working worktree cannot be deleted
    await assert.rejects(
      () => svc.deleteWorktree({ worktreeId: 'repo::main', path: wtMain }),
      /主仓 Root/
    )
    await assert.rejects(
      () => svc.deleteWorktree({ worktreeId: 'repo::working', path: wtWorking }),
      /活跃占用/
    )

    // Backup .patch then delete dirty zombie worktree
    const delRes = await svc.deleteWorktree({
      worktreeId: 'repo::zombie',
      path: wtDirty,
      backupPatchFirst: true,
      deleteBranch: true
    })
    assert.equal(delRes.ok, true)
    assert.equal(delRes.branchDeleted, true)
    assert.ok(delRes.patchPath && delRes.patchPath.endsWith('.patch'))
    const patchContent = await fsp.readFile(delRes.patchPath!, 'utf8')
    assert.ok(patchContent.includes('+const ok = true'))
    assert.ok(patchContent.includes('hello untracked'))
    assert.ok(
      orcaCalls.some(
        (c) =>
          c[0] === 'worktree' &&
          c[1] === 'rm' &&
          c.includes('--force') &&
          c.includes('--delete-branch')
      )
    )

    // Guardrail: protected AppData dir rejected
    await assert.rejects(() => svc.cleanAppDataCache('agy-sessions'), /白名单/)
    const stillThere = await fsp.readFile(path.join(appDataDir, 'agy-sessions', 'secret.json'), 'utf8')
    assert.equal(stillThere, '{}')

    // Allowed cache dir cleaned safely
    const cleanRes = await svc.cleanAppDataCache('logs')
    assert.equal(cleanRes.ok, true)
    assert.equal(cleanRes.removedEntries, 1)
    assert.equal(cleanRes.freedBytes, 256)

    const logs = (await store.get(STORAGE_KEY_OP_LOGS)) as Array<{ action: string }>
    assert.ok(logs.length >= 2)
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('HygieneService remote environment skips local git/fs, avoids false Clean/0, and passes --environment on rm', async () => {
  const orcaCalls: string[][] = []
  let gitCalls = 0
  const nowMs = Date.UTC(2026, 11, 30)

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      orcaCalls.push([...args])
      if (args[0] === 'host' && args[1] === 'list') {
        return {
          hosts: [
            { kind: 'local', name: 'this machine', id: 'local', platform: 'win32' },
            {
              kind: 'environment',
              name: 'remote-dev',
              id: 'env-1',
              platform: 'linux',
              selector: '--environment remote-dev'
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            {
              id: 'r::feat',
              projectId: 'git:sample-app',
              path: '/home/dev/orca/workspaces/sample-app/feat-a',
              branch: 'refs/heads/feat/a',
              isMainWorktree: false,
              displayName: 'feat-a',
              lastActivityAt: nowMs - 4 * 86_400_000
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { worktrees: [] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        return { branchDeleted: false } as T
      }
      throw new Error(`Unexpected orca args: ${args.join(' ')}`)
    },
    async runGit() {
      gitCalls += 1
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  const svc = new HygieneService({
    runner: mockRunner,
    storage: createMemoryStore(),
    now: () => nowMs
  })

  const snap = await svc.scanFast({ environment: 'remote-dev' })
  assert.equal(snap.isRemote, true)
  assert.equal(snap.environment, 'remote-dev')
  assert.equal(gitCalls, 0)
  assert.equal(snap.counts.reclaimable, 0)
  assert.equal(snap.counts.dirtyZombie, 0)
  assert.equal(snap.counts.remote, 1)
  assert.equal(snap.worktrees[0].bucket, 'remote')
  assert.equal(snap.worktrees[0].dirtyCount, null)
  assert.equal(snap.worktrees[0].aheadCount, null)
  assert.equal(snap.worktrees[0].sizeBytes, null)
  assert.equal(snap.storage.workspacesTotalBytes, null)
  assert.ok(
    orcaCalls.some(
      (c) => c[0] === 'worktree' && c[1] === 'list' && c.includes('--environment') && c.includes('remote-dev')
    )
  )

  await assert.rejects(
    () =>
      svc.deleteWorktree({
        worktreeId: 'r::feat',
        path: '/home/dev/orca/workspaces/sample-app/feat-a',
        environment: 'remote-dev',
        backupPatchFirst: true
      }),
    /远端环境不支持导出本地/
  )

  const rmRes = await svc.deleteWorktree({
    worktreeId: 'r::feat',
    path: '/home/dev/orca/workspaces/sample-app/feat-a',
    environment: 'remote-dev',
    deleteBranch: true
  })
  assert.equal(rmRes.ok, true)
  assert.ok(
    orcaCalls.some(
      (c) =>
        c[0] === 'worktree' &&
        c[1] === 'rm' &&
        c.includes('--environment') &&
        c.includes('remote-dev') &&
        c.includes('--delete-branch')
    )
  )
})

test('worker entrypoint mounts and serves hygiene.logs with zero refusals', async () => {
  const host = mockHost({
    storage: {
      [STORAGE_KEY_OP_LOGS]: [
        { id: 'op_1', at: 1000, action: 'open_folder', target: 'C:/tmp', ok: true, detail: 'ok' }
      ]
    }
  })
  const worker = await mountWorker(main, { host })
  const res = await worker.request('hygiene.logs')
  assert.equal(res.logs.length, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('workspaceHygiene.open resolves pluginKey, opens panel, caches key, and handles no_workspace gracefully', async () => {
  const calls: string[][] = []
  let failOpenWithNoWorkspace = false

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      calls.push([...args])
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          plugins: [
            { pluginKey: 'local.other', panels: [{ id: 'other-panel' }] },
            { pluginKey: 'local.workspace-hygiene', panels: [{ id: PANEL_ID }] }
          ]
        } as T
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        if (failOpenWithNoWorkspace) {
          const err = new Error('No active workspace') as Error & { code?: string }
          err.code = 'no_workspace'
          throw err
        }
        return { opened: true } as T
      }
      throw new Error(`Unexpected orca args: ${args.join(' ')}`)
    },
    async runGit() {
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  main.setWorkerTestDeps({ runner: mockRunner, isCheckMode: false })
  try {
    const worker = await mountWorker(main, { host: mockHost() })
    try {
      const first = await worker.command(COMMAND_OPEN_HYGIENE)
      assert.deepEqual(first, {
        ok: true,
        opened: true,
        pluginKey: 'local.workspace-hygiene'
      })
      assert.deepEqual(calls, [
        ['plugin', 'list', '--json'],
        ['plugin', 'open', 'local.workspace-hygiene', '--panel', PANEL_ID, '--json']
      ])

      // Second invocation reuses cached pluginKey without calling plugin list again
      const second = await worker.command(COMMAND_OPEN_HYGIENE)
      assert.deepEqual(second, {
        ok: true,
        opened: true,
        pluginKey: 'local.workspace-hygiene'
      })
      assert.equal(calls.length, 3)
      assert.deepEqual(calls[2], [
        'plugin',
        'open',
        'local.workspace-hygiene',
        '--panel',
        PANEL_ID,
        '--json'
      ])

      // Handles no_workspace (e.g. Bot full-page view) without crashing or noisy error logs
      failOpenWithNoWorkspace = true
      const noWs = await worker.command(COMMAND_OPEN_HYGIENE)
      assert.deepEqual(noWs, {
        ok: false,
        opened: false,
        code: 'no_workspace'
      })
      assert.deepEqual(worker.logs, [])
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
  }
})

test('workspaceHygiene.open reports not_found when plugin key is missing from plugin list', async () => {
  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'plugin' && args[1] === 'list') {
        return { plugins: [] } as T
      }
      throw new Error(`Unexpected orca args: ${args.join(' ')}`)
    },
    async runGit() {
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  main.setWorkerTestDeps({ runner: mockRunner, isCheckMode: false })
  try {
    const worker = await mountWorker(main, { host: mockHost() })
    try {
      const res = await worker.command(COMMAND_OPEN_HYGIENE)
      assert.deepEqual(res, {
        ok: false,
        opened: false,
        code: 'not_found'
      })
      assert.equal(worker.logs.length, 1)
      assert.match(worker.logs[0], /plugin key not found/)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
  }
})

test('smart batch preselection skips fresh (0-day) items and honest size summary reports unknown entries', () => {
  const mkReclaimable = (
    id: string,
    idleDays: number,
    sizeBytes: number | null,
    extra?: Partial<WorktreeItem>
  ): WorktreeItem => ({
    id,
    environment: 'local',
    isRemote: false,
    repoName: 'demo',
    displayName: id,
    path: `C:/ws/demo/${id}`,
    branch: `feat/${id}`,
    isMainWorktree: false,
    isArchived: false,
    bucket: 'reclaimable',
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
    deleteBlockedReason: null,
    ...extra
  })

  const items: WorktreeItem[] = [
    mkReclaimable('old-1', 5, 2 * 1024 * 1024 * 1024),
    mkReclaimable('old-2', 1, 512 * 1024 * 1024),
    mkReclaimable('old-unknown', 3, null),
    mkReclaimable('fresh-today', 0, 1024 * 1024 * 1024),
    mkReclaimable('main-root', 10, 900 * 1024 * 1024, { isMainWorktree: true, canDelete: false }),
    mkReclaimable('remote-1', 10, null, { isRemote: true, environment: 'dev-1', bucket: 'remote' })
  ]

  const pre = computeSmartBatchPreselection(items)
  assert.deepEqual(pre.selectedIds, ['old-1', 'old-2', 'old-unknown'])
  assert.deepEqual(pre.freshIds, ['fresh-today'])
  assert.equal(pre.skippedFreshCount, 1)
  assert.deepEqual(pre.eligibleIds, ['old-1', 'old-2', 'old-unknown', 'fresh-today'])

  const mixedSummary = summarizeBatchSelection(items, new Set(pre.selectedIds))
  assert.equal(mixedSummary.selectedCount, 3)
  assert.equal(mixedSummary.unknownCount, 1)
  assert.match(mixedSummary.formattedTotal, /2\.5 GB（另有 1 项未知）/)

  const unknownOnly = summarizeBatchSelection(items, new Set(['old-unknown']))
  assert.equal(unknownOnly.formattedTotal, '含 1 项未知体积')

  const knownOnly = summarizeBatchSelection(items, new Set(['old-1', 'fresh-today']))
  assert.equal(knownOnly.unknownCount, 0)
  assert.equal(knownOnly.formattedTotal, '3.0 GB')

  const empty = summarizeBatchSelection(items, new Set())
  assert.equal(empty.selectedCount, 0)
  assert.equal(empty.formattedTotal, '0 B')
})

test('HygieneService.batchDeleteWorktrees streams per-item progress, enforces worker guardrails, and preserves failed items', async () => {
  const store = createMemoryStore()
  const rmCalls: string[][] = []
  const events: BatchDeleteProgressEvent[] = []

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            {
              id: 'wt-safe-1',
              projectId: 'p1',
              displayName: 'alpha',
              path: 'C:/ws/repo/alpha',
              branch: 'refs/heads/feat/alpha',
              isMainWorktree: false
            },
            {
              id: 'wt-main',
              projectId: 'p1',
              displayName: 'main',
              path: 'E:/repo',
              branch: 'refs/heads/main',
              isMainWorktree: true
            },
            {
              id: 'wt-working',
              projectId: 'p1',
              displayName: 'busy-agent',
              path: 'C:/ws/repo/busy-agent',
              branch: 'refs/heads/feat/busy',
              isMainWorktree: false
            },
            {
              id: 'wt-now-dirty',
              projectId: 'p1',
              displayName: 'turned-dirty',
              path: 'C:/ws/repo/turned-dirty',
              branch: 'refs/heads/feat/dirty',
              isMainWorktree: false
            },
            {
              id: 'wt-safe-2',
              projectId: 'p1',
              displayName: 'beta',
              path: 'C:/ws/repo/beta',
              branch: 'refs/heads/feat/beta',
              isMainWorktree: false
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          worktrees: [
            {
              worktreeId: 'wt-working',
              path: 'C:/ws/repo/busy-agent',
              status: 'working',
              agents: [{ name: 'Codex', state: 'running' }]
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        rmCalls.push([...args])
        return { branchDeleted: true } as T
      }
      throw new Error(`Unexpected orca args: ${args.join(' ')}`)
    },
    async runGit(cwd: string, args: readonly string[]): Promise<CommandResult> {
      if (args[0] === 'status') {
        if (cwd.includes('turned-dirty')) {
          return { stdout: '## feat/dirty...origin/main\n M src/app.ts\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '## feat/clean...origin/main\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '0\n', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  const service = new HygieneService({
    runner: mockRunner,
    storage: store,
    now: () => 1_798_600_000_000
  })

  await assert.rejects(
    () =>
      service.batchDeleteWorktrees({
        environment: 'remote-dev',
        targets: [{ worktreeId: 'wt-safe-1', path: '/remote/alpha' }]
      }),
    /远端环境不支持批量一键回收/
  )

  const res = await service.batchDeleteWorktrees(
    {
      batchId: 'batch-test-1',
      environment: 'local',
      deleteBranch: true,
      targets: [
        { worktreeId: 'wt-safe-1', path: 'C:/ws/repo/alpha', displayName: 'alpha', sizeBytes: 1024 * 1024 * 500 },
        { worktreeId: 'wt-main', path: 'E:/repo', displayName: 'main', sizeBytes: 1024 * 1024 * 200 },
        { worktreeId: 'wt-working', path: 'C:/ws/repo/busy-agent', displayName: 'busy-agent', sizeBytes: 1024 * 1024 * 100 },
        { worktreeId: 'wt-now-dirty', path: 'C:/ws/repo/turned-dirty', displayName: 'turned-dirty', sizeBytes: 1024 * 1024 * 100 },
        { worktreeId: 'wt-safe-2', path: 'C:/ws/repo/beta', displayName: 'beta', sizeBytes: null }
      ]
    },
    (ev) => events.push(ev)
  )

  assert.equal(res.ok, false)
  assert.equal(res.total, 5)
  assert.equal(res.succeeded, 2)
  assert.equal(res.failed, 3)
  assert.equal(res.freedBytes, 1024 * 1024 * 500)
  assert.equal(res.freedHasUnknown, true)

  assert.equal(rmCalls.length, 2)
  assert.ok(rmCalls[0].includes('id:wt-safe-1'))
  assert.ok(rmCalls[0].includes('--delete-branch'))
  assert.ok(rmCalls[1].includes('id:wt-safe-2'))

  assert.deepEqual(
    events.map((e) => `${e.phase}:${e.currentWorktreeId ?? 'none'}`),
    [
      'started:none',
      'item_deleting:wt-safe-1',
      'item_deleted:wt-safe-1',
      'item_deleting:wt-main',
      'item_failed:wt-main',
      'item_deleting:wt-working',
      'item_failed:wt-working',
      'item_deleting:wt-now-dirty',
      'item_failed:wt-now-dirty',
      'item_deleting:wt-safe-2',
      'item_deleted:wt-safe-2',
      'completed:none'
    ]
  )

  const byId = new Map(res.results.map((r) => [r.worktreeId, r]))
  assert.match(byId.get('wt-main')?.error ?? '', /主仓 Root 受保护/)
  assert.match(byId.get('wt-working')?.error ?? '', /活跃占用状态/)
  assert.match(byId.get('wt-now-dirty')?.error ?? '', /未提交改动/)
})

test('worker entrypoint streams hygiene.batchDeleteProgress and pushes hygiene.snapshotUpdated', async () => {
  let remaining = [
    {
      id: 'wt-1',
      projectId: 'p1',
      displayName: 'clean-1',
      path: 'C:/ws/repo/clean-1',
      branch: 'refs/heads/feat/clean-1',
      isMainWorktree: false,
      lastActivityAt: 1_798_000_000_000
    }
  ]

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') {
        return { hosts: [] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { worktrees: remaining } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { worktrees: [] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        remaining = []
        return { branchDeleted: true } as T
      }
      throw new Error(`Unexpected orca args: ${args.join(' ')}`)
    },
    async runGit(): Promise<CommandResult> {
      return { stdout: '## feat/clean-1...origin/main\n', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  main.setWorkerTestDeps({ runner: mockRunner, isCheckMode: true })
  try {
    const worker = await mountWorker(main, { host: mockHost() })
    try {
      const res = await worker.request('hygiene.batchDeleteWorktrees', {
        environment: 'local',
        deleteBranch: true,
        targets: [{ worktreeId: 'wt-1', path: 'C:/ws/repo/clean-1', displayName: 'clean-1', sizeBytes: 1024 }]
      })
      assert.equal(res.ok, true)
      assert.equal(res.succeeded, 1)

      const progressEvents = worker.posts.filter((m) => m.event === 'hygiene.batchDeleteProgress')
      assert.ok(progressEvents.length >= 4)
      const snapEvents = worker.posts.filter((m) => m.event === 'hygiene.snapshotUpdated')
      assert.equal(snapEvents.length, 1)
    } finally {
      await worker.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
  }
})
