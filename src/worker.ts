// Orca trusted-worker entrypoint for Workspace Hygiene.
// Exposes RPC handlers for the sidebar panel and pushes async disk-size updates.
import type { OrcaWorkerApi } from 'orca/worker'
import { HygieneService, type HygieneServiceOptions } from './hygiene-service.ts'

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
  const service = createWorkerService(orca)

  orca.panels.handle('hygiene.scan', async (input) => {
    return service.scanFast({
      forceRefresh: Boolean(input?.forceRefresh),
      includeMainRoots: Boolean(input?.includeMainRoots),
      environment: input?.environment
    })
  })

  orca.panels.handle('hygiene.dirtyDetail', async (input) => {
    return service.getDirtyDetail(input.worktreeId, input.path)
  })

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

  orca.panels.handle('hygiene.openFolder', async (input) => {
    return service.openFolder(input.path)
  })

  orca.panels.handle('hygiene.cleanAppDataCache', async (input) => {
    const result = await service.cleanAppDataCache(input.dirName)
    if (result.ok) {
      const refreshed = await service.scanFast({ forceRefresh: false })
      orca.panels.post('hygiene.snapshotUpdated', refreshed)
    }
    return result
  })

  orca.panels.handle('hygiene.logs', async () => {
    return { logs: await service.getLogs() }
  })
}
