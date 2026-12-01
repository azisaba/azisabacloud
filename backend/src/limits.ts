import { ApiError } from './errors.ts'

const busy = (message: string) => new ApiError(429, 'too_many_requests', message)

/**
 * Bounds concurrent work globally and per key (for example per user).
 * Requests over the limit are rejected instead of queued so they hold no resources.
 */
export class ConcurrencyLimit {
  private readonly active = new Map<string, number>()
  private total = 0
  private readonly global: number
  private readonly perKey: number
  private readonly message: string

  constructor(global: number, perKey: number, message: string) {
    this.global = global
    this.perKey = perKey
    this.message = message
  }

  acquire(key: string) {
    const current = this.active.get(key) ?? 0
    if (this.total >= this.global || current >= this.perKey) throw busy(this.message)
    this.total++
    this.active.set(key, current + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.total--
      const remaining = (this.active.get(key) ?? 1) - 1
      if (remaining > 0) this.active.set(key, remaining)
      else this.active.delete(key)
    }
  }
}

/** Fixed-window request counter per key with a global cap across all keys. */
export class RateLimit {
  private readonly hits = new Map<string, number>()
  private total = 0
  private windowStart = Date.now()
  private readonly windowMs: number
  private readonly perKey: number
  private readonly global: number

  constructor(windowMs: number, perKey: number, global: number) {
    this.windowMs = windowMs
    this.perKey = perKey
    this.global = global
  }

  hit(key: string) {
    const now = Date.now()
    if (now - this.windowStart >= this.windowMs) {
      this.hits.clear()
      this.total = 0
      this.windowStart = now
    }
    const count = this.hits.get(key) ?? 0
    if (count >= this.perKey || this.total >= this.global) throw busy('Too many requests. Try again later.')
    this.hits.set(key, count + 1)
    this.total++
  }
}

/** Per-key reader/writer lock: writers run alone, readers run together. */
export class KeyedReadWriteLock {
  private readonly states = new Map<string, { users: number; readers: number; writer: boolean; waiting: (() => void)[] }>()

  async acquire(key: string, exclusive: boolean, signal: AbortSignal) {
    let entry = this.states.get(key)
    if (!entry) this.states.set(key, entry = { users: 0, readers: 0, writer: false, waiting: [] })
    const state = entry
    state.users++
    const leave = () => {
      if (--state.users === 0) this.states.delete(key)
    }
    try {
      while (state.writer || (exclusive && state.readers > 0)) {
        signal.throwIfAborted()
        await new Promise<void>((resolve, reject) => {
          const wake = () => { signal.removeEventListener('abort', abort); resolve() }
          const abort = () => {
            const index = state.waiting.indexOf(wake)
            if (index >= 0) state.waiting.splice(index, 1)
            reject(signal.reason)
          }
          state.waiting.push(wake)
          signal.addEventListener('abort', abort, { once: true })
        })
      }
    } catch (error) {
      leave()
      throw error
    }
    if (exclusive) state.writer = true
    else state.readers++
    let released = false
    return () => {
      if (released) return
      released = true
      if (exclusive) state.writer = false
      else state.readers--
      for (const wake of state.waiting.splice(0)) wake()
      leave()
    }
  }
}
