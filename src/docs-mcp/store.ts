import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

type StoredRow = { value: Uint8Array; expires_at: number | null };
const sentinelNamespace = '__docs_store_metadata';
const sentinelKey = 'encryption-key-check-v1';
const sentinelValue = { format: 1, check: 'codex-lark-docs-store' };

function rejectSymlinkAncestors(path: string) {
  let cursor = path;
  for (;;) {
    try { if (lstatSync(cursor).isSymbolicLink()) throw new Error('InvalidDocsStorePath'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const parent = dirname(cursor);
    if (parent === cursor) return;
    cursor = parent;
  }
}

/** Private synchronous storage. Never persist raw bearer tokens as database keys. */
export class DocsStore {
  private database: DatabaseSync;
  private encryptionKey: Buffer;
  private closed = false;
  private transactionDepth = 0;

  constructor(path: string, encryptionKey: Buffer) {
    if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32 || !path || path === ':memory:') throw new Error('InvalidDocsStoreConfiguration');
    this.encryptionKey = Buffer.from(encryptionKey);
    const file = resolve(path);
    const directory = dirname(file);
    const previousMask = process.umask(0o077);
    let database: DatabaseSync | undefined;
    try {
      rejectSymlinkAncestors(directory);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      rejectSymlinkAncestors(directory);
      const directoryInfo = lstatSync(directory);
      if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('InvalidDocsStorePath');
      chmodSync(directory, 0o700);
      for (const item of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
        try {
          const info = lstatSync(item);
          if (info.isSymbolicLink() || !info.isFile()) throw new Error('InvalidDocsStorePath');
          chmodSync(item, 0o600);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      const descriptor = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      try {
        if (!fstatSync(descriptor).isFile()) throw new Error('InvalidDocsStorePath');
        fchmodSync(descriptor, 0o600);
      } finally { closeSync(descriptor); }
      database = new DatabaseSync(file, { enableForeignKeyConstraints: true });
      this.database = database;
      database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
      database.exec(`
        CREATE TABLE IF NOT EXISTS docs_kv (
          namespace TEXT NOT NULL,
          key_hash TEXT NOT NULL,
          value BLOB NOT NULL,
          expires_at INTEGER,
          PRIMARY KEY (namespace, key_hash)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS docs_kv_expiry ON docs_kv(expires_at) WHERE expires_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS docs_store_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), value BLOB NOT NULL) STRICT;
      `);
      this.transaction(() => {
        const sentinel = database!.prepare('SELECT value FROM docs_store_metadata WHERE id = 1').get();
        const keyHash = this.hash(sentinelKey);
        if (sentinel) {
          const value = this.decrypt<unknown>(sentinelNamespace, keyHash, sentinel.value as Uint8Array);
          if (JSON.stringify(value) !== JSON.stringify(sentinelValue)) throw new Error('DocsStoreIntegrityError');
        } else {
          const existing = database!.prepare('SELECT COUNT(*) AS count FROM docs_kv').get();
          if (existing?.count !== 0) throw new Error('DocsStoreIntegrityError');
          database!.prepare('INSERT INTO docs_store_metadata(id, value) VALUES(1, ?)').run(this.encrypt(sentinelNamespace, keyHash, sentinelValue));
        }
      });
      for (const item of [file, `${file}-wal`, `${file}-shm`]) {
        try { chmodSync(item, 0o600); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
    } catch {
      try { database?.close(); } catch { /* Never expose SQLite details or persisted values. */ }
      this.encryptionKey.fill(0);
      throw new Error('DocsStoreUnavailable');
    } finally { process.umask(previousMask); }
  }

  private assertOpen() { if (this.closed) throw new Error('DocsStoreClosed'); }
  private validate(namespace: string, key: string) {
    this.assertOpen();
    if (typeof namespace !== 'string' || !namespace || namespace.length > 128 || typeof key !== 'string' || !key || key.length > 16_384) throw new Error('InvalidDocsStoreKey');
  }
  private hash(key: string) { return createHash('sha256').update(key, 'utf8').digest('hex'); }
  private aad(namespace: string, keyHash: string) { return Buffer.from(JSON.stringify([namespace, keyHash])); }
  private encrypt(namespace: string, keyHash: string, value: unknown) {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error('InvalidDocsStoreValue');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, nonce);
    cipher.setAAD(this.aad(namespace, keyHash));
    const ciphertext = Buffer.concat([cipher.update(serialized, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), ciphertext]);
  }
  private decrypt<T>(namespace: string, keyHash: string, bytes: Uint8Array): T {
    try {
      const encrypted = Buffer.from(bytes);
      if (encrypted.length < 30 || encrypted[0] !== 1) throw new Error('InvalidEncryptedValue');
      const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, encrypted.subarray(1, 13));
      decipher.setAAD(this.aad(namespace, keyHash)); decipher.setAuthTag(encrypted.subarray(13, 29));
      return JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(29)), decipher.final()]).toString('utf8')) as T;
    } catch { throw new Error('DocsStoreIntegrityError'); }
  }

  get<T>(namespace: string, key: string): T | undefined {
    this.validate(namespace, key);
    const keyHash = this.hash(key);
    const row = this.database.prepare('SELECT value, expires_at FROM docs_kv WHERE namespace = ? AND key_hash = ?').get(namespace, keyHash) as StoredRow | undefined;
    if (!row) return;
    if (row.expires_at !== null && row.expires_at <= Date.now()) {
      this.database.prepare('DELETE FROM docs_kv WHERE namespace = ? AND key_hash = ? AND expires_at <= ?').run(namespace, keyHash, Date.now());
      return;
    }
    return this.decrypt<T>(namespace, keyHash, row.value);
  }

  set<T>(namespace: string, key: string, value: T, expiresAt?: number): void {
    this.validate(namespace, key);
    if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt < 0)) throw new Error('InvalidDocsStoreExpiry');
    const keyHash = this.hash(key);
    const encrypted = this.encrypt(namespace, keyHash, value);
    this.database.prepare('INSERT INTO docs_kv(namespace, key_hash, value, expires_at) VALUES(?, ?, ?, ?) ON CONFLICT(namespace, key_hash) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at')
      .run(namespace, keyHash, encrypted, expiresAt ?? null);
  }

  take<T>(namespace: string, key: string): T | undefined {
    this.validate(namespace, key);
    return this.transaction(() => {
      const keyHash = this.hash(key);
      const row = this.database.prepare('DELETE FROM docs_kv WHERE namespace = ? AND key_hash = ? RETURNING value, expires_at').get(namespace, keyHash) as StoredRow | undefined;
      if (!row || (row.expires_at !== null && row.expires_at <= Date.now())) return;
      return this.decrypt<T>(namespace, keyHash, row.value);
    });
  }

  delete(namespace: string, key: string): void {
    this.validate(namespace, key);
    this.database.prepare('DELETE FROM docs_kv WHERE namespace = ? AND key_hash = ?').run(namespace, this.hash(key));
  }

  cleanupExpired(now = Date.now()): number {
    this.assertOpen();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('InvalidDocsStoreExpiry');
    return Number(this.database.prepare('DELETE FROM docs_kv WHERE expires_at IS NOT NULL AND expires_at <= ?').run(now).changes);
  }

  /** Synchronous transaction, including nested savepoints. Never hold it across network I/O. */
  transaction<T>(operation: () => T): T {
    this.assertOpen();
    const depth = this.transactionDepth++;
    const savepoint = `docs_store_${depth}`;
    try {
      this.database.exec(depth ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
      try {
        const result = operation();
        if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('DocsStoreTransactionMustBeSynchronous');
        this.database.exec(depth ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
        return result;
      } catch (error) {
        this.database.exec(depth ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : 'ROLLBACK');
        throw error;
      }
    } finally { this.transactionDepth--; }
  }

  close(): void {
    if (this.closed) return;
    this.database.close(); this.closed = true; this.encryptionKey.fill(0);
  }
}
