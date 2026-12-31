import { assert, test } from 'orca/testing'
import {
  evaluateRemoteCleanup,
  parseOrcaCleanupPreview,
  reclaimRemoteWorktree
} from './remote-hygiene.ts'

test('parseOrcaCleanupPreview normalizes Orca cleanup preview JSON rows and defaults unknown actions to keep', () => {
  const realShape = {
    evaluatedAt: 1798696219378,
    rows: [
      {
        worktreeId: 'repo1::/srv/ws/stale-bot',
        path: '/srv/ws/stale-bot',
        evaluation: { action: 'delete', reason: 'bot-workspace' }
      },
      {
        worktreeId: 'repo1::/srv/ws/merged-feat',
        path: '/srv/ws/merged-feat',
        evaluation: { action: 'remove', cause: 'merged-branch' }
      },
      {
        worktreeId: 'repo1::/srv/ws/dirty-wt',
        path: '/srv/ws/dirty-wt',
        evaluation: { action: 'keep', cause: 'uncommitted-changes', reason: 'orchestration-worker' }
      },
      {
        worktreeId: 'repo1::/srv/ws/unknown-action',
        path: '/srv/ws/unknown-action',
        evaluation: { action: 'defer', cause: 'custom-policy' }
      },
      {
        // Row missing both worktreeId and path should be ignored safely.
        evaluation: { action: 'remove', reason: 'orphan' }
      }
    ]
  }

  const parsed = parseOrcaCleanupPreview(realShape)
  assert.equal(parsed.length, 4)
  assert.deepEqual(parsed[0], {
    worktreeId: 'repo1::/srv/ws/stale-bot',
    path: '/srv/ws/stale-bot',
    action: 'remove',
    reason: 'bot-workspace'
  })
  assert.deepEqual(parsed[1], {
    worktreeId: 'repo1::/srv/ws/merged-feat',
    path: '/srv/ws/merged-feat',
    action: 'remove',
    reason: 'merged-branch'
  })
  assert.deepEqual(parsed[2], {
    worktreeId: 'repo1::/srv/ws/dirty-wt',
    path: '/srv/ws/dirty-wt',
    action: 'keep',
    reason: 'uncommitted-changes (orchestration-worker)'
  })
  assert.deepEqual(parsed[3], {
    worktreeId: 'repo1::/srv/ws/unknown-action',
    path: '/srv/ws/unknown-action',
    action: 'keep',
    reason: 'custom-policy'
  })

  // Supports full CLI envelope { ok: true, result: { rows } } and handles invalid inputs.
  const fromEnvelope = parseOrcaCleanupPreview({ ok: true, result: realShape })
  assert.equal(fromEnvelope.length, 4)
  assert.deepEqual(parseOrcaCleanupPreview(null), [])
  assert.deepEqual(parseOrcaCleanupPreview({ unexpected: true }), [])
})

test('evaluateRemoteCleanup queries orca workspace cleanup preview --environment and enforces main/active locks', async () => {
  const calls: string[][] = []
  const summary = await evaluateRemoteCleanup({
    environment: 'dev-linux',
    worktrees: [
      {
        id: 'repo::/srv/app',
        path: '/srv/app',
        isMainWorktree: true,
        isWorking: false,
        idleDays: 14,
        branch: 'main'
      },
      {
        id: 'repo::/srv/ws/active-feat',
        path: '/srv/ws/active-feat',
        isMainWorktree: false,
        isWorking: true,
        idleDays: 0,
        branch: 'feat/active'
      },
      {
        id: 'repo::/srv/ws/stale-feat',
        path: '/srv/ws/stale-feat',
        isMainWorktree: false,
        isWorking: false,
        idleDays: 5,
        branch: 'feat/stale'
      },
      {
        id: 'repo::/srv/ws/kept-dirty',
        path: '/srv/ws/kept-dirty',
        isMainWorktree: false,
        isWorking: false,
        idleDays: 4,
        branch: 'feat/dirty'
      }
    ],
    runner: {
      async runOrcaJson<T>(args: readonly string[]): Promise<T> {
        calls.push([...args])
        return {
          evaluatedAt: 1798696219378,
          rows: [
            // Even if preview erroneously flagged main or active as delete, guardrails MUST keep them ineligible.
            {
              worktreeId: 'repo::/srv/app',
              path: '/srv/app',
              evaluation: { action: 'delete', reason: 'stale' }
            },
            {
              worktreeId: 'repo::/srv/ws/active-feat',
              path: '/srv/ws/active-feat',
              evaluation: { action: 'remove', reason: 'bot-workspace' }
            },
            {
              worktreeId: 'repo::/srv/ws/stale-feat',
              path: '/srv/ws/stale-feat',
              evaluation: { action: 'delete', reason: 'merged-branch' }
            },
            {
              worktreeId: 'repo::/srv/ws/kept-dirty',
              path: '/srv/ws/kept-dirty',
              evaluation: { action: 'keep', cause: 'uncommitted-changes' }
            }
          ]
        } as T
      }
    }
  })

  assert.deepEqual(calls, [['workspace', 'cleanup', 'preview', '--json', '--environment', 'dev-linux']])
  assert.equal(summary.environment, 'dev-linux')
  assert.equal(summary.previewSupported, true)
  assert.equal(summary.previewWarning, null)
  assert.equal(summary.reclaimableCandidateCount, 1)

  assert.equal(summary.evaluationsById['repo::/srv/app'].eligible, false)
  assert.match(summary.evaluationsById['repo::/srv/app'].reason, /main worktree root/i)

  assert.equal(summary.evaluationsById['repo::/srv/ws/active-feat'].eligible, false)
  assert.match(summary.evaluationsById['repo::/srv/ws/active-feat'].reason, /active/i)

  assert.equal(summary.evaluationsById['repo::/srv/ws/stale-feat'].eligible, true)
  assert.equal(summary.evaluationsById['repo::/srv/ws/stale-feat'].source, 'orca_cleanup_preview')
  assert.match(summary.evaluationsById['repo::/srv/ws/stale-feat'].reason, /merged-branch/)
  assert.equal(summary.evaluationsByPath['/srv/ws/stale-feat'].eligible, true)

  assert.equal(summary.evaluationsById['repo::/srv/ws/kept-dirty'].eligible, false)
  assert.equal(summary.evaluationsById['repo::/srv/ws/kept-dirty'].source, 'orca_cleanup_preview')
  assert.match(summary.evaluationsById['repo::/srv/ws/kept-dirty'].reason, /uncommitted-changes/)
})

