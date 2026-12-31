// Pure WSL worktree detection and safe Git command routing (stablyai/orca#80453).
// Zero external dependencies, zero shell interpolation (always designed for shell: false).

export type WslWorktreeTarget = {
  isWsl: boolean
  distro: string | null
  linuxPath: string | null
  originalPath: string
}

export type GitCommandSpec = {
  bin: 'git' | 'wsl.exe'
  args: string[]
  cwd?: string
  isWsl: boolean
  distro: string | null
}

const VALID_WSL_DISTRO_RE = /^[a-zA-Z0-9._-]+$/
const MAX_WSL_DISTRO_LENGTH = 128
const CONTROL_CHARS_RE = /[\0\r\n]/

function normalizeLinuxPath(rawPath: string): string | null {
  if (!rawPath || CONTROL_CHARS_RE.test(rawPath)) {
    return null
  }
  const withSlashes = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/')
  const rooted = withSlashes.startsWith('/') ? withSlashes : `/${withSlashes}`
  return rooted.length > 1 ? rooted.replace(/\/+$/, '') : '/'
}

function windowsDriveToWslPath(rawPath: string): string | null {
  if (!rawPath || CONTROL_CHARS_RE.test(rawPath)) {
    return null
  }
  const match = rawPath.match(/^([a-zA-Z]):(?:[\\/](.*))?$/)
  if (!match) {
    return null
  }
  const drive = match[1].toLowerCase()
  const rest = (match[2] ?? '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/')
  if (!rest) {
    return `/mnt/${drive}`
  }
  return normalizeLinuxPath(`/mnt/${drive}/${rest}`)
}

/**
 * Strictly validates a WSL distribution name before passing it to `wsl.exe -d <distro>`.
 * Rejects whitespace, path separators, shell metacharacters, leading dashes, and dot segments.
 */
export function isValidWslDistroName(distro: string): boolean {
  if (typeof distro !== 'string') return false
  if (distro.length === 0 || distro.length > MAX_WSL_DISTRO_LENGTH) return false
  if (distro === '.' || distro === '..' || distro.startsWith('-')) return false
  return VALID_WSL_DISTRO_RE.test(distro)
}

/**
 * Parses Windows WSL UNC paths in backslash or forward-slash form:
 * - `\\wsl.localhost\<distro>\path\to\repo`
 * - `\\wsl$\<distro>\path\to\repo`
 * - `//wsl.localhost/<distro>/path/to/repo`
 * - `//wsl$/<distro>/path/to/repo`
 */
export function parseWslUncPath(winPath: string): { distro: string; linuxPath: string } | null {
  if (typeof winPath !== 'string') return null
  const trimmed = winPath.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null

  const normalized = trimmed.replace(/\\/g, '/')
  const match = normalized.match(/^\/\/(?:wsl\.localhost|wsl\$)\/([^/]+)(?:\/(.*))?$/i)
  if (!match) return null

  const distro = match[1]
  if (!isValidWslDistroName(distro)) return null

  const linuxPath = normalizeLinuxPath(`/${match[2] ?? ''}`)
  if (!linuxPath) return null

  return { distro, linuxPath }
}

/**
 * Detects whether a worktree belongs to WSL based on its UNC path or explicit Orca `wslDistro` metadata.
 */
export function detectWslTarget(
  worktreePath: string,
  wslDistro?: string | null
): WslWorktreeTarget {
  const originalPath = typeof worktreePath === 'string' ? worktreePath : ''
  const trimmedPath = originalPath.trim()
  if (!trimmedPath || CONTROL_CHARS_RE.test(trimmedPath)) {
    return {
      isWsl: false,
      distro: null,
      linuxPath: null,
      originalPath
    }
  }

  // 1. Authoritative WSL UNC path (`\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...`).
  const uncParsed = parseWslUncPath(trimmedPath)
  if (uncParsed) {
    return {
      isWsl: true,
      distro: uncParsed.distro,
      linuxPath: uncParsed.linuxPath,
      originalPath
    }
  }

  // 2. Explicit Orca `wslDistro` metadata paired with a Linux path or Windows drive path.
  const trimmedDistro = typeof wslDistro === 'string' ? wslDistro.trim() : ''
  if (trimmedDistro && isValidWslDistroName(trimmedDistro)) {
    // Reject non-WSL UNC network shares (e.g. `\\fileserver\share`) even if wslDistro is set.
    const slashNormalized = trimmedPath.replace(/\\/g, '/')
    if (slashNormalized.startsWith('//')) {
      return {
        isWsl: false,
        distro: null,
        linuxPath: null,
        originalPath
      }
    }

    if (trimmedPath.startsWith('/')) {
      const linuxPath = normalizeLinuxPath(trimmedPath)
      if (linuxPath) {
        return {
          isWsl: true,
          distro: trimmedDistro,
          linuxPath,
          originalPath
        }
      }
    }

    const mappedDrive = windowsDriveToWslPath(trimmedPath)
    if (mappedDrive) {
      return {
        isWsl: true,
        distro: trimmedDistro,
        linuxPath: mappedDrive,
        originalPath
      }
    }
  }

  return {
    isWsl: false,
    distro: null,
    linuxPath: null,
    originalPath
  }
}

/**
 * Builds a safe, shell-free (`shell: false`) command specification for running Git against a worktree.
 * On Windows hosts, WSL worktrees route through `wsl.exe -d <distro> -- git -C <linuxPath> ...`
 * instead of silently falling back to Windows host Git.
 */
export function buildGitCommandSpec(
  worktreePath: string,
  gitArgs: readonly string[],
  options?: { wslDistro?: string | null; platform?: string }
): GitCommandSpec {
  const platform = options?.platform ?? process.platform
  const target = detectWslTarget(worktreePath, options?.wslDistro)

  if (platform === 'win32' && target.isWsl && target.distro && target.linuxPath) {
    return {
      bin: 'wsl.exe',
      args: ['-d', target.distro, '--', 'git', '-C', target.linuxPath, ...gitArgs],
      isWsl: true,
      distro: target.distro
    }
  }

  return {
    bin: 'git',
    args: [...gitArgs],
    cwd: worktreePath,
    isWsl: false,
    distro: null
  }
}
