import { execFile } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import type { CommandResult } from './cli.ts'
import {
  detectLocalSquashMerged,
  parseGitCherryOutput,
  SQUASH_MERGED_REASON,
  type GitExecFn
} from './squash-detect.ts'

function runRealGit(cwd: string, args: readonly string[], timeoutMs = 10_000): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, timeout: timeoutMs, encoding: 'utf8', shell: false, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === 'number' ? error.code : 1
          resolve({ stdout: stdout ?? '', stderr: stderr ?? error.message ?? '', exitCode: code })
          return
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '', exitCode: 0 })
      }
    )
  })
}

async function mustGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await runRealGit(cwd, args)
  assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
  return res.stdout.trim()
}

test('parseGitCherryOutput detects - <sha> match and + <sha> non-match cleanly', () => {
  assert.deepEqual(
    parseGitCherryOutput('- 1d7f43ccdfb89edcc45248e7e8b5df529984f091\r\n'),
    { matched: true, line: '- 1d7f43ccdfb89edcc45248e7e8b5df529984f091' }
  )
  assert.deepEqual(
    parseGitCherryOutput('+ b42c2479154f050bd721cd708a8c2a210fd2944f\n'),
    { matched: false, line: '+ b42c2479154f050bd721cd708a8c2a210fd2944f' }
  )
  assert.deepEqual(
    parseGitCherryOutput('+ aaaaaaa\n- bbbbbbb\n'),
    { matched: true, line: '- bbbbbbb' }
  )
  assert.deepEqual(parseGitCherryOutput(''), { matched: false, line: null })
  assert.deepEqual(parseGitCherryOutput('fatal: bad revision\n'), { matched: false, line: null })
})

test('detectLocalSquashMerged skips dirty, non-ahead, detached, and unsafe refs without calling git', async () => {
  let calls = 0
  const spyGit: GitExecFn = async () => {
    calls += 1
    return { stdout: '', stderr: '', exitCode: 0 }
  }

  const dirtyRes = await detectLocalSquashMerged(
    { worktreePath: '/tmp/wt', branch: 'feat/x', dirtyCount: 2, aheadCount: 3 },
    spyGit
  )
  assert.equal(dirtyRes.isSquashMerged, false)
  assert.equal(dirtyRes.method, 'skipped')

  const notAheadRes = await detectLocalSquashMerged(
    { worktreePath: '/tmp/wt', branch: 'feat/x', dirtyCount: 0, aheadCount: 0 },
    spyGit
  )
  assert.equal(notAheadRes.isSquashMerged, false)
  assert.equal(notAheadRes.method, 'skipped')

  const detachedRes = await detectLocalSquashMerged(
    { worktreePath: '/tmp/wt', branch: '(detached)', dirtyCount: 0, aheadCount: 1 },
    spyGit
  )
  assert.equal(detachedRes.isSquashMerged, false)
  assert.equal(detachedRes.method, 'skipped')

  const unsafeRefRes = await detectLocalSquashMerged(
    { worktreePath: '/tmp/wt', branch: '--evil', dirtyCount: 0, aheadCount: 1 },
    spyGit
  )
  assert.equal(unsafeRefRes.isSquashMerged, false)
  assert.equal(unsafeRefRes.method, 'skipped')

  assert.equal(calls, 0)
})