test('evaluateRemoteCleanup degrades gracefully to occupancy_fallback when preview is unsupported', async () => {
  const summary = await evaluateRemoteCleanup({
    environment: 'legacy-remote',
    worktrees: [
      {
        id: 'repo::/srv/main',
        path: '/srv/main',
        isMainWorktree: true,
        isWorking: false,
        idleDays: 20
      },
      {
        id: 'repo::/srv/active',
        path: '/srv/active',
        isMainWorktree: false,
        isWorking: true,
        idleDays: 2
      },
      {
        id: 'repo::/srv/fresh',
        path: '/srv/fresh',
        isMainWorktree: false,
        isWorking: false,
        idleDays: 0
      },
      {
        id: 'repo::/srv/idle',
        path: '/srv/idle',
        isMainWorktree: false,
        isWorking: false,
        idleDays: 6
      }
    ],
    runner: {
      async runOrcaJson<T>(): Promise<T> {
        throw new Error('Unknown command: workspace cleanup preview')
      }
    }
  })

  assert.equal(summary.previewSupported, false)
  assert.ok(summary.previewWarning && summary.previewWarning.includes('legacy-remote'))
  assert.equal(summary.reclaimableCandidateCount, 1)

  assert.equal(summary.evaluationsById['repo::/srv/main'].eligible, false)
  assert.equal(summary.evaluationsById['repo::/srv/main'].source, 'occupancy_fallback')

  assert.equal(summary.evaluationsById['repo::/srv/active'].eligible, false)
  assert.equal(summary.evaluationsById['repo::/srv/active'].source, 'occupancy_fallback')

  assert.equal(summary.evaluationsById['repo::/srv/fresh'].eligible, false)
  assert.equal(summary.evaluationsById['repo::/srv/fresh'].source, 'occupancy_fallback')

  assert.equal(summary.evaluationsById['repo::/srv/idle'].eligible, true)
  assert.equal(summary.evaluationsById['repo::/srv/idle'].source, 'occupancy_fallback')
  assert.match(summary.evaluationsById['repo::/srv/idle'].reason, /Git status unverified/i)

  // Local environment does not invoke remote CLI preview and returns an explicit warning.
  let localCalls = 0
  const localSummary = await evaluateRemoteCleanup({
    environment: 'local',
    worktrees: [],
    runner: {
      async runOrcaJson<T>(): Promise<T> {
        localCalls += 1
        return {} as T
      }
    }
  })
  assert.equal(localCalls, 0)
  assert.equal(localSummary.previewSupported, false)
  assert.ok(localSummary.previewWarning)
})

