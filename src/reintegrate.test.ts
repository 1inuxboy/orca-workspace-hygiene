import { execFile } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { type CommandResult, NodeCommandRunner } from './cli.ts'
import { normalizeFsPath } from './domain.ts'
import {
  executeReintegrate,
  normalizeCommonDir,
  parseMergeTreeConflicts,
  previewReintegrate,
  type ReintegrateRunner,
  type ReintegrateWorktreeRef,
  resolveParentWorktree
} from './reintegrate.ts'

function runRealGit(cwd: string, args: readonly string[]): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', shell: false, windowsHide: true, timeout: 15_000 },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            stdout: stdout ?? '',
            stderr: stderr ?? error.message ?? '',
            exitCode: typeof error.code === 'number' ? error.code : 1
          })
          return
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 })
      }
    )
  })
}

async function mustGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await runRealGit(cwd, args)
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.exitCode}): ${res.stderr || res.stdout}`)
  }
  return res.stdout.trim()
}

async function createTempRepoWithWorktrees(): Promise<{
  tmpRoot: string
  mainPath: string
  cleanup: () => Promise<void>
}> {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-reintegrate-test-'))
  const mainPath = path.join(tmpRoot, 'main-repo')
  await fsp.mkdir(mainPath, { recursive: true })
  await mustGit(mainPath, ['init', '-b', 'main'])
  await mustGit(mainPath, ['config', 'user.email', 'test@example.com'])
  await mustGit(mainPath, ['config', 'user.name', 'Test User'])
  await mustGit(mainPath, ['config', 'core.autocrlf', 'false'])
  await fsp.mkdir(path.join(mainPath, 'src'), { recursive: true })
  await fsp.writeFile(path.join(mainPath, 'README.md'), 'initial\n', 'utf8')
  await fsp.writeFile(path.join(mainPath, 'src', 'shared.ts'), 'export const value = 1\n', 'utf8')
  await fsp.writeFile(path.join(mainPath, 'src', 'file with space.txt'), 'line 1\n', 'utf8')
  await mustGit(mainPath, ['add', '.'])
  await mustGit(mainPath, ['commit', '-m', 'Initial commit'])

  return {
    tmpRoot,
    mainPath,
    cleanup: async () => {
      await fsp.rm(tmpRoot, { recursive: true, force: true })
    }
  }
}

test('resolveParentWorktree honors explicit parentWorktreeId, isolates repos on fallback, and preserves missing parent', () => {
  const mainA: ReintegrateWorktreeRef = {
    id: 'repoA::/work/repo-a',
    repoId: 'repoA',
    path: '/work/repo-a',
    branch: 'refs/heads/main',
    displayName: 'main',
    isMainWorktree: true
  }
  const parentFeatA: ReintegrateWorktreeRef = {
    id: 'repoA::/work/repo-a-parent',
    repoId: 'repoA',
    path: '/work/repo-a-parent',
    branch: 'refs/heads/feat/parent',
    displayName: 'feat-parent',
    isMainWorktree: false,
    isWorking: true
  }
  const childOfParentA: ReintegrateWorktreeRef = {
    id: 'repoA::/work/repo-a-child',
    repoId: 'repoA',
    path: '/work/repo-a-child',
    branch: 'refs/heads/feat/child',
    displayName: 'feat-child',
    isMainWorktree: false,
    parentWorktreeId: parentFeatA.id
  }
  const childFallbackA: ReintegrateWorktreeRef = {
    id: 'repoA::/work/repo-a-direct',
    repoId: 'repoA',
    path: '/work/repo-a-direct',
    branch: 'refs/heads/feat/direct',
    displayName: 'feat-direct',
    isMainWorktree: false,
    parentWorktreeId: null,
    baseRef: 'main'
  }
  const mainB: ReintegrateWorktreeRef = {
    id: 'repoB::/work/repo-b',
    repoId: 'repoB',
    path: '/work/repo-b',
    branch: 'refs/heads/main',
    displayName: 'main-b',
    isMainWorktree: true
  }
  const childMissingParent: ReintegrateWorktreeRef = {
    id: 'repoA::/work/repo-a-orphan',
    repoId: 'repoA',
    path: '/work/repo-a-orphan',
    branch: 'refs/heads/feat/orphan',
    displayName: 'feat-orphan',
    isMainWorktree: false,
    parentWorktreeId: 'repoA::/work/deleted-parent'
  }

  const roster = [mainA, parentFeatA, childOfParentA, childFallbackA, mainB, childMissingParent]

  // 1. Explicit parentWorktreeId wins over main worktree
  const explicit = resolveParentWorktree(childOfParentA, roster)
  assert.equal(explicit.source, 'orca_parent_id')
  assert.equal(explicit.parentWorktreeId, parentFeatA.id)
  assert.equal(explicit.parentBranch, 'feat/parent')
  assert.equal(explicit.parentIsWorking, true)

  // 2. Fallback picks same-repo main worktree (not repoB's main)
  const fallback = resolveParentWorktree(childFallbackA, roster)
  assert.equal(fallback.source, 'main_worktree_fallback')
  assert.equal(fallback.parentWorktreeId, mainA.id)
  assert.equal(fallback.parentBranch, 'main')
  assert.equal(fallback.parentIsWorking, false)

  // 3. Explicit missing parentWorktreeId does NOT silently redirect to main
  const missing = resolveParentWorktree(childMissingParent, roster)
  assert.equal(missing.source, 'orca_parent_id')
  assert.equal(missing.parentWorktreeId, 'repoA::/work/deleted-parent')
  assert.equal(missing.parentPath, null)

  // 4. Main worktree has no parent
  const rootRes = resolveParentWorktree(mainA, roster)
  assert.equal(rootRes.source, 'none')
  assert.equal(rootRes.parentWorktreeId, null)

  // 5. Repo isolation: child in repoC cannot fall back to repoA or repoB
  const childRepoC: ReintegrateWorktreeRef = {
    id: 'repoC::/work/repo-c-feat',
    repoId: 'repoC',
    path: '/work/repo-c-feat',
    branch: 'feat/c',
    displayName: 'feat-c',
    isMainWorktree: false
  }
  const isolated = resolveParentWorktree(childRepoC, roster)
  assert.equal(isolated.source, 'none')
})

test('parseMergeTreeConflicts handles modern write-tree, name-only, C-quoted paths, legacy merge-tree, and errors', () => {
  // Clean modern output
  const clean = parseMergeTreeConflicts('97665dade0463ef51b4f7da45c19bcdcdc22b1d2\n', '', 0)
  assert.equal(clean.hasConflicts, false)
  assert.deepEqual(clean.conflictFiles, [])

  // Modern write-tree conflict with stage lines (deduplicated across stages 1/2/3), spaces, and C-quoted path
  const modernConflictStdout = [
    'c729cd6f6a0ecd795b6cbce7db807a68d313d858',
    '100644 a29bdeb434d874c9b1d8969c40c42161b03fafdc 1\tsrc/a.ts',
    '100644 cdbb7db4e1c1df70dea7227ace4afda21cf85cdc 2\tsrc/a.ts',
    '100644 41ee0f351356cacfac3386f856545e6697b3db65 3\tsrc/a.ts',
    '100644 ce013625030ba8dba906f756967f9e9ca394464a 1\tsrc/b space.txt',
    '100644 320927daa457645a517f5b9f8c057515634bba26 2\tsrc/b space.txt',
    '100644 2d030d7bc1bbfbdee332aaf691447b30cdea375b 1\t"src/caf\\303\\251.txt"',
    '',
    'Auto-merging src/a.ts',
    'CONFLICT (content): Merge conflict in src/a.ts'
  ].join('\n')
  const modernParsed = parseMergeTreeConflicts(modernConflictStdout, '', 1)
  assert.equal(modernParsed.hasConflicts, true)
  assert.deepEqual(modernParsed.conflictFiles, ['src/a.ts', 'src/b space.txt', 'src/café.txt'])

  // Modern --name-only output
  const nameOnlyStdout = [
    'c729cd6f6a0ecd795b6cbce7db807a68d313d858',
    'src/one.ts',
    'src/two space.ts',
    '',
    'CONFLICT (content): Merge conflict in src/one.ts'
  ].join('\n')
  const nameOnlyParsed = parseMergeTreeConflicts(nameOnlyStdout, '', 1)
  assert.equal(nameOnlyParsed.hasConflicts, true)
  assert.deepEqual(nameOnlyParsed.conflictFiles, ['src/one.ts', 'src/two space.ts'])

  // Message-only fallback
  const msgOnly = parseMergeTreeConflicts(
    'CONFLICT (content): Merge conflict in src/only-msg.ts\n',
    '',
    1
  )
  assert.equal(msgOnly.hasConflicts, true)
  assert.deepEqual(msgOnly.conflictFiles, ['src/only-msg.ts'])

  // Legacy merge-tree: non-overlapping changed-in-both & clean delete should NOT flag conflicts
  const legacyCleanStdout = [
    'changed in both',
    '  base   100644 f00c965d8307308469e537302baa73048488f162 both-clean.txt',
    '  our    100644 614a98f20da3fd7e63e538ddfc0b40b92ecbe6e5 both-clean.txt',
    '  their  100644 197aab8d9bf73f7a171c43897a6f58e6e9be6116 both-clean.txt',
    '@@ -7,4 +7,4 @@',
    ' 7',
    '-10',
    '+10-feat',
    'removed in remote',
    '  base   100644 b023018cabc396e7692c70bbf5784a93d3f738ab clean-del.txt',
    '  our    100644 b023018cabc396e7692c70bbf5784a93d3f738ab clean-del.txt',
    '@@ -1 +0,0 @@',
    '-bye'
  ].join('\n')
  const legacyClean = parseMergeTreeConflicts(legacyCleanStdout, '', 0)
  assert.equal(legacyClean.hasConflicts, false)
  assert.deepEqual(legacyClean.conflictFiles, [])

  // Legacy merge-tree: real content conflict + modify/delete conflict
  const legacyConflictStdout = [
    'changed in both',
    '  base   100644 a29bdeb434d874c9b1d8969c40c42161b03fafdc src/a.txt',
    '  our    100644 cdbb7db4e1c1df70dea7227ace4afda21cf85cdc src/a.txt',
    '  their  100644 41ee0f351356cacfac3386f856545e6697b3db65 src/a.txt',
    '@@ -1 +1,5 @@',
    '+<<<<<<< .our',
    ' main-line1',
    '+=======',
    '+feat-line1',
    '+>>>>>>> .their',
    'removed in remote',
    '  base   100644 2d030d7bc1bbfbdee332aaf691447b30cdea375b src/del.txt',
    '  our    100644 7bbd22d567ff68f79c4f684742ae57ddb17af380 src/del.txt'
  ].join('\n')
  const legacyConflict = parseMergeTreeConflicts(legacyConflictStdout, '', 0)
  assert.equal(legacyConflict.hasConflicts, true)
  assert.deepEqual(legacyConflict.conflictFiles, ['src/a.txt', 'src/del.txt'])

  // Non-conflict error exit codes
  assert.deepEqual(parseMergeTreeConflicts('', 'fatal: Not a valid object name', 128), {
    hasConflicts: false,
    conflictFiles: []
  })
  assert.deepEqual(parseMergeTreeConflicts('', 'fatal: bad ref', 1), {
    hasConflicts: false,
    conflictFiles: []
  })
})

test('previewReintegrate blocks remote, detached, same_branch, missing parent, active sessions, and unsafe refs', async () => {
  const gitCalls: Array<{ cwd: string; args: readonly string[] }> = []
  const mockRunner: Pick<ReintegrateRunner, 'runGit'> = {
    async runGit(cwd, args) {
      gitCalls.push({ cwd, args })
      if (args[0] === 'status') {
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: '/repo/.git\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2]?.startsWith('refs/heads/')) {
        return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-list') {
        return { stdout: '0\t2\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'merge-tree') {
        return { stdout: '97665dade0463ef51b4f7da45c19bcdcdc22b1d2\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 }
    }
  }

  const parent: ReintegrateWorktreeRef = {
    id: 'r1::/repo/main',
    repoId: 'r1',
    path: '/repo/main',
    branch: 'main',
    displayName: 'main',
    isMainWorktree: true
  }
  const child: ReintegrateWorktreeRef = {
    id: 'r1::/repo/feat',
    repoId: 'r1',
    path: '/repo/feat',
    branch: 'feat/x',
    displayName: 'feat-x',
    isMainWorktree: false
  }

  // Remote blocked before git
  const remotePreview = await previewReintegrate({ ...child, isRemote: true }, [parent], mockRunner)
  assert.equal(remotePreview.ok, false)
  assert.equal(remotePreview.blockedReasons[0]?.code, 'remote_unsupported')
  assert.equal(gitCalls.length, 0)

  // Detached HEAD blocked before git
  const detachedPreview = await previewReintegrate(
    { ...child, branch: '(detached)' },
    [parent],
    mockRunner
  )
  assert.equal(detachedPreview.ok, false)
  assert.equal(detachedPreview.blockedReasons[0]?.code, 'detached_head')
  assert.equal(gitCalls.length, 0)

  // Same branch blocked before git
  const sameBranchPreview = await previewReintegrate(
    { ...child, branch: 'main' },
    [parent],
    mockRunner
  )
  assert.equal(sameBranchPreview.ok, false)
  assert.equal(sameBranchPreview.blockedReasons[0]?.code, 'same_branch')
  assert.equal(gitCalls.length, 0)

  // Unsafe option-like branch rejected before git
  const unsafePreview = await previewReintegrate(
    { ...child, branch: '--upload-pack=evil' },
    [parent],
    mockRunner
  )
  assert.equal(unsafePreview.ok, false)
  assert.equal(unsafePreview.blockedReasons[0]?.code, 'git_error')
  assert.equal(gitCalls.length, 0)

  // Missing explicit parent blocked before git
  const missingPreview = await previewReintegrate(
    { ...child, parentWorktreeId: 'r1::/repo/gone' },
    [parent],
    mockRunner
  )
  assert.equal(missingPreview.ok, false)
  assert.equal(missingPreview.blockedReasons[0]?.code, 'parent_missing')
  assert.equal(gitCalls.length, 0)

  // Active child + active parent both reported while still computing read-only preview stats
  const activePreview = await previewReintegrate(
    { ...child, isWorking: true },
    [{ ...parent, isWorking: true }],
    mockRunner
  )
  assert.equal(activePreview.ok, false)
  assert.equal(activePreview.childActive, true)
  assert.equal(activePreview.parentActive, true)
  assert.equal(activePreview.aheadCount, 2)
  assert.equal(activePreview.behindCount, 0)
  assert.deepEqual(activePreview.supportedModes, [])
  assert.deepEqual(
    activePreview.blockedReasons.map((b) => b.code),
    ['child_active', 'parent_active']
  )
})

test('previewReintegrate falls back safely to legacy 3-way merge-tree on older Git versions', async () => {
  const calls: string[] = []
  const legacyRunner: Pick<ReintegrateRunner, 'runGit'> = {
    async runGit(_cwd, args) {
      calls.push(args.join(' '))
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: '/repo/.git\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: '2222222222222222222222222222222222222222\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2]?.startsWith('refs/heads/')) {
        return { stdout: '2222222222222222222222222222222222222222\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-list') return { stdout: '1\t2\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree' && args[1] === '--write-tree') {
        return {
          stdout: '',
          stderr: "error: unknown option `write-tree'\nusage: git merge-tree <base-tree> <branch1> <branch2>",
          exitCode: 129
        }
      }
      if (args[0] === 'merge-base') {
        return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'merge-tree' && args[1] === '1111111111111111111111111111111111111111') {
        return {
          stdout: [
            'changed in both',
            '  base   100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa src/conflict.ts',
            '  our    100644 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb src/conflict.ts',
            '  their  100644 cccccccccccccccccccccccccccccccccccccccc src/conflict.ts',
            '@@ -1 +1,5 @@',
            '+<<<<<<< .our',
            ' parent',
            '+=======',
            '+child',
            '+>>>>>>> .their'
          ].join('\n'),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: 'unexpected command', exitCode: 1 }
    }
  }

  const parent: ReintegrateWorktreeRef = {
    id: 'r1::/repo/main',
    repoId: 'r1',
    path: '/repo/main',
    branch: 'main',
    displayName: 'main',
    isMainWorktree: true
  }
  const child: ReintegrateWorktreeRef = {
    id: 'r1::/repo/feat',
    repoId: 'r1',
    path: '/repo/feat',
    branch: 'feat/legacy',
    displayName: 'feat-legacy',
    isMainWorktree: false
  }

  const preview = await previewReintegrate(child, [parent, child], legacyRunner)
  assert.equal(preview.dryRunMethod, 'merge-tree-legacy')
  assert.equal(preview.ok, false)
  assert.equal(preview.hasConflicts, true)
  assert.deepEqual(preview.conflictFiles, ['src/conflict.ts'])
  assert.equal(preview.blockedReasons[0]?.code, 'merge_conflict')
  assert.equal(
    calls.includes('merge-base 2222222222222222222222222222222222222222 2222222222222222222222222222222222222222'),
    true
  )
})

