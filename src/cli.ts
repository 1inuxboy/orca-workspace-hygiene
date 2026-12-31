import { execFile, spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { sanitizeLocalOrcaEnv } from './domain.ts'
import { getMessages, type SupportedLocale } from './i18n.ts'
import { buildGitCommandSpec } from './wsl-git.ts'

export type CommandResult = {
  stdout: string
  stderr: string
  exitCode: number
  stdoutBuffer?: Uint8Array
}

export interface CommandRunner {
  runOrcaJson<T>(args: readonly string[], timeoutMs?: number): Promise<T>
  runGit(
    cwd: string,
    args: readonly string[],
    timeoutMs?: number,
    options?: { wslDistro?: string | null; stdin?: string | Uint8Array; rawStdout?: boolean }
  ): Promise<CommandResult>
  openFolder(targetPath: string): Promise<{ ok: boolean; detail: string }>
}

function isExistingFile(candidate: string): boolean {
  if (!candidate) return false
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

function getEnvCI(env: Record<string, string | undefined>, name: string): string | undefined {
  if (env[name] !== undefined) return env[name]
  const upper = name.toUpperCase()
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && k.toUpperCase() === upper) return v
  }
  return undefined
}

function isWindowsDesktopOrcaGui(
  candidate: string,
  fileExists: (p: string) => boolean
): boolean {
  if (path.win32.basename(candidate).toLowerCase() !== 'orca.exe') return false
  const dir = path.win32.dirname(candidate)
  return (
    fileExists(path.win32.join(dir, 'resources', 'bin', 'orca.exe')) ||
    fileExists(path.win32.join(dir, 'resources', 'app.asar'))
  )
}

export function resolveOrcaCliBinary(options?: {
  platform?: string
  env?: Record<string, string | undefined>
  execPath?: string
  fileExists?: (p: string) => boolean
}): string {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const execPath = options?.execPath ?? process.execPath ?? ''
  const fileExists = options?.fileExists ?? isExistingFile

  const envCmd = getEnvCI(env, 'ORCA_CLI_COMMAND')?.trim()
  if (envCmd && fileExists(envCmd)) {
    if (platform === 'win32' && isWindowsDesktopOrcaGui(envCmd, fileExists)) {
      const redirected = path.win32.join(path.win32.dirname(envCmd), 'resources', 'bin', 'orca.exe')
      if (fileExists(redirected)) return redirected
    }
    return envCmd
  }

  const envBinDir = getEnvCI(env, 'ORCA_CLI_BIN_DIR')?.trim()
  if (envBinDir) {
    const p = platform === 'win32' ? path.win32 : path.posix
    const candidate = p.join(envBinDir, platform === 'win32' ? 'orca.exe' : 'orca')
    if (fileExists(candidate)) return candidate
  }

  if (platform !== 'win32') {
    return 'orca'
  }

  const candidates: string[] = []
  if (execPath) {
    const execDir = path.win32.dirname(execPath)
    candidates.push(path.win32.join(execDir, 'resources', 'bin', 'orca.exe'))
    candidates.push(path.win32.join(execDir, 'bin', 'orca.exe'))
    const parent = path.win32.dirname(execDir)
    if (parent && parent !== execDir) {
      candidates.push(path.win32.join(parent, 'resources', 'bin', 'orca.exe'))
    }
  }
  const localAppData = getEnvCI(env, 'LOCALAPPDATA')?.trim()
  if (localAppData) {
    candidates.push(path.win32.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    candidates.push(path.win32.join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'))
  }
  for (const pfKey of ['PROGRAMFILES', 'PROGRAMFILES(X86)']) {
    const pf = getEnvCI(env, pfKey)?.trim()
    if (pf) {
      candidates.push(path.win32.join(pf, 'Orca', 'resources', 'bin', 'orca.exe'))
    }
  }

  for (const candidate of candidates) {
    if (fileExists(candidate) && !isWindowsDesktopOrcaGui(candidate, fileExists)) {
      return candidate
    }
  }
  return 'orca'
}

export function resolveOrcaAppDataRoot(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir()
): string {
  if (platform === 'win32') {
    const appData = getEnvCI(env, 'APPDATA')?.trim()
    if (appData) {
      return path.win32.join(appData, 'orca')
    }
    return path.win32.join(homeDir, 'AppData', 'Roaming', 'orca')
  }
  if (platform === 'darwin') {
    return path.posix.join(homeDir, 'Library', 'Application Support', 'orca')
  }
  const xdg = getEnvCI(env, 'XDG_CONFIG_HOME')?.trim()
  return xdg ? path.posix.join(xdg, 'orca') : path.posix.join(homeDir, '.config', 'orca')
}

export function resolveDefaultWorkspacesRoot(homeDir: string = os.homedir()): string {
  return path.join(homeDir, 'orca', 'workspaces')
}

export function resolveDefaultBackupRoot(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.orca', 'hygiene-backups')
}

function execFileAsync(
  bin: string,
  args: readonly string[],
  options: {
    cwd?: string
    timeoutMs: number
    maxBuffer?: number
    env?: Record<string, string | undefined>
    stdin?: string | Uint8Array
    rawStdout?: boolean
  }
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
        encoding: options.rawStdout ? 'buffer' : 'utf8',
        env: options.env,
        shell: false,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const stdoutBuf =
          typeof stdout === 'string'
            ? Buffer.from(stdout, 'utf8')
            : stdout instanceof Uint8Array
              ? stdout
              : Buffer.from('', 'utf8')
        const stdoutStr = typeof stdout === 'string' ? stdout : Buffer.from(stdoutBuf).toString('utf8')
        const stderrStr =
          typeof stderr === 'string'
            ? stderr
            : stderr instanceof Uint8Array
              ? Buffer.from(stderr).toString('utf8')
              : ''
        if (error) {
          const code = typeof error.code === 'number' ? error.code : 1
          if (stdoutStr && stdoutStr.trim().startsWith('{')) {
            resolve({
              stdout: stdoutStr,
              stderr: stderrStr,
              exitCode: code,
              ...(options.rawStdout ? { stdoutBuffer: stdoutBuf } : {})
            })
            return
          }
          const enriched = Object.assign(
            new Error(stderrStr.trim() || error.message || `Command failed: ${bin}`),
            {
              stdout: stdoutStr,
              stderr: stderrStr,
              exitCode: code,
              ...(options.rawStdout ? { stdoutBuffer: stdoutBuf } : {})
            }
          )
          reject(enriched)
          return
        }
        resolve({
          stdout: stdoutStr,
          stderr: stderrStr,
          exitCode: 0,
          ...(options.rawStdout ? { stdoutBuffer: stdoutBuf } : {})
        })
      }
    )
    if (child?.stdin) {
      if (options.stdin !== undefined) {
        child.stdin.end(options.stdin)
      } else {
        child.stdin.end()
      }
    }
  })
}

