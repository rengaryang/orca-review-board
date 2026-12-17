// Shared concurrency gate for Orca CLI child processes.
// Session refresh, Run/ticket collection and Bot Needs you reads all go through the same
// semaphore so a burst of scans can never saturate the CLI or starve other hosts.

export interface CliLimiter {
  readonly limit: number
  run<T>(task: () => Promise<T>): Promise<T>
  active(): number
  pending(): number
}

export const DEFAULT_CLI_CONCURRENCY = 6

export function createCliLimiter(limit: number = DEFAULT_CLI_CONCURRENCY): CliLimiter {
  const max = Math.max(1, Math.trunc(limit))
  let active = 0
  const waiting: (() => void)[] = []

  const acquire = (): Promise<void> => {
    if (active < max) {
      active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      waiting.push(() => {
        active += 1
        resolve()
      })
    })
  }

  const release = (): void => {
    active = Math.max(0, active - 1)
    const next = waiting.shift()
    if (next) next()
  }

  return {
    limit: max,
    async run<T>(task: () => Promise<T>): Promise<T> {
      await acquire()
      try {
        return await task()
      } finally {
        release()
      }
    },
    active: () => active,
    pending: () => waiting.length
  }
}

const sharedCliLimiter = createCliLimiter(DEFAULT_CLI_CONCURRENCY)

export function getSharedCliLimiter(): CliLimiter {
  return sharedCliLimiter
}