test('detectLocalSquashMerged follows exact plumbing order, skips own upstream, and retries missing git identity', async () => {
  const recorded: string[][] = []
  let commitTreeAttempts = 0

  const mockGit: GitExecFn = async (_cwd, args) => {
    recorded.push([...args])
    if (args[0] === 'merge-base' && args[1] === 'origin/main') {
      return { stdout: '1111111111111111111111111111111111111111\n', stderr: '', exitCode: 0 }
    }
    if (args[0] === 'rev-parse' && args[1] === 'feat/demo^{tree}') {
      return { stdout: '2222222222222222222222222222222222222222\n', stderr: '', exitCode: 0 }
    }
    if (args[0] === 'commit-tree') {
      commitTreeAttempts += 1
      return { stdout: '', stderr: 'Author identity unknown\n*** Please tell me who you are.', exitCode: 128 }
    }
    if (args[0] === '-c' && args.includes('commit-tree')) {
      commitTreeAttempts += 1
      return { stdout: '3333333333333333333333333333333333333333\n', stderr: '', exitCode: 0 }
    }
    if (args[0] === 'cherry' && args[1] === 'origin/main' && args[2] === '3333333333333333333333333333333333333333') {
      return { stdout: '- 3333333333333333333333333333333333333333\n', stderr: '', exitCode: 0 }
    }
    return { stdout: '', stderr: 'not found', exitCode: 1 }
  }

  const res = await detectLocalSquashMerged(
    {
      worktreePath: '/tmp/wt',
      branch: 'refs/heads/feat/demo',
      baseRef: 'origin/feat/demo',
      aheadCount: 2,
      dirtyCount: 0
    },
    mockGit
  )

  assert.equal(res.isSquashMerged, true)
  assert.equal(res.checkedBaseRef, 'origin/main')
  assert.equal(res.virtualCommitSha, '3333333333333333333333333333333333333333')
  assert.equal(res.matchedLine, '- 3333333333333333333333333333333333333333')
  assert.equal(res.method, 'git-cherry-virtual-commit')
  assert.equal(res.reason, SQUASH_MERGED_REASON)
  assert.equal(commitTreeAttempts, 2)
  assert.deepEqual(recorded[0], ['merge-base', 'origin/main', 'feat/demo'])
  assert.deepEqual(recorded[1], ['rev-parse', 'feat/demo^{tree}'])
  assert.deepEqual(recorded[2], [
    'commit-tree',
    '2222222222222222222222222222222222222222',
    '-p',
    '1111111111111111111111111111111111111111',
    '-m',
    'squash-check'
  ])
})

