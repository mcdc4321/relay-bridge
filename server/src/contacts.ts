import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function normalizePhoneKey(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return digits.slice(1);
  }
  if (digits.length >= 10) {
    return digits.slice(-10);
  }
  return digits;
}

export function formatHandleFallback(handle: string): string {
  if (!handle) return 'Unknown';
  if (handle.includes('@')) return handle;
  const digits = handle.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  return handle;
}

export class ContactResolver {
  private byPhone = new Map<string, string>();
  private byEmail = new Map<string, string>();
  private sourceSummary = 'none';
  private loadedCount = 0;

  constructor(private readonly customOverridesPath?: string) {}

  public loadFromMacOS(): void {
    this.byPhone.clear();
    this.byEmail.clear();
    this.loadedCount = 0;
    const sourcesLoaded: string[] = [];

    const addressBookRoot = path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'AddressBook'
    );

    const candidateDbs: string[] = [];
    const mainDb = path.join(addressBookRoot, 'AddressBook-v22.abcddb');
    if (fs.existsSync(mainDb)) candidateDbs.push(mainDb);

    const sourcesDir = path.join(addressBookRoot, 'Sources');
    if (fs.existsSync(sourcesDir)) {
      try {
        for (const entry of fs.readdirSync(sourcesDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const dbPath = path.join(sourcesDir, entry.name, 'AddressBook-v22.abcddb');
          if (fs.existsSync(dbPath)) candidateDbs.push(dbPath);
        }
      } catch {
        // Permission denied or unreadable AddressBook directory
      }
    }

    for (const dbPath of candidateDbs) {
      try {
        const count = this.ingestAddressBookDb(dbPath);
        if (count > 0) {
          sourcesLoaded.push(path.basename(path.dirname(dbPath)));
        }
      } catch {
        // Ignore individual unreadable sources (e.g. Contacts permission not granted)
      }
    }

    if (this.customOverridesPath && fs.existsSync(this.customOverridesPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.customOverridesPath, 'utf8')) as Record<string, string>;
        this.loadFromMap(raw, 'custom-overrides');
      } catch {
        // Ignore malformed overrides
      }
    }

    this.loadedCount = this.byPhone.size + this.byEmail.size;
    if (sourcesLoaded.length > 0) {
      this.sourceSummary = `macOS Contacts (${sourcesLoaded.length} source${sourcesLoaded.length === 1 ? '' : 's'})`;
    } else if (this.loadedCount > 0) {
      this.sourceSummary = 'custom contacts.json';
    } else {
      this.sourceSummary = 'not loaded (showing formatted numbers)';
    }
  }

  public loadFromMap(entries: Record<string, string>, label = 'demo'): void {
    for (const [handle, name] of Object.entries(entries)) {
      if (!handle || !name) continue;
      if (handle.includes('@')) {
        this.byEmail.set(handle.trim().toLowerCase(), name.trim());
      } else {
        const key = normalizePhoneKey(handle);
        if (key) this.byPhone.set(key, name.trim());
      }
    }
    this.loadedCount = this.byPhone.size + this.byEmail.size;
    this.sourceSummary = label;
  }

  private ingestAddressBookDb(dbPath: string): number {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    let added = 0;
    try {
      const phoneRows = db
        .prepare(
          `SELECT r.ZFIRSTNAME, r.ZLASTNAME, r.ZNICKNAME, r.ZORGANIZATION, p.ZFULLNUMBER
           FROM ZABCDRECORD r
           JOIN ZABCDPHONENUMBER p ON p.ZOWNER = r.Z_PK
           WHERE p.ZFULLNUMBER IS NOT NULL`
        )
        .all() as Array<Record<string, unknown>>;

      for (const row of phoneRows) {
        const name = this.buildDisplayName(row);
        const rawNumber = String(row.ZFULLNUMBER ?? '');
        const key = normalizePhoneKey(rawNumber);
        if (name && key) {
          this.byPhone.set(key, name);
          added++;
        }
      }

      const emailRows = db
        .prepare(
          `SELECT r.ZFIRSTNAME, r.ZLASTNAME, r.ZNICKNAME, r.ZORGANIZATION, e.ZADDRESS
           FROM ZABCDRECORD r
           JOIN ZABCDEMAILADDRESS e ON e.ZOWNER = r.Z_PK
           WHERE e.ZADDRESS IS NOT NULL`
        )
        .all() as Array<Record<string, unknown>>;

      for (const row of emailRows) {
        const name = this.buildDisplayName(row);
        const email = String(row.ZADDRESS ?? '').trim().toLowerCase();
        if (name && email) {
          this.byEmail.set(email, name);
          added++;
        }
      }
    } finally {
      db.close();
    }
    return added;
  }

  private buildDisplayName(row: Record<string, unknown>): string {
    const first = typeof row.ZFIRSTNAME === 'string' ? row.ZFIRSTNAME.trim() : '';
    const last = typeof row.ZLASTNAME === 'string' ? row.ZLASTNAME.trim() : '';
    const nick = typeof row.ZNICKNAME === 'string' ? row.ZNICKNAME.trim() : '';
    const org = typeof row.ZORGANIZATION === 'string' ? row.ZORGANIZATION.trim() : '';

    const full = [first, last].filter(Boolean).join(' ');
    return full || nick || org;
  }

  public has(handle: string): boolean {
    if (!handle) return false;
    if (handle.includes('@')) {
      return this.byEmail.has(handle.trim().toLowerCase());
    }
    const key = normalizePhoneKey(handle);
    return key ? this.byPhone.has(key) : false;
  }

  public resolve(handle: string): string {
    if (!handle) return 'Unknown';
    if (handle.includes('@')) {
      const hit = this.byEmail.get(handle.trim().toLowerCase());
      if (hit) return hit;
      return handle;
    }
    const key = normalizePhoneKey(handle);
    if (key) {
      const hit = this.byPhone.get(key);
      if (hit) return hit;
    }
    return formatHandleFallback(handle);
  }

  public getStats(): { count: number; source: string } {
    return { count: this.loadedCount, source: this.sourceSummary };
  }
}
