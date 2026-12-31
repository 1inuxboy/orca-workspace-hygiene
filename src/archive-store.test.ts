import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  type ArchivedWorktreeEntry,
  archiveWorktree,
  exportLosslessDirtyPatch,
  loadArchivedWorktrees,
  loadArchivedWorktreesStrict,
  MAX_ARCHIVE_ENTRIES,
  parsePorcelainStatusZBytes,
  removeArchiveEntry,
  restoreArchivedWorktree,
  sanitizeArchiveBox,
  saveArchivedWorktrees,
  type SimpleKeyValueStore,
  STORAGE_KEY_ARCHIVE_BOX,
  validateGitRelativePath,
  verifyIsolatedPatchReplay
} from './archive-store.ts'
import { type CommandResult, NodeCommandRunner } from './cli.ts'

function createMemoryStore(): SimpleKeyValueStore & { dump(): Record<string, unknown> } {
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

test('archiveWorktree refuses main root, working, remote, detached HEAD, and dirty without backupPatch', async () => {
  const storage = createMemoryStore()
  const calls: string[][] = []
  const runner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      calls.push([...args])
      return {} as T
    },
    async runGit(_cwd: string, args: readonly string[]): Promise<CommandResult> {
      if (args[0] === 'rev-parse') return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/feat/a\n', stderr: '', exitCode: 0 }
      if (args.includes('status')) return { stdout: ' M src/index.ts\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
  }

  const base = {
    worktreeId: 'repo-1::/ws/demo/feat-a',
    repoId: 'repo-1',
    repoName: 'demo',
    path: '/ws/demo/feat-a',
    branch: 'feat/a',
    displayName: 'feat-a',
    isMainWorktree: false,
    isWorking: false
  }

  const mainRes = await archiveWorktree({ ...base, isMainWorktree: true }, { storage, runner })
  assert.equal(mainRes.ok, false)
  assert.match(mainRes.detail, /main repository root/i)

  const workingRes = await archiveWorktree({ ...base, isWorking: true }, { storage, runner })
  assert.equal(workingRes.ok, false)
  assert.match(workingRes.detail, /active worktree/i)

  const remoteRes = await archiveWorktree({ ...base, isRemote: true }, { storage, runner })
  assert.equal(remoteRes.ok, false)
  assert.match(remoteRes.detail, /local worktrees/i)

  for (const badBranch of ['', '(detached)', 'HEAD', '   ']) {
    const detachedRes = await archiveWorktree({ ...base, branch: badBranch }, { storage, runner })
    assert.equal(detachedRes.ok, false)
    assert.match(detachedRes.detail, /detached/i)
  }

  const dirtyNoBackup = await archiveWorktree(
    { ...base, dirtyCount: 1, backupPatch: false },
    { storage, runner }
  )
  assert.equal(dirtyNoBackup.ok, false)
  assert.match(dirtyNoBackup.detail, /uncommitted changes/i)

  assert.equal(calls.length, 0, 'blocked archive attempts must never invoke orca worktree rm')
  assert.deepEqual(await loadArchivedWorktrees(storage), [])
})

test('archiveWorktree preserves branch (NEVER --delete-branch), persists metadata, and restores + removes cleanly', async () => {
  const storage = createMemoryStore()
  const orcaCalls: string[][] = []
  const nowTs = Date.UTC(2026, 11, 31, 6, 0, 0)

  const runner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      orcaCalls.push([...args])
      if (args[0] === 'worktree' && args[1] === 'rm') {
        return { ok: true, branchDeleted: false } as T
      }
      if (args[0] === 'worktree' && args[1] === 'create') {
        return {
          worktree: {
            id: 'repo-1::/ws/demo/feat-archive-restored',
            path: '/ws/demo/feat-archive-restored',
            branch: 'refs/heads/feat/archive-me'
          }
        } as T
      }
      return {} as T
    },
    async runGit(_cwd: string, args: readonly string[]): Promise<CommandResult> {
      if (args[0] === 'rev-parse') {
        return { stdout: 'deadbeef1234567890deadbeef1234567890dead\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/feat/archive-me\n', stderr: '', exitCode: 0 }
      }
      if (args.includes('status')) return { stdout: '', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
  }

  const archived = await archiveWorktree(
    {
      worktreeId: 'repo-1::/ws/demo/feat-archive',
      repoName: 'demo',
      repoRootPath: '/repos/demo',
      path: '/ws/demo/feat-archive',
      branch: 'refs/heads/feat/archive-me',
      displayName: 'feat-archive',
      parentWorktreeId: 'repo-1::/repos/demo',
      isMainWorktree: false,
      isWorking: false,
      note: 'Paused while reviewing PR'
    },
    { storage, runner, now: () => nowTs }
  )

  assert.equal(archived.ok, true)
  assert.ok(archived.entry)
  assert.equal(archived.entry.repoId, 'repo-1')
  assert.equal(archived.entry.branch, 'feat/archive-me')
  assert.equal(archived.entry.headSha, 'deadbeef1234567890deadbeef1234567890dead')
  assert.equal(archived.entry.parentWorktreeId, 'repo-1::/repos/demo')
  assert.equal(archived.entry.note, 'Paused while reviewing PR')
  assert.equal(archived.entry.patchPath, null)
  assert.equal(archived.entry.hadDirtyChanges, false)
  assert.equal(archived.entry.archivedAt, nowTs)

  assert.equal(orcaCalls.length, 1)
  assert.deepEqual(orcaCalls[0], [
    'worktree',
    'rm',
    '--worktree',
    'id:repo-1::/ws/demo/feat-archive',
    '--environment',
    'local',
    '--json'
  ])
  assert.equal(orcaCalls[0].includes('--delete-branch'), false, 'archive must NEVER pass --delete-branch')
  assert.equal(orcaCalls[0].includes('--force'), false, 'clean archive does not need --force')

  const loaded = await loadArchivedWorktrees(storage)
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, archived.entry.id)

  const restored = await restoreArchivedWorktree(
    { archiveId: archived.entry.id, newName: 'feat-archive-restored' },
    { storage, runner }
  )
  assert.equal(restored.ok, true)
  assert.equal(restored.restoredPath, '/ws/demo/feat-archive-restored')
  assert.equal(restored.branch, 'feat/archive-me')
  assert.equal(restored.patchReapplied, false)
  assert.equal(restored.patchWarning, null)

  assert.equal(orcaCalls.length, 2)
  assert.deepEqual(orcaCalls[1], [
    'worktree',
    'create',
    '--name',
    'feat-archive-restored',
    '--environment',
    'local',
    '--repo',
    'id:repo-1',
    '--branch',
    'feat/archive-me',
    '--base-branch',
    'feat/archive-me',
    '--parent-worktree',
    'worktree:repo-1::/repos/demo',
    '--json'
  ])

  assert.deepEqual(await loadArchivedWorktrees(storage), [])
})

