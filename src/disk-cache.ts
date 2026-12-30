import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

export type DiskCacheEntry = {
  sizeBytes: number
  mtimeMs: number
  sampledAt: number
}

export type DiskSizeCacheMap = Record<string, DiskCacheEntry>

export type DiskSizeResult = {
  sizeBytes: number
  cached: boolean
  mtimeMs: number
}

export interface DiskFsAdapter {
  stat(target: string): Promise<{ size: number; mtimeMs: number; isDirectory(): boolean }>
  lstat(target: string): Promise<{
    size: number
    mtimeMs: number
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }>
  readdirWithTypes(
    target: string
  ): Promise<Array<{ name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }>>
  statfs?(target: string): Promise<{ bsize: number; bavail: number; blocks: number }>
}

export const defaultDiskFs: DiskFsAdapter = {
  stat: (target) => fsp.stat(target),
  lstat: (target) => fsp.lstat(target),
  readdirWithTypes: (target) => fsp.readdir(target, { withFileTypes: true }),
  statfs: typeof fsp.statfs === 'function' ? (target) => fsp.statfs(target) : undefined
}

export function normalizeCacheKey(targetPath: string): string {
  return targetPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Computes a lightweight mtime signature for a directory.
 * Checks the directory itself plus `.git` (if present) so commits/checkouts invalidate cache.
 */
export async function computeDirMtimeSignature(
  dirPath: string,
  fsAdapter: DiskFsAdapter = defaultDiskFs
): Promise<number | null> {
  try {
    const rootStat = await fsAdapter.stat(dirPath)
    if (!rootStat.isDirectory()) return null
    let sig = Math.floor(rootStat.mtimeMs)
    try {
      const gitStat = await fsAdapter.stat(path.join(dirPath, '.git'))
      sig = Math.max(sig, Math.floor(gitStat.mtimeMs))
    } catch {
      // Not a git dir or .git missing — fine.
    }
    return sig
  } catch {
    return null
  }
}

/**
 * Recursively sums file sizes under `dirPath` without following symlinks.
 * Yields periodically so the worker event loop stays responsive to RPCs.
 */
export async function measureDirectoryBytes(
  dirPath: string,
  options?: {
    fsAdapter?: DiskFsAdapter
    maxEntries?: number
    signal?: AbortSignal
  }
): Promise<number> {
  const fsAdapter = options?.fsAdapter ?? defaultDiskFs
  const maxEntries = options?.maxEntries ?? 250_000
  const signal = options?.signal

  let total = 0
  let visited = 0
  const stack: string[] = [dirPath]

  while (stack.length > 0) {
    if (signal?.aborted) break
    const current = stack.pop()!
    let entries: Array<{
      name: string
      isDirectory(): boolean
      isFile(): boolean
      isSymbolicLink(): boolean
    }>
    try {
      entries = await fsAdapter.readdirWithTypes(current)
    } catch {
      continue
    }

    for (const entry of entries) {
      if (signal?.aborted) break
      visited += 1
      if (visited > maxEntries) {
        return total
      }
      if (entry.isSymbolicLink()) {
        continue
      }
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        try {
          const st = await fsAdapter.lstat(full)
          total += st.size
        } catch {
          // Ignore unreadable/vanished files.
        }
      }
    }

    if (visited % 400 === 0) {
      await new Promise((r) => setTimeout(r, 0))
    }
  }

  return total
}

export async function getOrComputeDirSize(
  dirPath: string,
  cache: DiskSizeCacheMap,
  options?: {
    fsAdapter?: DiskFsAdapter
    forceRefresh?: boolean
    maxAgeMs?: number
    nowMs?: number
    signal?: AbortSignal
  }
): Promise<DiskSizeResult | null> {
  const fsAdapter = options?.fsAdapter ?? defaultDiskFs
  const nowMs = options?.nowMs ?? Date.now()
  const maxAgeMs = options?.maxAgeMs ?? 6 * 60 * 60 * 1000 // 6h soft TTL
  const key = normalizeCacheKey(dirPath)

  const mtimeMs = await computeDirMtimeSignature(dirPath, fsAdapter)
  if (mtimeMs === null) {
    return null
  }

  const existing = cache[key]
  if (
    !options?.forceRefresh &&
    existing &&
    existing.mtimeMs === mtimeMs &&
    nowMs - existing.sampledAt <= maxAgeMs
  ) {
    return {
      sizeBytes: existing.sizeBytes,
      cached: true,
      mtimeMs
    }
  }

  const sizeBytes = await measureDirectoryBytes(dirPath, {
    fsAdapter,
    signal: options?.signal
  })
  cache[key] = {
    sizeBytes,
    mtimeMs,
    sampledAt: nowMs
  }
  return {
    sizeBytes,
    cached: false,
    mtimeMs
  }
}

export function sanitizeDiskCache(raw: unknown): DiskSizeCacheMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const out: DiskSizeCacheMap = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      typeof (v as DiskCacheEntry).sizeBytes === 'number' &&
      typeof (v as DiskCacheEntry).mtimeMs === 'number' &&
      typeof (v as DiskCacheEntry).sampledAt === 'number'
    ) {
      out[k] = {
        sizeBytes: (v as DiskCacheEntry).sizeBytes,
        mtimeMs: (v as DiskCacheEntry).mtimeMs,
        sampledAt: (v as DiskCacheEntry).sampledAt
      }
    }
  }
  return out
}
