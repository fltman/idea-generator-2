// Credentials belong to one OS user, never to browser settings or the board DB.
import { mkdirSync, lstatSync, readFileSync, openSync, closeSync, writeFileSync, renameSync, unlinkSync, linkSync } from 'node:fs';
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
  const lock = join(directory, 'lock');
  // SQLite's OS-held transaction lock serializes PID-lock recovery and is
  // released even on SIGKILL. A check-then-unlink of the PID file alone races
  // when two processes try to recover the same dead owner.
  const guardPath = join(directory, 'lock.sqlite');
  try { closeSync(openSync(guardPath, 'wx', 0o600)); }
  catch (e: any) { if (e.code !== 'EEXIST') throw e; }
  privateFile(guardPath);
  const guard = new DatabaseSync(guardPath);
  const releaseGuard = () => { try { guard.exec('ROLLBACK'); } catch {} guard.close(); };
  let owned: ReturnType<typeof lstatSync>;
  try {
    guard.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    try {
      privateFile(lock);
      const pid = Number(readFileSync(lock, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Unknown lock owner');
      let dead = false;
      try { process.kill(pid, 0); }
      catch (e: any) { if (e.code === 'ESRCH') dead = true; else throw e; }
      if (!dead) throw new Error('Live lock owner');
      unlinkSync(lock);
    } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    // Publish a complete PID marker atomically, also respecting older app
    // versions that use exclusive creation of the PID file without SQLite.
    const marker = join(directory, `${randomUUID()}.lock-tmp`);
    try { writeFileSync(marker, String(process.pid), { flag: 'wx', mode: 0o600 }); linkSync(marker, lock); }
    finally { try { unlinkSync(marker); } catch {} }
    owned = lstatSync(lock);
  } catch {
    releaseGuard();
    throw new Error('ChatGPT storage is locked or its owner cannot be verified. Close the other ChatGPT instance and try again.');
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
      try {
        const current = lstatSync(lock);
        if (current.dev === owned.dev && current.ino === owned.ino) unlinkSync(lock);
      } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
      finally { releaseGuard(); }
    },
  };
}