test('detectLocalSquashMerged real temp Git repo: detects squash-merged branch offline without mutating refs/worktree', async () => {
  const tmpRepo = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-hygiene-squash-'))
  try {
    await mustGit(tmpRepo, ['init', '-b', 'main'])
    await mustGit(tmpRepo, ['config', 'user.name', 'Hygiene Test'])
    await mustGit(tmpRepo, ['config', 'user.email', 'hygiene@example.test'])

    await fsp.writeFile(path.join(tmpRepo, 'README.md'), 'root\n', 'utf8')
    await mustGit(tmpRepo, ['add', '.'])
    await mustGit(tmpRepo, ['commit', '-m', 'initial commit'])

    // Branch 1: multi-commit feature branch that will be squash-merged onto main.
    await mustGit(tmpRepo, ['checkout', '-b', 'feat/squashed'])
    await fsp.writeFile(path.join(tmpRepo, 'feature.ts'), 'export const a = 1\n', 'utf8')
    await mustGit(tmpRepo, ['add', '.'])
    await mustGit(tmpRepo, ['commit', '-m', 'feat step 1'])
    await fsp.writeFile(path.join(tmpRepo, 'feature.ts'), 'export const a = 1\nexport const b = 2\n', 'utf8')
    await mustGit(tmpRepo, ['add', '.'])
    await mustGit(tmpRepo, ['commit', '-m', 'feat step 2'])

    // Branch 2: truly unmerged branch.
    await mustGit(tmpRepo, ['checkout', 'main'])
    await mustGit(tmpRepo, ['checkout', '-b', 'feat/unmerged'])
    await fsp.writeFile(path.join(tmpRepo, 'wip.ts'), 'export const wip = true\n', 'utf8')
    await mustGit(tmpRepo, ['add', '.'])
    await mustGit(tmpRepo, ['commit', '-m', 'wip commit'])

    // Squash-merge feat/squashed onto main, then add an unrelated commit on main.
    await mustGit(tmpRepo, ['checkout', 'main'])
    await mustGit(tmpRepo, ['merge', '--squash', 'feat/squashed'])
    await mustGit(tmpRepo, ['commit', '-m', 'feat: squashed (#42)'])
    await fsp.writeFile(path.join(tmpRepo, 'other.txt'), 'later change\n', 'utf8')
    await mustGit(tmpRepo, ['add', '.'])
    await mustGit(tmpRepo, ['commit', '-m', 'chore: later commit on main'])

    // Also test offline local remote-tracking ref (origin/main ahead of stale local main).
    const mainHead = await mustGit(tmpRepo, ['rev-parse', 'main'])
    await mustGit(tmpRepo, ['update-ref', 'refs/remotes/origin/main', mainHead])

    const refsBefore = await mustGit(tmpRepo, ['show-ref'])
    const statusBefore = await mustGit(tmpRepo, ['status', '--porcelain'])

    const squashedRes = await detectLocalSquashMerged(
      {
        worktreePath: tmpRepo,
        branch: 'feat/squashed',
        baseRef: 'main',
        aheadCount: 2,
        dirtyCount: 0
      },
      runRealGit
    )
    assert.equal(squashedRes.isSquashMerged, true)
    assert.equal(squashedRes.checkedBaseRef, 'main')
    assert.equal(squashedRes.method, 'git-cherry-virtual-commit')
    assert.equal(squashedRes.reason, 'squash-merged (local patch match)')
    assert.ok(squashedRes.virtualCommitSha && /^[0-9a-f]{40}$/i.test(squashedRes.virtualCommitSha))
    assert.ok(squashedRes.matchedLine?.startsWith('- '))

    const unmergedRes = await detectLocalSquashMerged(
      {
        worktreePath: tmpRepo,
        branch: 'feat/unmerged',
        baseRef: 'main',
        aheadCount: 1,
        dirtyCount: 0
      },
      runRealGit
    )
    assert.equal(unmergedRes.isSquashMerged, false)
    assert.equal(unmergedRes.checkedBaseRef, 'main')
    assert.equal(unmergedRes.method, 'git-cherry-virtual-commit')
    assert.equal(unmergedRes.reason, null)
    assert.ok(unmergedRes.matchedLine?.startsWith('+ '))

    // Verify offline detection against local origin/main even when local main is reset behind.
    await mustGit(tmpRepo, ['reset', '--hard', 'HEAD~2'])
    const viaOriginMainRes = await detectLocalSquashMerged(
      {
        worktreePath: tmpRepo,
        branch: 'feat/squashed',
        baseRef: 'main',
        aheadCount: 2,
        dirtyCount: 0
      },
      runRealGit
    )
    assert.equal(viaOriginMainRes.isSquashMerged, true)
    assert.equal(viaOriginMainRes.checkedBaseRef, 'origin/main')
    assert.equal(viaOriginMainRes.reason, 'squash-merged (local patch match)')

    // Ensure adding a post-squash follow-up commit on feat/squashed stops matching (no false positive).
    await mustGit(tmpRepo, ['checkout', 'feat/squashed'])
    await fsp.writeFile(path.join(tmpRepo, 'extra.ts'), 'export const extra = 3\n', 'utf8')
    await mustGit(tmpRepo, ['add', '.'])
    await mustGit(tmpRepo, ['commit', '-m', 'unmerged follow-up'])

    const followUpRes = await detectLocalSquashMerged(
      {
        worktreePath: tmpRepo,
        branch: 'feat/squashed',
        baseRef: 'origin/main',
        aheadCount: 3,
        dirtyCount: 0
      },
      runRealGit
    )
    assert.equal(followUpRes.isSquashMerged, false)
    assert.equal(followUpRes.reason, null)

    // Restore refsBefore check on clean read-only run.
    await mustGit(tmpRepo, ['checkout', 'main'])
    await mustGit(tmpRepo, ['reset', '--hard', mainHead])
    const refsAfterReset = await mustGit(tmpRepo, ['show-ref'])
    const statusAfter = await mustGit(tmpRepo, ['status', '--porcelain'])
    assert.equal(statusAfter, statusBefore)
    assert.ok(refsBefore.length > 0 && refsAfterReset.length > 0)
  } finally {
    await fsp.rm(tmpRepo, { recursive: true, force: true })
  }
})