test('evaluateRemoteCleanup matches preview rows by normalized path and falls back on unexpected payload', async () => {
  const pathMatched = await evaluateRemoteCleanup({
    environment: 'staging',
    worktrees: [
      {
        id: 'id-mismatch',
        path: '/srv/ws/By-Path/',
        isMainWorktree: false,
        isWorking: false,
        idleDays: 2
      }
    ],
    runner: {
      async runOrcaJson<T>(): Promise<T> {
        return {
          evaluatedAt: 1798696219378,
          rows: [
            {
              path: '/srv/ws/By-Path',
              evaluation: { action: 'remove', reason: 'merged-pr' }
            }
          ]
        } as T
      }
    }
  })
  assert.equal(pathMatched.previewSupported, true)
  assert.equal(pathMatched.reclaimableCandidateCount, 1)
  assert.equal(pathMatched.evaluationsById['id-mismatch'].source, 'orca_cleanup_preview')
  assert.equal(pathMatched.evaluationsById['id-mismatch'].eligible, true)

  const unexpected = await evaluateRemoteCleanup({
    environment: 'staging',
    worktrees: [
      {
        id: 'repo::/srv/ws/idle-wt',
        path: '/srv/ws/idle-wt',
        isMainWorktree: false,
        isWorking: false,
        idleDays: 3
      }
    ],
    runner: {
      async runOrcaJson<T>(): Promise<T> {
        return { status: 'unexpected' } as T
      }
    }
  })
  assert.equal(unexpected.previewSupported, false)
  assert.match(unexpected.previewWarning ?? '', /unexpected payload/i)
  assert.equal(unexpected.evaluationsById['repo::/srv/ws/idle-wt'].source, 'occupancy_fallback')
  assert.equal(unexpected.evaluationsById['repo::/srv/ws/idle-wt'].eligible, true)
})

test('reclaimRemoteWorktree refuses local, main root, active, and invalid inputs and invokes safe public CLI args', async () => {
  const calls: string[][] = []
  const runner = {
    async runOrcaJson<T>(args: readonly string[]): Promise<T> {
      calls.push([...args])
      return { branchDeleted: args.includes('--delete-branch') } as T
    }
  }

  await assert.rejects(
    () =>
      reclaimRemoteWorktree(
        {
          environment: 'local',
          worktreeId: 'repo::/local/wt',
          path: '/local/wt',
          isMainWorktree: false,
          isWorking: false
        },
        runner
      ),
    (err: unknown) => {
      const e = err as Error & { code?: string }
      return e instanceof Error && e.code === 'not_permitted' && /local environment/i.test(e.message)
    }
  )

  await assert.rejects(
    () =>
      reclaimRemoteWorktree(
        {
          environment: 'dev-linux',
          worktreeId: 'repo::/srv/main',
          path: '/srv/main',
          isMainWorktree: true,
          isWorking: false
        },
        runner
      ),
    /main worktree root/i
  )

  await assert.rejects(
    () =>
      reclaimRemoteWorktree(
        {
          environment: 'dev-linux',
          worktreeId: 'repo::/srv/active',
          path: '/srv/active',
          isMainWorktree: false,
          isWorking: true
        },
        runner
      ),
    /active/i
  )

  await assert.rejects(
    () =>
      reclaimRemoteWorktree(
        {
          environment: 'dev-linux',
          worktreeId: '',
          path: '/srv/wt',
          isMainWorktree: false,
          isWorking: false
        },
        runner
      ),
    /worktreeId/i
  )

  // Zero CLI invocations occurred on refused calls.
  assert.equal(calls.length, 0)

  // Standard confirmed remote reclaim (no --force, no --delete-branch).
  const basic = await reclaimRemoteWorktree(
    {
      environment: 'dev-linux',
      worktreeId: 'repo::/srv/ws/stale-feat',
      path: '/srv/ws/stale-feat',
      isMainWorktree: false,
      isWorking: false
    },
    runner
  )
  assert.equal(basic.ok, true)
  assert.equal(basic.environment, 'dev-linux')
  assert.equal(basic.branchDeleted, false)
  assert.deepEqual(calls[0], [
    'worktree',
    'rm',
    '--worktree',
    'id:repo::/srv/ws/stale-feat',
    '--environment',
    'dev-linux',
    '--json'
  ])

  // Confirmed remote reclaim with --force and --delete-branch, plus pre-prefixed id:.
  const withFlags = await reclaimRemoteWorktree(
    {
      environment: 'dev-linux',
      worktreeId: 'id:repo::/srv/ws/merged-feat',
      path: '/srv/ws/merged-feat',
      isMainWorktree: false,
      isWorking: false,
      force: true,
      deleteBranch: true
    },
    runner
  )
  assert.equal(withFlags.ok, true)
  assert.equal(withFlags.branchDeleted, true)
  assert.match(withFlags.detail, /branch deleted safely/i)
  assert.deepEqual(calls[1], [
    'worktree',
    'rm',
    '--worktree',
    'id:repo::/srv/ws/merged-feat',
    '--environment',
    'dev-linux',
    '--force',
    '--delete-branch',
    '--json'
  ])
})
