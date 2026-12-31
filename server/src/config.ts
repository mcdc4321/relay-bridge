import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import webpush from 'web-push';
import type { BridgeConfig, PushSubscriptionRecord, ReadStateEntry } from './types.js';

export class ConfigStore {
  public readonly configDir: string;
  public readonly configPath: string;
  public readonly contactsOverridePath: string;
  public readonly heicCacheDir: string;
  private config: BridgeConfig;

  constructor(configDir?: string, authTokenOverride?: string) {
    this.configDir = configDir ?? path.join(os.homedir(), '.relay-bridge');
    this.configPath = path.join(this.configDir, 'config.json');
    this.contactsOverridePath = path.join(this.configDir, 'contacts.json');
    this.heicCacheDir = path.join(this.configDir, 'heic-cache');

    fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    this.config = this.loadOrCreate(authTokenOverride);
  }

  private loadOrCreate(authTokenOverride?: string): BridgeConfig {
    let loaded: Partial<BridgeConfig> = {};
    if (fs.existsSync(this.configPath)) {
      try {
        loaded = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<BridgeConfig>;
      } catch {
        loaded = {};
      }
    }

    let dirty = false;
    let authToken = authTokenOverride?.trim() || loaded.authToken;
    if (!authToken) {
      authToken = crypto.randomBytes(24).toString('base64url');
      dirty = true;
    }

    let vapidPublicKey = loaded.vapidPublicKey;
    let vapidPrivateKey = loaded.vapidPrivateKey;
    if (!vapidPublicKey || !vapidPrivateKey) {
      const generated = webpush.generateVAPIDKeys();
      vapidPublicKey = generated.publicKey;
      vapidPrivateKey = generated.privateKey;
      dirty = true;
    }

    const vapidSubject = loaded.vapidSubject || 'mailto:relay-bridge@localhost.localdomain';
    const subscriptions = Array.isArray(loaded.subscriptions) ? loaded.subscriptions : [];
    const readStates =
      loaded.readStates && typeof loaded.readStates === 'object' ? loaded.readStates : {};
    const syncReadToMacApp =
      typeof loaded.syncReadToMacApp === 'boolean' ? loaded.syncReadToMacApp : true;
    const autoUpdateEnabled =
      typeof loaded.autoUpdateEnabled === 'boolean' ? loaded.autoUpdateEnabled : true;
    const updateRepo =
      typeof loaded.updateRepo === 'string' && loaded.updateRepo.trim()
        ? loaded.updateRepo.trim()
        : 'mcdc4321/relay-bridge';

    const finalConfig: BridgeConfig = {
      authToken,
      vapidPublicKey,
      vapidPrivateKey,
      vapidSubject,
      subscriptions,
      readStates,
      syncReadToMacApp,
      autoUpdateEnabled,
      updateRepo,
    };

    if (dirty || !fs.existsSync(this.configPath)) {
      this.writeConfig(finalConfig);
    }

    return finalConfig;
  }

  private writeConfig(cfg: BridgeConfig): void {
    const tmpPath = `${this.configPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod error on non-POSIX filesystems
    }
    fs.renameSync(tmpPath, this.configPath);
  }

  public get(): BridgeConfig {
    return this.config;
  }

  public verifyToken(candidate: string | null | undefined): boolean {
    if (!candidate) return false;
    const expected = Buffer.from(this.config.authToken, 'utf8');
    const provided = Buffer.from(candidate, 'utf8');
    if (expected.length !== provided.length) return false;
    return crypto.timingSafeEqual(expected, provided);
  }

  public addSubscription(sub: PushSubscriptionRecord): void {
    const existing = this.config.subscriptions.filter((s) => s.endpoint !== sub.endpoint);
    existing.push(sub);
    this.config.subscriptions = existing;
    this.writeConfig(this.config);
  }

  public removeSubscription(endpoint: string): void {
    const next = this.config.subscriptions.filter((s) => s.endpoint !== endpoint);
    if (next.length !== this.config.subscriptions.length) {
      this.config.subscriptions = next;
      this.writeConfig(this.config);
    }
  }

  public getSubscriptions(): PushSubscriptionRecord[] {
    return [...this.config.subscriptions];
  }

  public getReadState(chatGuid: string): ReadStateEntry | undefined {
    return this.config.readStates[chatGuid];
  }

  public getAllReadStates(): Record<string, ReadStateEntry> {
    return { ...this.config.readStates };
  }

  public setReadState(chatGuid: string, read: boolean, upToTimestampMs?: number): ReadStateEntry {
    const now = Date.now();
    const prev = this.config.readStates[chatGuid];
    const targetReadAt =
      typeof upToTimestampMs === 'number' && upToTimestampMs > 0 ? upToTimestampMs : now;
    const entry: ReadStateEntry = read
      ? {
          readAt: Math.max(prev?.readAt ?? 0, targetReadAt),
          forceUnread: false,
          updatedAt: now,
        }
      : {
          readAt: 0,
          forceUnread: true,
          updatedAt: now,
        };
    this.config.readStates[chatGuid] = entry;
    this.writeConfig(this.config);
    return entry;
  }

  public clearForceUnread(chatGuid: string): void {
    const prev = this.config.readStates[chatGuid];
    if (prev && prev.forceUnread) {
      this.config.readStates[chatGuid] = { ...prev, forceUnread: false, updatedAt: Date.now() };
      this.writeConfig(this.config);
    }
  }

  public clearReadMarkerForNewAppleUnread(chatGuid: string): void {
    const prev = this.config.readStates[chatGuid];
    if (prev && prev.readAt > 0) {
      this.config.readStates[chatGuid] = { readAt: 0, forceUnread: false, updatedAt: Date.now() };
      this.writeConfig(this.config);
    }
  }
}
