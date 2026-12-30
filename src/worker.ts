// Orca trusted-worker entrypoint for Workspace Hygiene.
// Exposes RPC handlers for the sidebar panel, global open command, and pushes async disk-size updates.
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { type CommandRunner, NodeCommandRunner } from './cli.ts'
import { HygieneService, type HygieneServiceOptions } from './hygiene-service.ts'
import { COMMAND_OPEN_HYGIENE, PANEL_ID } from './protocol.ts'

type PluginListResult = {
  plugins?: Array<{
    pluginKey?: unknown
    panels?: Array<{ id?: unknown }>
  }>
}

export type OpenPanelResult = {
  ok: boolean
  opened: boolean
  pluginKey?: string
  code?: string
}

export type WorkerTestDeps = {
  runner?: CommandRunner
  isCheckMode?: boolean
}

let testDepsOverride: WorkerTestDeps | undefined
const activeDisposables = new Set<Disposable>()

export function setWorkerTestDeps(deps?: WorkerTestDeps): void {
  testDepsOverride = deps
}

function detectPluginCheckRuntime(): boolean {
  if (process.env.ORCA_PLUGIN_CHECK === '1') {
    return true
  }
  return process.argv.includes('check') && process.argv.includes('plugin')
}

function extractErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && code.trim()) {
      return code.trim()
    }
  }
  return 'action_failed'
}

export function createWorkerService(
  orca: OrcaWorkerApi,
  overrides?: Partial<HygieneServiceOptions>
): HygieneService {
  return new HygieneService({
    storage: {
      get: (key) => orca.storage.get(key),
      set: (key, value) => orca.storage.set(key, value as never)
    },
    onSizesUpdated: (payload) => {
      orca.panels.post('hygiene.sizesUpdated', payload)
    },
    log: (msg) => orca.log(msg),
    ...overrides
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  const runner = testDepsOverride?.runner ?? new NodeCommandRunner()
  const isCheckMode = testDepsOverride?.isCheckMode ?? detectPluginCheckRuntime()
  const service = createWorkerService(orca, { runner })

  let cachedPluginKey: string | null = null

  const openHygienePanel = async (): Promise<OpenPanelResult> => {
    if (isCheckMode) {
      return { ok: true, opened: false }
    }
    try {
      if (!cachedPluginKey) {
        const listResult = await runner.runOrcaJson<PluginListResult>(
          ['plugin', 'list', '--json'],
          10_000
        )
        const match = (listResult?.plugins ?? []).find((plugin) =>
          plugin.panels?.some((panel) => panel?.id === PANEL_ID)
        )
        if (typeof match?.pluginKey === 'string' && match.pluginKey.trim()) {
          cachedPluginKey = match.pluginKey.trim()
        }
      }
      if (!cachedPluginKey) {
        orca.log('workspace-hygiene: plugin key not found in plugin list')
        return { ok: false, opened: false, code: 'not_found' }
      }
      await runner.runOrcaJson<unknown>(
        ['plugin', 'open', cachedPluginKey, '--panel', PANEL_ID, '--json'],
        10_000
      )
      return { ok: true, opened: true, pluginKey: cachedPluginKey }
    } catch (err) {
      const code = extractErrorCode(err)
      if (code !== 'no_workspace') {
        orca.log(`workspace-hygiene: plugin open failed (${code})`)
      }
      return { ok: false, opened: false, code }
    }
  }

  const track = (disposable: Disposable): void => {
    activeDisposables.add(disposable)
  }

  track(
    orca.commands.register(COMMAND_OPEN_HYGIENE, async () => {
      return openHygienePanel()
    })
  )

  track(
    orca.panels.handle('hygiene.scan', async (input) => {
      return service.scanFast({
        forceRefresh: Boolean(input?.forceRefresh),
        includeMainRoots: Boolean(input?.includeMainRoots),
        environment: input?.environment
      })
    })
  )

  track(
    orca.panels.handle('hygiene.dirtyDetail', async (input) => {
      return service.getDirtyDetail(input.worktreeId, input.path)
    })
  )

  track(
    orca.panels.handle('hygiene.deleteWorktree', async (input) => {
      const result = await service.deleteWorktree(input)
      if (result.ok) {
        const refreshed = await service.scanFast({
          forceRefresh: false,
          environment: input.environment
        })
        orca.panels.post('hygiene.snapshotUpdated', refreshed)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.batchDeleteWorktrees', async (input) => {
      const result = await service.batchDeleteWorktrees(input, (event) => {
        orca.panels.post('hygiene.batchDeleteProgress', event)
      })
      if (result.succeeded > 0) {
        const refreshed = await service.scanFast({
          forceRefresh: false,
          environment: 'local'
        })
        orca.panels.post('hygiene.snapshotUpdated', refreshed)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.openFolder', async (input) => {
      return service.openFolder(input.path)
    })
  )

  track(
    orca.panels.handle('hygiene.cleanAppDataCache', async (input) => {
      const result = await service.cleanAppDataCache(input.dirName)
      if (result.ok) {
        const refreshed = await service.scanFast({ forceRefresh: false })
        orca.panels.post('hygiene.snapshotUpdated', refreshed)
      }
      return result
    })
  )

  track(
    orca.panels.handle('hygiene.logs', async () => {
      return { logs: await service.getLogs() }
    })
  )
}

export function deactivate(): void {
  for (const disposable of activeDisposables) {
    disposable.dispose()
  }
  activeDisposables.clear()
}
