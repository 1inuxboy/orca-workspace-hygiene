declare module 'node:child_process' {
  export type ExecFileOptionsBase = {
    timeout?: number
    signal?: AbortSignal
    maxBuffer?: number
    shell?: boolean
    windowsHide?: boolean
    env?: Record<string, string | undefined>
    cwd?: string
  }

  export type ExecFileOptions = ExecFileOptionsBase & {
    encoding?: 'utf8' | 'buffer'
  }

  export type ExecFileCallback = (
    error: (Error & {
      code?: string | number
      killed?: boolean
      signal?: string
      stdout?: string | Uint8Array
      stderr?: string | Uint8Array
    }) | null,
    stdout: string | Uint8Array,
    stderr: string | Uint8Array
  ) => void

  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptionsBase & { encoding?: 'utf8' },
    callback: (
      error: (Error & {
        code?: string | number
        killed?: boolean
        signal?: string
        stdout?: string
        stderr?: string
      }) | null,
      stdout: string,
      stderr: string
    ) => void
  ): ChildProcess
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptionsBase & { encoding: 'buffer' },
    callback: (
      error: (Error & {
        code?: string | number
        killed?: boolean
        signal?: string
        stdout?: Uint8Array
        stderr?: Uint8Array
      }) | null,
      stdout: Uint8Array,
      stderr: Uint8Array
    ) => void
  ): ChildProcess
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: ExecFileCallback
  ): ChildProcess

  export type SpawnOptions = {
    shell?: boolean
    detached?: boolean
    stdio?: 'pipe' | 'ignore' | Array<'pipe' | 'ignore' | 'inherit'>
    windowsHide?: boolean
    env?: Record<string, string | undefined>
    cwd?: string
  }

  export interface ChildProcess {
    stdin?: { end(data?: string | Uint8Array): void } | null
    unref(): void
    on(event: 'error', cb: (err: Error) => void): this
    on(event: 'close', cb: (code: number | null, signal: string | null) => void): this
    kill(signal?: string): boolean
  }

  export function spawn(
    command: string,
    args: readonly string[],
    options?: SpawnOptions
  ): ChildProcess
}

declare module 'node:fs' {
  export interface Stats {
    size: number
    mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
  }
  export function statSync(path: string): Stats
  export function existsSync(path: string): boolean
}

declare module 'node:fs/promises' {
  export type Dirent = {
    name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }

  export type FileStats = {
    size: number
    mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
  }

  export type StatFsResult = {
    bsize: number
    bavail: number
    blocks: number
  }

  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  export function readdir(path: string): Promise<string[]>
  export function stat(path: string): Promise<FileStats>
  export function lstat(path: string): Promise<FileStats>
  export function statfs(path: string): Promise<StatFsResult>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<NodeBuffer>
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    encoding?: 'utf8'
  ): Promise<void>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
  export function mkdtemp(prefix: string): Promise<string>
}

declare module 'node:path' {
  export interface PlatformPath {
    readonly sep: string
    join(...paths: string[]): string
    resolve(...paths: string[]): string
    dirname(p: string): string
    basename(p: string, ext?: string): string
    normalize(p: string): string
    isAbsolute(p: string): boolean
    relative(from: string, to: string): string
  }
  export const sep: string
  export const win32: PlatformPath
  export const posix: PlatformPath
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function dirname(p: string): string
  export function basename(p: string, ext?: string): string
  export function normalize(p: string): string
  export function isAbsolute(p: string): boolean
  export function relative(from: string, to: string): string
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
  export function platform(): string
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array, inputEncoding?: 'utf8' | 'ascii' | 'latin1'): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha1' | 'sha256'): Hash
}

declare module 'node:zlib' {
  export function deflateSync(input: Uint8Array): NodeBuffer
}

declare var process: {
  env: Record<string, string | undefined>
  argv: string[]
  execPath: string
  platform: string
  pid: number
  cwd(): string
}

interface NodeBuffer extends Uint8Array {
  toString(encoding?: 'utf8' | 'base64' | 'hex' | 'latin1'): string
  includes(value: number | string | Uint8Array, byteOffset?: number): boolean
  equals(other: Uint8Array): boolean
  subarray(start?: number, end?: number): NodeBuffer
}

declare var Buffer: {
  from(input: string, encoding?: 'utf8' | 'base64' | 'hex' | 'ascii' | 'latin1'): NodeBuffer
  from(input: ArrayBuffer | Uint8Array | readonly number[]): NodeBuffer
  concat(list: readonly Uint8Array[], totalLength?: number): NodeBuffer
  isBuffer(value: unknown): value is NodeBuffer
}