test('executeReintegrate re-verifies fresh state, aborts cleanly on runtime failure, and handles cleanup error gracefully', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-reint-mock-'))
  const parentDir = path.join(tmpRoot, 'main')
  const childDir = path.join(tmpRoot, 'feat')
  const parentGitDir = path.join(parentDir, '.git')
  await fsp.mkdir(parentGitDir, { recursive: true })
  await fsp.mkdir(childDir, { recursive: true })
  const squashMsgPath = path.join(parentGitDir, 'SQUASH_MSG')

  try {
  const parent: ReintegrateWorktreeRef = {
    id: `r1::${parentDir}`,
    repoId: 'r1',
    path: parentDir,
    branch: 'main',
    displayName: 'main',
    isMainWorktree: true
  }
  const child: ReintegrateWorktreeRef = {
    id: `r1::${childDir}`,
    repoId: 'r1',
    path: childDir,
    branch: 'feat/a',
    displayName: 'feat-a',
    isMainWorktree: false
  }

  // 1. Fresh roster shows parent became active -> refuses before merge or cleanup
  const mutatingCalls: string[] = []
  const headSha = '1111111111111111111111111111111111111111'
  const activeGuardRunner: ReintegrateRunner = {
    async runGit(_cwd, args) {
      if (args[0] === 'merge') mutatingCalls.push(args.join(' '))
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: `${parentGitDir}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: `${squashMsgPath}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[2]?.startsWith('refs/heads/'))) {
        return { stdout: `${headSha}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-list') return { stdout: '0\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') {
        return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      mutatingCalls.push(`orca ${args.join(' ')}`)
      return {} as T
    }
  }
  const blocked = await executeReintegrate(
    {
      child,
      parent,
      mode: 'ff-only',
      cleanupChildAfterMerge: true,
      expectedChildHeadSha: headSha,
      expectedParentHeadSha: headSha
    },
    [{ ...parent, isWorking: true }, child],
    activeGuardRunner
  )
  assert.equal(blocked.ok, false)
  assert.equal(blocked.blockedCode, 'parent_active')
  assert.deepEqual(mutatingCalls, [])

  // 2. Unexpected merge conflict during `merge` mode triggers `git merge --abort` (when owned) and skips cleanup
  const mergeAbortLog: string[] = []
  let mergeAttempted = false
  const abortRunner: ReintegrateRunner = {
    async runGit(_cwd, args) {
      mergeAbortLog.push(args.join(' '))
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: `${parentGitDir}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: `${squashMsgPath}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[2]?.startsWith('refs/heads/'))) {
        return { stdout: `${headSha}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args.includes('MERGE_HEAD')) {
        return mergeAttempted
          ? { stdout: `${headSha}\n`, stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'rev-parse' && (args.includes('CHERRY_PICK_HEAD') || args.includes('REBASE_HEAD'))) {
        return { stdout: '', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'rev-list') return { stdout: '1\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') {
        return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        mergeAttempted = true
        return {
          stdout: 'CONFLICT (content): Merge conflict in src/race.ts\nAutomatic merge failed',
          stderr: '',
          exitCode: 1
        }
      }
      if (args[0] === 'merge' && args[1] === '--abort') {
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      mergeAbortLog.push(`orca ${args.join(' ')}`)
      return {} as T
    }
  }
  const mergeFailed = await executeReintegrate(
    {
      child,
      parent,
      mode: 'merge',
      cleanupChildAfterMerge: true,
      expectedChildHeadSha: headSha,
      expectedParentHeadSha: headSha
    },
    [parent, child],
    abortRunner
  )
  assert.equal(mergeFailed.ok, false)
  assert.equal(mergeFailed.blockedCode, 'merge_conflict')
  assert.deepEqual(mergeFailed.conflictFiles, ['src/race.ts'])
  assert.equal(mergeAbortLog.includes('merge --abort'), true)
  assert.equal(mergeAbortLog.some((c) => c.startsWith('orca ')), false)

  // 3. Unexpected squash commit failure triggers `git reset --merge` (when SQUASH_MSG owned) and skips cleanup
  const squashResetLog: string[] = []
  let squashStaged = false
  let squashResetDone = false
  const squashFailRunner: ReintegrateRunner = {
    async runGit(_cwd, args) {
      squashResetLog.push(args.join(' '))
      if (args[0] === 'status') {
        return {
          stdout: squashStaged && !squashResetDone ? 'M  src/a.ts\n' : '',
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: `${parentGitDir}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: `${squashMsgPath}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[2]?.startsWith('refs/heads/'))) {
        return { stdout: `${headSha}\n`, stderr: '', exitCode: 0 }
      }
      if (
        args[0] === 'rev-parse' &&
        (args.includes('MERGE_HEAD') ||
          args.includes('CHERRY_PICK_HEAD') ||
          args.includes('REBASE_HEAD'))
      ) {
        return { stdout: '', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'rev-list') return { stdout: '0\t2\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') {
        return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'merge' && args[1] === '--squash') {
        squashStaged = true
        await fsp.writeFile(squashMsgPath, 'Squashed commit of the following:\n', 'utf8')
        return { stdout: 'Squash commit -- not updating HEAD\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'commit') {
        return { stdout: '', stderr: 'pre-commit hook rejected', exitCode: 1 }
      }
      if (args[0] === 'reset' && args[1] === '--merge') {
        squashResetDone = true
        await fsp.rm(squashMsgPath, { force: true })
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      squashResetLog.push(`orca ${args.join(' ')}`)
      return {} as T
    }
  }
  const squashFailed = await executeReintegrate(
    {
      child,
      parent,
      mode: 'squash',
      cleanupChildAfterMerge: true,
      expectedChildHeadSha: headSha,
      expectedParentHeadSha: headSha
    },
    [parent, child],
    squashFailRunner
  )
  assert.equal(squashFailed.ok, false)
  assert.equal(squashFailed.blockedCode, 'git_error')
  assert.equal(squashResetLog.includes('reset --merge'), true)
  assert.equal(squashResetLog.some((c) => c.startsWith('orca ')), false)

  // 4. Merge succeeds but optional `orca worktree rm` throws -> ok remains true with mergedCommitSha & childCleanedUp=false
  const ffHeadSha = '1234567890abcdef1234567890abcdef12345678'
  const cleanupFailRunner: ReintegrateRunner = {
    async runGit(_cwd, args) {
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: `${parentGitDir}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: `${squashMsgPath}\n`, stderr: '', exitCode: 0 }
      }
      if (
        args[0] === 'rev-parse' &&
        (args.includes('MERGE_HEAD') ||
          args.includes('CHERRY_PICK_HEAD') ||
          args.includes('REBASE_HEAD'))
      ) {
        return { stdout: '', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'rev-list') return { stdout: '0\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') {
        return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'merge') return { stdout: 'Fast-forward\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[2]?.startsWith('refs/heads/'))) {
        return { stdout: `${ffHeadSha}\n`, stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [
            { id: child.id, path: child.path, isMainWorktree: false, hostId: 'local' }
          ]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          worktrees: [{ worktreeId: child.id, path: child.path, status: 'inactive', hostId: 'local', agents: [] }]
        } as T
      }
      throw new Error('EBUSY: file locked')
    }
  }
  const partialOk = await executeReintegrate(
    {
      child,
      parent,
      mode: 'ff-only',
      cleanupChildAfterMerge: true,
      expectedChildHeadSha: ffHeadSha,
      expectedParentHeadSha: ffHeadSha
    },
    [parent, child],
    cleanupFailRunner
  )
  assert.equal(partialOk.ok, true)
  assert.equal(partialOk.mergedCommitSha, '1234567890abcdef1234567890abcdef12345678')
  assert.equal(partialOk.childCleanedUp, false)
  assert.equal(partialOk.branchDeleted, null)
  assert.match(partialOk.detail, /cleanup failed/i)
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('real Git worktree integration: ff-only reintegration + nothing_to_merge afterward', async () => {
  const { tmpRoot, mainPath, cleanup } = await createTempRepoWithWorktrees()
  try {
    const childPath = path.join(tmpRoot, 'wt-ff')
    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/ff', childPath, 'main'])

    await fsp.writeFile(path.join(childPath, 'ff-1.txt'), 'commit 1\n', 'utf8')
    await mustGit(childPath, ['add', '.'])
    await mustGit(childPath, ['commit', '-m', 'feat commit 1'])

    await fsp.writeFile(path.join(childPath, 'ff-2.txt'), 'commit 2\n', 'utf8')
    await mustGit(childPath, ['add', '.'])
    await mustGit(childPath, ['commit', '-m', 'feat commit 2'])
    const expectedSha = await mustGit(childPath, ['rev-parse', 'HEAD'])

    const mainRef: ReintegrateWorktreeRef = {
      id: `repo::${mainPath}`,
      repoId: 'repo',
      path: mainPath,
      branch: 'refs/heads/main',
      displayName: 'main',
      isMainWorktree: true
    }
    const childRef: ReintegrateWorktreeRef = {
      id: `repo::${childPath}`,
      repoId: 'repo',
      path: childPath,
      branch: 'refs/heads/feat/ff',
      displayName: 'wt-ff',
      isMainWorktree: false
    }

    const nodeRunner = new NodeCommandRunner()
    const orcaCalls: Array<readonly string[]> = []
    const runner: ReintegrateRunner = {
      runGit: (cwd, args, timeoutMs) => nodeRunner.runGit(cwd, args, timeoutMs),
      runOrcaJson: async <T>(args: readonly string[]): Promise<T> => {
        orcaCalls.push(args)
        return { removed: true, branchDeleted: false } as T
      }
    }

    const preview = await previewReintegrate(childRef, [mainRef, childRef], runner)
    assert.equal(preview.ok, true)
    assert.equal(preview.aheadCount, 2)
    assert.equal(preview.behindCount, 0)
    assert.equal(preview.canFastForward, true)
    assert.equal(preview.hasConflicts, false)
    assert.equal(preview.dryRunMethod, 'merge-tree-write-tree')
    assert.deepEqual(preview.supportedModes, ['ff-only', 'merge', 'squash'])

    const execRes = await executeReintegrate(
      {
        child: childRef,
        parent: mainRef,
        mode: 'ff-only',
        cleanupChildAfterMerge: false,
        expectedChildHeadSha: preview.childHeadSha,
        expectedParentHeadSha: preview.parentHeadSha
      },
      [mainRef, childRef],
      runner
    )
    assert.equal(execRes.ok, true)
    assert.equal(execRes.mode, 'ff-only')
    assert.equal(execRes.mergedCommitSha, expectedSha)
    assert.equal(execRes.childCleanedUp, false)
    assert.equal(execRes.branchDeleted, null)
    assert.equal(orcaCalls.length, 0)

    const parentHead = await mustGit(mainPath, ['rev-parse', 'HEAD'])
    assert.equal(parentHead, expectedSha)
    const content = await fsp.readFile(path.join(mainPath, 'ff-2.txt'), 'utf8')
    assert.equal(content, 'commit 2\n')

    // Re-previewing after fast-forward reports nothing_to_merge
    const afterPreview = await previewReintegrate(childRef, [mainRef, childRef], runner)
    assert.equal(afterPreview.ok, false)
    assert.equal(afterPreview.aheadCount, 0)
    assert.equal(afterPreview.blockedReasons[0]?.code, 'nothing_to_merge')
  } finally {
    await cleanup()
  }
})

test('real Git worktree integration: diverged merge refuses ff-only, succeeds with merge commit', async () => {
  const { tmpRoot, mainPath, cleanup } = await createTempRepoWithWorktrees()
  try {
    const childPath = path.join(tmpRoot, 'wt-merge')
    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/merge', childPath, 'main'])

    // Advance child
    await fsp.writeFile(path.join(childPath, 'child-only.txt'), 'from child\n', 'utf8')
    await mustGit(childPath, ['add', '.'])
    await mustGit(childPath, ['commit', '-m', 'child work'])

    // Advance parent on an unrelated file
    await fsp.writeFile(path.join(mainPath, 'parent-only.txt'), 'from parent\n', 'utf8')
    await mustGit(mainPath, ['add', '.'])
    await mustGit(mainPath, ['commit', '-m', 'parent work'])
    const parentBeforeSha = await mustGit(mainPath, ['rev-parse', 'HEAD'])

    const mainRef: ReintegrateWorktreeRef = {
      id: `repo::${mainPath}`,
      repoId: 'repo',
      path: mainPath,
      branch: 'main',
      displayName: 'main',
      isMainWorktree: true
    }
    const childRef: ReintegrateWorktreeRef = {
      id: `repo::${childPath}`,
      repoId: 'repo',
      path: childPath,
      branch: 'feat/merge',
      displayName: 'wt-merge',
      isMainWorktree: false
    }

    const nodeRunner = new NodeCommandRunner()
    const runner: ReintegrateRunner = {
      runGit: (cwd, args, timeoutMs) => nodeRunner.runGit(cwd, args, timeoutMs),
      runOrcaJson: async <T>(): Promise<T> => ({}) as T
    }

    const preview = await previewReintegrate(childRef, [mainRef, childRef], runner)
    assert.equal(preview.ok, true)
    assert.equal(preview.aheadCount, 1)
    assert.equal(preview.behindCount, 1)
    assert.equal(preview.canFastForward, false)
    assert.equal(preview.hasConflicts, false)
    assert.deepEqual(preview.supportedModes, ['merge', 'squash'])

    // Refuses ff-only cleanly without changing parent HEAD
    const ffAttempt = await executeReintegrate(
      {
        child: childRef,
        parent: mainRef,
        mode: 'ff-only',
        expectedChildHeadSha: preview.childHeadSha,
        expectedParentHeadSha: preview.parentHeadSha
      },
      [mainRef, childRef],
      runner
    )
    assert.equal(ffAttempt.ok, false)
    assert.equal(ffAttempt.blockedCode, 'not_ff_possible')
    assert.equal(await mustGit(mainPath, ['rev-parse', 'HEAD']), parentBeforeSha)

    // Succeeds with merge commit (2 parents)
    const mergeRes = await executeReintegrate(
      {
        child: childRef,
        parent: mainRef,
        mode: 'merge',
        expectedChildHeadSha: preview.childHeadSha,
        expectedParentHeadSha: preview.parentHeadSha
      },
      [mainRef, childRef],
      runner
    )
    assert.equal(mergeRes.ok, true)
    assert.equal(mergeRes.mode, 'merge')
    assert.ok(mergeRes.mergedCommitSha)

    const parentsLine = await mustGit(mainPath, ['rev-list', '--parents', '-n', '1', 'HEAD'])
    assert.equal(parentsLine.split(/\s+/).length, 3) // commit + 2 parents
    assert.equal(await fsp.readFile(path.join(mainPath, 'child-only.txt'), 'utf8'), 'from child\n')
    assert.equal(await fsp.readFile(path.join(mainPath, 'parent-only.txt'), 'utf8'), 'from parent\n')
    assert.equal(await mustGit(mainPath, ['status', '--porcelain']), '')
  } finally {
    await cleanup()
  }
})

test('real Git worktree integration: squash merge creates single commit and triggers optional orca worktree rm', async () => {
  const { tmpRoot, mainPath, cleanup } = await createTempRepoWithWorktrees()
  try {
    const childPath = path.join(tmpRoot, 'wt-squash')
    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/squash', childPath, 'main'])

    await fsp.writeFile(path.join(childPath, 'sq-1.txt'), 'one\n', 'utf8')
    await mustGit(childPath, ['add', '.'])
    await mustGit(childPath, ['commit', '-m', 'wip 1'])

    await fsp.writeFile(path.join(childPath, 'sq-2.txt'), 'two\n', 'utf8')
    await mustGit(childPath, ['add', '.'])
    await mustGit(childPath, ['commit', '-m', 'wip 2'])

    await fsp.writeFile(path.join(mainPath, 'main-extra.txt'), 'main\n', 'utf8')
    await mustGit(mainPath, ['add', '.'])
    await mustGit(mainPath, ['commit', '-m', 'main advance'])

    const mainRef: ReintegrateWorktreeRef = {
      id: `repo::${mainPath}`,
      repoId: 'repo',
      path: mainPath,
      branch: 'main',
      displayName: 'main',
      isMainWorktree: true
    }
    const childRef: ReintegrateWorktreeRef = {
      id: `repo::${childPath}`,
      repoId: 'repo',
      path: childPath,
      branch: 'feat/squash',
      displayName: 'wt-squash',
      isMainWorktree: false
    }

    const nodeRunner = new NodeCommandRunner()
    const orcaCalls: Array<readonly string[]> = []
    const runner: ReintegrateRunner = {
      runGit: (cwd, args, timeoutMs) => nodeRunner.runGit(cwd, args, timeoutMs),
      runOrcaJson: async <T>(args: readonly string[]): Promise<T> => {
        orcaCalls.push(args)
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [
              { id: childRef.id, path: childRef.path, isMainWorktree: false, hostId: 'local' }
            ]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            worktrees: [
              { worktreeId: childRef.id, path: childRef.path, status: 'inactive', hostId: 'local', agents: [] }
            ]
          } as T
        }
        return { removed: true, branchDeleted: true } as T
      }
    }

    const preview = await previewReintegrate(childRef, [mainRef, childRef], runner)
    assert.equal(preview.ok, true)

    const res = await executeReintegrate(
      {
        child: childRef,
        parent: mainRef,
        mode: 'squash',
        squashMessage: 'feat: squash reintegrate worktree',
        cleanupChildAfterMerge: true,
        deleteChildBranch: true,
        expectedChildHeadSha: preview.childHeadSha,
        expectedParentHeadSha: preview.parentHeadSha
      },
      [mainRef, childRef],
      runner
    )

    assert.equal(res.ok, true)
    assert.equal(res.mode, 'squash')
    assert.ok(res.mergedCommitSha)
    assert.equal(res.childCleanedUp, true)
    assert.equal(res.branchDeleted, true)
    assert.deepEqual(orcaCalls, [
      ['worktree', 'list', '--json', '--environment', 'local'],
      ['worktree', 'ps', '--limit', '500', '--json', '--environment', 'local'],
      [
        'worktree',
        'rm',
        '--worktree',
        `id:${childRef.id}`,
        '--environment',
        'local',
        '--delete-branch',
        '--json'
      ]
    ])

    // Squash commit has exactly 1 parent and uses the custom message
    const parentsLine = await mustGit(mainPath, ['rev-list', '--parents', '-n', '1', 'HEAD'])
    assert.equal(parentsLine.split(/\s+/).length, 2)
    const subject = await mustGit(mainPath, ['log', '-1', '--pretty=%s'])
    assert.equal(subject, 'feat: squash reintegrate worktree')
    assert.equal(await fsp.readFile(path.join(mainPath, 'sq-1.txt'), 'utf8'), 'one\n')
    assert.equal(await fsp.readFile(path.join(mainPath, 'sq-2.txt'), 'utf8'), 'two\n')
    assert.equal(await mustGit(mainPath, ['status', '--porcelain']), '')
  } finally {
    await cleanup()
  }
})

test('real Git worktree integration: dirty guard blocks BOTH dirty child and dirty parent without mutating', async () => {
  const { tmpRoot, mainPath, cleanup } = await createTempRepoWithWorktrees()
  try {
    const childPath = path.join(tmpRoot, 'wt-dirty')
    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/dirty', childPath, 'main'])

    await fsp.writeFile(path.join(childPath, 'committed.txt'), 'ready\n', 'utf8')
    await mustGit(childPath, ['add', '.'])
    await mustGit(childPath, ['commit', '-m', 'child commit'])
    const parentHeadBefore = await mustGit(mainPath, ['rev-parse', 'HEAD'])

    const mainRef: ReintegrateWorktreeRef = {
      id: `repo::${mainPath}`,
      repoId: 'repo',
      path: mainPath,
      branch: 'main',
      displayName: 'main',
      isMainWorktree: true
    }
    const childRef: ReintegrateWorktreeRef = {
      id: `repo::${childPath}`,
      repoId: 'repo',
      path: childPath,
      branch: 'feat/dirty',
      displayName: 'wt-dirty',
      isMainWorktree: false
    }

    const nodeRunner = new NodeCommandRunner()
    const runner: ReintegrateRunner = {
      runGit: (cwd, args, timeoutMs) => nodeRunner.runGit(cwd, args, timeoutMs),
      runOrcaJson: async <T>(): Promise<T> => {
        throw new Error('should not call orca on blocked execution')
      }
    }

    // 1. Dirty child blocks preview and execution
    const dirtyChildFile = path.join(childPath, 'uncommitted.txt')
    await fsp.writeFile(dirtyChildFile, 'draft\n', 'utf8')

    const dirtyChildPreview = await previewReintegrate(childRef, [mainRef, childRef], runner)
    assert.equal(dirtyChildPreview.ok, false)
    assert.equal(dirtyChildPreview.childDirtyCount, 1)
    assert.equal(dirtyChildPreview.parentDirtyCount, 0)
    assert.equal(dirtyChildPreview.blockedReasons[0]?.code, 'child_dirty')
    assert.deepEqual(dirtyChildPreview.supportedModes, [])

    const dirtyChildExec = await executeReintegrate(
      { child: childRef, parent: mainRef, mode: 'ff-only', cleanupChildAfterMerge: true },
      [mainRef, childRef],
      runner
    )
    assert.equal(dirtyChildExec.ok, false)
    assert.equal(dirtyChildExec.blockedCode, 'child_dirty')
    assert.equal(await mustGit(mainPath, ['rev-parse', 'HEAD']), parentHeadBefore)

    // Clean child, now dirty parent
    await fsp.rm(dirtyChildFile)
    const dirtyParentFile = path.join(mainPath, 'parent-wip.txt')
    await fsp.writeFile(dirtyParentFile, 'wip\n', 'utf8')

    const dirtyParentPreview = await previewReintegrate(childRef, [mainRef, childRef], runner)
    assert.equal(dirtyParentPreview.ok, false)
    assert.equal(dirtyParentPreview.childDirtyCount, 0)
    assert.equal(dirtyParentPreview.parentDirtyCount, 1)
    assert.equal(dirtyParentPreview.blockedReasons[0]?.code, 'parent_dirty')

    const dirtyParentExec = await executeReintegrate(
      { child: childRef, parent: mainRef, mode: 'merge', cleanupChildAfterMerge: true },
      [mainRef, childRef],
      runner
    )
    assert.equal(dirtyParentExec.ok, false)
    assert.equal(dirtyParentExec.blockedCode, 'parent_dirty')
    assert.equal(await mustGit(mainPath, ['rev-parse', 'HEAD']), parentHeadBefore)
  } finally {
    await cleanup()
  }
})

test('real Git worktree integration: non-mutating conflict dry-run reports exact files and refuses execution', async () => {
  const { tmpRoot, mainPath, cleanup } = await createTempRepoWithWorktrees()
  try {
    const childPath = path.join(tmpRoot, 'wt-conflict')
    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/conflict', childPath, 'main'])

    // Conflicting edits in both branches across normal + space-containing file paths
    await fsp.writeFile(path.join(childPath, 'src', 'shared.ts'), 'export const value = 2\n', 'utf8')
    await fsp.writeFile(path.join(childPath, 'src', 'file with space.txt'), 'child line\n', 'utf8')
    await mustGit(childPath, ['add', '.'])
    await mustGit(childPath, ['commit', '-m', 'child conflicting edits'])

    await fsp.writeFile(path.join(mainPath, 'src', 'shared.ts'), 'export const value = 99\n', 'utf8')
    await fsp.writeFile(path.join(mainPath, 'src', 'file with space.txt'), 'parent line\n', 'utf8')
    await mustGit(mainPath, ['add', '.'])
    await mustGit(mainPath, ['commit', '-m', 'parent conflicting edits'])
    const parentHeadBefore = await mustGit(mainPath, ['rev-parse', 'HEAD'])

    const mainRef: ReintegrateWorktreeRef = {
      id: `repo::${mainPath}`,
      repoId: 'repo',
      path: mainPath,
      branch: 'main',
      displayName: 'main',
      isMainWorktree: true
    }
    const childRef: ReintegrateWorktreeRef = {
      id: `repo::${childPath}`,
      repoId: 'repo',
      path: childPath,
      branch: 'feat/conflict',
      displayName: 'wt-conflict',
      isMainWorktree: false
    }

    const nodeRunner = new NodeCommandRunner()
    const runner: ReintegrateRunner = {
      runGit: (cwd, args, timeoutMs) => nodeRunner.runGit(cwd, args, timeoutMs),
      runOrcaJson: async <T>(): Promise<T> => {
        throw new Error('should not invoke orca on conflicting merge')
      }
    }

    const preview = await previewReintegrate(childRef, [mainRef, childRef], runner)
    assert.equal(preview.ok, false)
    assert.equal(preview.aheadCount, 1)
    assert.equal(preview.behindCount, 1)
    assert.equal(preview.hasConflicts, true)
    assert.equal(preview.dryRunMethod, 'merge-tree-write-tree')
    assert.deepEqual([...preview.conflictFiles].sort(), ['src/file with space.txt', 'src/shared.ts'])
    assert.equal(preview.blockedReasons[0]?.code, 'merge_conflict')
    assert.deepEqual(preview.supportedModes, [])

    // Preview must be 100% non-mutating
    assert.equal(await mustGit(mainPath, ['rev-parse', 'HEAD']), parentHeadBefore)
    assert.equal(await mustGit(mainPath, ['status', '--porcelain']), '')

    // Both merge and squash execution refuse cleanly without touching parent
    for (const mode of ['merge', 'squash'] as const) {
      const execRes = await executeReintegrate(
        { child: childRef, parent: mainRef, mode, cleanupChildAfterMerge: true },
        [mainRef, childRef],
        runner
      )
      assert.equal(execRes.ok, false)
      assert.equal(execRes.blockedCode, 'merge_conflict')
      assert.deepEqual([...(execRes.conflictFiles ?? [])].sort(), [
        'src/file with space.txt',
        'src/shared.ts'
      ])
      assert.equal(await mustGit(mainPath, ['rev-parse', 'HEAD']), parentHeadBefore)
      assert.equal(await mustGit(mainPath, ['status', '--porcelain']), '')
    }
  } finally {
    await cleanup()
  }
})

test('real Git worktree integration: child-of-child reintegrates into explicit parentWorktreeId without touching main', async () => {
  const { tmpRoot, mainPath, cleanup } = await createTempRepoWithWorktrees()
  try {
    const parentFeatPath = path.join(tmpRoot, 'wt-parent-feat')
    const childFeatPath = path.join(tmpRoot, 'wt-child-feat')

    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/parent', parentFeatPath, 'main'])
    await fsp.writeFile(path.join(parentFeatPath, 'parent-base.txt'), 'parent\n', 'utf8')
    await mustGit(parentFeatPath, ['add', '.'])
    await mustGit(parentFeatPath, ['commit', '-m', 'parent base'])

    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/child', childFeatPath, 'feat/parent'])
    await fsp.writeFile(path.join(childFeatPath, 'child-leaf.txt'), 'child\n', 'utf8')
    await mustGit(childFeatPath, ['add', '.'])
    await mustGit(childFeatPath, ['commit', '-m', 'child leaf'])

    const mainHeadBefore = await mustGit(mainPath, ['rev-parse', 'HEAD'])

    const mainRef: ReintegrateWorktreeRef = {
      id: `repo::${mainPath}`,
      repoId: 'repo',
      path: mainPath,
      branch: 'main',
      displayName: 'main',
      isMainWorktree: true
    }
    const parentRef: ReintegrateWorktreeRef = {
      id: `repo::${parentFeatPath}`,
      repoId: 'repo',
      path: parentFeatPath,
      branch: 'feat/parent',
      displayName: 'wt-parent-feat',
      isMainWorktree: false
    }
    const childRef: ReintegrateWorktreeRef = {
      id: `repo::${childFeatPath}`,
      repoId: 'repo',
      path: childFeatPath,
      branch: 'feat/child',
      displayName: 'wt-child-feat',
      isMainWorktree: false,
      parentWorktreeId: parentRef.id
    }

    const nodeRunner = new NodeCommandRunner()
    const runner: ReintegrateRunner = {
      runGit: (cwd, args, timeoutMs) => nodeRunner.runGit(cwd, args, timeoutMs),
      runOrcaJson: async <T>(): Promise<T> => ({}) as T
    }

    const preview = await previewReintegrate(childRef, [mainRef, parentRef, childRef], runner)
    assert.equal(preview.ok, true)
    assert.equal(preview.parentWorktreeId, parentRef.id)
    assert.equal(preview.parentBranch, 'feat/parent')
    assert.equal(preview.aheadCount, 1)
    assert.equal(preview.behindCount, 0)

    const execRes = await executeReintegrate(
      {
        child: childRef,
        parent: parentRef,
        mode: 'ff-only',
        expectedChildHeadSha: preview.childHeadSha,
        expectedParentHeadSha: preview.parentHeadSha
      },
      [mainRef, parentRef, childRef],
      runner
    )
    assert.equal(execRes.ok, true)
    assert.equal(execRes.parentBranch, 'feat/parent')
    assert.equal(await fsp.readFile(path.join(parentFeatPath, 'child-leaf.txt'), 'utf8'), 'child\n')
    // Main worktree was completely untouched
    assert.equal(await mustGit(mainPath, ['rev-parse', 'HEAD']), mainHeadBefore)
  } finally {
    await cleanup()
  }
})

test('P1 #4 real Git integration: cross-repo explicit parentWorktreeId rejected via git-common-dir and TOCTOU HEAD SHA mismatch refused', async () => {
  const repoA = await createTempRepoWithWorktrees()
  const repoB = await createTempRepoWithWorktrees()
  try {
    const childAPath = path.join(repoA.tmpRoot, 'wt-a')
    await mustGit(repoA.mainPath, ['worktree', 'add', '-b', 'feat/shared-name', childAPath, 'main'])
    await fsp.writeFile(path.join(childAPath, 'a.txt'), 'from A\n', 'utf8')
    await mustGit(childAPath, ['add', '.'])
    await mustGit(childAPath, ['commit', '-m', 'commit in A'])

    // Even if repoB happens to have an identically named branch, cross-repo parentWorktreeId MUST be refused!
    const parentBRef: ReintegrateWorktreeRef = {
      id: `repoB::${repoB.mainPath}`,
      repoId: 'repoB',
      path: repoB.mainPath,
      branch: 'main',
      displayName: 'main-B',
      isMainWorktree: true
    }
    const childARefCross: ReintegrateWorktreeRef = {
      id: `repoA::${childAPath}`,
      repoId: 'repoA',
      path: childAPath,
      branch: 'feat/shared-name',
      displayName: 'wt-a',
      isMainWorktree: false,
      parentWorktreeId: parentBRef.id
    }

    const nodeRunner = new NodeCommandRunner()
    const runner: ReintegrateRunner = {
      runGit: (cwd, args, timeoutMs) => nodeRunner.runGit(cwd, args, timeoutMs),
      runOrcaJson: async <T>(): Promise<T> => ({ worktrees: [] }) as T
    }

    const crossPreview = await previewReintegrate(childARefCross, [parentBRef, childARefCross], runner)
    assert.equal(crossPreview.ok, false)
    assert.equal(crossPreview.blockedReasons[0]?.code, 'cross_repo')

    // Valid same-repo preview captures childHeadSha and parentHeadSha; changing HEAD before execute triggers stale_preview
    const mainARef: ReintegrateWorktreeRef = {
      id: `repoA::${repoA.mainPath}`,
      repoId: 'repoA',
      path: repoA.mainPath,
      branch: 'main',
      displayName: 'main-A',
      isMainWorktree: true
    }
    const childARef: ReintegrateWorktreeRef = {
      ...childARefCross,
      parentWorktreeId: mainARef.id
    }
    const goodPreview = await previewReintegrate(childARef, [mainARef, childARef], runner)
    assert.equal(goodPreview.ok, true)
    assert.ok(goodPreview.childHeadSha)
    assert.ok(goodPreview.parentHeadSha)

    // Advance child HEAD after preview -> executeReintegrate MUST refuse with stale_preview
    await fsp.writeFile(path.join(childAPath, 'a2.txt'), 'extra commit\n', 'utf8')
    await mustGit(childAPath, ['add', '.'])
    await mustGit(childAPath, ['commit', '-m', 'race commit'])

    const staleRes = await executeReintegrate(
      {
        child: childARef,
        parent: mainARef,
        mode: 'ff-only',
        expectedParentId: mainARef.id,
        expectedChildHeadSha: goodPreview.childHeadSha,
        expectedParentHeadSha: goodPreview.parentHeadSha
      },
      [mainARef, childARef],
      runner
    )
    assert.equal(staleRes.ok, false)
    assert.equal(staleRes.blockedCode, 'stale_preview')
  } finally {
    await repoA.cleanup()
    await repoB.cleanup()
  }
})

test('P1 #3 & #5: conditional checked rollback reports rollback failure explicitly, and post-merge cleanup refuses active/unknown child', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-reint-p135-'))
  const parentDir = path.join(tmpRoot, 'main')
  const childDir = path.join(tmpRoot, 'feat')
  const parentGitDir = path.join(parentDir, '.git')
  await fsp.mkdir(parentGitDir, { recursive: true })
  await fsp.mkdir(childDir, { recursive: true })
  const squashMsgPath = path.join(parentGitDir, 'SQUASH_MSG')

  try {
  const parent: ReintegrateWorktreeRef = {
    id: `r1::${parentDir}`,
    repoId: 'r1',
    path: parentDir,
    branch: 'main',
    displayName: 'main',
    isMainWorktree: true
  }
  const child: ReintegrateWorktreeRef = {
    id: `r1::${childDir}`,
    repoId: 'r1',
    path: childDir,
    branch: 'feat/x',
    displayName: 'feat-x',
    isMainWorktree: false
  }

  // 1. When merge fails WITHOUT creating MERGE_HEAD, git merge --abort is NOT run unconditionally
  const sha = '1111111111111111111111111111111111111111'
  const noHeadCalls: string[] = []
  const noHeadRunner: ReintegrateRunner = {
    async runGit(_cwd, args) {
      noHeadCalls.push(args.join(' '))
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: `${parentGitDir}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: `${squashMsgPath}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[2]?.startsWith('refs/heads/'))) {
        return { stdout: `${sha}\n`, stderr: '', exitCode: 0 }
      }
      if (
        args[0] === 'rev-parse' &&
        (args.includes('MERGE_HEAD') ||
          args.includes('CHERRY_PICK_HEAD') ||
          args.includes('REBASE_HEAD'))
      ) {
        return { stdout: '', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'rev-list') return { stdout: '1\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        return { stdout: '', stderr: 'fatal: unable to lock index', exitCode: 128 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(): Promise<T> {
      return {} as T
    }
  }
  const noHeadRes = await executeReintegrate(
    { child, parent, mode: 'merge', expectedChildHeadSha: sha, expectedParentHeadSha: sha },
    [parent, child],
    noHeadRunner
  )
  assert.equal(noHeadRes.ok, false)
  assert.equal(noHeadCalls.includes('merge --abort'), false)
  assert.match(noHeadRes.detail, /no in-progress MERGE_HEAD/i)

  // 2. When owned MERGE_HEAD exists and `git merge --abort` FAILS, detail explicitly reports ROLLBACK FAILED (never claims clean abort)
  let failedAbortMergeStarted = false
  const failedAbortRunner: ReintegrateRunner = {
    async runGit(_cwd, args) {
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: `${parentGitDir}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: `${squashMsgPath}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[2]?.startsWith('refs/heads/'))) {
        return { stdout: `${sha}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args.includes('MERGE_HEAD')) {
        return failedAbortMergeStarted
          ? { stdout: `${sha}\n`, stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'rev-parse' && (args.includes('CHERRY_PICK_HEAD') || args.includes('REBASE_HEAD'))) {
        return { stdout: '', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'rev-list') return { stdout: '1\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        failedAbortMergeStarted = true
        return { stdout: 'CONFLICT (content): Merge conflict in a.ts', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'merge' && args[1] === '--abort') {
        return { stdout: '', stderr: 'fatal: permission denied on index.lock', exitCode: 128 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(): Promise<T> {
      return {} as T
    }
  }
  const failAbortRes = await executeReintegrate(
    { child, parent, mode: 'merge', expectedChildHeadSha: sha, expectedParentHeadSha: sha },
    [parent, child],
    failedAbortRunner
  )
  assert.equal(failAbortRes.ok, false)
  assert.match(failAbortRes.detail, /ROLLBACK FAILED/i)
  assert.equal(/cleanly aborted/i.test(failAbortRes.detail), false)

  // 3. Post-merge cleanup re-checks occupancy and refuses `orca worktree rm` if child became active or ps fails
  const rmCalled: string[][] = []
  const activePostMergeRunner: ReintegrateRunner = {
    async runGit(_cwd, args) {
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: `${parentGitDir}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: `${squashMsgPath}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[2]?.startsWith('refs/heads/'))) {
        return { stdout: `${sha}\n`, stderr: '', exitCode: 0 }
      }
      if (
        args[0] === 'rev-parse' &&
        (args.includes('MERGE_HEAD') ||
          args.includes('CHERRY_PICK_HEAD') ||
          args.includes('REBASE_HEAD'))
      ) {
        return { stdout: '', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'rev-list') return { stdout: '0\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge') return { stdout: 'Fast-forward\n', stderr: '', exitCode: 0 }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return {
          worktrees: [{ id: child.id, path: child.path, isMainWorktree: false, hostId: 'local' }]
        } as T
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return {
          worktrees: [{ worktreeId: child.id, path: child.path, status: 'working', hostId: 'local', agents: [] }]
        } as T
      }
      rmCalled.push([...args])
      return {} as T
    }
  }
  const activeCleanupRes = await executeReintegrate(
    {
      child,
      parent,
      mode: 'ff-only',
      cleanupChildAfterMerge: true,
      expectedChildHeadSha: sha,
      expectedParentHeadSha: sha
    },
    [parent, child],
    activePostMergeRunner
  )
  assert.equal(activeCleanupRes.ok, true)
  assert.equal(activeCleanupRes.childCleanedUp, false)
  assert.equal(rmCalled.length, 0)
  assert.match(activeCleanupRes.detail, /cleanup refused safely/i)
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('Codex R2 P1 #3: host/case-aware normalizeFsPath & normalizeCommonDir, mandatory non-empty SHAs in preview/execute', async () => {
  // 1. Host- and case-aware path normalization
  assert.notEqual(normalizeFsPath('/home/dev/Repo'), normalizeFsPath('/home/dev/repo'))
  assert.notEqual(
    normalizeFsPath('\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\Repo'),
    normalizeFsPath('\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\repo')
  )
  assert.equal(normalizeFsPath('C:\\Dev\\Repo\\'), normalizeFsPath('c:/dev/repo'))

  // 2. Host/distro-namespaced case-sensitive git-common-dir
  assert.notEqual(
    normalizeCommonDir('/home/dev/Repo/.git', '/home/dev/Repo/wt'),
    normalizeCommonDir('/home/dev/repo/.git', '/home/dev/repo/wt')
  )
  assert.notEqual(
    normalizeCommonDir('/home/dev/repo/.git', '/home/dev/repo/wt', 'Ubuntu-22.04'),
    normalizeCommonDir('/home/dev/repo/.git', '/home/dev/repo/wt', 'Ubuntu-24.04')
  )
  assert.notEqual(
    normalizeCommonDir('/home/dev/Repo/.git', '/home/dev/Repo/wt', 'Ubuntu-24.04'),
    normalizeCommonDir('/home/dev/repo/.git', '/home/dev/repo/wt', 'Ubuntu-24.04')
  )
  assert.equal(
    normalizeCommonDir('C:\\Repos\\App\\.git', 'C:\\Repos\\App\\wt'),
    normalizeCommonDir('c:/repos/app/.git', 'c:/repos/app/wt')
  )

  const parent: ReintegrateWorktreeRef = {
    id: 'r1::/home/dev/Repo',
    repoId: 'r1',
    path: '/home/dev/Repo',
    branch: 'main',
    displayName: 'main',
    isMainWorktree: true
  }
  const child: ReintegrateWorktreeRef = {
    id: 'r1::/home/dev/repo-child',
    repoId: 'r1',
    path: '/home/dev/repo-child',
    branch: 'feat/case',
    displayName: 'feat-case',
    isMainWorktree: false,
    parentWorktreeId: parent.id
  }

  // 3. Case-distinct POSIX git-common-dir MUST be rejected as cross_repo
  const caseCrossRunner: ReintegrateRunner = {
    async runGit(cwd, args) {
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return {
          stdout: cwd === parent.path ? '/home/dev/Repo/.git\n' : '/home/dev/repo/.git\n',
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(): Promise<T> {
      return {} as T
    }
  }
  const crossRes = await previewReintegrate(child, [parent, child], caseCrossRunner)
  assert.equal(crossRes.ok, false)
  assert.equal(crossRes.blockedReasons[0]?.code, 'cross_repo')

  // 4. Missing/null HEAD SHA MUST block previewReintegrate (ok: false, supportedModes: [])
  const missingShaRunner: ReintegrateRunner = {
    async runGit(_cwd, args) {
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: '/home/dev/Repo/.git\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: '', stderr: 'fatal: ambiguous argument HEAD', exitCode: 128 }
      }
      if (args[0] === 'rev-list') return { stdout: '0\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') {
        return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(): Promise<T> {
      return {} as T
    }
  }
  const nullShaPreview = await previewReintegrate(child, [parent, child], missingShaRunner)
  assert.equal(nullShaPreview.ok, false)
  assert.deepEqual(nullShaPreview.supportedModes, [])
  assert.equal(nullShaPreview.blockedReasons.some((b) => b.code === 'git_error'), true)

  // 5. executeReintegrate MUST fail closed with stale_preview when expectedChildHeadSha / expectedParentHeadSha are missing or empty
  const validSha = '2222222222222222222222222222222222222222'
  let mergeInvoked = false
  const validRunner: ReintegrateRunner = {
    async runGit(_cwd, args) {
      if (args[0] === 'merge') mergeInvoked = true
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: '/home/dev/Repo/.git\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'symbolic-ref') {
        return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && (args[1] === 'HEAD' || args[2]?.startsWith('refs/heads/'))) {
        return { stdout: `${validSha}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-list') return { stdout: '0\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') {
        return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(): Promise<T> {
      return {} as T
    }
  }
  const noChildSha = await executeReintegrate(
    { child, parent, mode: 'ff-only', expectedChildHeadSha: '', expectedParentHeadSha: validSha },
    [parent, child],
    validRunner
  )
  assert.equal(noChildSha.ok, false)
  assert.equal(noChildSha.blockedCode, 'stale_preview')

  const noParentSha = await executeReintegrate(
    { child, parent, mode: 'ff-only', expectedChildHeadSha: validSha, expectedParentHeadSha: null },
    [parent, child],
    validRunner
  )
  assert.equal(noParentSha.ok, false)
  assert.equal(noParentSha.blockedCode, 'stale_preview')
  assert.equal(mergeInvoked, false)
})

test('Codex R2 P1 #2 & #4: pre-existing MERGE_HEAD/SQUASH_MSG guard, ownership-verified rollback refusal, and strict post-merge list/ps presence', async () => {
  const mockRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-reint-r2p14-'))
  const mockParentDir = path.join(mockRoot, 'main')
  const mockChildDir = path.join(mockRoot, 'feat')
  const mockParentGitDir = path.join(mockParentDir, '.git')
  await fsp.mkdir(mockParentGitDir, { recursive: true })
  await fsp.mkdir(mockChildDir, { recursive: true })
  const mockSquashMsg = path.join(mockParentGitDir, 'SQUASH_MSG')

  try {
  const parentSha = '1111111111111111111111111111111111111111'
  const childSha = '2222222222222222222222222222222222222222'
  const foreignSha = '9999999999999999999999999999999999999999'

  const parent: ReintegrateWorktreeRef = {
    id: `r1::${mockParentDir}`,
    repoId: 'r1',
    path: mockParentDir,
    branch: 'main',
    displayName: 'main',
    isMainWorktree: true
  }
  const child: ReintegrateWorktreeRef = {
    id: `r1::${mockChildDir}`,
    repoId: 'r1',
    path: mockChildDir,
    branch: 'feat/guard',
    displayName: 'feat-guard',
    isMainWorktree: false
  }

  // 1. Pre-existing MERGE_HEAD / CHERRY_PICK_HEAD / REBASE_HEAD blocks BEFORE mutating
  for (const preRef of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REBASE_HEAD'] as const) {
    let mergeCalled = false
    const preOpRunner: ReintegrateRunner = {
      async runGit(cwd, args) {
        if (args[0] === 'merge') mergeCalled = true
        if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
        if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
        if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
          return { stdout: `${mockParentGitDir}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-parse' && args[1] === '--git-path') {
          return { stdout: `${mockSquashMsg}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
          return { stdout: `${cwd === child.path ? childSha : parentSha}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2]?.startsWith('refs/heads/')) {
          return { stdout: `${childSha}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-parse' && args.includes(preRef)) {
          return { stdout: `${foreignSha}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-parse' && args[1] === '-q') {
          return { stdout: '', stderr: '', exitCode: 1 }
        }
        if (args[0] === 'rev-list') return { stdout: '1\t1\n', stderr: '', exitCode: 0 }
        if (args[0] === 'merge-tree') {
          return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
      async runOrcaJson<T>(): Promise<T> {
        return {} as T
      }
    }
    const res = await executeReintegrate(
      {
        child,
        parent,
        mode: 'merge',
        expectedChildHeadSha: childSha,
        expectedParentHeadSha: parentSha
      },
      [parent, child],
      preOpRunner
    )
    assert.equal(res.ok, false)
    assert.equal(res.blockedCode, 'git_error')
    assert.match(res.detail, new RegExp(preRef))
    assert.equal(mergeCalled, false)
  }

  // 2. Foreign MERGE_HEAD (!== childHeadSha) on merge failure REFUSES automatic `git merge --abort`
  let foreignAbortCalled = false
  let mergeStarted = false
  const foreignMergeHeadRunner: ReintegrateRunner = {
    async runGit(cwd, args) {
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: `${mockParentGitDir}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: `${mockSquashMsg}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { stdout: `${cwd === child.path ? childSha : parentSha}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2]?.startsWith('refs/heads/')) {
        return { stdout: `${childSha}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args.includes('MERGE_HEAD')) {
        return mergeStarted
          ? { stdout: `${foreignSha}\n`, stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'rev-parse' && args[1] === '-q') return { stdout: '', stderr: '', exitCode: 1 }
      if (args[0] === 'rev-list') return { stdout: '1\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') {
        return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        mergeStarted = true
        return { stdout: 'CONFLICT (content): Merge conflict in x.ts', stderr: '', exitCode: 1 }
      }
      if (args[0] === 'merge' && args[1] === '--abort') {
        foreignAbortCalled = true
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(): Promise<T> {
      return {} as T
    }
  }
  const foreignRes = await executeReintegrate(
    {
      child,
      parent,
      mode: 'merge',
      expectedChildHeadSha: childSha,
      expectedParentHeadSha: parentSha
    },
    [parent, child],
    foreignMergeHeadRunner
  )
  assert.equal(foreignRes.ok, false)
  assert.equal(foreignAbortCalled, false)
  assert.match(foreignRes.detail, /AUTOMATIC ROLLBACK REFUSED/i)

  // 3. Changed parent HEAD during squash failure REFUSES automatic `git reset --merge`
  let foreignResetCalled = false
  let squashFailedOnce = false
  const movedHeadSquashRunner: ReintegrateRunner = {
    async runGit(cwd, args) {
      if (args[0] === 'status') {
        return { stdout: squashFailedOnce ? 'M  file.ts\n' : '', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: `${mockParentGitDir}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        return { stdout: `${mockSquashMsg}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
        if (cwd === child.path) return { stdout: `${childSha}\n`, stderr: '', exitCode: 0 }
        return {
          stdout: `${squashFailedOnce ? foreignSha : parentSha}\n`,
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2]?.startsWith('refs/heads/')) {
        return { stdout: `${childSha}\n`, stderr: '', exitCode: 0 }
      }
      if (args[0] === 'rev-parse' && args[1] === '-q') return { stdout: '', stderr: '', exitCode: 1 }
      if (args[0] === 'rev-list') return { stdout: '1\t1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'merge-tree') {
        return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'merge' && args[1] === '--squash') {
        squashFailedOnce = true
        return { stdout: '', stderr: 'fatal: squash conflict', exitCode: 1 }
      }
      if (args[0] === 'reset' && args[1] === '--merge') {
        foreignResetCalled = true
        return { stdout: '', stderr: '', exitCode: 0 }
      }
      return { stdout: '', stderr: '', exitCode: 0 }
    },
    async runOrcaJson<T>(): Promise<T> {
      return {} as T
    }
  }
  const movedRes = await executeReintegrate(
    {
      child,
      parent,
      mode: 'squash',
      expectedChildHeadSha: childSha,
      expectedParentHeadSha: parentSha
    },
    [parent, child],
    movedHeadSquashRunner
  )
  assert.equal(movedRes.ok, false)
  assert.equal(foreignResetCalled, false)
  assert.match(movedRes.detail, /AUTOMATIC ROLLBACK REFUSED/i)

  // 4. Real Git repo: pre-existing SQUASH_MSG blocks executeReintegrate before mutating
  const { tmpRoot, mainPath, cleanup } = await createTempRepoWithWorktrees()
  try {
    const childPath = path.join(tmpRoot, 'wt-pre-squash')
    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/pre-squash', childPath, 'main'])
    await fsp.writeFile(path.join(childPath, 'new.txt'), 'hello\n', 'utf8')
    await mustGit(childPath, ['add', '.'])
    await mustGit(childPath, ['commit', '-m', 'child work'])

    const realMainRef: ReintegrateWorktreeRef = {
      id: `repo::${mainPath}`,
      repoId: 'repo',
      path: mainPath,
      branch: 'main',
      displayName: 'main',
      isMainWorktree: true
    }
    const realChildRef: ReintegrateWorktreeRef = {
      id: `repo::${childPath}`,
      repoId: 'repo',
      path: childPath,
      branch: 'feat/pre-squash',
      displayName: 'wt-pre-squash',
      isMainWorktree: false
    }
    const nodeRunner = new NodeCommandRunner()
    const realRunner: ReintegrateRunner = {
      runGit: (cwd, args, timeoutMs) => nodeRunner.runGit(cwd, args, timeoutMs),
      runOrcaJson: async <T>(): Promise<T> => ({ worktrees: [] }) as T
    }
    const pre = await previewReintegrate(realChildRef, [realMainRef, realChildRef], realRunner)
    assert.equal(pre.ok, true)

    // Create pre-existing SQUASH_MSG in parent git dir
    const squashMsgRel = await mustGit(mainPath, ['rev-parse', '--git-path', 'SQUASH_MSG'])
    const squashMsgAbs = path.resolve(mainPath, squashMsgRel)
    await fsp.writeFile(squashMsgAbs, 'Pre-existing user squash message\n', 'utf8')

    const blockedBySquashMsg = await executeReintegrate(
      {
        child: realChildRef,
        parent: realMainRef,
        mode: 'squash',
        expectedChildHeadSha: pre.childHeadSha,
        expectedParentHeadSha: pre.parentHeadSha
      },
      [realMainRef, realChildRef],
      realRunner
    )
    assert.equal(blockedBySquashMsg.ok, false)
    assert.equal(blockedBySquashMsg.blockedCode, 'git_error')
    assert.match(blockedBySquashMsg.detail, /SQUASH_MSG/)
    // Pre-existing SQUASH_MSG was untouched
    assert.equal(
      await fsp.readFile(squashMsgAbs, 'utf8'),
      'Pre-existing user squash message\n'
    )
    await fsp.rm(squashMsgAbs, { force: true })

    // 5. Post-merge cleanup MUST refuse when child is omitted from `worktree ps` or missing from `worktree list`
    const rmOnOmittedPs: string[][] = []
    const omittedPsRunner: ReintegrateRunner = {
      runGit: (cwd, args, timeoutMs) => nodeRunner.runGit(cwd, args, timeoutMs),
      runOrcaJson: async <T>(args: readonly string[]): Promise<T> => {
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            worktrees: [{ id: realChildRef.id, path: realChildRef.path, isMainWorktree: false, hostId: 'local' }]
          } as T
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return { worktrees: [] } as T // Child omitted from ps!
        }
        rmOnOmittedPs.push([...args])
        return {} as T
      }
    }
    const omittedPsRes = await executeReintegrate(
      {
        child: realChildRef,
        parent: realMainRef,
        mode: 'ff-only',
        cleanupChildAfterMerge: true,
        expectedChildHeadSha: pre.childHeadSha,
        expectedParentHeadSha: pre.parentHeadSha
      },
      [realMainRef, realChildRef],
      omittedPsRunner
    )
    assert.equal(omittedPsRes.ok, true)
    assert.equal(omittedPsRes.childCleanedUp, false)
    assert.equal(rmOnOmittedPs.length, 0)
    assert.match(omittedPsRes.detail, /omitted from worktree ps/i)
  } finally {
    await cleanup()
  }
  } finally {
    await fsp.rm(mockRoot, { recursive: true, force: true })
  }
})

test('Codex R3 P1 #3 & #4: unreadable .git refuses reset --merge, tag collision merges exact 40-char SHA, and parent ref drift aborts', async () => {
  // 1. Unreadable .git metadata during squash rollback MUST REFUSE `git reset --merge` (ZERO fallback to dirty status)
  const unreadableRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-reint-r3-unreadable-'))
  const unreadableParent = path.join(unreadableRoot, 'main')
  const unreadableChild = path.join(unreadableRoot, 'feat')
  const unreadableGitDir = path.join(unreadableParent, '.git')
  await fsp.mkdir(unreadableGitDir, { recursive: true })
  await fsp.mkdir(unreadableChild, { recursive: true })
  const squashMsgFile = path.join(unreadableGitDir, 'SQUASH_MSG')

  try {
    const pSha = '1111111111111111111111111111111111111111'
    const cSha = '2222222222222222222222222222222222222222'
    const pRef: ReintegrateWorktreeRef = {
      id: `r::${unreadableParent}`,
      repoId: 'r',
      path: unreadableParent,
      branch: 'main',
      displayName: 'main',
      isMainWorktree: true
    }
    const cRef: ReintegrateWorktreeRef = {
      id: `r::${unreadableChild}`,
      repoId: 'r',
      path: unreadableChild,
      branch: 'feat/unreadable',
      displayName: 'feat-unreadable',
      isMainWorktree: false
    }
    let squashAttempted = false
    let resetInvoked = false
    const unreadableRunner: ReintegrateRunner = {
      async runGit(cwd, args) {
        if (args[0] === 'status') return { stdout: squashAttempted ? 'M  a.ts\n' : '', stderr: '', exitCode: 0 }
        if (args[0] === 'symbolic-ref') return { stdout: 'refs/heads/main\n', stderr: '', exitCode: 0 }
        if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
          return { stdout: `${unreadableGitDir}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-parse' && args[1] === '--git-path') {
          if (squashAttempted) {
            return { stdout: '', stderr: 'fatal: unable to read .git', exitCode: 128 }
          }
          return { stdout: `${squashMsgFile}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
          return { stdout: `${cwd === cRef.path ? cSha : pSha}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2]?.startsWith('refs/heads/')) {
          return { stdout: `${cSha}\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'rev-parse' && args[1] === '-q') return { stdout: '', stderr: '', exitCode: 1 }
        if (args[0] === 'rev-list') return { stdout: '1\t1\n', stderr: '', exitCode: 0 }
        if (args[0] === 'merge-tree') {
          return { stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', exitCode: 0 }
        }
        if (args[0] === 'merge' && args[1] === '--squash') {
          squashAttempted = true
          return { stdout: '', stderr: 'CONFLICT (content): Merge conflict in a.ts', exitCode: 1 }
        }
        if (args[0] === 'reset' && args[1] === '--merge') {
          resetInvoked = true
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      },
      async runOrcaJson<T>(): Promise<T> {
        return {} as T
      }
    }
    const unreadableRes = await executeReintegrate(
      {
        child: cRef,
        parent: pRef,
        mode: 'squash',
        expectedChildHeadSha: cSha,
        expectedParentHeadSha: pSha
      },
      [pRef, cRef],
      unreadableRunner
    )
    assert.equal(unreadableRes.ok, false)
    assert.equal(resetInvoked, false, 'MUST NOT call git reset --merge when .git/SQUASH_MSG is unreadable')
    assert.match(unreadableRes.detail, /AUTOMATIC ROLLBACK REFUSED/i)
  } finally {
    await fsp.rm(unreadableRoot, { recursive: true, force: true })
  }

  // 2. Real Git repo: tag with SAME name as childBranch pointing to a DIFFERENT commit!
  //    Preview & execute MUST verify refs/heads/<childBranch> and merge exact 40-char commit SHA (never the colliding tag!).
  const { tmpRoot, mainPath, cleanup } = await createTempRepoWithWorktrees()
  try {
    await mustGit(mainPath, ['checkout', '-b', 'decoy'])
    await fsp.writeFile(path.join(mainPath, 'decoy.txt'), 'WRONG_TAG_COMMIT\n', 'utf8')
    await mustGit(mainPath, ['add', '.'])
    await mustGit(mainPath, ['commit', '-m', 'decoy commit'])
    await mustGit(mainPath, ['tag', 'feat/tag-clash'])
    await mustGit(mainPath, ['checkout', 'main'])
    await mustGit(mainPath, ['branch', '-D', 'decoy'])

    const childPath = path.join(tmpRoot, 'wt-tag-clash')
    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/tag-clash', childPath, 'main'])
    await fsp.writeFile(path.join(childPath, 'real-feature.txt'), 'REAL_BRANCH_COMMIT\n', 'utf8')
    await mustGit(childPath, ['add', '.'])
    await mustGit(childPath, ['commit', '-m', 'real feature'])
    const realChildSha = await mustGit(childPath, ['rev-parse', 'HEAD'])

    const mainRef: ReintegrateWorktreeRef = {
      id: `repo::${mainPath}`,
      repoId: 'repo',
      path: mainPath,
      branch: 'main',
      displayName: 'main',
      isMainWorktree: true
    }
    const childRef: ReintegrateWorktreeRef = {
      id: `repo::${childPath}`,
      repoId: 'repo',
      path: childPath,
      branch: 'feat/tag-clash',
      displayName: 'wt-tag-clash',
      isMainWorktree: false
    }

    const nodeRunner = new NodeCommandRunner()
    const mergeCmds: string[][] = []
    const spyRunner: ReintegrateRunner = {
      async runGit(cwd, args, timeoutMs) {
        if (args[0] === 'merge') mergeCmds.push([...args])
        return nodeRunner.runGit(cwd, args, timeoutMs)
      },
      runOrcaJson: async <T>(): Promise<T> => ({ worktrees: [] }) as T
    }

    const pre = await previewReintegrate(childRef, [mainRef, childRef], spyRunner)
    assert.equal(pre.ok, true, pre.blockedReasons.map((b) => b.message).join('; '))
    assert.equal(pre.childHeadSha, realChildSha)

    const execRes = await executeReintegrate(
      {
        child: childRef,
        parent: mainRef,
        mode: 'merge',
        expectedChildHeadSha: pre.childHeadSha,
        expectedParentHeadSha: pre.parentHeadSha
      },
      [mainRef, childRef],
      spyRunner
    )
    assert.equal(execRes.ok, true, execRes.detail)
    assert.deepEqual(mergeCmds[0], ['merge', '--no-ff', '--no-edit', realChildSha])
    assert.equal(await fsp.readFile(path.join(mainPath, 'real-feature.txt'), 'utf8'), 'REAL_BRANCH_COMMIT\n')
    await assert.rejects(() => fsp.stat(path.join(mainPath, 'decoy.txt')))

    // 3. Codex R4 P2 symmetry: pre-existing SQUASH_MSG on CHILD worktree blocks BOTH preview AND execute!
    const child2Path = path.join(tmpRoot, 'wt-child-inprog')
    await mustGit(mainPath, ['worktree', 'add', '-b', 'feat/child-inprog', child2Path, 'main'])
    await fsp.writeFile(path.join(child2Path, 'c2.txt'), 'c2\n', 'utf8')
    await mustGit(child2Path, ['add', '.'])
    await mustGit(child2Path, ['commit', '-m', 'c2'])
    const child2Ref: ReintegrateWorktreeRef = {
      id: `repo::${child2Path}`,
      repoId: 'repo',
      path: child2Path,
      branch: 'feat/child-inprog',
      displayName: 'wt-child-inprog',
      isMainWorktree: false
    }
    const childSquashRel = await mustGit(child2Path, ['rev-parse', '--git-path', 'SQUASH_MSG'])
    const childSquashAbs = path.resolve(child2Path, childSquashRel)
    await fsp.writeFile(childSquashAbs, 'child in-progress squash\n', 'utf8')

    const childInProgPreview = await previewReintegrate(child2Ref, [mainRef, child2Ref], spyRunner)
    assert.equal(childInProgPreview.ok, false)
    assert.equal(
      childInProgPreview.blockedReasons.some((b) => /Child worktree already has an in-progress Git operation.*SQUASH_MSG/i.test(b.message)),
      true
    )
    const childInProgExec = await executeReintegrate(
      {
        child: child2Ref,
        parent: mainRef,
        mode: 'ff-only',
        expectedChildHeadSha: childInProgPreview.childHeadSha,
        expectedParentHeadSha: childInProgPreview.parentHeadSha
      },
      [mainRef, child2Ref],
      spyRunner
    )
    assert.equal(childInProgExec.ok, false)
    assert.match(childInProgExec.detail, /Child worktree already has an in-progress Git operation.*SQUASH_MSG/i)
  } finally {
    await cleanup()
  }
})
