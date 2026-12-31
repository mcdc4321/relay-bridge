import fs from 'node:fs';
import path from 'node:path';
import type { ChatDatabase, ReadStateSnapshot } from './chatDb.js';
import type { MessageItem } from './types.js';

export interface WatcherCallbackPayload {
  messages: MessageItem[];
  affectedChatGuids: string[];
}

export interface WatcherReadStatePayload {
  unreadByChat: Record<string, number>;
  clearedChatGuids: string[];
  newlyUnreadChatGuids: string[];
  changedChatGuids: string[];
  receiptChatGuids: string[];
}

export class ChatDbWatcher {
  private fsWatcher: fs.FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private lastRowId = 0;
  private lastReadSnapshot: ReadStateSnapshot | null = null;
  private running = false;

  constructor(
    private readonly chatDb: ChatDatabase,
    private readonly onUpdate: (payload: WatcherCallbackPayload) => void,
    private readonly pollIntervalMs = 1200,
    private readonly onReadStateChange?: (payload: WatcherReadStatePayload) => void
  ) {}

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.lastRowId = this.chatDb.getMaxMessageRowId();
    this.lastReadSnapshot = this.chatDb.isReadable()
      ? this.chatDb.getReadStateSnapshot()
      : null;

    // Watch the parent directory of chat.db so WAL file rotations and checkpoints emit events
    const dbDir = path.dirname(this.chatDb.dbPath);
    const dbBase = path.basename(this.chatDb.dbPath);
    if (fs.existsSync(dbDir)) {
      try {
        this.fsWatcher = fs.watch(dbDir, (_eventType, filename) => {
          if (!filename || filename.startsWith(dbBase)) {
            this.scheduleCheck();
          }
        });
        this.fsWatcher.on('error', () => {
          // Polling fallback continues safely
        });
      } catch {
        // Fallback solely to polling if fs.watch is unsupported
      }
    }

    this.pollTimer = setInterval(() => {
      this.checkNow();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  public stop(): void {
    this.running = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fsWatcher) {
      this.fsWatcher.close();
      this.fsWatcher = null;
    }
  }

  private scheduleCheck(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.checkNow();
    }, 150);
  }

  public checkNow(): void {
    if (!this.running) return;
    if (!this.chatDb.isReadable()) return;

    try {
      const newIncomingChatGuids = new Set<string>();
      const currentMax = this.chatDb.getMaxMessageRowId();
      if (this.lastRowId === 0 && currentMax > 0) {
        this.lastRowId = currentMax;
      } else if (currentMax > this.lastRowId) {
        const delta = this.chatDb.getNewMessagesSince(this.lastRowId);
        if (delta.maxRowId > this.lastRowId) {
          this.lastRowId = delta.maxRowId;
        }
        for (const msg of delta.messages) {
          if (!msg.isFromMe) {
            newIncomingChatGuids.add(msg.chatGuid);
          }
        }
        if (delta.messages.length > 0 || delta.affectedChatGuids.length > 0) {
          this.onUpdate({
            messages: delta.messages,
            affectedChatGuids: delta.affectedChatGuids,
          });
        }
      }

      this.checkReadStateChanges(newIncomingChatGuids);
    } catch {
      // Transient SQLITE_BUSY during WAL checkpoint; next tick retries cleanly
    }
  }

  public syncReadSnapshot(): void {
    if (!this.running || !this.chatDb.isReadable()) return;
    try {
      this.lastReadSnapshot = this.chatDb.getReadStateSnapshot();
    } catch {
      // ignore transient busy error
    }
  }

  private checkReadStateChanges(newIncomingChatGuids: Set<string>): void {
    const nextSnapshot = this.chatDb.getReadStateSnapshot();
    const prevSnapshot = this.lastReadSnapshot;
    this.lastReadSnapshot = nextSnapshot;

    if (!prevSnapshot || !this.onReadStateChange) return;

    const clearedChatGuids: string[] = [];
    const newlyUnreadChatGuids: string[] = [];
    const changedSet = new Set<string>();

    const allUnreadKeys = new Set([
      ...Object.keys(prevSnapshot.unreadByChat),
      ...Object.keys(nextSnapshot.unreadByChat),
    ]);

    for (const guid of allUnreadKeys) {
      const prevCount = prevSnapshot.unreadByChat[guid] ?? 0;
      const nextCount = nextSnapshot.unreadByChat[guid] ?? 0;
      if (prevCount === nextCount) continue;

      if (prevCount > 0 && nextCount === 0) {
        clearedChatGuids.push(guid);
        changedSet.add(guid);
      } else if (nextCount > prevCount && !newIncomingChatGuids.has(guid)) {
        // Unread count increased without a new incoming message -> marked unread on iPhone/Mac
        newlyUnreadChatGuids.push(guid);
        changedSet.add(guid);
      } else if (!newIncomingChatGuids.has(guid)) {
        changedSet.add(guid);
      }
    }

    const receiptChatGuids: string[] = [];
    for (const [guid, nextReadMs] of Object.entries(nextSnapshot.outgoingReadByChat)) {
      const prevReadMs = prevSnapshot.outgoingReadByChat[guid] ?? 0;
      if (nextReadMs > prevReadMs) {
        receiptChatGuids.push(guid);
        changedSet.add(guid);
      }
    }

    if (changedSet.size > 0) {
      this.onReadStateChange({
        unreadByChat: nextSnapshot.unreadByChat,
        clearedChatGuids,
        newlyUnreadChatGuids,
        changedChatGuids: Array.from(changedSet),
        receiptChatGuids,
      });
    }
  }
}