test('archiveWorktree backs up dirty .patch before rm --force and preserves backup on rm failure', async () => {
  const realGit = new NodeCommandRunner()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-arch-rmfail-'))
  const wtDir = path.join(tmpRoot, 'dirty-wt')
  const backupRoot = path.join(tmpRoot, 'backups')
  const mustGit = async (cwd: string, args: readonly string[]) => {
    const res = await realGit.runGit(cwd, args, 10_000)
    assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }

  try {
    await fsp.mkdir(path.join(wtDir, 'src'), { recursive: true })
    await mustGit(wtDir, ['init'])
    await mustGit(wtDir, ['config', 'user.email', 'test@example.com'])
    await mustGit(wtDir, ['config', 'user.name', 'Test'])
    await mustGit(wtDir, ['config', 'core.autocrlf', 'false'])
    await fsp.writeFile(path.join(wtDir, 'src', 'app.ts'), 'old\n', 'utf8')
    await mustGit(wtDir, ['add', '.'])
    await mustGit(wtDir, ['commit', '-m', 'init'])
    await mustGit(wtDir, ['branch', '-M', 'feat/dirty-work'])
    await fsp.writeFile(path.join(wtDir, 'src', 'app.ts'), 'new\n', 'utf8')

    const storage = createMemoryStore()
    const orcaCalls: string[][] = []
    let failRm = true

    const runner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        orcaCalls.push([...args])
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [{ id: `repo-2::${wtDir}`, path: wtDir }]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'rm' && failRm) {
          throw new Error('EBUSY locked by editor')
        }
        return { ok: true, branchDeleted: false } as T
      },
      runGit: (
        cwd: string,
        args: readonly string[],
        timeoutMs?: number,
        options?: { wslDistro?: string | null; stdin?: string | Uint8Array; rawStdout?: boolean }
      ) => realGit.runGit(cwd, args, timeoutMs, options)
    }

    const failedArchive = await archiveWorktree(
      {
        worktreeId: `repo-2::${wtDir}`,
        repoId: 'repo-2',
        repoName: 'demo',
        path: wtDir,
        branch: 'feat/dirty-work',
        displayName: 'dirty-wt',
        isMainWorktree: false,
        isWorking: false,
        dirtyCount: 1,
        backupRoot
      },
      { storage, runner, now: () => 1_700_000_000_000 }
    )

    assert.equal(failedArchive.ok, false)
    assert.equal(failedArchive.entry, null)
    assert.ok(failedArchive.patchPath, 'patch path must still be returned when rm fails')
    const statPatch = await fsp.stat(failedArchive.patchPath)
    assert.equal(statPatch.isFile(), true)
    const rmCalls = orcaCalls.filter((c) => c[0] === 'worktree' && c[1] === 'rm')
    assert.equal(rmCalls[0].includes('--force'), true)
    assert.equal(rmCalls[0].includes('--delete-branch'), false)
    assert.deepEqual(await loadArchivedWorktrees(storage), [], 'confirmed still-present on-disk failed rm must roll back pending entry')

    // Retry succeeds
    failRm = false
    const okArchive = await archiveWorktree(
      {
        worktreeId: `repo-2::${wtDir}`,
        repoId: 'repo-2',
        repoName: 'demo',
        path: wtDir,
        branch: 'feat/dirty-work',
        displayName: 'dirty-wt',
        isMainWorktree: false,
        isWorking: false,
        dirtyCount: 1,
        backupRoot
      },
      { storage, runner, now: () => 1_700_000_001_000 }
    )

    assert.equal(okArchive.ok, true, okArchive.detail)
    assert.ok(okArchive.entry)
    assert.equal(okArchive.entry.hadDirtyChanges, true)
    assert.ok(okArchive.entry.patchPath)
    const finalRmCalls = orcaCalls.filter((c) => c[0] === 'worktree' && c[1] === 'rm')
    assert.equal(finalRmCalls[1].includes('--delete-branch'), false)
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('restoreArchivedWorktree runs git apply --check before apply and never fails restore on patch conflict or missing parent', async () => {
  const storage = createMemoryStore()
  const entry: ArchivedWorktreeEntry = {
    id: 'arch-1',
    originalWorktreeId: 'repo-3::/ws/demo/feat-x',
    repoId: 'repo-3',
    repoName: 'demo',
    repoRootPath: '/repos/demo',
    originalPath: '/ws/demo/feat-x',
    branch: 'feat/x',
    headSha: 'aaa111',
    parentWorktreeId: 'repo-3::/ws/demo/deleted-parent',
    displayName: 'feat-x',
    note: null,
    archivedAt: 1_700_000_000_000,
    patchPath: '/tmp/backups/feat-x.patch',
    hadDirtyChanges: true,
    environment: 'local'
  }
  await saveArchivedWorktrees(storage, [entry])

  const orcaCalls: string[][] = []
  const gitCalls: string[][] = []

  const runner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      orcaCalls.push([...args])
      if (args.includes('--parent-worktree')) {
        throw new Error('Parent worktree not found')
      }
      return { path: '/ws/demo/feat-x-new', branch: 'feat/x' } as T
    },
    async runGit(_cwd: string, args: readonly string[]): Promise<CommandResult> {
      gitCalls.push([...args])
      if (args[0] === 'apply' && args[1] === '--check') {
        return { stdout: '', stderr: 'error: patch failed: src/a.ts:1', exitCode: 1 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
  }

  const res = await restoreArchivedWorktree(
    { archiveId: 'arch-1', reapplyPatch: true },
    {
      storage,
      runner,
      readPatchFile: async () => 'diff --git a/src/a.ts b/src/a.ts\n'
    }
  )

  assert.equal(res.ok, true, 'patch conflict must NOT fail worktree restore')
  assert.equal(res.restoredPath, '/ws/demo/feat-x-new')
  assert.equal(res.patchReapplied, false)
  assert.ok(res.patchWarning && /patch check failed/i.test(res.patchWarning))
  assert.equal(orcaCalls.length, 2, 'should retry with --no-parent when saved parent no longer exists')
  assert.equal(orcaCalls[1].includes('--no-parent'), true)
  assert.deepEqual(gitCalls, [['apply', '--check', '-']])
  // P1 #7: Retain archive entry when patch re-application fails so user never loses backup pointer.
  const retained = await loadArchivedWorktrees(storage)
  assert.equal(retained.length, 1)
  assert.equal(retained[0].id, 'arch-1')
})

test('real temp git repo: archive dirty tracked + untracked changes to .patch, restore checkout, and reapply cleanly', async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'hygiene-archive-real-'))
  const repoDir = path.join(tempRoot, 'repo')
  const wtDir = path.join(tempRoot, 'wt-feat')
  const restoredDir = path.join(tempRoot, 'wt-restored')
  const backupDir = path.join(tempRoot, 'backups')

  const realGit = new NodeCommandRunner()
  const git = async (cwd: string, args: readonly string[]) => {
    const res = await realGit.runGit(cwd, args, 15_000)
    assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res
  }

  try {
    await fsp.mkdir(repoDir, { recursive: true })
    await git(repoDir, ['init', '-b', 'main'])
    await git(repoDir, ['config', 'user.email', 'test@example.com'])
    await git(repoDir, ['config', 'user.name', 'Test User'])
    await fsp.writeFile(path.join(repoDir, 'app.txt'), 'line 1\nline 2\n', 'utf8')
    await git(repoDir, ['add', 'app.txt'])
    await git(repoDir, ['commit', '-m', 'init'])

    await git(repoDir, ['worktree', 'add', '-b', 'feat/soft-archive', wtDir, 'main'])
    await fsp.writeFile(path.join(wtDir, 'app.txt'), 'line 1\nline 2 modified\n', 'utf8')
    await fsp.writeFile(path.join(wtDir, 'notes.txt'), 'untracked draft\n', 'utf8')

    const storage = createMemoryStore()
    const runner = {
      runGit: (
        cwd: string,
        args: readonly string[],
        timeoutMs?: number,
        options?: { wslDistro?: string | null; stdin?: string }
      ) => realGit.runGit(cwd, args, timeoutMs, options),
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        if (args[0] === 'worktree' && args[1] === 'rm') {
          assert.equal(args.includes('--delete-branch'), false)
          await git(repoDir, ['worktree', 'remove', '--force', wtDir])
          return { ok: true, branchDeleted: false } as T
        }
        if (args[0] === 'worktree' && args[1] === 'create') {
          const branchIdx = args.indexOf('--branch')
          const branchName = args[branchIdx + 1]
          await git(repoDir, ['worktree', 'add', restoredDir, branchName])
          return { worktree: { path: restoredDir, branch: branchName } } as T
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      }
    }

    const archived = await archiveWorktree(
      {
        worktreeId: `repo-real::${wtDir}`,
        repoId: 'repo-real',
        repoName: 'repo',
        repoRootPath: repoDir,
        path: wtDir,
        branch: 'feat/soft-archive',
        displayName: 'wt-feat',
        isMainWorktree: false,
        isWorking: false,
        backupPatch: true,
        backupRoot: backupDir
      },
      { storage, runner, now: () => 1_700_000_123_000 }
    )

    assert.equal(archived.ok, true)
    assert.ok(archived.entry)
    assert.ok(archived.patchPath)
    assert.equal(archived.entry.hadDirtyChanges, true)

    // Verify branch still exists even after checkout was removed.
    const branchCheck = await git(repoDir, ['branch', '--list', 'feat/soft-archive'])
    assert.match(branchCheck.stdout, /feat\/soft-archive/)

    // Restore and reapply saved patch.
    const restored = await restoreArchivedWorktree(
      { archiveId: archived.entry.id, reapplyPatch: true },
      { storage, runner }
    )
    assert.equal(restored.ok, true)
    assert.equal(restored.patchReapplied, true)
    assert.equal(restored.patchWarning, null)
    assert.equal(restored.restoredPath, restoredDir)

    const restoredApp = (await fsp.readFile(path.join(restoredDir, 'app.txt'), 'utf8')).replace(/\r\n/g, '\n')
    const restoredNotes = (await fsp.readFile(path.join(restoredDir, 'notes.txt'), 'utf8')).replace(/\r\n/g, '\n')
    assert.equal(restoredApp, 'line 1\nline 2 modified\n')
    assert.equal(restoredNotes, 'untracked draft\n')
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true })
  }
})

