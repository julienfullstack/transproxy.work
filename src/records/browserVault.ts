/*
 * Encrypted local vault kept in this browser's IndexedDB. INTERNAL, NOT RELEASED.
 *
 * Only `.tpvault` ciphertext is stored; plaintext lives in memory while the
 * vault is unlocked. Nothing is sent over the network. Stored bytes are a
 * complete `.tpvault`, so a backup download is the stored value itself and
 * opens in the Codex prototype as well.
 */
import { VaultError, checkPassphrase, decryptVault, deriveKey, encryptVault, newSalt, validateFiles, type VaultFiles } from './format'

const DB_NAME = 'transproxy-records'
const STORE = 'vaults'
export const IDLE_LOCK_MS = 15 * 60 * 1000

type StoredVault = { name: string; revision: number; envelope: Uint8Array; saved: string }

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function openDatabase(): Promise<IDBDatabase> {
  const open = indexedDB.open(DB_NAME, 1)
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE, { keyPath: 'name' })
  }
  return request(open)
}

async function readStored(name: string): Promise<StoredVault | undefined> {
  const db = await openDatabase()
  try {
    return await request(db.transaction(STORE, 'readonly').objectStore(STORE).get(name)) as StoredVault | undefined
  } finally { db.close() }
}

/** Write only if the stored revision is still `expected` (undefined = must not exist). */
type WriteGuard = { check: () => void; track: (transaction: IDBTransaction) => () => void }
async function writeStored(name: string, expected: number | undefined, envelope: Uint8Array, guard: WriteGuard): Promise<number> {
  const db = await openDatabase()
  try {
    guard.check()
    const transaction = db.transaction(STORE, 'readwrite')
    const untrack = guard.track(transaction)
    const store = transaction.objectStore(STORE)
    const done = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error ?? new VaultError('Save was cancelled.'))
    })
    // Attach rejection handling before awaiting a request that may abort.
    void done.catch(() => undefined)
    try {
    const current = await request(store.get(name)) as StoredVault | undefined
    guard.check()
    if (current?.revision !== expected) {
      transaction.abort()
      await done.catch(() => undefined)
      throw new VaultError(expected === undefined
        ? 'A vault already exists in this browser. Nothing was overwritten.'
        : 'This vault changed in another tab. Lock and reopen it; nothing was overwritten.')
    }
    const revision = (expected ?? 0) + 1
    store.put({ name, revision, envelope, saved: new Date().toISOString() } satisfies StoredVault)
    await done
    return revision
    } finally { untrack() }
  } finally { db.close() }
}

export type VaultSummary = { exists: boolean; saved?: string; bytes?: number }

export class BrowserVault {
  readonly name: string
  private files: VaultFiles | null = null
  private key: CryptoKey | null = null
  private salt: Uint8Array | null = null
  private revision: number | undefined
  private generation = 0
  private busy = false
  private transactions = new Set<IDBTransaction>()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  onLock?: () => void

  constructor(name = 'default') {
    if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new VaultError('Invalid vault name.')
    this.name = name
  }

  async summary(): Promise<VaultSummary> {
    const stored = await readStored(this.name)
    return stored ? { exists: true, saved: stored.saved, bytes: stored.envelope.length } : { exists: false }
  }

  get unlocked(): boolean { return this.files !== null }

  private async operation<T>(action: (check: () => void, guard: WriteGuard) => Promise<T>): Promise<T> {
    if (this.busy) throw new VaultError('A vault operation is already in progress.')
    this.busy = true
    const generation = this.generation
    const check = () => { if (generation !== this.generation) throw new VaultError('The vault was locked. Reopen it to continue.') }
    const guard = { check, track: (transaction: IDBTransaction) => {
      this.transactions.add(transaction)
      return () => { this.transactions.delete(transaction) }
    } }
    try { return await action(check, guard) } finally { this.busy = false }
  }