function isLocalOrcaCommand(args: readonly string[]): boolean {
  const envIdx = args.indexOf('--environment')
  if (envIdx >= 0) {
    const val = (args[envIdx + 1] ?? '').trim().toLowerCase()
    return val === 'local'
  }
  if (args.includes('--pairing-code')) {
    return false
  }
  return true
}

export class NodeCommandRunner implements CommandRunner {
  private readonly orcaBin: string
  private readonly getLocale: () => SupportedLocale

  constructor(orcaBin?: string, getLocale?: () => SupportedLocale) {
    this.orcaBin = orcaBin ?? resolveOrcaCliBinary()
    this.getLocale = getLocale ?? (() => 'en')
  }

  async runOrcaJson<T>(args: readonly string[], timeoutMs = 15_000): Promise<T> {
    const m = getMessages(this.getLocale())
    const env = isLocalOrcaCommand(args) ? sanitizeLocalOrcaEnv(process.env) : undefined
    const res = await execFileAsync(this.orcaBin, args, { timeoutMs, env })
    const trimmed = res.stdout.trim()
    if (!trimmed) {
      throw new Error(m.cliEmptyOutput(args.join(' ')))
    }
    let parsed: { ok?: boolean; result?: T; error?: { message?: string; code?: string } }
    try {
      parsed = JSON.parse(trimmed) as {
        ok?: boolean
        result?: T
        error?: { message?: string; code?: string }
      }
    } catch {
      throw new Error(m.cliInvalidJson(trimmed.slice(0, 160)))
    }
    if (parsed.ok === false) {
      const err = new Error(parsed.error?.message || m.cliExecFailed) as Error & {
        code?: string
      }
      err.code = parsed.error?.code || 'action_failed'
      throw err
    }
    if (parsed.ok === true && 'result' in parsed) {
      return parsed.result as T
    }
    return parsed as unknown as T
  }

  async runGit(
    cwd: string,
    args: readonly string[],
    timeoutMs = 10_000,
    options?: { wslDistro?: string | null; stdin?: string | Uint8Array; rawStdout?: boolean }
  ): Promise<CommandResult> {
    const spec = buildGitCommandSpec(cwd, args, { wslDistro: options?.wslDistro })
    try {
      return await execFileAsync(spec.bin, spec.args, {
        cwd: spec.cwd,
        timeoutMs,
        stdin: options?.stdin,
        rawStdout: options?.rawStdout
      })
    } catch (err) {
      const e = err as {
        stdout?: string
        stderr?: string
        exitCode?: number
        message?: string
        stdoutBuffer?: Uint8Array
      }
      return {
        stdout: e.stdout ?? '',
        stderr: e.stderr ?? e.message ?? '',
        exitCode: typeof e.exitCode === 'number' ? e.exitCode : 1,
        ...(e.stdoutBuffer ? { stdoutBuffer: e.stdoutBuffer } : {})
      }
    }
  }

  async openFolder(targetPath: string): Promise<{ ok: boolean; detail: string }> {
    const m = getMessages(this.getLocale())
    const platform = process.platform
    const cmd = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open'
    const normalizedTarget = platform === 'win32' ? targetPath.replace(/\//g, '\\') : targetPath
    try {
      const child = spawn(cmd, [normalizedTarget], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true
      })
      child.unref()
      return { ok: true, detail: m.cliOpenedFolder(normalizedTarget) }
    } catch (err) {
      return { ok: false, detail: m.cliOpenFolderFailed(String(err)) }
    }
  }
}