test('archiveWorktree aborts cleanly if writePatchFile fails, and restoreArchivedWorktree honors reapplyPatch=false', async () => {
  const storage = createMemoryStore()
  const orcaCalls: string[][] = []
  const gitCalls: string[][] = []

  const runner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      orcaCalls.push([...args])
      if (args[0] === 'worktree' && args[1] === 'create') {
        return { path: '/ws/demo/restored-no-patch', branch: 'feat/p' } as T
      }
      return { ok: true } as T
    },
    async runGit(_cwd: string, args: readonly string[]): Promise<CommandResult> {
      gitCalls.push([...args])
      if (args[0] === 'rev-parse') return { stdout: '9999aaaa9999aaaa9999aaaa9999aaaa9999aaaa\n', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/feat/p\n', stderr: '', exitCode: 0 }
      if (args.includes('status')) return { stdout: ' M file.ts\n', stderr: '', exitCode: 0 }
      if (args[0] === 'diff') return { stdout: 'diff --git a/file.ts b/file.ts\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
  }

  const writeFail = await archiveWorktree(
    {
      worktreeId: 'repo-9::/ws/demo/feat-p',
      repoName: 'demo',
      path: '/ws/demo/feat-p',
      branch: 'feat/p',
      displayName: 'feat-p',
      isMainWorktree: false,
      isWorking: false,
      backupPatch: true
    },
    {
      storage,
      runner,
      writePatchFile: async () => {
        throw new Error('ENOSPC no space left on device')
      }
    }
  )

  assert.equal(writeFail.ok, false)
  assert.match(writeFail.detail, /archive aborted/i)
  assert.equal(orcaCalls.length, 0, 'must not call orca worktree rm if patch write fails')

  // Save an entry with patchPath and restore with reapplyPatch: false
  await saveArchivedWorktrees(storage, [
    {
      id: 'arch-skip-patch',
      originalWorktreeId: 'repo-9::/ws/demo/feat-p',
      repoId: 'repo-9',
      repoName: 'demo',
      repoRootPath: '/repos/demo',
      originalPath: '/ws/demo/feat-p',
      branch: 'feat/p',
      headSha: '9999aaaa',
      parentWorktreeId: null,
      displayName: 'feat-p',
      note: null,
      archivedAt: 1000,
      patchPath: '/tmp/backups/feat-p.patch',
      hadDirtyChanges: true,
      environment: 'local'
    }
  ])

  gitCalls.length = 0
  const restored = await restoreArchivedWorktree(
    { archiveId: 'arch-skip-patch', reapplyPatch: false },
    { storage, runner }
  )
  assert.equal(restored.ok, true)
  assert.equal(restored.patchReapplied, false)
  assert.equal(restored.patchWarning, null)
  assert.equal(gitCalls.length, 0, 'reapplyPatch=false must not invoke git apply')
})

test('sanitizeArchiveBox and removeArchiveEntry filter invalid entries, dedupe, and sort newest-first', async () => {
  const storage = createMemoryStore()
  await storage.set(STORAGE_KEY_ARCHIVE_BOX, [
    null,
    { id: 'bad-missing-branch', originalWorktreeId: 'x', originalPath: '/x' },
    {
      id: 'older',
      originalWorktreeId: 'r::/a',
      originalPath: '/a',
      branch: 'refs/heads/feat/old',
      archivedAt: 100
    },
    {
      id: 'newer',
      originalWorktreeId: 'r::/b',
      originalPath: '/b',
      branch: 'feat/new',
      archivedAt: 500
    },
    {
      id: 'newer',
      originalWorktreeId: 'r::/dup',
      originalPath: '/dup',
      branch: 'feat/dup',
      archivedAt: 999
    }
  ])

  const loaded = await loadArchivedWorktrees(storage)
  assert.equal(loaded.length, 2)
  assert.equal(loaded[0].id, 'newer')
  assert.equal(loaded[1].id, 'older')
  assert.equal(loaded[1].branch, 'feat/old')
  assert.deepEqual(sanitizeArchiveBox('not-an-array'), [])

  // Corrupt storage MUST cause removeArchiveEntry to fail closed instead of silently dropping entries.
  await assert.rejects(() => removeArchiveEntry(storage, 'older'), /Corrupt archive box/i)

  // With valid storage entries, removeArchiveEntry deletes cleanly and handles missing IDs.
  await storage.set(STORAGE_KEY_ARCHIVE_BOX, loaded)
  const removed = await removeArchiveEntry(storage, 'older')
  assert.equal(removed.ok, true)
  assert.equal(removed.removed, true)
  assert.equal(removed.entries.length, 1)
  assert.equal(removed.entries[0].id, 'newer')

  const missing = await removeArchiveEntry(storage, 'does-not-exist')
  assert.equal(missing.ok, true)
  assert.equal(missing.removed, false)
  assert.equal(missing.entries.length, 1)
})

test('archiveWorktree fails closed on git status error, empty dirty patch, and binary or >64KB untracked files (never calls rm --force)', async () => {
  const storage = createMemoryStore()
  const rmCalls: string[][] = []

  // 1. Failed git status must fail closed before invoking orca worktree rm
  const failingStatusRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      rmCalls.push([...args])
      return {} as T
    },
    async runGit(_cwd: string, args: readonly string[]): Promise<CommandResult> {
      if (args[0] === 'rev-parse') return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/feat/broken\n', stderr: '', exitCode: 0 }
      if (args.includes('status')) return { stdout: '', stderr: 'fatal: not a git repository', exitCode: 128 }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
  }
  const statusFailRes = await archiveWorktree(
    {
      worktreeId: 'repo-s::/ws/demo/broken',
      repoName: 'demo',
      path: '/ws/demo/broken',
      branch: 'feat/broken',
      displayName: 'broken',
      isMainWorktree: false,
      isWorking: false
    },
    { storage, runner: failingStatusRunner }
  )
  assert.equal(statusFailRes.ok, false)
  assert.match(statusFailRes.detail, /status/i)
  assert.equal(rmCalls.length, 0)

  // 2. Dirty worktree that yields an empty patch must refuse archiving (NEVER rm --force without backup)
  const emptyPatchRunner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      rmCalls.push([...args])
      return {} as T
    },
    async runGit(_cwd: string, args: readonly string[]): Promise<CommandResult> {
      if (args[0] === 'rev-parse') return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/feat/empty-diff\n', stderr: '', exitCode: 0 }
      if (args.includes('status')) return { stdout: ' M src/a.ts\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
  }
  const emptyPatchRes = await archiveWorktree(
    {
      worktreeId: 'repo-s::/ws/demo/empty-diff',
      repoName: 'demo',
      path: '/ws/demo/empty-diff',
      branch: 'feat/empty-diff',
      displayName: 'empty-diff',
      isMainWorktree: false,
      isWorking: false
    },
    { storage, runner: emptyPatchRunner }
  )
  assert.equal(emptyPatchRes.ok, false)
  assert.match(emptyPatchRes.detail, /empty \.patch/i)
  assert.equal(rmCalls.length, 0)

  // 3. Binary untracked file & >64KB untracked file must both refuse archiving naming the skipped file
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-archive-guard-'))
  try {
    await fsp.writeFile(path.join(tmpRoot, 'blob.bin'), 'PNG\0BINARY\0DATA', 'utf8')
    await fsp.writeFile(path.join(tmpRoot, 'large.txt'), 'x'.repeat(70 * 1024), 'utf8')

    const makeUntrackedRunner = (fileName: string) => ({
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        rmCalls.push([...args])
        return {} as T
      },
      async runGit(_cwd: string, args: readonly string[]): Promise<CommandResult> {
        if (args[0] === 'rev-parse') return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
        if (args[0] === 'symbolic-ref') {
          return {
            stdout: fileName === 'blob.bin' ? 'refs/heads/feat/bin\n' : 'refs/heads/feat/large\n',
            stderr: '',
            exitCode: 0
          }
        }
        if (args.includes('status')) {
          return { stdout: ` M tracked.ts\n?? ${fileName}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'diff' && args.includes('HEAD')) {
          return {
            stdout: 'diff --git a/tracked.ts b/tracked.ts\n--- a/tracked.ts\n+++ b/tracked.ts\n@@ -1 +1 @@\n-a\n+b\n',
            stderr: '',
            exitCode: 0
          }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      }
    })

    const binRes = await archiveWorktree(
      {
        worktreeId: `repo-s::${tmpRoot}`,
        repoName: 'demo',
        path: tmpRoot,
        branch: 'feat/bin',
        displayName: 'bin',
        isMainWorktree: false,
        isWorking: false
      },
      { storage, runner: makeUntrackedRunner('blob.bin') }
    )
    assert.equal(binRes.ok, false)
    assert.match(binRes.detail, /blob\.bin.*binary/i)
    assert.equal(rmCalls.length, 0)

    const largeRes = await archiveWorktree(
      {
        worktreeId: `repo-s::${tmpRoot}`,
        repoName: 'demo',
        path: tmpRoot,
        branch: 'feat/large',
        displayName: 'large',
        isMainWorktree: false,
        isWorking: false
      },
      { storage, runner: makeUntrackedRunner('large.txt') }
    )
    assert.equal(largeRes.ok, false)
    assert.match(largeRes.detail, /large\.txt.*64 KB/i)
    assert.equal(rmCalls.length, 0)
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('P0 #1 real temp git repo: tracked binary file lossless --binary patch round-trip and unreplayable binary refusal', async () => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'hygiene-archive-bin-'))
  const repoDir = path.join(tempRoot, 'repo')
  const wtDir = path.join(tempRoot, 'wt-bin')
  const restoredDir = path.join(tempRoot, 'wt-bin-restored')
  const backupDir = path.join(tempRoot, 'backups')

  const realGit = new NodeCommandRunner()
  const git = async (cwd: string, args: readonly string[]) => {
    const res = await realGit.runGit(cwd, args, 15_000)
    assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res
  }

  try {
    await fsp.mkdir(repoDir, { recursive: true })
    await git(repoDir, ['init', '-b', 'main'])
    await git(repoDir, ['config', 'user.email', 'test@example.com'])
    await git(repoDir, ['config', 'user.name', 'Test User'])
    const origBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03])
    await fsp.writeFile(path.join(repoDir, 'logo.bin'), origBytes)
    await git(repoDir, ['add', 'logo.bin'])
    await git(repoDir, ['commit', '-m', 'add binary'])

    await git(repoDir, ['worktree', 'add', '-b', 'feat/bin-edit', wtDir, 'main'])
    const modifiedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x42, 0x99])
    await fsp.writeFile(path.join(wtDir, 'logo.bin'), modifiedBytes)

    const storage = createMemoryStore()
    const runner = {
      runGit: (
        cwd: string,
        args: readonly string[],
        timeoutMs?: number,
        options?: { wslDistro?: string | null; stdin?: string }
      ) => realGit.runGit(cwd, args, timeoutMs, options),
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        if (args[0] === 'worktree' && args[1] === 'rm') {
          assert.equal(args.includes('--delete-branch'), false)
          assert.equal(args.includes('--environment'), true)
          await git(repoDir, ['worktree', 'remove', '--force', wtDir])
          return { ok: true, branchDeleted: false } as T
        }
        if (args[0] === 'worktree' && args[1] === 'create') {
          const branchName = args[args.indexOf('--branch') + 1]
          await git(repoDir, ['worktree', 'add', restoredDir, branchName])
          return { worktree: { path: restoredDir, branch: branchName } } as T
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      }
    }

    const archived = await archiveWorktree(
      {
        worktreeId: `repo-bin::${wtDir}`,
        repoId: 'repo-bin',
        repoName: 'repo',
        repoRootPath: repoDir,
        path: wtDir,
        branch: 'feat/bin-edit',
        displayName: 'wt-bin',
        isMainWorktree: false,
        isWorking: false,
        backupPatch: true,
        backupRoot: backupDir
      },
      { storage, runner, now: () => 1_700_000_555_000 }
    )

    assert.equal(archived.ok, true, archived.detail)
    assert.ok(archived.patchPath)
    const patchText = await fsp.readFile(archived.patchPath, 'utf8')
    assert.match(patchText, /GIT binary patch/)

    const restored = await restoreArchivedWorktree(
      { archiveId: archived.entry!.id, reapplyPatch: true },
      { storage, runner }
    )
    assert.equal(restored.ok, true, restored.detail)
    assert.equal(restored.patchReapplied, true)
    assert.equal(restored.patchWarning, null)

    const restoredBytes = await fsp.readFile(path.join(restoredDir, 'logo.bin'))
    assert.deepEqual(Array.from(restoredBytes), Array.from(modifiedBytes))

    // Unreplayable "Binary files ... differ" output must refuse deletion before calling rm --force
    const rmCalls: string[][] = []
    const unreplayableRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        rmCalls.push([...args])
        return {} as T
      },
      async runGit(_cwd: string, args: readonly string[]): Promise<CommandResult> {
        if (args[0] === 'rev-parse') return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
        if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/feat/unreplayable\n', stderr: '', exitCode: 0 }
        if (args.includes('status')) return { stdout: ' M logo.bin\n', stderr: '', exitCode: 0 }
        if (args[0] === 'diff') {
          return { stdout: 'Binary files a/logo.bin and b/logo.bin differ\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      }
    }
    const refused = await archiveWorktree(
      {
        worktreeId: 'repo-bin::/ws/unreplayable',
        repoName: 'repo',
        path: '/ws/unreplayable',
        branch: 'feat/unreplayable',
        displayName: 'unreplayable',
        isMainWorktree: false,
        isWorking: false
      },
      { storage: createMemoryStore(), runner: unreplayableRunner }
    )
    assert.equal(refused.ok, false)
    assert.match(refused.detail, /unreplayable binary diff/i)
    assert.equal(rmCalls.length, 0)
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true })
  }
})

test('P1 #7 & P2 #10 archive pre-persists pending record, fails closed on corrupt storage, serializes concurrent ops, and feeds WSL restore patch via stdin', async () => {
  // 1. Pre-persist pending record BEFORE orca worktree rm runs
  const storage = createMemoryStore()
  let sawPendingDuringRm = false
  const runner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'worktree' && args[1] === 'rm') {
        const snap = await loadArchivedWorktrees(storage)
        sawPendingDuringRm = snap.length === 1 && snap[0].pending === true
        return { ok: true, branchDeleted: false } as T
      }
      return {} as T
    },
    async runGit(cwd: string, args: readonly string[]): Promise<CommandResult> {
      if (args[0] === 'rev-parse') {
        return { stdout: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'symbolic-ref') {
        const suffix = cwd.split('/').pop() || 'a'
        return { stdout: `refs/heads/feat/${suffix}\n`, stderr: '', exitCode: 0 }
      }
      if (args.includes('status')) return { stdout: '', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    }
  }
  const preRes = await archiveWorktree(
    {
      worktreeId: 'r::/ws/a',
      repoName: 'r',
      path: '/ws/a',
      branch: 'feat/a',
      displayName: 'a',
      isMainWorktree: false,
      isWorking: false
    },
    { storage, runner, now: () => 1_700_000_000_000 }
  )
  assert.equal(preRes.ok, true)
  assert.equal(sawPendingDuringRm, true, 'pending archive record must be persisted BEFORE worktree rm')
  const finalized = await loadArchivedWorktrees(storage)
  assert.equal(finalized.length, 1)
  assert.equal(finalized[0].pending, undefined)

  // 2. Corrupt non-array storage payload fails closed without overwriting or deleting worktree
  const corruptStorage: SimpleKeyValueStore = {
    async get() {
      return { corrupt: true }
    },
    async set() {
      throw new Error('must never overwrite corrupt storage')
    }
  }
  const corruptRes = await archiveWorktree(
    {
      worktreeId: 'r::/ws/b',
      repoName: 'r',
      path: '/ws/b',
      branch: 'feat/b',
      displayName: 'b',
      isMainWorktree: false,
      isWorking: false
    },
    { storage: corruptStorage, runner }
  )
  assert.equal(corruptRes.ok, false)
  assert.match(corruptRes.detail, /corrupt archive box/i)

  // 3. Concurrent archiveWorktree calls serialize and retain BOTH records
  const concStorage = createMemoryStore()
  const [c1, c2] = await Promise.all([
    archiveWorktree(
      {
        worktreeId: 'r::/ws/c1',
        repoName: 'r',
        path: '/ws/c1',
        branch: 'feat/c1',
        displayName: 'c1',
        isMainWorktree: false,
        isWorking: false
      },
      { storage: concStorage, runner, now: () => 1_700_000_001_000 }
    ),
    archiveWorktree(
      {
        worktreeId: 'r::/ws/c2',
        repoName: 'r',
        path: '/ws/c2',
        branch: 'feat/c2',
        displayName: 'c2',
        isMainWorktree: false,
        isWorking: false
      },
      { storage: concStorage, runner, now: () => 1_700_000_002_000 }
    )
  ])
  assert.equal(c1.ok, true)
  assert.equal(c2.ok, true)
  assert.equal((await loadArchivedWorktrees(concStorage)).length, 2)

  // 4. WSL restore feeds patch content via stdin with wslDistro (no raw Windows path passed to wsl.exe)
  const wslStorage = createMemoryStore()
  await saveArchivedWorktrees(wslStorage, [
    {
      id: 'arch-wsl-1',
      originalWorktreeId: 'r::/home/dev/wt',
      repoId: 'r',
      repoName: 'r',
      repoRootPath: '/home/dev/repo',
      originalPath: '/home/dev/wt',
      branch: 'feat/wsl',
      headSha: '1234567',
      parentWorktreeId: null,
      displayName: 'wt',
      note: null,
      archivedAt: 1_700_000_000_000,
      patchPath: 'C:\\Users\\dev\\.orca\\hygiene-backups\\wt.patch',
      hadDirtyChanges: true,
      environment: 'local',
      wslDistro: 'Ubuntu-24.04'
    }
  ])
  const applyCalls: Array<{
    cwd: string
    args: readonly string[]
    wslDistro?: string | null
    stdin?: string
  }> = []
  const wslRestoreRunner = {
    async runOrcaJson<T>(): Promise<T> {
      return { worktree: { path: '/home/dev/wt-restored', branch: 'feat/wsl' } } as T
    },
    async runGit(
      cwd: string,
      args: readonly string[],
      _timeoutMs?: number,
      options?: { wslDistro?: string | null; stdin?: string }
    ): Promise<CommandResult> {
      applyCalls.push({ cwd, args, wslDistro: options?.wslDistro, stdin: options?.stdin })
      return { stdout: '', stderr: '', exitCode: 0 }
    }
  }
  const wslRes = await restoreArchivedWorktree(
    { archiveId: 'arch-wsl-1', reapplyPatch: true },
    {
      storage: wslStorage,
      runner: wslRestoreRunner,
      readPatchFile: async () => 'diff --git a/x.txt b/x.txt\n'
    }
  )
  assert.equal(wslRes.ok, true)
  assert.equal(wslRes.patchReapplied, true)
  assert.equal(applyCalls.length, 2)
  assert.deepEqual(applyCalls[0].args, ['apply', '--check', '-'])
  assert.equal(applyCalls[0].wslDistro, 'Ubuntu-24.04')
  assert.equal(applyCalls[0].stdin, 'diff --git a/x.txt b/x.txt\n')
  assert.deepEqual(applyCalls[1].args, ['apply', '-'])
  assert.equal(applyCalls[1].wslDistro, 'Ubuntu-24.04')
})

test('Codex R2 P0 #1: byte-exact Latin-1/CRLF round-trip (636166e90d0a), MM dual-state guard, missing-base replay rejection, and pre-rm TOCTOU abort', async () => {
  const realGit = new NodeCommandRunner()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-r2-p0-'))
  const repoDir = path.join(tmpRoot, 'repo')
  const restoreDir = path.join(tmpRoot, 'restored')
  const backupRoot = path.join(tmpRoot, 'backups')

  const mustGit = async (cwd: string, args: readonly string[]) => {
    const res = await realGit.runGit(cwd, args, 10_000)
    assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }

  try {
    await fsp.mkdir(repoDir, { recursive: true })
    await mustGit(repoDir, ['init'])
    await mustGit(repoDir, ['config', 'user.email', 'test@example.com'])
    await mustGit(repoDir, ['config', 'user.name', 'Test'])
    await mustGit(repoDir, ['config', 'core.autocrlf', 'false'])
    await fsp.writeFile(path.join(repoDir, 'base.txt'), Buffer.from('hello\r\nworld\r\n', 'ascii'))
    await mustGit(repoDir, ['add', 'base.txt'])
    await mustGit(repoDir, ['commit', '-m', 'init'])
    await mustGit(repoDir, ['branch', '-M', 'feat/latin1'])

    // Clone a clean baseline checkout to simulate `orca worktree create --branch feat/latin1`
    await mustGit(tmpRoot, ['clone', repoDir, restoreDir])
    await mustGit(restoreDir, ['config', 'core.autocrlf', 'false'])

    // 1. Exact Codex repro: non-UTF-8 Latin-1 + CRLF untracked bytes (636166e90d0a = "café\r\n")
    //    MUST round-trip byte-for-byte exact (NEVER corrupted to 636166efbfbd0a).
    const exactLatin1Crlf = Buffer.from('636166e90d0a', 'hex')
    await fsp.writeFile(path.join(repoDir, 'latin1-crlf.txt'), exactLatin1Crlf)
    await fsp.writeFile(path.join(repoDir, 'base.txt'), Buffer.from('hello\r\nupdated\r\n', 'ascii'))

    const storage = createMemoryStore()
    const runner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        if (args[0] === 'worktree' && args[1] === 'rm') {
          return { ok: true, branchDeleted: false } as T
        }
        if (args[0] === 'worktree' && args[1] === 'create') {
          return { worktree: { path: restoreDir, branch: 'feat/latin1' } } as T
        }
        return { worktrees: [] } as T
      },
      runGit: (
        cwd: string,
        args: readonly string[],
        timeoutMs?: number,
        options?: { wslDistro?: string | null; stdin?: string | Uint8Array; rawStdout?: boolean }
      ) => realGit.runGit(cwd, args, timeoutMs, options)
    }

    const archRes = await archiveWorktree(
      {
        worktreeId: `r1::${repoDir}`,
        repoId: 'r1',
        repoName: 'demo',
        path: repoDir,
        branch: 'feat/latin1',
        displayName: 'latin1-wt',
        isMainWorktree: false,
        isWorking: false,
        dirtyCount: 2,
        backupRoot
      },
      { storage, runner, now: () => 1_700_000_000_000 }
    )
    assert.equal(archRes.ok, true, archRes.detail)
    assert.ok(archRes.entry?.patchPath)

    const restoreRes = await restoreArchivedWorktree(
      { archiveId: archRes.entry!.id, reapplyPatch: true },
      { storage, runner }
    )
    assert.equal(restoreRes.ok, true, restoreRes.detail)
    assert.equal(restoreRes.patchReapplied, true, restoreRes.patchWarning ?? '')

    const restoredLatin1 = await fsp.readFile(path.join(restoreDir, 'latin1-crlf.txt'))
    assert.equal(
      restoredLatin1.equals(exactLatin1Crlf),
      true,
      `Expected exact hex 636166e90d0a, got ${restoredLatin1.toString('hex')}`
    )
    const restoredBase = await fsp.readFile(path.join(restoreDir, 'base.txt'))
    assert.equal(restoredBase.equals(Buffer.from('hello\r\nupdated\r\n', 'ascii')), true)

    // 2. Staged + unstaged (`MM`) tracked file MUST fail closed before `orca worktree rm --force`
    await fsp.rm(path.join(repoDir, 'latin1-crlf.txt'), { force: true })
    await fsp.writeFile(path.join(repoDir, 'base.txt'), 'staged-v1\n', 'utf8')
    await mustGit(repoDir, ['add', 'base.txt'])
    await fsp.writeFile(path.join(repoDir, 'base.txt'), 'unstaged-v2\n', 'utf8')

    const rmCallsOnDual: string[][] = []
    const dualRes = await archiveWorktree(
      {
        worktreeId: `r1::${repoDir}`,
        repoId: 'r1',
        repoName: 'demo',
        path: repoDir,
        branch: 'feat/latin1',
        displayName: 'dual-wt',
        isMainWorktree: false,
        isWorking: false,
        dirtyCount: 1,
        backupRoot
      },
      {
        storage: createMemoryStore(),
        runner: {
          async runOrcaJson<T>(args: readonly string[]): Promise<T> {
            rmCallsOnDual.push([...args])
            return {} as T
          },
          runGit: runner.runGit
        },
        now: () => 1_700_000_001_000
      }
    )
    assert.equal(dualRes.ok, false)
    assert.match(dualRes.detail, /both staged index and unstaged/i)
    assert.equal(rmCallsOnDual.length, 0)

    // Reset repo to clean unstaged-only modification for checks #3 and #4
    await mustGit(repoDir, ['reset', '--hard', 'HEAD'])
    await fsp.writeFile(path.join(repoDir, 'base.txt'), Buffer.from('hello\r\nmutated\r\n', 'ascii'))

    // 3. Patch targeting a missing base file MUST fail `verifyIsolatedPatchReplay` (never pass via `--stat` alone)
    const missingBasePatch = Buffer.from(
      'diff --git a/nonexistent.txt b/nonexistent.txt\n--- a/nonexistent.txt\n+++ b/nonexistent.txt\n@@ -1 +1 @@\n-old\n+new\n',
      'utf8'
    )
    const badReplay = await verifyIsolatedPatchReplay({
      worktreePath: repoDir,
      hostWorktreePath: repoDir,
      patchBytes: missingBasePatch,
      trackedEntries: [{ x: ' ', y: 'M', filePath: 'nonexistent.txt' }],
      untrackedFiles: [],
      runner: realGit
    })
    assert.equal(badReplay.ok, false)
    assert.match(badReplay.detail, /apply --check failed/i)

    // 4. In-place edit to an already-modified file between backup and `rm --force` MUST abort before `--force`
    const rmCallsOnTrueRace: string[][] = []
    let statusCalls = 0
    const trueRaceRes = await archiveWorktree(
      {
        worktreeId: `r1::${repoDir}`,
        repoId: 'r1',
        repoName: 'demo',
        path: repoDir,
        branch: 'feat/latin1',
        displayName: 'true-race-wt',
        isMainWorktree: false,
        isWorking: false,
        dirtyCount: 1,
        backupRoot
      },
      {
        storage: createMemoryStore(),
        runner: {
          async runOrcaJson<T>(args: readonly string[]): Promise<T> {
            rmCallsOnTrueRace.push([...args])
            return {} as T
          },
          async runGit(cwd, args, timeoutMs, options) {
            if (args.includes('status')) {
              statusCalls += 1
              // Call #1: exportLosslessDirtyPatch initial status, #2: exportLosslessDirtyPatch fingerprint,
              // #3: post-pending pre-rm TOCTOU recheck! Mutate right before #3!
              if (statusCalls === 3) {
                // Concurrent user edit to the SAME modified file right after pending save & before rm!
                await fsp.writeFile(
                  path.join(repoDir, 'base.txt'),
                  Buffer.from('hello\r\nCONCURRENT_EDIT\r\n', 'ascii')
                )
              }
            }
            return realGit.runGit(cwd, args, timeoutMs, options)
          }
        },
        now: () => 1_700_000_003_000
      }
    )
    assert.equal(trueRaceRes.ok, false)
    assert.match(trueRaceRes.detail, /changed between backup and removal/i)
    assert.equal(rmCallsOnTrueRace.length, 0)
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('Codex R3 P0 #1 + P1 #2 + P1 #5: no production stat/replay fallback on unreadable disk, post-pending HEAD/working abort, and rm error on missing dir retains pending', async () => {
  // 1. Unreadable/missing host directory with dirty git status MUST fail closed (ZERO --stat fallback, NEVER rm --force)
  const rmOnUnreadable: string[][] = []
  const missingDirPath = path.join(os.tmpdir(), `orca-nonexistent-wt-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const unreadableRes = await archiveWorktree(
    {
      worktreeId: `r1::${missingDirPath}`,
      repoId: 'r1',
      repoName: 'demo',
      path: missingDirPath,
      branch: 'feat/unreadable',
      displayName: 'unreadable-wt',
      isMainWorktree: false,
      isWorking: false,
      dirtyCount: 1,
      backupPatch: true
    },
    {
      storage: createMemoryStore(),
      runner: {
        async runOrcaJson<T>(args: readonly string[]): Promise<T> {
          rmOnUnreadable.push([...args])
          return {} as T
        },
        async runGit(_cwd, args): Promise<CommandResult> {
          if (args[0] === 'rev-parse') return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
          if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/feat/unreadable\n', stderr: '', exitCode: 0 }
          if (args.includes('status')) return { stdout: ' M a.txt\n', stderr: '', exitCode: 0 }
          if (args[0] === 'diff') {
            return {
              stdout: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n',
              stderr: '',
              exitCode: 0
            }
          }
          return { stdout: '', stderr: '', exitCode: 0 }
        }
      }
    }
  )
  assert.equal(unreadableRes.ok, false)
  assert.match(unreadableRes.detail, /unreadable on host filesystem|verify dirty worktree files/i)
  assert.equal(rmOnUnreadable.length, 0)

  // 2. On `orca worktree rm` error when `worktree list` STILL lists the worktree BUT local directory
  //    is missing/unreadable on disk (`fs.stat` fails), `pending: true` MUST be RETAINED (not rolled back)!
  const missingDirStorage = createMemoryStore()
  const missingDirRmErr = await archiveWorktree(
    {
      worktreeId: `r1::${missingDirPath}`,
      repoId: 'r1',
      repoName: 'demo',
      path: missingDirPath,
      branch: 'feat/vanished-dir',
      displayName: 'vanished-dir',
      isMainWorktree: false,
      isWorking: false,
      backupPatch: false
    },
    {
      storage: missingDirStorage,
      runner: {
        async runOrcaJson<T>(args: readonly string[]): Promise<T> {
          if (args[0] === 'worktree' && args[1] === 'rm') {
            throw new Error('EIO: disk vanished mid-delete')
          }
          if (args[0] === 'worktree' && args[1] === 'list') {
            // Registration still present, but directory on disk is GONE!
            return { worktrees: [{ id: `r1::${missingDirPath}`, path: missingDirPath }] } as T
          }
          return {} as T
        },
        async runGit(_cwd, args): Promise<CommandResult> {
          if (args[0] === 'rev-parse') return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
          if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/feat/vanished-dir\n', stderr: '', exitCode: 0 }
          return { stdout: '', stderr: '', exitCode: 0 }
        }
      },
      now: () => 1_700_000_050_000
    }
  )
  assert.equal(missingDirRmErr.ok, false)
  assert.ok(missingDirRmErr.entry)
  assert.equal(missingDirRmErr.entry.pending, true)
  const retained = await loadArchivedWorktreesStrict(missingDirStorage)
  assert.equal(retained.length, 1)
  assert.equal(retained[0].pending, true)

  // 3. Post-pending HEAD SHA change OR live worktree turning `working` aborts before `rm` and rolls back pending!
  const headRaceStorage = createMemoryStore()
  let revParseCount = 0
  const rmOnHeadRace: string[][] = []
  const headRaceRes = await archiveWorktree(
    {
      worktreeId: 'r1::/clean/head-race',
      repoId: 'r1',
      repoName: 'demo',
      path: '/clean/head-race',
      branch: 'feat/head-race',
      displayName: 'head-race',
      isMainWorktree: false,
      isWorking: false,
      backupPatch: false
    },
    {
      storage: headRaceStorage,
      runner: {
        async runOrcaJson<T>(args: readonly string[]): Promise<T> {
          rmOnHeadRace.push([...args])
          return {} as T
        },
        async runGit(_cwd, args): Promise<CommandResult> {
          if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/feat/head-race\n', stderr: '', exitCode: 0 }
          if (args[0] === 'rev-parse') {
            revParseCount += 1
            return {
              stdout:
                revParseCount === 1
                  ? '1111111111111111111111111111111111111111\n'
                  : '2222222222222222222222222222222222222222\n',
              stderr: '',
              exitCode: 0
            }
          }
          return { stdout: '', stderr: '', exitCode: 0 }
        }
      }
    }
  )
  assert.equal(headRaceRes.ok, false)
  assert.match(headRaceRes.detail, /HEAD changed after backup/i)
  assert.equal(rmOnHeadRace.length, 0)
  assert.deepEqual(await loadArchivedWorktreesStrict(headRaceStorage), [])
})

test('Codex R2 P1 #5: strict archive element validation, 200-entry archive_full refusal without eviction, and ambiguous rm failure retains pending entry', async () => {
  // 1. Strict validation rejects array containing any malformed element (never silently drops)
  const corruptStorage = createMemoryStore()
  await corruptStorage.set(STORAGE_KEY_ARCHIVE_BOX, [
    {
      id: 'ok-1',
      originalWorktreeId: 'r::/a',
      repoId: 'r',
      repoName: 'r',
      repoRootPath: '/r',
      originalPath: '/a',
      branch: 'feat/ok',
      headSha: 'abc1234',
      parentWorktreeId: null,
      displayName: 'ok',
      note: null,
      archivedAt: 100,
      patchPath: null,
      hadDirtyChanges: false,
      environment: 'local'
    },
    { id: 'bad-2', originalWorktreeId: 'r::/b', originalPath: '/b', branch: '' }
  ])
  await assert.rejects(() => loadArchivedWorktreesStrict(corruptStorage), /Corrupt archive box/i)

  // 2. Archive box at MAX_ARCHIVE_ENTRIES (200) refuses archiving with archive_full (zero eviction)
  const fullStorage = createMemoryStore()
  const seedEntries: ArchivedWorktreeEntry[] = Array.from({ length: MAX_ARCHIVE_ENTRIES }, (_, i) => ({
    id: `arch-seed-${i}`,
    originalWorktreeId: `r::/ws/${i}`,
    repoId: 'r',
    repoName: 'r',
    repoRootPath: '/r',
    originalPath: `/ws/${i}`,
    branch: `feat/b-${i}`,
    headSha: '1234567',
    parentWorktreeId: null,
    displayName: `wt-${i}`,
    note: null,
    archivedAt: 1_700_000_000_000 + i,
    patchPath: null,
    hadDirtyChanges: false,
    environment: 'local'
  }))
  await saveArchivedWorktrees(fullStorage, seedEntries)

  // Direct saveArchivedWorktrees > MAX_ARCHIVE_ENTRIES also throws archive_full
  await assert.rejects(
    () => saveArchivedWorktrees(fullStorage, [...seedEntries, { ...seedEntries[0], id: 'overflow' }]),
    (err: unknown) => (err as { code?: string })?.code === 'archive_full'
  )

  const fullRmCalls: string[][] = []
  const fullRes = await archiveWorktree(
    {
      worktreeId: 'r::/ws/new-one',
      repoId: 'r',
      repoName: 'r',
      path: '/ws/new-one',
      branch: 'feat/new-one',
      displayName: 'new-one',
      isMainWorktree: false,
      isWorking: false,
      backupPatch: false
    },
    {
      storage: fullStorage,
      runner: {
        async runOrcaJson<T>(args: readonly string[]): Promise<T> {
          fullRmCalls.push([...args])
          return {} as T
        },
        async runGit(): Promise<CommandResult> {
          return { stdout: '', stderr: '', exitCode: 0 }
        }
      }
    }
  )
  assert.equal(fullRes.ok, false)
  assert.match(fullRes.detail, /archive_full/i)
  assert.equal(fullRmCalls.length, 0)
  assert.equal((await loadArchivedWorktreesStrict(fullStorage)).length, MAX_ARCHIVE_ENTRIES)

  // 3. Ambiguous `orca worktree rm` timeout/failure when `worktree list` fails OR omits the worktree
  //    MUST retain the pending archive record so branch & patch recovery metadata is never lost.
  const ambigStorage = createMemoryStore()
  const ambigRes = await archiveWorktree(
    {
      worktreeId: 'r::/ws/ambig',
      repoId: 'r',
      repoName: 'r',
      path: '/ws/ambig',
      branch: 'feat/ambig',
      displayName: 'ambig',
      isMainWorktree: false,
      isWorking: false,
      backupPatch: false
    },
    {
      storage: ambigStorage,
      runner: {
        async runOrcaJson<T>(args: readonly string[]): Promise<T> {
          if (args[0] === 'worktree' && args[1] === 'rm') {
            throw new Error('ETIMEDOUT: daemon closed pipe after removal')
          }
          if (args[0] === 'worktree' && args[1] === 'list') {
            // Worktree already disappeared before daemon responded!
            return { worktrees: [] } as T
          }
          return {} as T
        },
        async runGit(_cwd, args): Promise<CommandResult> {
          if (args[0] === 'rev-parse') return { stdout: 'abcdef1234567890abcdef1234567890abcdef12\n', stderr: '', exitCode: 0 }
          if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/feat/ambig\n', stderr: '', exitCode: 0 }
          return { stdout: '', stderr: '', exitCode: 0 }
        }
      },
      now: () => 1_700_000_010_000
    }
  )
  assert.equal(ambigRes.ok, false)
  assert.ok(ambigRes.entry)
  assert.equal(ambigRes.entry.pending, true)
  assert.match(ambigRes.detail, /pending archive record retained/i)
  const storedAfterAmbig = await loadArchivedWorktreesStrict(ambigStorage)
  assert.equal(storedAfterAmbig.length, 1)
  assert.equal(storedAfterAmbig[0].branch, 'feat/ambig')
  assert.equal(storedAfterAmbig[0].pending, true)
})

test('Codex R4 P0 #1 + P1 #2: status sequence [A, A+B, A+B] aborts before --force, and unresolved HEAD (rev-parse 128 x2) or symbolic-ref drift refuses removal', async () => {
  // 1. Exact Codex R4 P0 #1 repro: status sequence ['A', 'A+B', 'A+B'] where worktree mutates between
  //    pre-build status #1 and post-build invariance check #2 MUST fail closed and NEVER call `rm --force`!
  const realGit = new NodeCommandRunner()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-r4-seq-'))
  const repoDir = path.join(tmpRoot, 'repo')
  const backupRoot = path.join(tmpRoot, 'backups')
  const mustGit = async (cwd: string, args: readonly string[]) => {
    const res = await realGit.runGit(cwd, args, 10_000)
    assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }

  try {
    await fsp.mkdir(repoDir, { recursive: true })
    await mustGit(repoDir, ['init'])
    await mustGit(repoDir, ['config', 'user.email', 'test@example.com'])
    await mustGit(repoDir, ['config', 'user.name', 'Test'])
    await mustGit(repoDir, ['config', 'core.autocrlf', 'false'])
    await fsp.writeFile(path.join(repoDir, 'a.txt'), 'orig-a\n', 'utf8')
    await mustGit(repoDir, ['add', 'a.txt'])
    await mustGit(repoDir, ['commit', '-m', 'init'])
    await mustGit(repoDir, ['branch', '-M', 'feat/seq'])
    await fsp.writeFile(path.join(repoDir, 'a.txt'), 'mod-a\n', 'utf8')

    // Inject sequence ['A', 'A+B', 'A+B']:
    // On status #1 -> ' M a.txt\n' (A); right after status #1, write b.txt on disk so status #2 and #3 see A+B!
    let statusIdx = 0
    const rmCallsOnSeq: string[][] = []
    const seqRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        rmCallsOnSeq.push([...args])
        return { ok: true } as T
      },
      async runGit(
        cwd: string,
        args: readonly string[],
        timeoutMs?: number,
        options?: { wslDistro?: string | null; stdin?: string | Uint8Array; rawStdout?: boolean }
      ): Promise<CommandResult> {
        if (args.includes('status')) {
          statusIdx += 1
          if (statusIdx === 1) {
            const res = await realGit.runGit(cwd, args, timeoutMs, options)
            // Mutate worktree right after pre-build status #1 (creates B so calls #2 & #3 see A+B!)
            await fsp.writeFile(path.join(repoDir, 'b.txt'), 'unbacked-B\n', 'utf8')
            return res
          }
        }
        return realGit.runGit(cwd, args, timeoutMs, options)
      }
    }

    const seqArchiveRes = await archiveWorktree(
      {
        worktreeId: `r1::${repoDir}`,
        repoId: 'r1',
        repoName: 'demo',
        path: repoDir,
        branch: 'feat/seq',
        displayName: 'seq-wt',
        isMainWorktree: false,
        isWorking: false,
        dirtyCount: 1,
        backupRoot
      },
      { storage: createMemoryStore(), runner: seqRunner, now: () => 1_700_000_090_000 }
    )
    assert.equal(seqArchiveRes.ok, false)
    assert.match(seqArchiveRes.detail, /invariance verification failed|changed while building/i)
    assert.equal(rmCallsOnSeq.length, 0, 'MUST NOT call rm --force on [A, A+B, A+B] status sequence')
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }

  // 2. Both `rev-parse --verify HEAD` calls exiting 128 (null === null) MUST fail closed before `rm`!
  const rmOnNullHead: string[][] = []
  const nullHeadRes = await archiveWorktree(
    {
      worktreeId: 'r1::/ws/unborn',
      repoId: 'r1',
      repoName: 'demo',
      path: '/ws/unborn',
      branch: 'feat/unborn',
      displayName: 'unborn',
      isMainWorktree: false,
      isWorking: false,
      backupPatch: false
    },
    {
      storage: createMemoryStore(),
      runner: {
        async runOrcaJson<T>(args: readonly string[]): Promise<T> {
          rmOnNullHead.push([...args])
          return {} as T
        },
        async runGit(_cwd, args): Promise<CommandResult> {
          if (args[0] === 'rev-parse') {
            return { stdout: '', stderr: 'fatal: Needed a single revision', exitCode: 128 }
          }
          if (args[0] === 'symbolic-ref') {
            return { stdout: 'refs/heads/feat/unborn\n', stderr: '', exitCode: 0 }
          }
          return { stdout: '', stderr: '', exitCode: 0 }
        }
      }
    }
  )
  assert.equal(nullHeadRes.ok, false)
  assert.match(nullHeadRes.detail, /Failed to resolve full HEAD commit SHA/i)
  assert.equal(rmOnNullHead.length, 0)

  // 3. `git symbolic-ref -q HEAD` mismatch (branch drifted to `feat/other`) MUST fail closed before `rm`!
  const rmOnSymMismatch: string[][] = []
  const symMismatchRes = await archiveWorktree(
    {
      worktreeId: 'r1::/ws/drifted',
      repoId: 'r1',
      repoName: 'demo',
      path: '/ws/drifted',
      branch: 'feat/old',
      displayName: 'drifted',
      isMainWorktree: false,
      isWorking: false,
      backupPatch: false
    },
    {
      storage: createMemoryStore(),
      runner: {
        async runOrcaJson<T>(args: readonly string[]): Promise<T> {
          rmOnSymMismatch.push([...args])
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
        }
      }
    }
  )
  assert.equal(symMismatchRes.ok, false)
  assert.match(symMismatchRes.detail, /branch HEAD ref mismatch/i)
  assert.equal(rmOnSymMismatch.length, 0)
})

test('Codex R5 P0: literal backslash in Git relative path (probe-dir\\note.txt vs probe-dir/note.txt) fails closed and never calls rm --force', async () => {
  // 1. Direct validator rejects literal backslash, control chars, leading slash, drive prefix, and traversal
  assert.equal(validateGitRelativePath('probe-dir/note.txt').ok, true)
  assert.equal(validateGitRelativePath('probe-dir\\note.txt').ok, false)
  assert.equal(validateGitRelativePath('a\0b').ok, false)
  assert.equal(validateGitRelativePath('a\rb').ok, false)
  assert.equal(validateGitRelativePath('a\nb').ok, false)
  assert.equal(validateGitRelativePath('/etc/passwd').ok, false)
  assert.equal(validateGitRelativePath('C:/evil.txt').ok, false)
  assert.equal(validateGitRelativePath('../escape.txt').ok, false)
  assert.equal(validateGitRelativePath('a/../b.txt').ok, false)
  assert.equal(validateGitRelativePath('a//b.txt').ok, false)

  // 2. Real Git repo with tracked `probe-dir/note.txt` + porcelain emitting `"probe-dir\\note.txt"`
  //    MUST fail closed in exportLosslessDirtyPatch, verifyIsolatedPatchReplay, AND archiveWorktree (zero rm --force)!
  const realGit = new NodeCommandRunner()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-r5-bslash-'))
  const repoDir = path.join(tmpRoot, 'repo')
  const backupRoot = path.join(tmpRoot, 'backups')
  const mustGit = async (cwd: string, args: readonly string[]) => {
    const res = await realGit.runGit(cwd, args, 10_000)
    assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }

  try {
    await fsp.mkdir(path.join(repoDir, 'probe-dir'), { recursive: true })
    await mustGit(repoDir, ['init'])
    await mustGit(repoDir, ['config', 'user.email', 'test@example.com'])
    await mustGit(repoDir, ['config', 'user.name', 'Test'])
    await fsp.writeFile(path.join(repoDir, 'probe-dir', 'note.txt'), 'tracked-v1\n', 'utf8')
    await mustGit(repoDir, ['add', '.'])
    await mustGit(repoDir, ['commit', '-m', 'init'])
    await mustGit(repoDir, ['branch', '-M', 'feat/bslash'])
    await fsp.writeFile(path.join(repoDir, 'probe-dir', 'note.txt'), 'tracked-v2\n', 'utf8')

    const rmCalls: string[][] = []
    const collidingRunner = {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        rmCalls.push([...args])
        return { ok: true } as T
      },
      async runGit(
        cwd: string,
        args: readonly string[],
        timeoutMs?: number,
        options?: { wslDistro?: string | null; stdin?: string | Uint8Array; rawStdout?: boolean }
      ): Promise<CommandResult> {
        if (args.includes('status')) {
          // Simulates POSIX Git porcelain with tracked `probe-dir/note.txt` + untracked root file literally named `probe-dir\note.txt`
          return {
            stdout: ' M probe-dir/note.txt\n?? "probe-dir\\\\note.txt"\n',
            stderr: '',
            exitCode: 0
          }
        }
        return realGit.runGit(cwd, args, timeoutMs, options)
      }
    }

    const expRes = await exportLosslessDirtyPatch(
      {
        worktreePath: repoDir,
        displayName: 'bslash-wt',
        backupRoot,
        reportedDirty: true
      },
      { runner: collidingRunner }
    )
    assert.equal(expRes.ok, false)
    assert.match(expRes.detail, /Unsafe Git path.*probe-dir\\+note\.txt.*backslash/i)

    const archRes = await archiveWorktree(
      {
        worktreeId: `r1::${repoDir}`,
        repoId: 'r1',
        repoName: 'demo',
        path: repoDir,
        branch: 'feat/bslash',
        displayName: 'bslash-wt',
        isMainWorktree: false,
        isWorking: false,
        dirtyCount: 2,
        backupRoot
      },
      { storage: createMemoryStore(), runner: collidingRunner }
    )
    assert.equal(archRes.ok, false)
    assert.match(archRes.detail, /Unsafe Git path.*probe-dir\\+note\.txt.*backslash/i)
    assert.equal(rmCalls.length, 0, 'archiveWorktree MUST NEVER call rm --force on literal backslash path')

    const directReplay = await verifyIsolatedPatchReplay({
      worktreePath: repoDir,
      hostWorktreePath: repoDir,
      patchBytes: Buffer.from('', 'utf8'),
      trackedEntries: [{ x: ' ', y: 'M', filePath: 'probe-dir\\note.txt' }],
      untrackedFiles: [],
      runner: realGit
    })
    assert.equal(directReplay.ok, false)
    assert.match(directReplay.detail, /Unsafe baseline path rejected/i)
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('Codex R6 P0: zero .trim() / raw -z parsing rejects NBSP prefix, pure-whitespace filenames, and invalid UTF-8 bytes without rm --force', async () => {
  // 1. Direct validator rejects leading/trailing spaces, U+00A0 NBSP, U+3000, U+FEFF, pure-whitespace, and control chars
  assert.equal(validateGitRelativePath('').ok, false)
  assert.equal(validateGitRelativePath('   ').ok, false)
  assert.equal(validateGitRelativePath('\u00A0').ok, false)
  assert.equal(validateGitRelativePath('\u00A0tsconfig.json').ok, false)
  assert.equal(validateGitRelativePath('tsconfig.json ').ok, false)
  assert.equal(validateGitRelativePath('dir/\u00A0file.txt').ok, false)
  assert.equal(validateGitRelativePath('\uFEFFnote.txt').ok, false)
  assert.equal(validateGitRelativePath('dir/\u3000/note.txt').ok, false)
  assert.equal(validateGitRelativePath('a\x1fb.txt').ok, false)

  // 2. Direct -z parser rejects invalid UTF-8 filename bytes (0xff 0xfe) and missing trailing NUL
  const invalidUtf8Z = Buffer.from([0x3f, 0x3f, 0x20, 0xff, 0xfe, 0x00])
  const parsedBadUtf8 = parsePorcelainStatusZBytes(invalidUtf8Z)
  assert.ok(parsedBadUtf8.unsafePaths.length > 0)
  assert.match(parsedBadUtf8.unsafePaths[0], /invalid UTF-8/i)

  const missingNulZ = Buffer.from('?? file.txt', 'utf8')
  const parsedMissingNul = parsePorcelainStatusZBytes(missingNulZ)
  assert.ok(parsedMissingNul.unsafePaths.length > 0)

  // 2b. Codex R7 P0: raw `-z` leading UTF-8 BOM (0xEF 0xBB 0xBF / U+FEFF) MUST NOT be stripped by TextDecoder!
  const bomFileZ = Buffer.from('3f3f20efbbbf7473636f6e6669672e6a736f6e00', 'hex')
  const parsedBomFile = parsePorcelainStatusZBytes(bomFileZ)
  assert.ok(parsedBomFile.unsafePaths.length > 0, 'BOM-prefixed filename must be recorded in unsafePaths')
  assert.equal(parsedBomFile.untrackedFiles.includes('tsconfig.json'), false, 'BOM must NOT strip to tsconfig.json')
  assert.match(parsedBomFile.unsafePaths[0], /whitespace/i)

  // Rename/copy origin path with leading UTF-8 BOM in raw `-z` bytes MUST also be recorded in unsafePaths!
  const bomRenameOriginZ = Buffer.concat([
    Buffer.from('R  new.txt\0', 'utf8'),
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('old.txt\0', 'utf8')
  ])
  const parsedBomOrigin = parsePorcelainStatusZBytes(bomRenameOriginZ)
  assert.ok(parsedBomOrigin.unsafePaths.length > 0, 'BOM-prefixed rename origin must be recorded in unsafePaths')
  assert.match(parsedBomOrigin.unsafePaths[0], /whitespace/i)

  // 3. Real Git repo: tracked `tsconfig.json` + untracked `\u00A0tsconfig.json` (leading NBSP),
  //    pure-whitespace (`"   "` / `"\u00A0"`), AND raw `-z` invalid UTF-8 bytes MUST ALL fail closed before `rm --force`!
  const realGit = new NodeCommandRunner()
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-r6-ws-'))
  const repoDir = path.join(tmpRoot, 'repo')
  const backupRoot = path.join(tmpRoot, 'backups')
  const mustGit = async (cwd: string, args: readonly string[]) => {
    const res = await realGit.runGit(cwd, args, 10_000)
    assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }

  try {
    await fsp.mkdir(repoDir, { recursive: true })
    await mustGit(repoDir, ['init'])
    await mustGit(repoDir, ['config', 'user.email', 'test@example.com'])
    await mustGit(repoDir, ['config', 'user.name', 'Test'])
    await fsp.writeFile(path.join(repoDir, 'tsconfig.json'), '{}\n', 'utf8')
    await mustGit(repoDir, ['add', '.'])
    await mustGit(repoDir, ['commit', '-m', 'init'])
    await mustGit(repoDir, ['branch', '-M', 'feat/r6'])
    await fsp.writeFile(path.join(repoDir, 'tsconfig.json'), '{"strict":true}\n', 'utf8')

    const payloads: Array<{ name: string; statusRes: CommandResult; expectRe: RegExp }> = [
      {
        name: 'leading U+00A0 NBSP colliding with tracked tsconfig.json (-z raw bytes)',
        statusRes: {
          stdout: ' M tsconfig.json\0?? \u00A0tsconfig.json\0',
          stdoutBuffer: Buffer.from(' M tsconfig.json\0?? \u00A0tsconfig.json\0', 'utf8'),
          stderr: '',
          exitCode: 0
        },
        expectRe: /Unsafe Git path.*whitespace/i
      },
      {
        name: 'pure-whitespace filename ("   ") must NOT be silently skipped as empty',
        statusRes: {
          stdout: '??    \0',
          stdoutBuffer: Buffer.from('??    \0', 'utf8'),
          stderr: '',
          exitCode: 0
        },
        expectRe: /Unsafe Git path.*whitespace/i
      },
      {
        name: 'pure-NBSP filename ("\\u00A0") via text porcelain must NOT be silently skipped',
        statusRes: {
          stdout: '?? \u00A0\n',
          stderr: '',
          exitCode: 0
        },
        expectRe: /Unsafe Git path.*whitespace/i
      },
      {
        name: 'raw -z invalid UTF-8 filename bytes (0xff 0xfe)',
        statusRes: {
          stdout: '?? \ufffd\ufffd\0',
          stdoutBuffer: invalidUtf8Z,
          stderr: '',
          exitCode: 0
        },
        expectRe: /Unsafe Git path.*invalid UTF-8/i
      },
      {
        name: 'raw -z leading UTF-8 BOM (0xEF 0xBB 0xBF) colliding with tracked tsconfig.json',
        statusRes: {
          stdout: ' M tsconfig.json\0?? \uFEFFtsconfig.json\0',
          stdoutBuffer: Buffer.concat([Buffer.from(' M tsconfig.json\0', 'utf8'), bomFileZ]),
          stderr: '',
          exitCode: 0
        },
        expectRe: /Unsafe Git path.*whitespace/i
      }
    ]

    for (const tc of payloads) {
      const rmCalls: string[][] = []
      const runner = {
        async runOrcaJson<T>(args: readonly string[]): Promise<T> {
          rmCalls.push([...args])
          return { ok: true } as T
        },
        async runGit(
          cwd: string,
          args: readonly string[],
          timeoutMs?: number,
          options?: { wslDistro?: string | null; stdin?: string | Uint8Array; rawStdout?: boolean }
        ): Promise<CommandResult> {
          if (args.includes('status')) {
            return tc.statusRes
          }
          return realGit.runGit(cwd, args, timeoutMs, options)
        }
      }

      const archRes = await archiveWorktree(
        {
          worktreeId: `r1::${repoDir}`,
          repoId: 'r1',
          repoName: 'demo',
          path: repoDir,
          branch: 'feat/r6',
          displayName: 'r6-wt',
          isMainWorktree: false,
          isWorking: false,
          dirtyCount: 1,
          backupRoot
        },
        { storage: createMemoryStore(), runner }
      )
      assert.equal(archRes.ok, false, `Expected failure for: ${tc.name}`)
      assert.match(archRes.detail, tc.expectRe, `Unexpected detail for ${tc.name}: ${archRes.detail}`)
      assert.equal(rmCalls.length, 0, `MUST NOT call rm --force for: ${tc.name}`)
    }
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})
