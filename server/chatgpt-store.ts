// Credentials belong to one OS user, never to browser settings or the board DB.
import { mkdirSync, lstatSync, readFileSync, openSync, closeSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export type Account = {
  id: string; clientId: string; subject: string; email: string;
  accessToken?: string; refreshToken?: string; idToken?: string;
  expiresAt?: number; refreshExpiresAt?: number; scopes: string[]; revocationUnconfirmed?: boolean;
};
export type Credentials = { hostId: string; active?: string; welcomed?: boolean; accounts: Account[] };
export interface CredentialStore { load(): Credentials; save(data: Credentials): void; close(): void }

/** One process owns the store for its lifetime, so rotating tokens cannot race. */
export function fileStore(directory: string): CredentialStore {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  function privateFile(path: string, directory = false) {
    const s = lstatSync(path);
    if (s.isSymbolicLink() || (directory ? !s.isDirectory() : !s.isFile()) ||
        (s.mode & 0o077) || (process.getuid && s.uid !== process.getuid())) {
      throw new Error('ChatGPT storage must be owned by this user with private permissions');
    }
  }
  privateFile(directory, true);
  const file = join(directory, 'credentials.json');
  // The OS-held SQLite write transaction is the sole lock. It is released
  // when the connection closes or the process dies (even on SIGKILL), and
  // cannot mistakenly identify a reused PID as an active credential owner.
  const guardPath = join(directory, 'lock.sqlite');
  try { closeSync(openSync(guardPath, 'wx', 0o600)); }
  catch (e: any) { if (e.code !== 'EEXIST') throw e; }
  privateFile(guardPath);
  const guard = new DatabaseSync(guardPath);
  const releaseGuard = () => { try { guard.exec('ROLLBACK'); } catch {} guard.close(); };
  try {
    guard.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
  } catch {
    releaseGuard();
    throw new Error('ChatGPT storage is locked. Close the other ChatGPT instance and try again.');
  }
  let closed = false;
  return {
    load() {
      if (closed) throw new Error('ChatGPT storage is closed');
      try {
        privateFile(file);
        const data = JSON.parse(readFileSync(file, 'utf8'));
        if (!/^urn:uuid:[0-9a-f-]{36}$/.test(data.hostId) || !Array.isArray(data.accounts)) throw new Error('Invalid ChatGPT storage');
        return data;
      } catch (e: any) {
        if (e.code !== 'ENOENT') throw new Error('ChatGPT credential storage is invalid or cannot be read securely');
        return { hostId: `urn:uuid:${randomUUID()}`, accounts: [] };
      }
    },
    save(data) {
      if (closed) throw new Error('ChatGPT storage is closed');
      const temp = join(directory, `${randomUUID()}.tmp`);
      try {
        writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
        renameSync(temp, file);
      } finally { try { unlinkSync(temp); } catch {} }
    },
    close() {
      if (closed) return;
      closed = true;
      releaseGuard();
    },
  };
}
