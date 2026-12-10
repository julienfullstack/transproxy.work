// Run in an actual browser (WebCrypto + IndexedDB), never in production UI.
import { BrowserVault, IDLE_LOCK_MS } from '../../src/records/browserVault'
import { writeRecord } from '../../src/records/format'
import { listRecords, saveRecord } from '../../src/records/records'
import { AuthError, MemberSession } from '../../src/member/session'

export async function runBrowserLifecycle() {
  const passphrase = 'synthetic browser lifecycle passphrase'
  const vaults: BrowserVault[] = []
  const names = new Set<string>()
  const results: string[] = []
  const create = () => { const vault = new BrowserVault(crypto.randomUUID()); vaults.push(vault); names.add(vault.name); return vault }
  const assert = (condition: unknown, label: string) => { if (!condition) throw new Error(label) }
  const rejects = async (work: Promise<unknown>, label: string) => { let failed = false; try { await work } catch { failed = true } assert(failed, label) }
  const record = (title: string) => writeRecord({ title, kind: 'journal' }, 'Synthetic private body')
  try {
    const vault = create()
    await vault.unlock(passphrase, true, 'create')
    await vault.update(files => saveRecord(files, record('First record')))
    const original = vault.read()
    vault.lock()
    await rejects(vault.unlock('wrong synthetic passphrase', true, 'existing'), 'wrong passphrase rejected')
    await vault.unlock(passphrase, true, 'existing')
    assert(listRecords(vault.read())[0].title === 'First record', 'persistence')
    results.push('encrypted persistence and wrong-passphrase rejection')

    const copy = vault.read(); copy[Object.keys(copy)[0]].fill(0)
    assert(listRecords(vault.read())[0].title === 'First record', 'read must be a deep copy')
    await rejects(vault.update(files => { files[Object.keys(files)[0]].fill(0); throw new Error('cancel') }), 'failed edit')
    assert(listRecords(vault.read())[0].title === 'First record', 'failed edit must leave in-memory bytes unchanged')
    results.push('snapshot and failed-edit byte isolation')

    vault.lock()
    const opening = vault.unlock(passphrase, true, 'existing'); vault.lock()
    await rejects(opening, 'late unlock rejected'); assert(!vault.unlocked, 'late unlock cannot reopen')
    results.push('lock cancels in-flight unlock')
    await vault.unlock(passphrase, true, 'existing')

    let release!: () => void, started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const pending = vault.update(async files => { await saveRecord(files, record('Must not save')); started(); await new Promise<void>(resolve => { release = resolve }) })
    await entered
    await rejects(vault.update(files => saveRecord(files, record('Concurrent'))), 'concurrent update rejected')
    vault.lock(); release(); await rejects(pending, 'locked edit rejected')
    await vault.unlock(passphrase, true, 'existing')
    assert(listRecords(vault.read()).length === 1, 'cancelled save changed records')
    results.push('lock cancels pending save and same-instance concurrent saves fail')

    const otherTab = new BrowserVault(vault.name); vaults.push(otherTab)
    await otherTab.unlock(passphrase, true, 'existing')
    await vault.update(files => saveRecord(files, record('Second record')))
    await rejects(otherTab.update(files => saveRecord(files, record('Stale record'))), 'stale revision rejected')
    otherTab.lock()
    results.push('independent stale writer cannot overwrite newer data')

    const oldPut = IDBObjectStore.prototype.put
    try {
      IDBObjectStore.prototype.put = function(value, key) {
        const result = oldPut.call(this, value, key)
        if (value?.name === vault.name) queueMicrotask(() => vault.lock())
        return result
      }
      await rejects(vault.update(files => saveRecord(files, record('Commit race'))), 'lock aborts writing transaction')
    } finally { IDBObjectStore.prototype.put = oldPut }
    assert(!vault.unlocked, 'commit race cannot restore memory')
    await vault.unlock(passphrase, true, 'existing')
    assert(listRecords(vault.read()).length === 2, 'aborted transaction changed stored data')
    results.push('lock aborts an active IndexedDB write transaction')

    const backup = await vault.exportBackup()
    const restored = create()
    await restored.restoreBackup(backup, passphrase, true)
    assert(listRecords(restored.read()).length === 2, 'restore contents')
    restored.lock()
    await rejects(restored.restoreBackup(backup, passphrase, true), 'occupied slot restore rejected')
    const cancelledRestore = create()
    const restoring = cancelledRestore.restoreBackup(backup, passphrase, true); cancelledRestore.lock()
    await rejects(restoring, 'late restore rejected')
    assert(!(await cancelledRestore.summary()).exists && !cancelledRestore.unlocked, 'cancelled restore created a vault')
    results.push('backup restore is exact, empty-slot only, and cancelled by locking')

    const stored = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const open = indexedDB.open('transproxy-records', 1)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result, read = db.transaction('vaults').objectStore('vaults').get(vault.name)
        read.onsuccess = () => { resolve(read.result); db.close() }; read.onerror = () => { reject(read.error); db.close() }
      }
    })
    const encoded = new TextDecoder().decode(stored.envelope as Uint8Array)
    assert(!encoded.includes('First record') && !encoded.includes('Synthetic private') && !encoded.includes(passphrase), 'plaintext leaked into IndexedDB')
    assert(Object.keys(stored).sort().join(',') === 'envelope,name,revision,saved', 'unexpected persistent fields')
    results.push('IndexedDB stores encrypted envelope and documented metadata only')

    const originalTimeout = globalThis.setTimeout, originalClear = globalThis.clearTimeout
    let idle: (() => void) | undefined, scheduled = 0
    const timerId = 987654321
    globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay === IDLE_LOCK_MS) { idle = callback as () => void; scheduled++; return timerId }
      return originalTimeout(callback, delay, ...args)
    }) as typeof setTimeout
    globalThis.clearTimeout = ((id?: number) => { if (id !== timerId) originalClear(id) }) as typeof clearTimeout
    try {
      assert(IDLE_LOCK_MS === 900000, 'idle must stay fifteen minutes')
      vault.activity(); const before = scheduled; vault.read(false)
      assert(scheduled === before, 'background snapshot extended idle timeout')
      idle!(); assert(!vault.unlocked, 'idle callback must lock')
      results.push('real idle callback locks; background reads do not extend fifteen-minute timeout')
    } finally { globalThis.setTimeout = originalTimeout; globalThis.clearTimeout = originalClear }

    let identity: { id: string; email: string } | null = { id: vault.name, email: 'a@example.invalid' }
    const session = new MemberSession(async path => {
      if (path === 'logout') { identity = null; return {} }
      if (path === 'login') identity = { id: restored.name, email: 'b@example.invalid' }
      if (!identity) throw new AuthError(401, 'signed out')
      return { member: identity }
    })
    const unregister = session.registerVaultLock(() => vault.lock())
    await session.refresh(); await vault.unlock(passphrase, true, 'existing')
    await session.change('login'); assert(!vault.unlocked, 'switch must lock old vault')
    assert((await vault.summary()).exists, 'switch deleted stored data')
    await session.change('logout')
    assert(session.snapshot().member === null, 'logout identity persists')
    unregister()
    results.push('real vault follows account switch/logout without deleting stored data')
    assert(Object.keys(original).length === 1, 'fixture snapshot changed')
    return results
  } finally {
    for (const vault of vaults) vault.lock()
    // Remove only slots created by this test. Never clear the shared database.
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('transproxy-records', 1)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result, tx = db.transaction('vaults', 'readwrite')
        for (const name of names) tx.objectStore('vaults').delete(name)
        tx.oncomplete = () => { db.close(); resolve() }; tx.onerror = () => { db.close(); reject(tx.error) }
      }
    })
  }
}