  /** Open or explicitly create a vault; old callers retain the either behavior. */
  async unlock(passphrase: string, adult: boolean, mode: 'existing' | 'create' | 'either' = 'either'): Promise<void> {
    if (!adult) throw new VaultError('Confirm you are 18 or older.')
    if (this.files) throw new VaultError('Vault is already unlocked.')
    return this.operation(async (check, guard) => {
      const stored = await readStored(this.name)
      check()
      if (mode === 'create' && stored) throw new VaultError('A vault already exists. Unlock it instead; nothing was overwritten.')
      if (mode === 'existing' && !stored) throw new VaultError('No vault exists here. Create one or restore a backup.')
      if (stored) {
        const opened = await decryptVault(stored.envelope, passphrase)
        check()
        this.open(opened.files, opened.key, opened.salt, stored.revision)
      } else {
        checkPassphrase(passphrase)
        const salt = newSalt()
        const key = await deriveKey(passphrase, salt)
        check()
        const envelope = await encryptVault({}, key, salt)
        check()
        const revision = await writeStored(this.name, undefined, envelope, guard)
        check()
        this.open({}, key, salt, revision)
      }
    })
  }

  private open(files: VaultFiles, key: CryptoKey, salt: Uint8Array, revision: number) {
    this.files = files
    this.key = key
    this.salt = salt
    this.revision = revision
    this.touch()
  }

  private touch() {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.lock(), IDLE_LOCK_MS)
  }

  private requireOpen(touch = true): { files: VaultFiles; key: CryptoKey; salt: Uint8Array } {
    if (!this.files || !this.key || !this.salt) throw new VaultError('Unlock your local vault first.')
    if (touch) this.touch()
    return { files: this.files, key: this.key, salt: this.salt }
  }

  /** A copy of the current files; edits go through update(). */
  read(touch = true): VaultFiles {
    return Object.fromEntries(Object.entries(this.requireOpen(touch).files).map(([path, bytes]) => [path, bytes.slice()]))
  }

  /** User input extends idle time; background rendering/session polling does not. */
  activity() { this.requireOpen() }

  /** Apply an edit to a copy, encrypt, then save only if no other tab saved first. */
  async update<T>(action: (files: VaultFiles) => T | Promise<T>): Promise<T> {
    return this.operation(async (check, guard) => {
      const { key, salt } = this.requireOpen()
      const revision = this.revision
      const next = this.read()
      const result = await action(next)
      check()
      validateFiles(next)
      const envelope = await encryptVault(next, key, salt)
      check()
      const savedRevision = await writeStored(this.name, revision, envelope, guard)
      check()
      this.revision = savedRevision
      this.files = next
      return result
    })
  }

  lock() {
    clearTimeout(this.idleTimer)
    ++this.generation
    for (const transaction of this.transactions) { try { transaction.abort() } catch { /* Already committed or aborted. */ } }
    this.files = null
    this.key = null
    this.salt = null
    this.revision = undefined
    this.onLock?.()
  }

  /** The stored `.tpvault` bytes, for a backup download. Still encrypted. */
  async exportBackup(): Promise<Uint8Array> {
    return this.operation(async check => {
      this.requireOpen()
      const stored = await readStored(this.name)
      check()
      if (!stored) throw new VaultError('Vault is missing from this browser.')
      return stored.envelope
    })
  }

  /** Restore only into an empty slot after proving the backup passphrase. */
  async restoreBackup(bytes: Uint8Array, passphrase: string, adult: boolean): Promise<void> {
    if (!adult) throw new VaultError('Confirm you are 18 or older.')
    if (this.files) throw new VaultError('Lock this vault before restoring.')
    return this.operation(async (check, guard) => {
      const opened = await decryptVault(bytes, passphrase)
      check()
      const revision = await writeStored(this.name, undefined, bytes, guard)
      check()
      this.open(opened.files, opened.key, opened.salt, revision)
    })
  }

  /** Delete the stored vault from this browser. Requires the vault to be unlocked. */
  async erase(): Promise<void> {
    this.requireOpen()
    const db = await openDatabase()
    try {
      const transaction = db.transaction(STORE, 'readwrite')
      transaction.objectStore(STORE).delete(this.name)
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
      })
    } finally { db.close() }
    this.lock()
  }
}

/** Ask the browser not to evict local records; returns whether storage is persistent. */
export async function requestPersistentStorage(): Promise<boolean> {
  if (!navigator.storage?.persist) return false
  return (await navigator.storage.persisted()) || navigator.storage.persist()
}
