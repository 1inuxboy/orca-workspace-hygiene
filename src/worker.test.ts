import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { type CommandResult, type CommandRunner, NodeCommandRunner } from './cli.ts'
import {
  type DiskFsAdapter,
  type DiskSizeCacheMap,
  getOrComputeDirSize,
  normalizeCacheKey
} from './disk-cache.ts'
import {
  assertAppDataCleanAllowed,
  assertLocalWorktreeHost,
  assertWorktreeDeleteAllowed,
  buildEnvironmentArgs,
  classifyOrcaDatabase,
  classifyWorktreeBucket,
  computeCounts,
  computeSmartBatchPreselection,
  evaluateOccupancy,
  formatBytes,
  isLowFreeDisk,
  isOrcaDatabaseFileName,
  isTransientFileLockError,
  parseGitPorcelain,
  parseGitWorktreeListPorcelain,
  parseHostListEnvironments,
  sanitizeLocalOrcaEnv,
  sortWorktrees,
  summarizeBatchSelection
} from './domain.ts'
import { explainWorktree } from './explain.ts'
import { HygieneService, STORAGE_KEY_OP_LOGS } from './hygiene-service.ts'
import { getMessages, STORAGE_KEY_HOST_LOCALE } from './i18n.ts'
import { STORAGE_KEY_TAGS_PINS } from './tags-store.ts'
import {
  type BatchDeleteProgressEvent,
  COMMAND_OPEN_HYGIENE,
  PANEL_ID,
  STATUS_BAR_ITEM_ID,
  type HygieneSnapshot,
  type WorktreeItem
} from './protocol.ts'
import {
  computeStatusBarUpdate,
  createEmptyPersistedReminderState,
  DEFAULT_DAILY_REMINDER_SETTINGS,
  evaluateDailyReminder,
  getLocalDateKey,
  getLocalHour,
  parsePersistedReminderState,
  parseReminderSettings,
  shouldRunDailyAutoCheck,
  STORAGE_KEY_DAILY_REMINDER
} from './reminder.ts'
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
  assert.equal(formatBytes(null, { scanning: true }), 'Calculating...')
  assert.equal(formatBytes(null, { scanning: true, locale: 'zh-CN' }), '计算中…')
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
  assert.deepEqual(buildEnvironmentArgs('local'), ['--environment', 'local'])
  assert.deepEqual(buildEnvironmentArgs(''), ['--environment', 'local'])
  assert.deepEqual(buildEnvironmentArgs('remote-linux'), ['--environment', 'remote-linux'])
  const sanitizedEnv = sanitizeLocalOrcaEnv({
    PATH: '/usr/bin',
    ORCA_ENVIRONMENT: 'remote-prod',
    orca_pairing_code: 'orca://pair?secret'
  })
  assert.equal(sanitizedEnv.PATH, '/usr/bin')
  assert.equal('ORCA_ENVIRONMENT' in sanitizedEnv, false)
  assert.equal('orca_pairing_code' in sanitizedEnv, false)
  assert.throws(
    () => assertLocalWorktreeHost({ id: 'x', hostId: 'remote-box' }),
    /Host identity mismatch/i
  )
})

