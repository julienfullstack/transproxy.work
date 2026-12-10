export type Member = { id: string; email: string }
export type SessionState = { member: Member | null; checking: boolean; unavailable: boolean }
export type Request = (path: string, body?: Record<string, unknown>) => Promise<{ member?: Member }>

export class AuthError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export const request: Request = async (path, body) => {
  let response: Response
  try {
    response = await fetch(`${window.__API_BASE__ ?? ''}/api/auth/${path}`, {
      method: body ? 'POST' : 'GET', credentials: 'include', cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000),
    })
  } catch { throw new AuthError(0, 'Could not connect. Please try again.') }
  const result = await response.json().catch(() => null)
  if (!response.ok || result?.ok !== true) {
    throw new AuthError(response.status, response.status === 404 ? 'Member sign-in is not available yet.'
      : typeof result?.message === 'string' ? result.message : 'Could not complete the request. Please try again.')
  }
  if (result.member && (typeof result.member.id !== 'string' || typeof result.member.email !== 'string')) {
    throw new AuthError(0, 'Could not confirm your session. Please try again.')
  }
  return result
}

// This boundary owns no records, persistence or unlock secrets. A future vault
// must register its synchronous lock/clear-memory callback before it can open.
export class MemberSession {
  private state: SessionState = { member: null, checking: true, unavailable: false }
  private listeners = new Set<() => void>()
  private locks = new Set<() => void>()
  private generation = 0
  private changing = false
  private lockFailed = false
  constructor(private send: Request, private announce: () => void = () => {}) {}
  snapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  registerVaultLock(lock: () => void) {
    this.locks.add(lock)
    try { lock() } catch (error) { this.lockFailed = true; this.invalidate(); throw error }
    return () => {
      try { lock() } catch { this.lockFailed = true; this.invalidate() }
      finally { this.locks.delete(lock) }
    }
  }
  private lock() {
    for (const lock of this.locks) {
      try { lock() } catch { this.lockFailed = true }
    }
  }
  private publish(state: SessionState) {
    // A broken vault callback fails closed for this page lifetime. Logout
    // must still reach the server, and other vaults must still be locked.
    this.state = this.lockFailed ? { member: null, checking: false, unavailable: true } : state
    for (const listener of this.listeners) listener()
  }
  private notify() { try { this.announce() } catch { /* Focus/polling still recheck other tabs. */ } }
  lockVaults = () => {
    ++this.generation
    this.lock()
    if (this.lockFailed) this.publish(this.state)
  }
  invalidate = () => {
    ++this.generation
    this.lock()
    this.publish({ member: null, checking: true, unavailable: false })
  }
  async refresh() {
    if (this.changing) return
    const generation = ++this.generation
    try {
      const { member } = await this.send('me')
      if (generation !== this.generation) return
      if (!member) throw new AuthError(0, 'Could not confirm your session. Please try again.')
      if (this.state.member?.id !== member.id) this.lock()
      this.publish({ member, checking: false, unavailable: false })
    } catch (error) {
      if (generation !== this.generation) return
      this.lock()
      this.publish({ member: null, checking: false, unavailable: !(error instanceof AuthError && error.status === 401) })
    }
  }
  async change(path: string, body: Record<string, unknown> = {}) {
    if (this.changing) throw new AuthError(0, 'A request is already in progress.')
    this.changing = true
    try {
      this.invalidate()
      this.notify()
      await this.send(path, body)
    }
    finally {
      this.changing = false
      // Re-read the cookie's identity, including after a timeout: the server
      // may have processed the request even if its response was lost.
      this.notify()
      await this.refresh()
    }
  }
}
