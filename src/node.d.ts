// Minimal Node.js declarations so `tsc --noEmit` works cleanly without installing @types/node.
declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    timeout?: number
    maxBuffer?: number
    env?: Record<string, string | undefined>
    signal?: AbortSignal
  }
  /** Error Node hands `execFile`'s callback; `killed` is set when `timeout` or `maxBuffer` ended the process. */
  export interface ExecFileError extends Error {
    killed?: boolean
    signal?: string
    code?: number | string | null
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: ExecFileError | null, stdout: string, stderr: string) => void
  ): unknown
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array): Hash
    digest(encoding: 'hex' | 'base64'): string
  }
  export function createHash(algorithm: string): Hash
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
}

declare module 'node:os' {
  export function tmpdir(): string
}

declare module 'node:path' {
  const path: {
    join(...paths: string[]): string
    resolve(...paths: string[]): string
    basename(path: string, suffix?: string): string
  }
  export default path
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}

declare const process: {
  platform: string
  env: Record<string, string | undefined>
  resourcesPath?: string
  cwd(): string
}