test('safety guardrails block main root, working worktree, and protected AppData dirs', () => {
  assert.throws(
    () => assertWorktreeDeleteAllowed({ isMainWorktree: true, isWorking: false }, 'zh-CN'),
    /主仓 Root/
  )
  assert.throws(
    () => assertWorktreeDeleteAllowed({ isMainWorktree: false, isWorking: true }, 'zh-CN'),
    /活跃占用/
  )
  assert.throws(
    () => assertWorktreeDeleteAllowed({ isMainWorktree: true, isWorking: false }, 'en'),
    /Main repository root/
  )
  assertWorktreeDeleteAllowed({ isMainWorktree: false, isWorking: false })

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
    assertAppDataCleanAllowed(allowed)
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
    await fsp.writeFile(path.join(wtDirty, 'index.ts'), 'const ok = true\n', 'utf8')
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
                worktreeId: 'repo::main',
                path: wtMain,
                status: 'inactive',
                liveTerminalCount: 0,
                agents: []
              },
              {
                worktreeId: 'repo::zombie',
                path: wtDirty,
                status: 'inactive',
                liveTerminalCount: 0,
                agents: []
              },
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
        if (cwd === wtDirty && args.includes('status')) {
          return { stdout: ' M index.ts\n?? untracked.txt\n', stderr: '', exitCode: 0 }
        }
        if (cwd === wtDirty && args[0] === 'cat-file' && args[2] === 'HEAD:index.ts') {
          return {
            stdout: 'const ok = false\n',
            stdoutBuffer: Buffer.from('const ok = false\n', 'utf8'),
            stderr: '',
            exitCode: 0
          }
        }
        if (cwd === wtDirty && args[0] === 'diff' && args[1] === '--stat') {
          return { stdout: ' index.ts | 2 +-\n 1 file changed', stderr: '', exitCode: 0 }
        }
        if (cwd === wtDirty && args[0] === 'diff') {
          const patch =
            'diff --git a/index.ts b/index.ts\n--- a/index.ts\n+++ b/index.ts\n@@ -1 +1 @@\n-const ok = false\n+const ok = true\n'
          return {
            stdout: patch,
            stdoutBuffer: Buffer.from(patch, 'utf8'),
            stderr: '',
            exitCode: 0
          }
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
      now: () => nowMs,
      getLocale: () => 'zh-CN'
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
        return {
          worktrees: [
            {
              worktreeId: 'r::feat',
              path: '/home/dev/orca/workspaces/sample-app/feat-a',
              status: 'inactive',
              agents: []
            }
          ]
        } as T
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
    now: () => nowMs,
    getLocale: () => 'zh-CN'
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

function buildReminderSnapshot(overrides?: Partial<HygieneSnapshot>): HygieneSnapshot {
  return {
    scanId: 1,
    environment: 'local',
    isRemote: false,
    environments: [
      { id: 'local', label: '本机', isRemote: false, platform: 'win32' },
      { id: 'remote-dev', label: 'remote-dev (linux)', isRemote: true, platform: 'linux' }
    ],
    scannedAt: 1_798_600_000_000,
    scanDurationMs: 12,
    counts: {
      total: 0,
      mainRoots: 0,
      reclaimable: 0,
      dirtyZombie: 0,
      aheadBranch: 0,
      active: 0,
      remote: 0,
      conflicts: 0
    },
    worktrees: [],
    storage: {
      workspacesRoot: 'C:/workspaces',
      workspacesTotalBytes: 0,
      workspacesByRepo: [],
      appDataRoot: 'C:/AppData/orca',
      appDataTotalBytes: 0,
      appDataTopDirs: [],
      scanning: false,
      scannedAt: 1_798_600_000_000,
      cacheHits: 0,
      cacheMisses: 0
    },
    logs: [],
    warnings: [],
    ...overrides
  }
}

function buildWorktreeItem(overrides: Partial<WorktreeItem>): WorktreeItem {
  return {
    id: 'repo::wt-1',
    environment: 'local',
    isRemote: false,
    repoName: 'demo-repo',
    displayName: 'wt-1',
    path: 'C:/workspaces/demo-repo/wt-1',
    branch: 'feat/wt-1',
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
    lastActivityAt: 1_798_100_000_000,
    sizeBytes: 50 * 1024 * 1024,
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
    deleteBlockedReason: null,
    ...overrides
  }
}

test('daily reminder: zero reclaimable, zero dirty zombie, and low cache do not trigger reminder', () => {
  const now = new Date(2026, 11, 30, 10, 0, 0)
  const snap = buildReminderSnapshot({
    counts: {
      total: 1,
      mainRoots: 0,
      reclaimable: 0,
      dirtyZombie: 0,
      aheadBranch: 0,
      active: 1,
      remote: 0,
      conflicts: 0
    },
    worktrees: [buildWorktreeItem({ bucket: 'active', canDelete: false })],
    storage: {
      workspacesRoot: 'C:/workspaces',
      workspacesTotalBytes: 10 * 1024 * 1024,
      workspacesByRepo: [],
      appDataRoot: 'C:/AppData/orca',
      appDataTotalBytes: 50 * 1024 * 1024,
      appDataTopDirs: [
        {
          name: 'logs',
          path: 'C:/AppData/orca/logs',
          sizeBytes: 50 * 1024 * 1024,
          cached: true,
          cleanable: true,
          protected: false,
          note: '日志'
        }
      ],
      scanning: false,
      scannedAt: now.getTime(),
      cacheHits: 1,
      cacheMisses: 0
    }
  })

  const reminder = evaluateDailyReminder({
    snapshot: snap,
    settings: DEFAULT_DAILY_REMINDER_SETTINGS,
    persisted: createEmptyPersistedReminderState(),
    now
  })
  assert.equal(reminder.visible, false)
  assert.equal(reminder.summary, '')

  const statusBar = computeStatusBarUpdate(snap, reminder)
  assert.deepEqual(statusBar, {
    id: STATUS_BAR_ITEM_ID,
    text: 'Hygiene',
    tone: 'neutral',
    tooltip: 'Open Workspace Hygiene'
  })
})

test('daily reminder: local timezone midnight rollover (including 00:30 local) resets dismissal', () => {
  // Construct local 00:30 on 2026-12-31 (in UTC+8, toISOString() is still 2026-12-30T16:30:00Z).
  const earlyMorning = new Date(2026, 11, 31, 0, 30, 0)
  assert.equal(getLocalDateKey(earlyMorning), '2026-12-31')
  assert.equal(getLocalHour(earlyMorning), 0)

  const snap = buildReminderSnapshot({
    counts: {
      total: 1,
      mainRoots: 0,
      reclaimable: 1,
      dirtyZombie: 0,
      aheadBranch: 0,
      active: 0,
      remote: 0,
      conflicts: 0
    },
    worktrees: [buildWorktreeItem({ bucket: 'reclaimable', sizeBytes: 150 * 1024 * 1024 })]
  })

  const yesterdayPersisted = parsePersistedReminderState({
    dismissedDate: '2026-12-30',
    dismissReason: 'user_dismissed',
    remindedDate: '2026-12-30',
    lastAutoCheckDate: '2026-12-30',
    updatedAt: 1
  })

  const settings = parseReminderSettings({ reminderHour: 0 })
  const reminder = evaluateDailyReminder({
    snapshot: snap,
    settings,
    persisted: yesterdayPersisted,
    now: earlyMorning,
    locale: 'zh-CN'
  })

  assert.equal(reminder.dateKey, '2026-12-31')
  assert.equal(reminder.dismissedToday, false)
  assert.equal(reminder.visible, true)
  assert.equal(reminder.actionKind, 'reclaimable')
  assert.equal(reminder.actionLabel, '去回收')
})

test('daily reminder: async sizing never fabricates 0 B from null and excludes dirty_zombie bytes', () => {
  const now = new Date(2026, 11, 30, 11, 0, 0)
  const snapWithNullSize = buildReminderSnapshot({
    counts: {
      total: 2,
      mainRoots: 0,
      reclaimable: 1,
      dirtyZombie: 1,
      aheadBranch: 0,
      active: 0,
      remote: 0,
      conflicts: 0
    },
    worktrees: [
      buildWorktreeItem({ id: 'repo::r1', bucket: 'reclaimable', sizeBytes: null, sizeCached: false }),
      buildWorktreeItem({
        id: 'repo::z1',
        bucket: 'dirty_zombie',
        sizeBytes: 900 * 1024 * 1024,
        dirtyCount: 3
      })
    ]
  })

  // With minReclaimableMB = 0: visible immediately, summary says 体积估算中…, never 0 B or 900 MB
  const r0 = evaluateDailyReminder({
    snapshot: snapWithNullSize,
    settings: DEFAULT_DAILY_REMINDER_SETTINGS,
    persisted: createEmptyPersistedReminderState(),
    now,
    locale: 'zh-CN'
  })
  assert.equal(r0.visible, true)
  assert.equal(r0.reclaimableBytes, null)
  assert.equal(r0.estimatingSizes, true)
  assert.match(r0.summary, /体积估算中/)
  assert.equal(r0.summary.includes('0 B'), false)
  assert.equal(r0.summary.includes('900'), false)

  // With minReclaimableMB = 100: stays hidden until reclaimable bytes are actually known & >= 100 MB
  const rWait = evaluateDailyReminder({
    snapshot: snapWithNullSize,
    settings: parseReminderSettings({ minReclaimableMB: 100 }),
    persisted: createEmptyPersistedReminderState(),
    now
  })
  assert.equal(rWait.visible, false)

  // Once async sizing resolves reclaimable worktree to 250 MB, it activates and status bar shows size
  const snapSized: HygieneSnapshot = {
    ...snapWithNullSize,
    worktrees: [
      { ...snapWithNullSize.worktrees[0], sizeBytes: 250 * 1024 * 1024, sizeCached: true },
      snapWithNullSize.worktrees[1]
    ]
  }
  const rSized = evaluateDailyReminder({
    snapshot: snapSized,
    settings: parseReminderSettings({ minReclaimableMB: 100 }),
    persisted: createEmptyPersistedReminderState(),
    now
  })
  assert.equal(rSized.visible, true)
  assert.equal(rSized.reclaimableBytes, 250 * 1024 * 1024)
  const sb = computeStatusBarUpdate(snapSized, rSized)
  assert.equal(sb.tone, 'accent')
  assert.match(sb.text, /^Hygiene · 250 MB$/)
})

test('daily reminder: conflicts > 0 takes priority over daily reminder in status bar', () => {
  const now = new Date(2026, 11, 30, 10, 0, 0)
  const snap = buildReminderSnapshot({
    counts: {
      total: 2,
      mainRoots: 0,
      reclaimable: 1,
      dirtyZombie: 0,
      aheadBranch: 0,
      active: 1,
      remote: 0,
      conflicts: 2
    },
    worktrees: [buildWorktreeItem({ bucket: 'reclaimable', sizeBytes: 300 * 1024 * 1024 })]
  })
  const reminder = evaluateDailyReminder({
    snapshot: snap,
    settings: DEFAULT_DAILY_REMINDER_SETTINGS,
    persisted: createEmptyPersistedReminderState(),
    now,
    locale: 'zh-CN'
  })
  assert.equal(reminder.visible, true)
  const statusBar = computeStatusBarUpdate(snap, reminder, 'zh-CN')
  assert.equal(statusBar.tone, 'danger')
  assert.equal(statusBar.text, 'Hygiene · 2 冲突')
})

test('daily reminder: reminderHour gate prevents early auto-check and does not consume lastAutoCheckDate', async () => {
  let currentNow = new Date(2026, 11, 30, 8, 30, 0).getTime()
  let scanCount = 0

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') {
        return { hosts: [] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        scanCount += 1
        return { worktrees: [] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { worktrees: [] } as T
      }
      return {} as T
    },
    async runGit() {
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  assert.equal(
    shouldRunDailyAutoCheck(
      parseReminderSettings({ reminderHour: 9 }),
      createEmptyPersistedReminderState(),
      currentNow
    ),
    false
  )

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-hour-'))
  main.setWorkerTestDeps({
    runner: mockRunner,
    isCheckMode: false,
    now: () => currentNow,
    autoCheckDelayMs: 15,
    watchIntervalMs: 30,
    serviceOverrides: {
      workspacesRoot: tmpRoot,
      appDataRoot: tmpRoot,
      now: () => currentNow
    }
  })

  try {
    const host = mockHost({ settings: { dailyReminderEnabled: true, reminderHour: 9 } })
    const worker = await mountWorker(main, { host })
    try {
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(scanCount, 0)
      assert.equal(host.data().storage[STORAGE_KEY_DAILY_REMINDER], undefined)

      // Advance clock past 09:00 -> watch triggers the single daily auto-check and records lastAutoCheckDate
      currentNow = new Date(2026, 11, 30, 9, 5, 0).getTime()
      await new Promise((r) => setTimeout(r, 90))
      assert.equal(scanCount, 1)
      const persisted = parsePersistedReminderState(host.data().storage[STORAGE_KEY_DAILY_REMINDER])
      assert.equal(persisted.lastAutoCheckDate, '2026-12-30')

      // Further ticks on the same day do not trigger another scan
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(scanCount, 1)
    } finally {
      await worker.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('worker daily reminder: dismiss persists, cleanup auto-silences, and remote scan does not overwrite local status bar', async () => {
  const nowMs = new Date(2026, 11, 30, 10, 30, 0).getTime()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-worker-rem-'))
  const wtDir = path.join(tmpRoot, 'demo-repo', 'feat-cleanable')
  await fsp.mkdir(wtDir, { recursive: true })
  await fsp.writeFile(path.join(wtDir, 'payload.bin'), 'hello')

  let worktreeExists = true
  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') {
        return {
          hosts: [{ name: 'remote-dev', platform: 'linux', status: 'connected' }]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        const envIdx = args.indexOf('--environment')
        const env = envIdx >= 0 ? args[envIdx + 1] : 'local'
        if (env === 'remote-dev') {
          return {
            worktrees: [
              {
                id: 'remote::wt',
                repo: 'demo-repo',
                displayName: 'remote-wt',
                path: '/srv/demo-repo/remote-wt',
                branch: 'feat/remote',
                isMainWorktree: false,
                status: 'inactive',
                liveTerminalCount: 0,
                agents: []
              }
            ]
          } as T
        }
        return {
          worktrees: worktreeExists
            ? [
                {
                  id: 'local::wt1',
                  repo: 'demo-repo',
                  displayName: 'feat-cleanable',
                  path: wtDir,
                  branch: 'feat/cleanable',
                  isMainWorktree: false,
                  status: 'inactive',
                  liveTerminalCount: 0,
                  agents: []
                }
              ]
            : []
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          worktrees: worktreeExists
            ? [{ worktreeId: 'local::wt1', path: wtDir, status: 'inactive', agents: [] }]
            : []
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        worktreeExists = false
        return { branchDeleted: false } as T
      }
      return {} as T
    },
    async runGit() {
      return { stdout: '## feat/cleanable...origin/feat/cleanable\n', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  main.setWorkerTestDeps({
    runner: mockRunner,
    isCheckMode: true,
    now: () => nowMs,
    serviceOverrides: {
      workspacesRoot: tmpRoot,
      appDataRoot: tmpRoot,
      now: () => nowMs
    }
  })

  try {
    const host = mockHost({
      settings: {
        dailyReminderEnabled: true,
        reminderHour: 9,
        minReclaimableCount: 1,
        minReclaimableMB: 0
      }
    })
    const worker = await mountWorker(main, { host })
    try {
      // 1. Local scan triggers reminder and updates status bar
      const localSnap = await worker.request('hygiene.scan', { environment: 'local' })
      assert.equal(localSnap.reminder?.visible, true)
      assert.equal(localSnap.reminder?.actionKind, 'reclaimable')

      const sbCallsBeforeRemote = host.callsOf('statusBar.update')
      assert.ok(sbCallsBeforeRemote.length >= 1)
      const lastLocalSb = sbCallsBeforeRemote[sbCallsBeforeRemote.length - 1] as {
        text: string
        tone: string
      }
      assert.equal(lastLocalSb.tone, 'accent')
      assert.match(lastLocalSb.text, /Hygiene · 1 待清/)

      // 2. Remote scan returns reminder.visible = false and NEVER overwrites local status bar
      const remoteSnap = await worker.request('hygiene.scan', { environment: 'remote-dev' })
      assert.equal(remoteSnap.isRemote, true)
      assert.equal(remoteSnap.reminder?.visible, false)
      assert.equal(host.callsOf('statusBar.update').length, sbCallsBeforeRemote.length)

      // 3. Dismiss daily reminder persists state, posts event, resets status bar, and stays hidden on rescan
      const dismissed = await worker.request('hygiene.dismissDailyReminder')
      assert.equal(dismissed.visible, false)
      assert.equal(dismissed.dismissedToday, true)
      assert.equal(dismissed.dismissReason, 'user_dismissed')

      const persistedAfterDismiss = parsePersistedReminderState(
        host.data().storage[STORAGE_KEY_DAILY_REMINDER]
      )
      assert.equal(persistedAfterDismiss.dismissedDate, '2026-12-30')
      assert.equal(persistedAfterDismiss.dismissReason, 'user_dismissed')
      assert.ok(worker.posts.some((p) => p.event === 'hygiene.reminderUpdated'))

      const sbAfterDismiss = host.callsOf('statusBar.update').at(-1) as {
        text: string
        tone: string
      }
      assert.equal(sbAfterDismiss.text, 'Hygiene')
      assert.equal(sbAfterDismiss.tone, 'neutral')

      const rescanSameDay = await worker.request('hygiene.scan', { environment: 'local' })
      assert.equal(rescanSameDay.reminder?.visible, false)
      assert.equal(rescanSameDay.reminder?.dismissedToday, true)
    } finally {
      await worker.deactivate()
    }

    // 4. Separate run: deleting the last reclaimable worktree auto-silences with dismissReason='cleared'
    worktreeExists = true
    const host2 = mockHost({
      settings: {
        dailyReminderEnabled: true,
        reminderHour: 9,
        minReclaimableCount: 1,
        minReclaimableMB: 0
      }
    })
    const worker2 = await mountWorker(main, { host: host2 })
    try {
      const snapBefore = await worker2.request('hygiene.scan', { environment: 'local' })
      assert.equal(snapBefore.reminder?.visible, true)

      const delRes = await worker2.request('hygiene.deleteWorktree', {
        worktreeId: 'local::wt1',
        path: wtDir,
        environment: 'local'
      })
      assert.equal(delRes.ok, true)

      const persistedCleared = parsePersistedReminderState(
        host2.data().storage[STORAGE_KEY_DAILY_REMINDER]
      )
      assert.equal(persistedCleared.dismissedDate, '2026-12-30')
      assert.equal(persistedCleared.dismissReason, 'cleared')

      const sbAfterClear = host2.callsOf('statusBar.update').at(-1) as {
        text: string
        tone: string
      }
      assert.equal(sbAfterClear.text, 'Hygiene')
      assert.equal(sbAfterClear.tone, 'neutral')
    } finally {
      await worker2.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('worker daily reminder: settings.onDidChange hot-updates reminder and status bar', async () => {
  const nowMs = new Date(2026, 11, 30, 11, 0, 0).getTime()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-settings-live-'))
  const wtDir = path.join(tmpRoot, 'demo-repo', 'feat-live')
  await fsp.mkdir(wtDir, { recursive: true })

  let settingsListener: ((change: { key: string }) => void) | null = null
  let currentSettings: Record<string, unknown> = {
    dailyReminderEnabled: true,
    reminderHour: 9,
    minReclaimableCount: 1,
    minReclaimableMB: 0
  }

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') {
        return { hosts: [] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            {
              id: 'local::live',
              repo: 'demo-repo',
              displayName: 'feat-live',
              path: wtDir,
              branch: 'feat/live',
              isMainWorktree: false,
              status: 'inactive',
              liveTerminalCount: 0,
              agents: []
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { worktrees: [] } as T
      }
      return {} as T
    },
    async runGit() {
      return { stdout: '## feat/live...origin/feat/live\n', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  const store = createMemoryStore()
  const panelHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const postedEvents: Array<{ event: string; payload: unknown }> = []
  const statusBarUpdates: Array<{ text: string; tone: string }> = []
  let settingsUnsubscribed = false

  const fakeOrca = {
    api: { major: 1, minor: 8 },
    commands: {
      register: () => ({ dispose: () => {} })
    },
    events: {
      on: () => ({ dispose: () => {} })
    },
    hooks: {
      on: () => ({ dispose: () => {} })
    },
    host: {
      has: (method: string) => method === 'statusBar.update',
      call: async (method: string, params: unknown) => {
        if (method === 'statusBar.update') {
          statusBarUpdates.push(params as { text: string; tone: string })
        }
        return { ok: true }
      }
    },
    panels: {
      handle: (name: string, fn: (input: unknown) => Promise<unknown>) => {
        panelHandlers.set(name, fn)
        return { dispose: () => panelHandlers.delete(name) }
      },
      post: (event: string, payload: unknown) => {
        postedEvents.push({ event, payload })
      }
    },
    storage: {
      get: (key: string) => store.get(key),
      set: (key: string, value: unknown) => store.set(key, value),
      delete: async () => {},
      keys: async () => [],
      onDidChange: () => ({ dispose: () => {} })
    },
    settings: {
      get: async (key?: string) => (key ? currentSettings[key] : { ...currentSettings }),
      set: async (key: string, value: unknown) => {
        currentSettings[key] = value
      },
      onDidChange: (listener: (change: { key: string }) => void) => {
        settingsListener = listener
        return {
          dispose: () => {
            settingsUnsubscribed = true
            settingsListener = null
          }
        }
      }
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {}
    },
    grantedCapabilities: ['storage:own', 'settings:own'],
    log: () => {}
  }

  main.setWorkerTestDeps({
    runner: mockRunner,
    isCheckMode: true,
    now: () => nowMs,
    serviceOverrides: {
      workspacesRoot: tmpRoot,
      appDataRoot: tmpRoot,
      now: () => nowMs
    }
  })

  try {
    main.default(fakeOrca as never)
    const scanHandler = panelHandlers.get('hygiene.scan')
    assert.ok(scanHandler)
    const initialSnap = (await scanHandler({ environment: 'local' })) as HygieneSnapshot
    assert.equal(initialSnap.reminder?.visible, true)
    assert.equal(statusBarUpdates.at(-1)?.tone, 'accent')

    // User turns off dailyReminderEnabled in Settings
    assert.ok(settingsListener)
    currentSettings = { ...currentSettings, dailyReminderEnabled: false }
    ;(settingsListener as (change: { key: string }) => void)({ key: 'dailyReminderEnabled' })
    await new Promise((r) => setTimeout(r, 30))

    const reminderEvent = postedEvents.find((e) => e.event === 'hygiene.reminderUpdated')
    assert.ok(reminderEvent)
    assert.equal((reminderEvent.payload as { visible: boolean }).visible, false)
    assert.equal(statusBarUpdates.at(-1)?.text, 'Hygiene')
    assert.equal(statusBarUpdates.at(-1)?.tone, 'neutral')

    main.deactivate()
    assert.equal(settingsUnsubscribed, true)
  } finally {
    main.deactivate()
    main.setWorkerTestDeps(undefined)
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('worker daily reminder: isCheckMode creates zero timers and capability_denied degrades gracefully', async () => {
  const nowMs = new Date(2026, 11, 30, 11, 0, 0).getTime()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-check-cap-'))
  let scanCalls = 0

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') {
        return { hosts: [] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        scanCalls += 1
        return { worktrees: [] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { worktrees: [] } as T
      }
      return {} as T
    },
    async runGit() {
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  main.setWorkerTestDeps({
    runner: mockRunner,
    isCheckMode: true,
    now: () => nowMs,
    autoCheckDelayMs: 5,
    watchIntervalMs: 10,
    serviceOverrides: {
      workspacesRoot: tmpRoot,
      appDataRoot: tmpRoot,
      now: () => nowMs
    }
  })

  try {
    // Missing settings:own -> orca.settings.get throws capability_denied, worker degrades to defaults
    const host = mockHost({ capabilities: ['storage:own'] })
    const worker = await mountWorker(main, { host })
    try {
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(scanCalls, 0, 'isCheckMode must not start background auto-check timers')

      const snap = await worker.request('hygiene.scan', { environment: 'local' })
      assert.equal(scanCalls, 1)
      assert.equal(snap.reminder?.visible, false)
      assert.ok(worker.logs.some((line) => line.includes('settings read degraded')))
    } finally {
      await worker.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
    await fsp.rm(tmpRoot, { recursive: true, force: true })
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

  const mixedSummary = summarizeBatchSelection(items, new Set(pre.selectedIds), 'zh-CN')
  assert.equal(mixedSummary.selectedCount, 3)
  assert.equal(mixedSummary.unknownCount, 1)
  assert.match(mixedSummary.formattedTotal, /2\.5 GB（另有 1 项未知）/)

  const unknownOnly = summarizeBatchSelection(items, new Set(['old-unknown']), 'zh-CN')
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
            { worktreeId: 'wt-safe-1', path: 'C:/ws/repo/alpha', status: 'inactive', agents: [] },
            { worktreeId: 'wt-main', path: 'E:/repo', status: 'inactive', agents: [] },
            {
              worktreeId: 'wt-working',
              path: 'C:/ws/repo/busy-agent',
              status: 'working',
              agents: [{ name: 'Codex', state: 'running' }]
            },
            { worktreeId: 'wt-now-dirty', path: 'C:/ws/repo/turned-dirty', status: 'inactive', agents: [] },
            { worktreeId: 'wt-safe-2', path: 'C:/ws/repo/beta', status: 'inactive', agents: [] }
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
      if (args.includes('status')) {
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
    now: () => 1_798_600_000_000,
    getLocale: () => 'zh-CN'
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
        return {
          worktrees: remaining.map((w) => ({
            worktreeId: w.id,
            path: w.path,
            status: 'inactive',
            agents: []
          }))
        } as T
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

test('worker linkage: batchDeleteWorktrees clearing all reclaimable items auto-silences daily reminder and resets status bar to neutral', async () => {
  const nowMs = new Date(2026, 11, 30, 10, 30, 0).getTime()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-batch-rem-'))
  const wtDir1 = path.join(tmpRoot, 'demo-repo', 'feat-clean-1')
  const wtDir2 = path.join(tmpRoot, 'demo-repo', 'feat-clean-2')
  await fsp.mkdir(wtDir1, { recursive: true })
  await fsp.mkdir(wtDir2, { recursive: true })

  let remaining = [
    {
      id: 'wt-1',
      projectId: 'p1',
      displayName: 'feat-clean-1',
      path: wtDir1,
      branch: 'refs/heads/feat/clean-1',
      isMainWorktree: false,
      lastActivityAt: nowMs - 4 * 24 * 60 * 60 * 1000
    },
    {
      id: 'wt-2',
      projectId: 'p1',
      displayName: 'feat-clean-2',
      path: wtDir2,
      branch: 'refs/heads/feat/clean-2',
      isMainWorktree: false,
      lastActivityAt: nowMs - 6 * 24 * 60 * 60 * 1000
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
        return {
          worktrees: remaining.map((w) => ({
            worktreeId: w.id,
            path: w.path,
            status: 'inactive',
            agents: []
          }))
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        const targetArg = args.find((a) => a.startsWith('id:'))
        const targetId = targetArg ? targetArg.slice(3) : ''
        remaining = remaining.filter((item) => item.id !== targetId)
        return { branchDeleted: true } as T
      }
      throw new Error(`Unexpected orca args: ${args.join(' ')}`)
    },
    async runGit(): Promise<CommandResult> {
      return { stdout: '## feat/clean...origin/main\n', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  main.setWorkerTestDeps({
    runner: mockRunner,
    isCheckMode: true,
    now: () => nowMs,
    serviceOverrides: {
      workspacesRoot: tmpRoot,
      appDataRoot: tmpRoot,
      now: () => nowMs
    }
  })

  try {
    const host = mockHost({
      settings: { dailyReminderEnabled: true, reminderHour: 9, minReclaimableCount: 1, minReclaimableMB: 0 }
    })
    const worker = await mountWorker(main, { host })
    try {
      // Initial scan surfaces the daily reminder and accents the status bar.
      const initial = await worker.request('hygiene.scan', { forceRefresh: true })
      assert.equal(initial.reminder?.visible, true)
      assert.equal(initial.reminder?.reclaimableCount, 2)
      const initialBar = host.callsOf('statusBar.update').at(-1) as {
        id: string
        text: string
        tone: string
      }
      assert.equal(initialBar?.tone, 'accent')

      // Batch reclaim clears all reclaimable items -> reminder auto-silences and status bar resets to neutral.
      const res = await worker.request('hygiene.batchDeleteWorktrees', {
        environment: 'local',
        deleteBranch: true,
        targets: [
          { worktreeId: 'wt-1', path: wtDir1, displayName: 'feat-clean-1', sizeBytes: 1024 },
          { worktreeId: 'wt-2', path: wtDir2, displayName: 'feat-clean-2', sizeBytes: 1024 }
        ]
      })
      assert.equal(res.ok, true)
      assert.equal(res.succeeded, 2)

      const snapEvents = worker.posts.filter((m) => m.event === 'hygiene.snapshotUpdated')
      assert.equal(snapEvents.length, 1)
      const updatedSnap = snapEvents[0].payload as HygieneSnapshot
      assert.equal(updatedSnap.counts.reclaimable, 0)
      assert.equal(updatedSnap.reminder?.visible, false)
      assert.equal(updatedSnap.reminder?.dismissedToday, true)
      assert.equal(updatedSnap.reminder?.dismissReason, 'cleared')

      const persisted = parsePersistedReminderState(host.data().storage[STORAGE_KEY_DAILY_REMINDER])
      assert.equal(persisted.dismissedDate, '2026-12-30')
      assert.equal(persisted.dismissReason, 'cleared')

      const lastBar = host.callsOf('statusBar.update').at(-1) as {
        id: string
        text: string
        tone: string
      }
      assert.equal(lastBar?.id, STATUS_BAR_ITEM_ID)
      assert.equal(lastBar?.tone, 'neutral')
      assert.equal(lastBar?.text, 'Hygiene')
    } finally {
      await worker.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('worker i18n: syncs host locale, persists to storage, and language setting drives reminder and statusBar.update', async () => {
  const CJK_RE = /[\u4e00-\u9fff]/
  const nowMs = new Date(2026, 11, 30, 10, 30, 0).getTime()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-i18n-'))
  const wtDir = path.join(tmpRoot, 'acme', 'feat-clean')
  await fsp.mkdir(wtDir, { recursive: true })

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') return { hosts: [] } as T
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            {
              id: 'wt-i18n',
              projectId: 'p1',
              displayName: 'feat-clean',
              path: wtDir,
              branch: 'refs/heads/feat/clean',
              isMainWorktree: false,
              lastActivityAt: nowMs - 3 * 24 * 60 * 60 * 1000
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') return { worktrees: [] } as T
      return {} as T
    },
    async runGit(): Promise<CommandResult> {
      return { stdout: '## feat/clean...origin/main\n', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  main.setWorkerTestDeps({
    runner: mockRunner,
    isCheckMode: true,
    now: () => nowMs,
    fallbackHostLocale: 'en-US',
    serviceOverrides: {
      workspacesRoot: tmpRoot,
      appDataRoot: tmpRoot,
      now: () => nowMs
    }
  })

  try {
    // 1. auto + en-US host locale -> pure English reminder & statusBar.update (zero CJK)
    const hostEn = mockHost({
      settings: { language: 'auto', dailyReminderEnabled: true, reminderHour: 9, minReclaimableCount: 1 }
    })
    const workerEn = await mountWorker(main, { host: hostEn })
    try {
      const snap = await workerEn.request('hygiene.scan', { forceRefresh: true, locale: 'en-US' })
      assert.equal(hostEn.data().storage[STORAGE_KEY_HOST_LOCALE], 'en-US')
      assert.equal(snap.reminder?.visible, true)
      assert.equal(snap.reminder?.actionLabel, 'Reclaim')
      assert.equal(CJK_RE.test(snap.reminder?.summary ?? ''), false)
      assert.equal(snap.environments[0]?.label, 'Local')

      const barEn = hostEn.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
      assert.equal(CJK_RE.test(barEn.text), false)
      assert.equal(CJK_RE.test(barEn.tooltip), false)
      assert.match(barEn.text, /^Hygiene · 1 cleanable$/)

      // Syncing zh-CN via hygiene.setLocale flips reminder & status bar to Chinese under auto
      const setRes = await workerEn.request('hygiene.setLocale', { locale: 'zh-CN' })
      assert.equal(setRes.locale, 'zh-CN')
      assert.equal(hostEn.data().storage[STORAGE_KEY_HOST_LOCALE], 'zh-CN')
      const barZh = hostEn.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
      assert.equal(barZh.text, 'Hygiene · 1 待清')
    } finally {
      await workerEn.deactivate()
    }

    // 2. language='en' overrides zh-CN host locale -> pure English
    const hostOverrideEn = mockHost({
      settings: { language: 'en', dailyReminderEnabled: true, reminderHour: 9, minReclaimableCount: 1 }
    })
    const workerOverrideEn = await mountWorker(main, { host: hostOverrideEn })
    try {
      const snap = await workerOverrideEn.request('hygiene.scan', { forceRefresh: true, locale: 'zh-CN' })
      assert.equal(snap.reminder?.actionLabel, 'Reclaim')
      assert.equal(CJK_RE.test(snap.reminder?.summary ?? ''), false)
      const bar = hostOverrideEn.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
      assert.equal(CJK_RE.test(bar.text), false)
      assert.equal(CJK_RE.test(bar.tooltip), false)
    } finally {
      await workerOverrideEn.deactivate()
    }

    // 3. language='zh-CN' overrides en-US host locale -> Chinese
    const hostOverrideZh = mockHost({
      settings: { language: 'zh-CN', dailyReminderEnabled: true, reminderHour: 9, minReclaimableCount: 1 }
    })
    const workerOverrideZh = await mountWorker(main, { host: hostOverrideZh })
    try {
      const snap = await workerOverrideZh.request('hygiene.scan', { forceRefresh: true, locale: 'en-US' })
      assert.equal(snap.reminder?.actionLabel, '去回收')
      const bar = hostOverrideZh.callsOf('statusBar.update').at(-1) as { text: string }
      assert.equal(bar.text, 'Hygiene · 1 待清')
    } finally {
      await workerOverrideZh.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('zh-CN i18n messages stay cross-platform neutral without Windows drive-letter copy', () => {
  const driveLetterCopyRe = /C\s*\u76d8/i
  const zh = getMessages('zh-CN')
  for (const [key, entry] of Object.entries(zh)) {
    const rendered =
      typeof entry === 'function'
        ? (entry as (...args: unknown[]) => string)('sample', 2, 1, '512 MB')
        : entry
    assert.equal(
      driveLetterCopyRe.test(String(rendered)),
      false,
      `zh-CN message "${key}" should not contain Windows-specific drive letter wording: ${rendered}`
    )
  }
})

test('en i18n messages contain zero CJK characters', () => {
  const cjkRe = /[\u4e00-\u9fff]/
  const en = getMessages('en')
  for (const [key, entry] of Object.entries(en)) {
    const rendered =
      typeof entry === 'function'
        ? (entry as (...args: unknown[]) => string)('sample', 2, 1, '512 MB')
        : entry
    assert.equal(
      cjkRe.test(String(rendered)),
      false,
      `en message "${key}" should not contain CJK characters: ${rendered}`
    )
  }
})

test('v0.3 explainWorktree covers all buckets (reclaimable, dirty, ahead, active, main root, remote) in en and zh-CN', () => {
  const CJK_RE = /[\u4e00-\u9fff]/
  const baseOccupancy = {
    status: 'inactive',
    isWorking: false,
    liveTerminalCount: 0,
    activeSessionCount: 0,
    totalSessionCount: 0,
    sessions: [],
    conflict: false,
    conflictReason: null
  }
  const makeItem = (overrides: Partial<WorktreeItem>): WorktreeItem => ({
    id: 'wt-1',
    environment: 'local',
    isRemote: false,
    repoName: 'acme-app',
    displayName: 'feat-a',
    path: '/ws/acme-app/feat-a',
    branch: 'feat/a',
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
    sizeBytes: 1024,
    sizeCached: true,
    occupancy: baseOccupancy,
    canDelete: true,
    deleteBlockedReason: null,
    ...overrides
  })

  const cases: Array<{ kind: string; item: WorktreeItem; enMatch: RegExp; zhMatch: RegExp }> = [
    {
      kind: 'reclaimable',
      item: makeItem({ bucket: 'reclaimable', idleDays: 4 }),
      enMatch: /Clean.*0 unpushed.*idle 4d/,
      zhMatch: /干净.*0 未推送.*闲置 4 天/
    },
    {
      kind: 'dirty_zombie',
      item: makeItem({ bucket: 'dirty_zombie', dirtyCount: 5, stagedCount: 1, unstagedCount: 2, untrackedCount: 2, idleDays: 6 }),
      enMatch: /3 modified, 2 untracked.*\.patch/,
      zhMatch: /3 项修改、2 项未跟踪.*\.patch/
    },
    {
      kind: 'ahead_branch',
      item: makeItem({ bucket: 'ahead_branch', aheadCount: 3, baseRef: 'origin/main' }),
      enMatch: /\+3 unpushed commits vs origin\/main/,
      zhMatch: /领先 origin\/main 共 \+3 个未推送提交/
    },
    {
      kind: 'active',
      item: makeItem({
        bucket: 'active',
        occupancy: { ...baseOccupancy, status: 'working', isWorking: true, activeSessionCount: 2, liveTerminalCount: 1 }
      }),
      enMatch: /2 live sessions.*1 terminal/,
      zhMatch: /2 个活跃会话.*1 个运行中终端/
    },
    {
      kind: 'main_root',
      item: makeItem({ isMainWorktree: true, canDelete: false }),
      enMatch: /Protected main repository/,
      zhMatch: /受保护主仓/
    },
    {
      kind: 'remote',
      item: makeItem({ isRemote: true, environment: 'dev-remote', bucket: 'remote', dirtyCount: null, aheadCount: null }),
      enMatch: /Remote environment.*skipped/,
      zhMatch: /远端环境.*跳过/
    }
  ]

  for (const c of cases) {
    const enExp = explainWorktree(c.item, 'en')
    const zhExp = explainWorktree(c.item, 'zh-CN')
    assert.equal(enExp.kind, c.kind)
    assert.equal(zhExp.kind, c.kind)
    assert.match(enExp.text, c.enMatch)
    assert.equal(CJK_RE.test(enExp.text), false)
    assert.match(zhExp.text, c.zhMatch)
  }
})

test('v0.3 parseGitWorktreeListPorcelain and HygieneService pruneGhostWorktrees detect and safely prune ghosts', async () => {
  const porcelain = [
    'worktree /repos/acme',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /ws/acme/ghost-1',
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/feat/ghost-1',
    'prunable gitdir file points to non-existent location',
    '',
    'worktree /ws/acme/ghost-2',
    'HEAD 3333333333333333333333333333333333333333',
    'detached',
    'prunable'
  ].join('\n')

  const parsed = parseGitWorktreeListPorcelain(porcelain, 'acme', '/repos/acme')
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].missingPath, '/ws/acme/ghost-1')
  assert.match(parsed[0].reason, /non-existent/)
  assert.equal(parsed[1].missingPath, '/ws/acme/ghost-2')

  const nowMs = new Date(2026, 11, 30, 10, 0, 0).getTime()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-ghost-'))
  let pruned = false
  const gitCalls: Array<{ cwd: string; args: readonly string[] }> = []

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') {
        return { hosts: [{ kind: 'environment', name: 'remote-box', platform: 'linux' }] } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            {
              id: 'wt-main',
              projectId: 'acme',
              path: '/repos/acme',
              branch: 'refs/heads/main',
              isMainWorktree: true,
              lastActivityAt: nowMs
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return { worktrees: [] } as T
      }
      throw new Error(`Unexpected orca args: ${args.join(' ')}`)
    },
    async runGit(cwd: string, args: readonly string[]): Promise<CommandResult> {
      gitCalls.push({ cwd, args })
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { stdout: pruned ? 'worktree /repos/acme\nHEAD 111\n' : porcelain, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'worktree' && args[1] === 'prune') {
        pruned = true
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '## main...origin/main\n', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  main.setWorkerTestDeps({
    runner: mockRunner,
    isCheckMode: true,
    now: () => nowMs,
    serviceOverrides: {
      workspacesRoot: tmpRoot,
      appDataRoot: tmpRoot,
      now: () => nowMs
    }
  })

  try {
    const host = mockHost({ settings: { language: 'en' } })
    const worker = await mountWorker(main, { host })
    try {
      // Remote scan skips prunable probe cleanly
      const remoteSnap = await worker.request('hygiene.scan', { environment: 'remote-box' })
      assert.deepEqual(remoteSnap.prunableEntries, [])

      // Local scan detects 2 ghosts and NEVER auto-prunes
      const localSnap = await worker.request('hygiene.scan', { environment: 'local' })
      assert.equal(localSnap.prunableEntries?.length, 2)
      assert.equal(gitCalls.some((c) => c.args[1] === 'prune'), false)

      // Explicit prune RPC runs git worktree prune and pushes refreshed snapshot with 0 ghosts
      const pruneRes = await worker.request('hygiene.pruneGhostWorktrees', {
        repoPaths: ['/repos/acme']
      })
      assert.equal(pruneRes.ok, true)
      assert.equal(pruneRes.totalPruned, 2)
      assert.equal(gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'prune'), true)

      const updated = worker.posts.find((p) => p.event === 'hygiene.snapshotUpdated')
        ?.payload as HygieneSnapshot
      assert.ok(updated)
      assert.deepEqual(updated.prunableEntries, [])
    } finally {
      await worker.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('v0.3 Windows file-lock backoff retry succeeds on 2nd attempt and yields actionable hint on exhaustion (single & batch)', async () => {
  assert.equal(isTransientFileLockError(new Error('EBUSY: resource busy or locked')), true)
  assert.equal(isTransientFileLockError(new Error('Unable to unlink file: Permission denied')), true)
  assert.equal(isTransientFileLockError(new Error('git_remove failed: Directory not empty')), true)
  assert.equal(isTransientFileLockError(new Error('fatal: not a git repository')), false)

  const nowMs = new Date(2026, 11, 30, 11, 0, 0).getTime()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-lock-'))
  const storeData: Record<string, unknown> = {}
  const storage = {
    async get(k: string) {
      return storeData[k]
    },
    async set(k: string, v: unknown) {
      storeData[k] = v
    }
  }

  const attempts = new Map<string, number>()
  const worktrees = [
    { id: 'wt-retry-ok', projectId: 'acme', path: path.join(tmpRoot, 'wt-retry-ok'), branch: 'refs/heads/f1', isMainWorktree: false, lastActivityAt: nowMs - 5 * 86_400_000 },
    { id: 'wt-retry-fail', projectId: 'acme', path: path.join(tmpRoot, 'wt-retry-fail'), branch: 'refs/heads/f2', isMainWorktree: false, lastActivityAt: nowMs - 5 * 86_400_000 },
    { id: 'wt-after-fail', projectId: 'acme', path: path.join(tmpRoot, 'wt-after-fail'), branch: 'refs/heads/f3', isMainWorktree: false, lastActivityAt: nowMs - 5 * 86_400_000 }
  ]

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') return { hosts: [] } as T
      if (args[0] === 'worktree' && args[1] === 'list') return { worktrees } as T
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          worktrees: worktrees.map((w) => ({
            worktreeId: w.id,
            path: w.path,
            status: 'inactive',
            agents: []
          }))
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        const idArg = args.find((a) => a.startsWith('id:')) ?? ''
        const id = idArg.slice(3)
        const count = (attempts.get(id) ?? 0) + 1
        attempts.set(id, count)
        if (id === 'wt-retry-ok' && count === 1) {
          throw new Error('EBUSY: file is being used by another process')
        }
        if (id === 'wt-retry-fail') {
          throw new Error('EPERM: operation not permitted, unlink')
        }
        return { branchDeleted: true } as T
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    },
    async runGit(): Promise<CommandResult> {
      return { stdout: '## feat...origin/main\n', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  const service = new HygieneService({
    runner: mockRunner,
    storage,
    workspacesRoot: tmpRoot,
    appDataRoot: tmpRoot,
    retryDelayMs: 0,
    now: () => nowMs,
    getLocale: () => 'en'
  })

  try {
    // 1. Single delete: transient EBUSY fails once, succeeds on 2nd attempt with retried=true
    const singleOk = await service.deleteWorktree({
      worktreeId: 'wt-retry-ok',
      path: worktrees[0].path
    })
    assert.equal(singleOk.ok, true)
    assert.equal(singleOk.retried, true)
    assert.equal(attempts.get('wt-retry-ok'), 2)

    // 2. Single delete: persistent EPERM exhausts retry and throws actionable lock hint
    attempts.set('wt-retry-fail', 0)
    await assert.rejects(
      () =>
        service.deleteWorktree({
          worktreeId: 'wt-retry-fail',
          path: worktrees[1].path
        }),
      /File handle lock persisted after retry/
    )
    assert.equal(attempts.get('wt-retry-fail'), 2)

    // 3. Batch delete: item 1 retries & succeeds, item 2 fails with lock hint, item 3 still proceeds
    attempts.clear()
    const batchRes = await service.batchDeleteWorktrees({
      environment: 'local',
      deleteBranch: false,
      targets: worktrees.map((w) => ({ worktreeId: w.id, path: w.path, displayName: w.id, sizeBytes: 512 }))
    })
    assert.equal(batchRes.ok, false)
    assert.equal(batchRes.succeeded, 2)
    assert.equal(batchRes.failed, 1)
    assert.equal(batchRes.results[0].status, 'deleted')
    assert.equal(batchRes.results[0].retried, true)
    assert.equal(batchRes.results[1].status, 'failed')
    assert.match(batchRes.results[1].error ?? '', /File handle lock persisted after retry/)
    assert.equal(batchRes.results[2].status, 'deleted')
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('v0.3 read-only SQLite DB discovery/advisory and statfs low-disk warning (with unknown & disabled=0 handling)', async () => {
  assert.equal(isOrcaDatabaseFileName('agent-session-domain.db'), true)
  assert.equal(isOrcaDatabaseFileName('agent-session-domain.db-wal'), true)
  assert.equal(isOrcaDatabaseFileName('agent-session-journal.db-shm'), true)
  assert.equal(isOrcaDatabaseFileName('settings.json'), false)

  assert.equal(
    classifyOrcaDatabase({ name: 'agent-session-domain.db', sizeBytes: 600 * 1024 * 1024, idleDays: 0 }).advisory,
    'large'
  )
  assert.equal(
    classifyOrcaDatabase({ name: 'agent-session-journal.db', sizeBytes: 250 * 1024 * 1024, idleDays: 14 }).advisory,
    'stale_journal'
  )
  assert.equal(
    classifyOrcaDatabase({ name: 'small.db', sizeBytes: 2 * 1024 * 1024, idleDays: 1 }).advisory,
    'none'
  )

  const GB = 1024 * 1024 * 1024
  assert.equal(isLowFreeDisk(10 * GB, 15), true)
  assert.equal(isLowFreeDisk(20 * GB, 15), false)
  assert.equal(isLowFreeDisk(null, 15), false)
  assert.equal(isLowFreeDisk(undefined, 15), false)
  assert.equal(isLowFreeDisk(1 * GB, 0), false)

  const nowMs = new Date(2026, 11, 30, 12, 0, 0).getTime()
  const mockFs = {
    async stat(target: string) {
      if (target.endsWith('agent-session-domain.db')) {
        return { size: 620 * 1024 * 1024, mtimeMs: nowMs - 86_400_000, isDirectory: () => false }
      }
      if (target.endsWith('agent-session-journal.db')) {
        return { size: 260 * 1024 * 1024, mtimeMs: nowMs - 15 * 86_400_000, isDirectory: () => false }
      }
      return { size: 0, mtimeMs: nowMs, isDirectory: () => true }
    },
    async lstat() {
      return { size: 0, mtimeMs: nowMs, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
    },
    async readdirWithTypes(target: string) {
      if (target === '/mock-appdata') {
        return [
          { name: 'agent-session-domain.db', isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false },
          { name: 'agent-session-journal.db', isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false },
          { name: 'Cache', isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
        ]
      }
      return []
    },
    async statfs() {
      // 8 GB free
      return { bsize: 4096, bavail: (8 * GB) / 4096, blocks: (100 * GB) / 4096 }
    }
  }

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') return { hosts: [] } as T
      if (args[0] === 'worktree' && args[1] === 'list') return { worktrees: [] } as T
      if (args[0] === 'worktree' && args[1] === 'ps') return { worktrees: [] } as T
      throw new Error(`Unexpected orca args: ${args.join(' ')}`)
    },
    async runGit(): Promise<CommandResult> {
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  // 1. Low disk active (8 GB < 15 GB) + 2 SQLite DBs discovered read-only
  main.setWorkerTestDeps({
    runner: mockRunner,
    isCheckMode: true,
    now: () => nowMs,
    serviceOverrides: {
      fsAdapter: mockFs,
      workspacesRoot: '/mock-ws',
      appDataRoot: '/mock-appdata',
      now: () => nowMs
    }
  })

  try {
    const host = mockHost({ settings: { language: 'en', lowDiskWarningGB: 15 } })
    const worker = await mountWorker(main, { host })
    try {
      const snap = await worker.request('hygiene.scan', { forceRefresh: true })
      assert.equal(snap.storage.orcaDatabases?.length, 2)
      assert.equal(snap.storage.orcaDatabases?.[0].name, 'agent-session-domain.db')
      assert.equal(snap.storage.orcaDatabases?.[0].advisory, 'large')
      assert.equal(snap.storage.orcaDatabases?.[1].name, 'agent-session-journal.db')
      assert.equal(snap.storage.orcaDatabases?.[1].advisory, 'stale_journal')
      assert.equal(snap.storage.freeDiskBytes, 8 * GB)
      assert.equal(snap.storage.lowDiskWarningGB, 15)
      assert.equal(snap.storage.lowDiskWarningActive, true)

      const bar = host.callsOf('statusBar.update').at(-1) as { tooltip: string }
      assert.match(bar.tooltip, /Low disk: 8\.0 GB free/)
    } finally {
      await worker.deactivate()
    }

    // 1b. Setting lowDiskWarningGB=0 disables warning without fabricating 0 free bytes
    const hostDisabled = mockHost({ settings: { language: 'en', lowDiskWarningGB: 0 } })
    const workerDisabled = await mountWorker(main, { host: hostDisabled })
    try {
      const snapDisabled = await workerDisabled.request('hygiene.scan', { forceRefresh: true })
      assert.equal(snapDisabled.storage.freeDiskBytes, 8 * GB)
      assert.equal(snapDisabled.storage.lowDiskWarningGB, 0)
      assert.equal(snapDisabled.storage.lowDiskWarningActive, false)
    } finally {
      await workerDisabled.deactivate()
    }

    // 2. When statfs throws/unavailable, freeDiskBytes degrades to null (NEVER 0)
    const serviceNoStatfs = new HygieneService({
      runner: mockRunner,
      storage: { async get() { return undefined }, async set() {} },
      fsAdapter: {
        ...mockFs,
        async statfs() {
          throw new Error('ENOSYS')
        }
      },
      workspacesRoot: '/mock-ws',
      appDataRoot: '/mock-appdata',
      now: () => nowMs
    })
    const degradedSnap = await serviceNoStatfs.scanFast({ skipBackgroundScan: true })
    assert.equal(degradedSnap.storage.freeDiskBytes, null)
  } finally {
    main.setWorkerTestDeps(undefined)
  }
})

test('v0.4 worker integration: tags/pin exclude batch reclaim, soft archive preserves branch, squash+WSL+remote eval, reintegrate & diskGuard', async () => {
  const nowMs = 1_798_600_000_000
  const GB = 1024 * 1024 * 1024
  const rmCalls: string[][] = []
  const gitCalls: Array<{ cwd: string; args: readonly string[]; wslDistro?: string | null }> = []
  let worktreesState = [
    {
      id: 'repo1::/repos/acme',
      repoId: 'repo1',
      projectId: 'github.com/acme/web',
      path: '/repos/acme',
      branch: 'refs/heads/main',
      wslDistro: 'Ubuntu-24.04',
      isMainWorktree: true,
      displayName: 'main',
      lastActivityAt: nowMs - 10 * 86_400_000
    },
    {
      id: 'repo1::/ws/acme/feat-squash',
      repoId: 'repo1',
      projectId: 'github.com/acme/web',
      path: '/ws/acme/feat-squash',
      branch: 'refs/heads/feat/squash',
      parentWorktreeId: 'repo1::/repos/acme',
      baseRef: 'main',
      wslDistro: 'Ubuntu-24.04',
      isMainWorktree: false,
      displayName: 'feat-squash',
      lastActivityAt: nowMs - 5 * 86_400_000
    }
  ]

  const mockRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'host' && args[1] === 'list') {
        return {
          hosts: [
            { kind: 'local', platform: 'win32' },
            { kind: 'environment', name: 'remote-box', selector: '--environment remote-box', platform: 'linux' }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        if (args.includes('remote-box')) {
          return {
            worktrees: [
              {
                id: 'r1::/srv/web/old-wt',
                path: '/srv/web/old-wt',
                branch: 'refs/heads/feat/remote-old',
                isMainWorktree: false,
                displayName: 'old-wt',
                lastActivityAt: nowMs - 8 * 86_400_000
              }
            ]
          } as T
        }
        return { worktrees: worktreesState } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          worktrees: worktreesState.map((w) => ({
            worktreeId: w.id,
            path: w.path,
            status: 'inactive',
            agents: []
          }))
        } as T
      }
      if (args[0] === 'workspace' && args[1] === 'cleanup' && args[2] === 'preview') {
        return {
          evaluatedAt: nowMs,
          rows: [
            {
              worktreeId: 'r1::/srv/web/old-wt',
              path: '/srv/web/old-wt',
              evaluation: { action: 'remove', cause: 'idle-clean', reason: 'stale remote branch' }
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        rmCalls.push([...args])
        const selector = args[args.indexOf('--worktree') + 1] ?? ''
        const id = selector.replace(/^id:/, '')
        worktreesState = worktreesState.filter((w) => w.id !== id)
        return { ok: true, branchDeleted: false } as T
      }
      if (args[0] === 'worktree' && args[1] === 'create') {
        const restored = {
          id: 'repo1::/ws/acme/feat-squash-restored',
          repoId: 'repo1',
          projectId: 'github.com/acme/web',
          path: '/ws/acme/feat-squash-restored',
          branch: 'refs/heads/feat/squash',
          parentWorktreeId: 'repo1::/repos/acme',
          baseRef: 'main',
          wslDistro: 'Ubuntu-24.04',
          isMainWorktree: false,
          displayName: 'feat-squash',
          lastActivityAt: nowMs
        }
        worktreesState = [...worktreesState, restored]
        return { worktree: { path: restored.path } } as T
      }
      throw new Error(`Unexpected orca args: ${args.join(' ')}`)
    },
    async runGit(cwd, args, _timeoutMs, options): Promise<CommandResult> {
      gitCalls.push({ cwd, args, wslDistro: options?.wslDistro })
      if (args.includes('status')) {
        return { stdout: '## feat/squash\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-list' && args[1] === '--count') {
        return { stdout: '2\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-list' && args[1] === '--left-right') {
        return { stdout: '0\t2\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'merge-base') {
        return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'symbolic-ref') {
        return {
          stdout: cwd === '/repos/acme' ? 'refs/heads/main\n' : 'refs/heads/feat/squash\n',
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: '/repos/acme/.git\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: '2222222222222222222222222222222222222222\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1]?.endsWith('^{tree}')) {
        return {
          stdout: args[1].startsWith('1111') ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' : 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n',
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return { stdout: '2222222222222222222222222222222222222222\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'commit-tree') {
        return { stdout: '3333333333333333333333333333333333333333\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'cherry') {
        return { stdout: '- 3333333333333333333333333333333333333333\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'merge-tree') {
        return { stdout: '4444444444444444444444444444444444444444\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }

  const mockFs: DiskFsAdapter = {
    async stat() {
      return { size: 0, mtimeMs: nowMs, isDirectory: () => true }
    },
    async lstat() {
      return { size: 0, mtimeMs: nowMs, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
    },
    async readdirWithTypes() {
      return []
    },
    async statfs() {
      return { bsize: 4096, bavail: (4 * GB) / 4096, blocks: (100 * GB) / 4096 }
    }
  }

  main.setWorkerTestDeps({
    runner: mockRunner,
    isCheckMode: true,
    now: () => nowMs,
    serviceOverrides: {
      fsAdapter: mockFs,
      workspacesRoot: '/ws',
      appDataRoot: '/appdata',
      now: () => nowMs
    }
  })

  try {
    const host = mockHost({ settings: { language: 'en', lowDiskWarningGB: 10 } })
    const worker = await mountWorker(main, { host })
    try {
      // 1. Scan detects local squash-merged branch, WSL distro routing, and critical low-disk guard
      const snap = await worker.request('hygiene.scan', { forceRefresh: true })
      const child = snap.worktrees.find((w) => w.id === 'repo1::/ws/acme/feat-squash')
      assert.ok(child)
      assert.equal(child.isSquashMerged, true)
      assert.equal(child.bucket, 'reclaimable')
      assert.equal(child.wslDistro, 'Ubuntu-24.04')
      assert.equal(gitCalls.some((c) => c.wslDistro === 'Ubuntu-24.04'), true)
      assert.equal(snap.storage.diskGuard?.severity, 'critical')
      assert.equal(snap.storage.diskGuard?.isLow, true)
      assert.equal(explainWorktree(child, 'en').kind, 'squash_merged')

      // 2. Tagging + Pin/Protect exclude worktree from worker batch delete guardrail
      const addRes = await worker.request('hygiene.addTag', {
        worktreeId: child.id,
        tag: 'Release-v0.4'
      })
      assert.equal(addRes.added, 'release-v0.4')
      await worker.request('hygiene.setPinned', { worktreeId: child.id, pinned: true })

      const batchRes = await worker.request('hygiene.batchDeleteWorktrees', {
        environment: 'local',
        targets: [{ worktreeId: child.id, path: child.path }]
      })
      assert.equal(batchRes.succeeded, 0)
      assert.equal(batchRes.failed, 1)
      assert.match(batchRes.results[0].error ?? '', /Pinned/i)

      // 3. Reintegrate preview works through WSL-routed runner without mutating
      const preview = await worker.request('hygiene.previewReintegrate', { worktreeId: child.id })
      assert.equal(preview.ok, true)
      assert.equal(preview.parentBranch, 'main')
      assert.equal(preview.canFastForward, true)
      assert.equal(preview.hasConflicts, false)

      // 4. Pinned worktree is also protected from soft archive until explicitly unpinned; then archive preserves branch (NEVER --delete-branch)
      const pinnedArchiveBlocked = await worker.request('hygiene.archiveWorktree', {
        worktreeId: child.id,
        note: 'Blocked while pinned',
        backupPatch: false
      })
      assert.equal(pinnedArchiveBlocked.ok, false)
      assert.match(pinnedArchiveBlocked.detail, /Pinned|Unpin/i)
      assert.equal(rmCalls.length, 0)

      await worker.request('hygiene.setPinned', { worktreeId: child.id, pinned: false })

      const archiveRes = await worker.request('hygiene.archiveWorktree', {
        worktreeId: child.id,
        note: 'Paused for QA',
        backupPatch: false
      })
      assert.equal(archiveRes.ok, true)
      assert.ok(archiveRes.entry)
      assert.equal(rmCalls.length, 1)
      assert.equal(rmCalls[0].includes('--delete-branch'), false)

      const afterArchive = await worker.request('hygiene.scan', { forceRefresh: false })
      assert.equal(afterArchive.archivedWorktrees?.length, 1)
      assert.equal(afterArchive.archivedWorktrees?.[0].note, 'Paused for QA')

      const restoreRes = await worker.request('hygiene.restoreWorktree', {
        archiveId: archiveRes.entry.id,
        reapplyPatch: false
      })
      assert.equal(restoreRes.ok, true)
      assert.equal(restoreRes.branch, 'feat/squash')

      // 5. Remote scan integrates Orca cleanup preview evaluation honestly
      const remoteSnap = await worker.request('hygiene.scan', { environment: 'remote-box' })
      assert.equal(remoteSnap.isRemote, true)
      assert.equal(remoteSnap.remoteCleanup?.previewSupported, true)
      assert.equal(remoteSnap.remoteCleanup?.reclaimableCandidateCount, 1)
      assert.equal(remoteSnap.worktrees[0].remoteCleanup?.eligible, true)
      assert.equal(explainWorktree(remoteSnap.worktrees[0], 'en').kind, 'remote_reclaimable')
    } finally {
      await worker.deactivate()
    }
  } finally {
    main.setWorkerTestDeps(undefined)
  }
})

test('v0.4 WSL routing: deleteWorktree patch backup and pruneGhostWorktrees forward wslDistro and fail closed on git status error', async () => {
  const tmpBackup = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-wsl-backup-'))
  try {
    const gitCalls: Array<{ cwd: string; args: readonly string[]; wslDistro?: string | null }> = []
    const rmCalls: string[][] = []
    let failStatus = false

    const runner: CommandRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        if (args[0] === 'host' && args[1] === 'list') return { hosts: [] } as T
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [
              {
                id: 'wsl-repo::/home/dev/acme',
                repoId: 'wsl-repo',
                projectId: 'github.com/acme/web',
                path: '/home/dev/acme',
                branch: 'refs/heads/main',
                isMainWorktree: true,
                wslDistro: 'Ubuntu-24.04',
                displayName: 'main'
              },
              {
                id: 'wsl-repo::/home/dev/acme-dirty',
                repoId: 'wsl-repo',
                projectId: 'github.com/acme/web',
                path: '/home/dev/acme-dirty',
                branch: 'refs/heads/feat/wsl-dirty',
                isMainWorktree: false,
                wslDistro: 'Ubuntu-24.04',
                displayName: 'acme-dirty'
              }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            worktrees: [
              { worktreeId: 'wsl-repo::/home/dev/acme', path: '/home/dev/acme', status: 'inactive', agents: [] },
              { worktreeId: 'wsl-repo::/home/dev/acme-dirty', path: '/home/dev/acme-dirty', status: 'inactive', agents: [] }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'rm') {
          rmCalls.push([...args])
          return { ok: true, branchDeleted: false } as T
        }
        throw new Error(`Unexpected orca args: ${args.join(' ')}`)
      },
      async runGit(cwd, args, _timeoutMs, options): Promise<CommandResult> {
        gitCalls.push({ cwd, args, wslDistro: options?.wslDistro })
        if (args.includes('status')) {
          if (failStatus) {
            return { stdout: '', stderr: 'wsl git unavailable', exitCode: 128 }
          }
          return { stdout: ' M src/index.ts\n', stderr: '', exitCode: 0 }
        }
        if (args[0] === 'diff' && args.includes('HEAD')) {
          return {
            stdout: 'diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-old\n+new\n',
            stderr: '',
            exitCode: 0
          }
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            stdout: 'worktree /home/dev/acme\nHEAD 1111111\n\nworktree /home/dev/acme-gone\nHEAD 2222222\nprunable gitdir file points to non-existent location\n',
            stderr: '',
            exitCode: 0
          }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
      async openFolder() {
        return { ok: true, detail: 'ok' }
      }
    }

    const service = new HygieneService({
      runner,
      storage: { async get() { return undefined }, async set() {} },
      backupRoot: tmpBackup,
      workspacesRoot: tmpBackup,
      appDataRoot: tmpBackup
    })

    // 1. Scan captures WSL distro for prunable repos, and pruneGhostWorktrees forwards wslDistro
    await service.scanFast({ skipBackgroundScan: true })
    gitCalls.length = 0
    const pruneRes = await service.pruneGhostWorktrees()
    assert.equal(pruneRes.ok, true)
    assert.equal(pruneRes.totalPruned, 1)
    assert.equal(
      gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'prune' && c.wslDistro === 'Ubuntu-24.04'),
      true,
      'pruneGhostWorktrees must forward wslDistro'
    )

    // 2. deleteWorktree with backupPatchFirst forwards wslDistro AND fails closed if host UNC path is unreadable (ZERO --stat fallback)
    gitCalls.length = 0
    rmCalls.length = 0
    await assert.rejects(
      () =>
        service.deleteWorktree({
          worktreeId: 'wsl-repo::/home/dev/acme-dirty',
          path: '/home/dev/acme-dirty',
          backupPatchFirst: true
        }),
      /unreadable on host filesystem|verify dirty worktree files/i
    )
    assert.equal(rmCalls.length, 0, 'unreadable WSL host path must fail closed before rm --force')
    assert.equal(
      gitCalls.some((c) => c.args.includes('status') && c.wslDistro === 'Ubuntu-24.04'),
      true,
      'exportPatchBackup must forward wslDistro on git status'
    )
    assert.equal(
      gitCalls.some((c) => c.args[0] === 'diff' && c.wslDistro === 'Ubuntu-24.04'),
      true,
      'exportPatchBackup must forward wslDistro on git diff'
    )

    // 3. When git status fails during backupPatchFirst, deleteWorktree aborts BEFORE invoking orca worktree rm --force
    rmCalls.length = 0
    failStatus = true
    await assert.rejects(
      () =>
        service.deleteWorktree({
          worktreeId: 'wsl-repo::/home/dev/acme-dirty',
          path: '/home/dev/acme-dirty',
          backupPatchFirst: true
        }),
      /Failed to inspect Git working tree status/i
    )
    assert.equal(rmCalls.length, 0, 'failed backup must NEVER proceed to orca worktree rm --force')
  } finally {
    await fsp.rm(tmpBackup, { recursive: true, force: true })
  }
})

test('P0 #2 & P1 #3/#6/#8 fail-closed guardrails: occupancy failure, tags-store failure, git status failure, and local host mismatch block destructive ops', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-fail-closed-'))
  try {
    const rmCalls: string[][] = []
    let failPs = true
    let failGitStatus = false
    let remoteHostLeak = false

    const runner: CommandRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        if (args[0] === 'host' && args[1] === 'list') return { hosts: [] } as T
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [
              {
                id: 'r1::/ws/demo/wt-1',
                repoId: 'r1',
                projectId: 'github.com/acme/demo',
                hostId: remoteHostLeak ? 'remote-server' : 'local',
                path: '/ws/demo/wt-1',
                branch: 'refs/heads/feat/one',
                isMainWorktree: false,
                displayName: 'wt-1',
                lastActivityAt: Date.now() - 5 * 86_400_000
              }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          if (failPs) throw new Error('orca ps daemon timeout')
          return { worktrees: [] } as T
        }
        if (args[0] === 'worktree' && args[1] === 'rm') {
          rmCalls.push([...args])
          return { ok: true, branchDeleted: false } as T
        }
        throw new Error(`Unexpected orca args: ${args.join(' ')}`)
      },
      async runGit(_cwd, args): Promise<CommandResult> {
        if (args.includes('status')) {
          if (failGitStatus) return { stdout: '', stderr: 'fatal: index.lock', exitCode: 128 }
          return { stdout: '## feat/one\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
      async openFolder() {
        return { ok: true, detail: 'ok' }
      }
    }

    const okStorage = {
      async get() {
        return undefined
      },
      async set() {}
    }

    const svcPsFail = new HygieneService({
      runner,
      storage: okStorage,
      backupRoot: tmpDir,
      workspacesRoot: tmpDir,
      appDataRoot: tmpDir
    })

    // 1. P1 #3: Failed `worktree ps` blocks delete, archive, batch delete, reintegrate, and disables canDelete on scanFast
    const snapPsFail = await svcPsFail.scanFast({ skipBackgroundScan: true })
    assert.equal(snapPsFail.worktrees[0].canDelete, false)
    assert.equal(snapPsFail.worktrees[0].bucket, 'active')
    await assert.rejects(() =>
      svcPsFail.deleteWorktree({ worktreeId: 'r1::/ws/demo/wt-1', path: '/ws/demo/wt-1' })
    )
    const archPsFail = await svcPsFail.archiveWorktreeById({ worktreeId: 'r1::/ws/demo/wt-1' })
    assert.equal(archPsFail.ok, false)
    assert.match(archPsFail.detail, /occupancy/i)
    const reintPsFail = await svcPsFail.executeReintegrateWorktree({
      worktreeId: 'r1::/ws/demo/wt-1',
      mode: 'ff-only'
    })
    assert.equal(reintPsFail.ok, false)
    assert.match(reintPsFail.detail, /occupancy/i)
    assert.equal(rmCalls.length, 0)

    // 2. P1 #6: Failed git status never classifies as clean/reclaimable and blocks batch reclaim
    failPs = false
    failGitStatus = true
    const snapGitFail = await svcPsFail.scanFast({ skipBackgroundScan: true })
    assert.equal(snapGitFail.worktrees[0].dirtyCount, null)
    assert.notEqual(snapGitFail.worktrees[0].bucket, 'reclaimable')
    assert.equal(snapGitFail.worktrees[0].canDelete, false)
    const batchGitFail = await svcPsFail.batchDeleteWorktrees({
      environment: 'local',
      targets: [{ worktreeId: 'r1::/ws/demo/wt-1', path: '/ws/demo/wt-1' }]
    })
    assert.equal(batchGitFail.succeeded, 0)
    assert.equal(batchGitFail.failed, 1)
    assert.equal(rmCalls.length, 0)

    // 3. P1 #6: Throwing or corrupt tags-store fails closed on BOTH batchDeleteWorktrees AND deleteWorktree
    failGitStatus = false
    const corruptTagsStorage = {
      async get(key: string) {
        if (key === 'hygiene.tagsAndPins.v1') return 'corrupt-not-object'
        return undefined
      },
      async set() {}
    }
    const svcCorruptTags = new HygieneService({
      runner,
      storage: corruptTagsStorage,
      backupRoot: tmpDir,
      workspacesRoot: tmpDir,
      appDataRoot: tmpDir
    })
    await assert.rejects(
      () =>
        svcCorruptTags.deleteWorktree({
          worktreeId: 'r1::/ws/demo/wt-1',
          path: '/ws/demo/wt-1'
        }),
      /Corrupt tags\/pins store/i
    )
    await assert.rejects(
      () =>
        svcCorruptTags.batchDeleteWorktrees({
          environment: 'local',
          targets: [{ worktreeId: 'r1::/ws/demo/wt-1', path: '/ws/demo/wt-1' }]
        }),
      /Corrupt tags\/pins store/i
    )
    assert.equal(rmCalls.length, 0)

    // 4. P1 #8: Remote hostId leaking into a local scan/delete fails closed with host_mismatch
    remoteHostLeak = true
    await assert.rejects(
      () => svcPsFail.scanFast({ skipBackgroundScan: true }),
      /Host identity mismatch/i
    )
    await assert.rejects(
      () => svcPsFail.deleteWorktree({ worktreeId: 'r1::/ws/demo/wt-1', path: '/ws/demo/wt-1' }),
      /Host identity mismatch/i
    )
    assert.equal(rmCalls.length, 0)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('P0 #2 HygieneService.deleteWorktree uses shared lossless backup: refuses oversized/binary untracked dir files, diff failures, and identity mismatch before --force', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-del-lossless-'))
  const wtDir = path.join(tmpDir, 'wt-dirty')
  const backupDir = path.join(tmpDir, 'backups')
  try {
    await fsp.mkdir(path.join(wtDir, 'untracked-dir'), { recursive: true })
    await fsp.writeFile(path.join(wtDir, 'untracked-dir', 'big.txt'), 'a'.repeat(70 * 1024), 'utf8')

    const rmCalls: string[][] = []
    let failDiff = false
    let mismatchedId = false
    const runner: CommandRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [
              {
                id: mismatchedId ? 'r1::other-id' : `r1::${wtDir}`,
                repoId: 'r1',
                hostId: 'local',
                path: wtDir,
                branch: 'refs/heads/feat/dirty',
                isMainWorktree: false,
                displayName: 'wt-dirty'
              }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            worktrees: [
              {
                worktreeId: mismatchedId ? 'r1::other-id' : `r1::${wtDir}`,
                path: wtDir,
                status: 'inactive',
                hostId: 'local',
                agents: []
              }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'rm') {
          rmCalls.push([...args])
          return { ok: true, branchDeleted: false } as T
        }
        throw new Error(`Unexpected orca args: ${args.join(' ')}`)
      },
      async runGit(_cwd, args): Promise<CommandResult> {
        if (args.includes('status')) {
          return { stdout: ' M src/a.ts\n?? untracked-dir/\n', stderr: '', exitCode: 0 }
        }
        if (args[0] === 'diff') {
          if (failDiff) return { stdout: '', stderr: 'fatal: corrupt object', exitCode: 128 }
          return {
            stdout: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-1\n+2\n',
            stderr: '',
            exitCode: 0
          }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
      async openFolder() {
        return { ok: true, detail: 'ok' }
      }
    }

    const svc = new HygieneService({
      runner,
      storage: { async get() { return undefined }, async set() {} },
      backupRoot: backupDir,
      workspacesRoot: tmpDir,
      appDataRoot: tmpDir
    })

    // 1. Oversized file inside an untracked directory must refuse backup+delete before --force
    await assert.rejects(
      () =>
        svc.deleteWorktree({
          worktreeId: `r1::${wtDir}`,
          path: wtDir,
          backupPatchFirst: true
        }),
      /untracked-dir\/big\.txt.*64 KB/i
    )
    assert.equal(rmCalls.length, 0)

    // 2. git diff failure must refuse backup+delete before --force
    failDiff = true
    await assert.rejects(
      () =>
        svc.deleteWorktree({
          worktreeId: `r1::${wtDir}`,
          path: wtDir,
          backupPatchFirst: true
        }),
      /Failed to export lossless Git diff/i
    )
    assert.equal(rmCalls.length, 0)

    // 3. Worktree identity mismatch / missing from live list must refuse --force backup delete
    failDiff = false
    mismatchedId = true
    await assert.rejects(
      () =>
        svc.deleteWorktree({
          worktreeId: `r1::${wtDir}`,
          path: wtDir,
          backupPatchFirst: true
        }),
      /not found in live worktree list|Worktree identity mismatch/i
    )
    assert.equal(rmCalls.length, 0)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('Codex R2 P0 #1 + P1 #2 + P1 #5: missing ps row blocks delete/batch/archive/reintegrate, retry TOCTOU aborts before --force, and corrupt nested tags fail closed', async () => {
  const realGit = new NodeCommandRunner()
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-r2-svc-'))
  const wtDir = path.join(tmpDir, 'wt-real')
  const backupDir = path.join(tmpDir, 'backups')

  const mustGit = async (cwd: string, args: readonly string[]) => {
    const res = await realGit.runGit(cwd, args, 10_000)
    assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }

  try {
    await fsp.mkdir(wtDir, { recursive: true })
    await mustGit(wtDir, ['init'])
    await mustGit(wtDir, ['config', 'user.email', 'test@example.com'])
    await mustGit(wtDir, ['config', 'user.name', 'Test'])
    await mustGit(wtDir, ['config', 'core.autocrlf', 'false'])
    await fsp.writeFile(path.join(wtDir, 'app.txt'), 'v1\n', 'utf8')
    await mustGit(wtDir, ['add', 'app.txt'])
    await mustGit(wtDir, ['commit', '-m', 'init'])
    await mustGit(wtDir, ['branch', '-M', 'feat/r2'])

    // 1. Omitting target from `worktree ps` MUST fail closed across delete, batchDelete, archive, and reintegrate
    const rmOnOmittedPs: string[][] = []
    const omittedPsRunner: CommandRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [
              {
                id: 'r1::main',
                repoId: 'r1',
                hostId: 'local',
                path: path.join(tmpDir, 'main'),
                branch: 'refs/heads/main',
                isMainWorktree: true,
                displayName: 'main'
              },
              {
                id: 'r1::wt-real',
                repoId: 'r1',
                hostId: 'local',
                path: wtDir,
                branch: 'refs/heads/feat/r2',
                parentWorktreeId: 'r1::main',
                isMainWorktree: false,
                displayName: 'wt-real'
              }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return { worktrees: [] } as T // Both targets omitted from ps!
        }
        if (args[0] === 'worktree' && args[1] === 'rm') {
          rmOnOmittedPs.push([...args])
          return { ok: true } as T
        }
        return {} as T
      },
      runGit: (cwd, args, timeoutMs, options) => realGit.runGit(cwd, args, timeoutMs, options),
      async openFolder() {
        return { ok: true, detail: 'ok' }
      }
    }

    const omittedSvc = new HygieneService({
      runner: omittedPsRunner,
      storage: createMemoryStore(),
      backupRoot: backupDir,
      workspacesRoot: tmpDir,
      appDataRoot: tmpDir,
      retryDelayMs: 0,
      getLocale: () => 'en'
    })

    await assert.rejects(
      () => omittedSvc.deleteWorktree({ worktreeId: 'r1::wt-real', path: wtDir }),
      /occupancy unavailable|omitted from worktree ps/i
    )
    const batchOmitted = await omittedSvc.batchDeleteWorktrees({
      environment: 'local',
      targets: [{ worktreeId: 'r1::wt-real', path: wtDir }]
    })
    assert.equal(batchOmitted.succeeded, 0)
    assert.equal(batchOmitted.failed, 1)
    assert.match(batchOmitted.results[0].error ?? '', /occupancy unavailable|omitted from worktree ps/i)

    const archOmitted = await omittedSvc.archiveWorktreeById({
      worktreeId: 'r1::wt-real',
      backupPatch: false
    })
    assert.equal(archOmitted.ok, false)
    assert.match(archOmitted.detail, /occupancy unavailable|omitted from worktree ps/i)

    const reintPreviewOmitted = await omittedSvc.previewReintegrateWorktree('r1::wt-real')
    assert.equal(reintPreviewOmitted.ok, false)
    assert.equal(
      reintPreviewOmitted.blockedReasons.some((b) => /omitted from worktree ps/i.test(b.message)),
      true
    )
    assert.equal(rmOnOmittedPs.length, 0)

    // 2. Corrupt nested tags entry blocks single & batch delete fail-closed
    const corruptTagsStore = createMemoryStore()
    await corruptTagsStore.set(STORAGE_KEY_TAGS_PINS, {
      'r1::wt-real': { pinned: 'yes', tags: [] }
    })
    const corruptSvc = new HygieneService({
      runner: omittedPsRunner,
      storage: corruptTagsStore,
      backupRoot: backupDir,
      workspacesRoot: tmpDir,
      appDataRoot: tmpDir,
      getLocale: () => 'en'
    })
    await assert.rejects(
      () => corruptSvc.deleteWorktree({ worktreeId: 'r1::wt-real', path: wtDir }),
      (err: unknown) => (err as { code?: string })?.code === 'corrupt_storage'
    )
    await assert.rejects(
      () =>
        corruptSvc.batchDeleteWorktrees({
          environment: 'local',
          targets: [{ worktreeId: 'r1::wt-real', path: wtDir }]
        }),
      (err: unknown) => (err as { code?: string })?.code === 'corrupt_storage'
    )

    // 3. Real Git `deleteWorktree({ backupPatchFirst: true })` aborts before lock retry if worktree
    //    is mutated between 1st EBUSY attempt and retry attempt!
    await fsp.writeFile(path.join(wtDir, 'app.txt'), 'v2-backed-up\n', 'utf8')
    let rmAttempts = 0
    const retryRaceRunner: CommandRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [
              {
                id: 'r1::wt-real',
                repoId: 'r1',
                hostId: 'local',
                path: wtDir,
                branch: 'refs/heads/feat/r2',
                isMainWorktree: false,
                displayName: 'wt-real'
              }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            worktrees: [
              { worktreeId: 'r1::wt-real', path: wtDir, status: 'inactive', hostId: 'local', agents: [] }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'rm') {
          rmAttempts += 1
          if (rmAttempts === 1) {
            // Simulate user editing the already-modified file while Windows file lock retries!
            await fsp.writeFile(path.join(wtDir, 'app.txt'), 'v3-EDITED-DURING-RETRY\n', 'utf8')
            throw new Error('EBUSY: resource busy or locked')
          }
          return { ok: true, branchDeleted: false } as T
        }
        return {} as T
      },
      runGit: (cwd, args, timeoutMs, options) => realGit.runGit(cwd, args, timeoutMs, options),
      async openFolder() {
        return { ok: true, detail: 'ok' }
      }
    }
    const retryRaceSvc = new HygieneService({
      runner: retryRaceRunner,
      storage: createMemoryStore(),
      backupRoot: backupDir,
      workspacesRoot: tmpDir,
      appDataRoot: tmpDir,
      retryDelayMs: 0,
      getLocale: () => 'en'
    })
    await assert.rejects(
      () =>
        retryRaceSvc.deleteWorktree({
          worktreeId: 'r1::wt-real',
          path: wtDir,
          backupPatchFirst: true
        }),
      /changed between backup and removal/i
    )
    assert.equal(rmAttempts, 1, 'MUST NOT execute 2nd rm --force retry after file mutated')

    // 4. Real Git `MM` (staged + unstaged) tracked file MUST also be refused by deleteWorktree({ backupPatchFirst: true })
    await fsp.writeFile(path.join(wtDir, 'app.txt'), 'staged-edit\n', 'utf8')
    await mustGit(wtDir, ['add', 'app.txt'])
    await fsp.writeFile(path.join(wtDir, 'app.txt'), 'unstaged-edit\n', 'utf8')
    const rmBeforeDual = rmAttempts
    await assert.rejects(
      () =>
        retryRaceSvc.deleteWorktree({
          worktreeId: 'r1::wt-real',
          path: wtDir,
          backupPatchFirst: true
        }),
      /both staged index and unstaged/i
    )
    assert.equal(rmAttempts, rmBeforeDual, 'MM dual-state file must fail closed before rm --force')
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('Codex R3 P1 #2: per-item batchDelete re-checks live ps/pin mid-batch, and archiveWorktreeById aborts if target turns working during pending save', async () => {
  // 1. batchDeleteWorktrees: wt-2 turns `working` AFTER wt-1 is deleted -> MUST refuse wt-2 via fresh per-item `worktree ps`!
  let wt1Deleted = false
  const batchRmCalls: string[][] = []
  const midBatchRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            ...(wt1Deleted
              ? []
              : [
                  {
                    id: 'r1::wt-1',
                    repoId: 'r1',
                    hostId: 'local',
                    path: 'C:/ws/r1/wt-1',
                    branch: 'refs/heads/feat/1',
                    isMainWorktree: false,
                    displayName: 'wt-1'
                  }
                ]),
            {
              id: 'r1::wt-2',
              repoId: 'r1',
              hostId: 'local',
              path: 'C:/ws/r1/wt-2',
              branch: 'refs/heads/feat/2',
              isMainWorktree: false,
              displayName: 'wt-2'
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          worktrees: [
            { worktreeId: 'r1::wt-1', path: 'C:/ws/r1/wt-1', status: 'inactive', hostId: 'local', agents: [] },
            {
              worktreeId: 'r1::wt-2',
              path: 'C:/ws/r1/wt-2',
              status: wt1Deleted ? 'working' : 'inactive',
              hostId: 'local',
              agents: wt1Deleted ? [{ agentType: 'codex', state: 'working' }] : []
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        batchRmCalls.push([...args])
        if (args.includes('id:r1::wt-1')) {
          wt1Deleted = true
        }
        return { branchDeleted: true } as T
      }
      return {} as T
    },
    async runGit(): Promise<CommandResult> {
      return { stdout: '## feat...origin/main\n', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }
  const midBatchSvc = new HygieneService({
    runner: midBatchRunner,
    storage: createMemoryStore(),
    retryDelayMs: 0,
    getLocale: () => 'en'
  })
  const midBatchRes = await midBatchSvc.batchDeleteWorktrees({
    environment: 'local',
    targets: [
      { worktreeId: 'r1::wt-1', path: 'C:/ws/r1/wt-1' },
      { worktreeId: 'r1::wt-2', path: 'C:/ws/r1/wt-2' }
    ]
  })
  assert.equal(midBatchRes.succeeded, 1)
  assert.equal(midBatchRes.failed, 1)
  assert.equal(batchRmCalls.length, 1, 'wt-2 turned working mid-batch and MUST NOT be removed')
  assert.match(midBatchRes.results[1].error ?? '', /working|occupied/i)

  // 2. archiveWorktreeById: target is idle initially, then turns `working` right after `pending: true` is saved ->
  //    in-lock post-pending verification MUST abort before `orca worktree rm` and roll back pending record!
  let psPollCount = 0
  const archRmCalls: string[][] = []
  const archStore = createMemoryStore()
  const archRaceRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            {
              id: 'r1::wt-arch',
              repoId: 'r1',
              hostId: 'local',
              path: 'C:/ws/r1/wt-arch',
              branch: 'refs/heads/feat/arch',
              isMainWorktree: false,
              displayName: 'wt-arch'
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        psPollCount += 1
        // Poll 1 (pre-lock) + Poll 2 (lock start) = inactive; Poll 3 (post-pending pre-rm!) = working!
        const working = psPollCount >= 3
        return {
          worktrees: [
            {
              worktreeId: 'r1::wt-arch',
              path: 'C:/ws/r1/wt-arch',
              status: working ? 'working' : 'inactive',
              hostId: 'local',
              agents: working ? [{ agentType: 'claude', state: 'working' }] : []
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        archRmCalls.push([...args])
        return { ok: true } as T
      }
      return {} as T
    },
    async runGit(_cwd, args): Promise<CommandResult> {
      if (args[0] === 'rev-parse') {
        return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/feat/arch\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }
  const archRaceSvc = new HygieneService({
    runner: archRaceRunner,
    storage: archStore,
    getLocale: () => 'en'
  })
  const archRaceRes = await archRaceSvc.archiveWorktreeById({
    worktreeId: 'r1::wt-arch',
    backupPatch: false
  })
  assert.equal(archRaceRes.ok, false)
  assert.match(archRaceRes.detail, /became active \(working\)/i)
  assert.equal(archRmCalls.length, 0, 'MUST NOT call orca worktree rm when target turned working after pending save')
  assert.deepEqual(await archStore.get('hygiene.archiveBox.v1'), [])

  // 3. Codex R4 P1 #2: `worktree list` returning branch `old -> new -> new` inside archiveWorktreeById
  //    MUST fail closed before `orca worktree rm` (never archive `new` under `old`)!
  let listBranchPoll = 0
  const branchDriftRmCalls: string[][] = []
  const branchDriftRunner: CommandRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'worktree' && args[1] === 'list') {
        listBranchPoll += 1
        return {
          worktrees: [
            {
              id: 'r1::wt-drift',
              repoId: 'r1',
              hostId: 'local',
              path: 'C:/ws/r1/wt-drift',
              branch: listBranchPoll === 1 ? 'refs/heads/feat/old' : 'refs/heads/feat/new',
              isMainWorktree: false,
              displayName: 'wt-drift'
            }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          worktrees: [
            { worktreeId: 'r1::wt-drift', path: 'C:/ws/r1/wt-drift', status: 'inactive', hostId: 'local', agents: [] }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'rm') {
        branchDriftRmCalls.push([...args])
        return { ok: true } as T
      }
      return {} as T
    },
    async runGit(_cwd, args): Promise<CommandResult> {
      if (args[0] === 'rev-parse') {
        return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/feat/new\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async openFolder() {
      return { ok: true, detail: 'ok' }
    }
  }
  const branchDriftSvc = new HygieneService({
    runner: branchDriftRunner,
    storage: createMemoryStore(),
    getLocale: () => 'en'
  })
  const driftRes = await branchDriftSvc.archiveWorktreeById({
    worktreeId: 'r1::wt-drift',
    backupPatch: false
  })
  assert.equal(driftRes.ok, false)
  assert.match(driftRes.detail, /branch changed before archiving/i)
  assert.equal(branchDriftRmCalls.length, 0)

  // 4. Codex R4 P2: pinned worktree is also protected from single deleteWorktree until unpinned
  const pinStore = createMemoryStore()
  await pinStore.set(STORAGE_KEY_TAGS_PINS, {
    'r1::wt-drift': { tags: ['keep'], pinned: true, updatedAt: 100 }
  })
  const pinDelSvc = new HygieneService({
    runner: branchDriftRunner,
    storage: pinStore,
    getLocale: () => 'en'
  })
  await assert.rejects(
    () => pinDelSvc.deleteWorktree({ worktreeId: 'r1::wt-drift', path: 'C:/ws/r1/wt-drift' }),
    /Pinned/i
  )
  assert.equal(branchDriftRmCalls.length, 0)

  // 5. Codex R5 P0: HygieneService.deleteWorktree({ backupPatchFirst: true }) MUST fail closed
  //    on tracked `probe-dir/note.txt` + untracked `"probe-dir\\note.txt"` and NEVER call `rm --force`!
  const realGit = new NodeCommandRunner()
  const bslashRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-r5-del-bslash-'))
  const bslashWt = path.join(bslashRoot, 'wt')
  const bslashBackup = path.join(bslashRoot, 'backups')
  try {
    await fsp.mkdir(path.join(bslashWt, 'probe-dir'), { recursive: true })
    await fsp.writeFile(path.join(bslashWt, 'probe-dir', 'note.txt'), 'tracked-v2\n', 'utf8')
    const bslashRmCalls: string[][] = []
    const bslashRunner: CommandRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [
              {
                id: 'r1::bslash',
                repoId: 'r1',
                hostId: 'local',
                path: bslashWt,
                branch: 'refs/heads/feat/bslash',
                isMainWorktree: false,
                displayName: 'bslash'
              }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            worktrees: [
              { worktreeId: 'r1::bslash', path: bslashWt, status: 'inactive', hostId: 'local', agents: [] }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'rm') {
          bslashRmCalls.push([...args])
          return { ok: true } as T
        }
        return {} as T
      },
      async runGit(cwd, args, timeoutMs, options): Promise<CommandResult> {
        if (args.includes('status')) {
          return {
            stdout: ' M probe-dir/note.txt\n?? "probe-dir\\\\note.txt"\n',
            stderr: '',
            exitCode: 0
          }
        }
        return realGit.runGit(cwd, args, timeoutMs, options)
      },
      async openFolder() {
        return { ok: true, detail: 'ok' }
      }
    }
    const bslashSvc = new HygieneService({
      runner: bslashRunner,
      storage: createMemoryStore(),
      backupRoot: bslashBackup,
      workspacesRoot: bslashRoot,
      appDataRoot: bslashRoot,
      getLocale: () => 'en'
    })
    await assert.rejects(
      () =>
        bslashSvc.deleteWorktree({
          worktreeId: 'r1::bslash',
          path: bslashWt,
          backupPatchFirst: true
        }),
      /Unsafe Git path.*probe-dir\\+note\.txt.*backslash/i
    )
    assert.equal(bslashRmCalls.length, 0, 'deleteWorktree MUST NEVER call rm --force on literal backslash path')

    // 6. Codex R6 P0: HygieneService.deleteWorktree({ backupPatchFirst: true }) MUST fail closed
    //    on leading U+00A0 NBSP (`\u00A0tsconfig.json`), pure-whitespace (`"   "`), and raw -z invalid UTF-8 bytes!
    await fsp.writeFile(path.join(bslashWt, 'tsconfig.json'), '{"strict":true}\n', 'utf8')
    const r6Cases: Array<{ statusRes: CommandResult; expectRe: RegExp }> = [
      {
        statusRes: {
          stdout: ' M tsconfig.json\0?? \u00A0tsconfig.json\0',
          stdoutBuffer: Buffer.from(' M tsconfig.json\0?? \u00A0tsconfig.json\0', 'utf8'),
          stderr: '',
          exitCode: 0
        },
        expectRe: /Unsafe Git path.*whitespace/i
      },
      {
        statusRes: {
          stdout: '??    \0',
          stdoutBuffer: Buffer.from('??    \0', 'utf8'),
          stderr: '',
          exitCode: 0
        },
        expectRe: /Unsafe Git path.*whitespace/i
      },
      {
        statusRes: {
          stdout: '?? \ufffd\ufffd\0',
          stdoutBuffer: Buffer.from([0x3f, 0x3f, 0x20, 0xff, 0xfe, 0x00]),
          stderr: '',
          exitCode: 0
        },
        expectRe: /Unsafe Git path.*invalid UTF-8/i
      },
      {
        statusRes: {
          stdout: ' M tsconfig.json\0?? \uFEFFtsconfig.json\0',
          stdoutBuffer: Buffer.concat([
            Buffer.from(' M tsconfig.json\0', 'utf8'),
            Buffer.from('3f3f20efbbbf7473636f6e6669672e6a736f6e00', 'hex')
          ]),
          stderr: '',
          exitCode: 0
        },
        expectRe: /Unsafe Git path.*whitespace/i
      }
    ]
    for (const tc of r6Cases) {
      const r6RmCalls: string[][] = []
      const r6Svc = new HygieneService({
        runner: {
          async runOrcaJson<T>(args: readonly string[]): Promise<T> {
            if (args[0] === 'worktree' && args[1] === 'list') {
              return {
                worktrees: [
                  {
                    id: 'r1::bslash',
                    repoId: 'r1',
                    hostId: 'local',
                    path: bslashWt,
                    branch: 'refs/heads/feat/bslash',
                    isMainWorktree: false,
                    displayName: 'bslash'
                  }
                ]
              } as T
            }
            if (args[0] === 'worktree' && args[1] === 'ps') {
              return {
                worktrees: [
                  { worktreeId: 'r1::bslash', path: bslashWt, status: 'inactive', hostId: 'local', agents: [] }
                ]
              } as T
            }
            if (args[0] === 'worktree' && args[1] === 'rm') {
              r6RmCalls.push([...args])
              return { ok: true } as T
            }
            return {} as T
          },
          async runGit(cwd, args, timeoutMs, options): Promise<CommandResult> {
            if (args.includes('status')) return tc.statusRes
            return realGit.runGit(cwd, args, timeoutMs, options)
          },
          async openFolder() {
            return { ok: true, detail: 'ok' }
          }
        },
        storage: createMemoryStore(),
        backupRoot: bslashBackup,
        workspacesRoot: bslashRoot,
        appDataRoot: bslashRoot,
        getLocale: () => 'en'
      })
      await assert.rejects(
        () =>
          r6Svc.deleteWorktree({
            worktreeId: 'r1::bslash',
            path: bslashWt,
            backupPatchFirst: true
          }),
        tc.expectRe
      )
      assert.equal(r6RmCalls.length, 0)
    }
  } finally {
    await fsp.rm(bslashRoot, { recursive: true, force: true })
  }
})
