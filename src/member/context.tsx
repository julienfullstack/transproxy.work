import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { MemberSession, request } from './session'

const Context = createContext<MemberSession | null>(null)
export const MEMBER_LOGIN_ENABLED = import.meta.env.VITE_MEMBER_LOGIN_ENABLED === 'true'
export const LOCAL_RECORDS_ENABLED = MEMBER_LOGIN_ENABLED && import.meta.env.VITE_LOCAL_RECORDS_ENABLED === 'true'
export function MemberProvider({ children }: { children: ReactNode }) {
  const [session] = useState(() => new MemberSession(request, () => {
    // No identifier, credential, key or record is sent between tabs.
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('transproxy-account-change')
      channel.postMessage('changed')
      channel.close()
    }
  }))
  useEffect(() => {
    const refresh = () => { if (!document.hidden) void session.refresh() }
    const visibility = () => { if (!document.hidden) refresh() }
    const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('transproxy-account-change') : null
    if (channel) channel.onmessage = () => { session.invalidate(); refresh() }
    window.addEventListener('focus', refresh)
    window.addEventListener('pagehide', session.invalidate)
    document.addEventListener('visibilitychange', visibility)
    const timer = window.setInterval(refresh, 30000)
    refresh()
    return () => {
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pagehide', session.invalidate)
      document.removeEventListener('visibilitychange', visibility)
      clearInterval(timer)
      channel?.close()
      session.invalidate()
    }
  }, [session])
  return <Context.Provider value={session}>{children}</Context.Provider>
}
export function useMember() {
  const session = useContext(Context)
  if (!session) throw new Error('Member provider is required')
  return { session, ...useSyncExternalStore(session.subscribe, session.snapshot) }
}
