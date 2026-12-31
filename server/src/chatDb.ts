import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cleanMessageText, parseAttributedBody } from './attributedBody.js';
import { ContactResolver } from './contacts.js';
import type {
  AttachmentInfo,
  ChatSummary,
  MessageItem,
  MessageService,
  Participant,
  Reaction,
} from './types.js';

const APPLE_EPOCH_OFFSET_MS = 978307200000; // 2001-01-01T00:00:00Z

export function appleDateToUnixMs(raw: unknown): number {
  if (typeof raw === 'bigint') {
    if (raw <= 0n) return 0;
    // Modern macOS stores nanoseconds since 2001-01-01 (~8e17); legacy stored seconds (~8e8)
    if (raw > 5_000_000_000n) {
      return Number(raw / 1_000_000n) + APPLE_EPOCH_OFFSET_MS;
    }
    return Number(raw) * 1000 + APPLE_EPOCH_OFFSET_MS;
  }
  const num = Number(raw ?? 0);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num > 5_000_000_000) {
    return Math.floor(num / 1e6) + APPLE_EPOCH_OFFSET_MS;
  }
  return Math.floor(num * 1000) + APPLE_EPOCH_OFFSET_MS;
}

export function unixMsToAppleNanos(unixMs: number): bigint {
  const diffMs = Math.max(0, Math.floor(unixMs - APPLE_EPOCH_OFFSET_MS));
  return BigInt(diffMs) * 1_000_000n;
}

export function normalizeService(raw: unknown): MessageService {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'imessage' || value === 'imessagelite') return 'iMessage';
  if (value === 'rcs') return 'RCS';
  if (value === 'sms') return 'SMS';
  return 'Other';
}

export function stripAssociatedGuidPrefix(raw: string): string {
  return raw.replace(/^(p:\d+\/|bp:)/, '');
}

function mapReactionType(
  code: number,
  customEmoji?: string | null
): { kind: 'add' | 'remove'; type: Reaction['type']; emoji: string } | null {
  const isRemove = code >= 3000 && code <= 3006;
  const base = isRemove ? code - 1000 : code;
  switch (base) {
    case 2000:
      return { kind: isRemove ? 'remove' : 'add', type: 'love', emoji: '❤️' };
    case 2001:
      return { kind: isRemove ? 'remove' : 'add', type: 'like', emoji: '👍' };
    case 2002:
      return { kind: isRemove ? 'remove' : 'add', type: 'dislike', emoji: '👎' };
    case 2003:
      return { kind: isRemove ? 'remove' : 'add', type: 'laugh', emoji: '😂' };
    case 2004:
      return { kind: isRemove ? 'remove' : 'add', type: 'emphasize', emoji: '‼️' };
    case 2005:
      return { kind: isRemove ? 'remove' : 'add', type: 'question', emoji: '❓' };
    case 2006:
      return {
        kind: isRemove ? 'remove' : 'add',
        type: 'emoji',
        emoji: (customEmoji && customEmoji.trim()) || '✨',
      };
    default:
      return null;
  }
}

export function expandTilde(filePath: string): string {
  if (filePath.startsWith('~/')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

interface SchemaCapabilities {
  hasAttributedBody: boolean;
  hasAssociatedMessageEmoji: boolean;
  hasThreadOriginatorGuid: boolean;
  hasMessageIsSpam: boolean;
  hasChatIsFiltered: boolean;
  hasChatIsBlackholed: boolean;
  hasChatIsArchived: boolean;
  hasChatLastReadTimestamp: boolean;
}

export interface ReadStateSnapshot {
  unreadByChat: Record<string, number>;
  outgoingReadByChat: Record<string, number>;
}

export class ChatDatabase {
  private db: DatabaseSync | null = null;
  private openError: string | null = null;
  private schema: SchemaCapabilities = {
    hasAttributedBody: true,
    hasAssociatedMessageEmoji: false,
    hasThreadOriginatorGuid: false,
    hasMessageIsSpam: false,
    hasChatIsFiltered: false,
    hasChatIsBlackholed: false,
    hasChatIsArchived: false,
    hasChatLastReadTimestamp: false,
  };

  constructor(
    public readonly dbPath: string,
    private readonly contacts: ContactResolver
  ) {
    this.tryOpen();
  }

  public tryOpen(): boolean {
    this.close();
    if (!fs.existsSync(this.dbPath)) {
      this.openError = `Messages database not found at ${this.dbPath}`;
      return false;
    }

    try {
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
      try {
        this.db.exec('PRAGMA busy_timeout = 3000;');
      } catch {
        // Ignore if pragma not permitted on read-only connection
      }
      this.detectSchema();
      this.openError = null;
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.openError =
        msg.includes('authorization') ||
        msg.includes('unable to open') ||
        msg.includes('EPERM') ||
        msg.includes('EACCES')
          ? `Cannot read ${this.dbPath} (${msg}). Grant Full Disk Access to Terminal / Node in macOS System Settings -> Privacy & Security -> Full Disk Access.`
          : msg;
      this.db = null;
      return false;
    }
  }

  private prepare(sql: string) {
    const stmt = this.ensureDb().prepare(sql);
    stmt.setReadBigInts(true);
    return stmt;
  }

  private detectSchema(): void {
    if (!this.db) return;
    const msgCols = this.prepare('PRAGMA table_info(message)').all() as Array<{
      name: string;
    }>;
    const chatCols = this.prepare('PRAGMA table_info(chat)').all() as Array<{
      name: string;
    }>;
    const msgNames = new Set(msgCols.map((c) => c.name));
    const chatNames = new Set(chatCols.map((c) => c.name));
    this.schema = {
      hasAttributedBody: msgNames.has('attributedBody'),
      hasAssociatedMessageEmoji: msgNames.has('associated_message_emoji'),
      hasThreadOriginatorGuid: msgNames.has('thread_originator_guid'),
      hasMessageIsSpam: msgNames.has('is_spam'),
      hasChatIsFiltered: chatNames.has('is_filtered'),
      hasChatIsBlackholed: chatNames.has('is_blackholed'),
      hasChatIsArchived: chatNames.has('is_archived'),
      hasChatLastReadTimestamp: chatNames.has('last_read_message_timestamp'),
    };
  }

  private buildFilteredSqlExpr(chatAlias = 'c', msgAlias?: string): string {
    const checks: string[] = [];
    if (this.schema.hasChatIsFiltered) checks.push(`COALESCE(${chatAlias}.is_filtered, 0) != 0`);
    if (this.schema.hasChatIsBlackholed) checks.push(`COALESCE(${chatAlias}.is_blackholed, 0) != 0`);
    if (this.schema.hasChatIsArchived) checks.push(`COALESCE(${chatAlias}.is_archived, 0) != 0`);
    if (msgAlias && this.schema.hasMessageIsSpam) {
      checks.push(`COALESCE(${msgAlias}.is_spam, 0) != 0`);
    }
    return checks.length > 0 ? `(${checks.join(' OR ')})` : '0';
  }

  private buildUnreadMessagePredicate(chatAlias = 'c', msgAlias = 'm2'): string {
    const checks = [
      `${msgAlias}.is_from_me = 0`,
      `${msgAlias}.is_read = 0`,
      `COALESCE(${msgAlias}.associated_message_type, 0) = 0`,
      `COALESCE(${msgAlias}.item_type, 0) = 0`,
    ];
    if (this.schema.hasMessageIsSpam) {
      checks.push(`COALESCE(${msgAlias}.is_spam, 0) = 0`);
    }
    if (this.schema.hasChatLastReadTimestamp) {
      checks.push(
        `(COALESCE(${chatAlias}.last_read_message_timestamp, 0) = 0 OR ${msgAlias}.date > ${chatAlias}.last_read_message_timestamp)`
      );
    }
    return checks.join(' AND ');
  }

  public isReadable(): boolean {
    if (!this.db) return this.tryOpen();
    return true;
  }

  public getLastError(): string | null {
    return this.openError;
  }

  public close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors
      }
      this.db = null;
    }
  }

  private ensureDb(): DatabaseSync {
    if (!this.db && !this.tryOpen()) {
      throw new Error(this.openError ?? 'Messages database is not accessible');
    }
    return this.db!;
  }

  private extractText(row: Record<string, unknown>): string {
    const plain = cleanMessageText(typeof row.text === 'string' ? row.text : null);
    if (plain) return plain;
    if (this.schema.hasAttributedBody && row.attributedBody instanceof Uint8Array) {
      return parseAttributedBody(row.attributedBody);
    }
    return '';
  }

  public getMaxMessageRowId(): number {
    if (!this.isReadable()) return 0;
    const row = this.prepare('SELECT COALESCE(MAX(ROWID), 0) AS maxId FROM message').get() as {
      maxId: bigint | number;
    };
    return Number(row?.maxId ?? 0);
  }

  public getCounts(): { totalChats: number; totalMessages: number } {
    if (!this.isReadable()) return { totalChats: 0, totalMessages: 0 };
    const chats = this.prepare('SELECT COUNT(*) AS c FROM chat').get() as { c: bigint | number };
    const msgs = this.prepare('SELECT COUNT(*) AS c FROM message').get() as { c: bigint | number };
    return { totalChats: Number(chats?.c ?? 0), totalMessages: Number(msgs?.c ?? 0) };
  }

  private getParticipantsByChatIds(chatIds: number[]): Map<number, Participant[]> {
    const map = new Map<number, Participant[]>();
    if (chatIds.length === 0) return map;

    const placeholders = chatIds.map(() => '?').join(',');
    const rows = this.prepare(
        `SELECT chj.chat_id, h.id AS handle, h.service
         FROM chat_handle_join chj
         JOIN handle h ON h.ROWID = chj.handle_id
         WHERE chj.chat_id IN (${placeholders})`
      )
      .all(...chatIds) as Array<Record<string, unknown>>;

    for (const row of rows) {
      const chatId = Number(row.chat_id);
      const handle = String(row.handle ?? '');
      const list = map.get(chatId) ?? [];
      list.push({
        handle,
        displayName: this.contacts.resolve(handle),
        service: normalizeService(row.service),
      });
      map.set(chatId, list);
    }
    return map;
  }

  public listChats(
    limit = 60,
    offset = 0,
    filterService?: string,
    filterScope: 'inbox' | 'filtered' | 'all' = 'inbox'
  ): ChatSummary[] {
    const attrCol = this.schema.hasAttributedBody ? 'm.attributedBody,' : 'NULL AS attributedBody,';
    const filteredExpr = this.buildFilteredSqlExpr('c', 'm');
    const unreadPredicate = this.buildUnreadMessagePredicate('c', 'm2');

    const serviceClause =
      filterService && filterService !== 'all'
        ? 'AND LOWER(c.service_name) = LOWER(?)'
        : '';

    let scopeClause = '';
    if (filterScope === 'inbox') {
      scopeClause = `AND NOT (${filteredExpr})`;
    } else if (filterScope === 'filtered') {
      scopeClause = `AND (${filteredExpr})`;
    }

    const params: Array<string | number> = [];
    if (serviceClause) params.push(filterService!);
    params.push(limit, offset);

    const rows = this.prepare(
        `SELECT
           c.ROWID AS chat_row_id,
           c.guid AS chat_guid,
           c.chat_identifier,
           c.display_name,
           c.service_name,
           c.style,
           (${filteredExpr}) AS is_filtered_chat,
           EXISTS (
             SELECT 1
             FROM chat_message_join cmj3
             JOIN message m3 ON m3.ROWID = cmj3.message_id
             WHERE cmj3.chat_id = c.ROWID AND m3.is_from_me = 1
           ) AS has_replied,
           m.ROWID AS last_msg_row_id,
           m.text,
           ${attrCol}
           m.date AS last_msg_date,
           m.is_from_me AS last_msg_from_me,
           m.cache_has_attachments AS last_msg_has_attachment,
           (
             SELECT COUNT(*)
             FROM chat_message_join cmj2
             JOIN message m2 ON m2.ROWID = cmj2.message_id
             WHERE cmj2.chat_id = c.ROWID
               AND ${unreadPredicate}
           ) AS unread_count
         FROM chat c
         LEFT JOIN message m ON m.ROWID = (
           SELECT cmj.message_id
           FROM chat_message_join cmj
           JOIN message lm ON lm.ROWID = cmj.message_id
           WHERE cmj.chat_id = c.ROWID
             AND COALESCE(lm.associated_message_type, 0) = 0
             AND COALESCE(lm.item_type, 0) = 0
           ORDER BY lm.date DESC, lm.ROWID DESC
           LIMIT 1
         )
         WHERE m.ROWID IS NOT NULL
         ${scopeClause}
         ${serviceClause}
         ORDER BY m.date DESC, m.ROWID DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params) as Array<Record<string, unknown>>;

    const chatIds = rows.map((r) => Number(r.chat_row_id));
    const participantsMap = this.getParticipantsByChatIds(chatIds);

    return rows.map((row) => {
      const chatRowId = Number(row.chat_row_id);
      const chatIdentifier = String(row.chat_identifier ?? '');
      const rawDisplayName = typeof row.display_name === 'string' ? row.display_name.trim() : '';
      const participants = participantsMap.get(chatRowId) ?? [];
      const style = Number(row.style ?? 45);
      const isGroup = style === 43 || participants.length > 1;

      let displayName = rawDisplayName;
      if (!displayName) {
        if (isGroup && participants.length > 0) {
          displayName = participants.map((p) => p.displayName.split(' ')[0]).join(', ');
        } else if (participants.length === 1) {
          displayName = participants[0].displayName;
        } else {
          displayName = this.contacts.resolve(chatIdentifier);
        }
      }

      const lastText = this.extractText(row);
      const hasAttachment = Boolean(row.last_msg_has_attachment);
      const hasReplied = Boolean(row.has_replied);
      const isKnownContact =
        hasReplied ||
        participants.some((p) => this.contacts.has(p.handle)) ||
        this.contacts.has(chatIdentifier);

      return {
        rowId: chatRowId,
        guid: String(row.chat_guid ?? ''),
        chatIdentifier,
        displayName,
        service: normalizeService(row.service_name),
        isGroup,
        participants,
        lastMessageText: lastText || (hasAttachment ? 'Photo / Attachment' : ''),
        lastMessageDate: appleDateToUnixMs(row.last_msg_date),
        lastMessageFromMe: Boolean(row.last_msg_from_me),
        lastMessageHasAttachment: hasAttachment,
        unreadCount: Number(row.unread_count ?? 0),
        isFiltered: Boolean(row.is_filtered_chat),
        isKnownContact,
      };
    });
  }

  public getReadStateSnapshot(): ReadStateSnapshot {
    if (!this.isReadable()) {
      return { unreadByChat: {}, outgoingReadByChat: {} };
    }
    const filteredExpr = this.buildFilteredSqlExpr('c', 'm');
    const unreadPredicate = this.buildUnreadMessagePredicate('c', 'm');

    const unreadRows = this.prepare(
        `SELECT c.guid AS chat_guid, COUNT(*) AS unread_count
         FROM chat c
         JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
         JOIN message m ON m.ROWID = cmj.message_id
         WHERE NOT (${filteredExpr})
           AND ${unreadPredicate}
         GROUP BY c.ROWID`
      )
      .all() as Array<Record<string, unknown>>;

    const unreadByChat: Record<string, number> = {};
    for (const row of unreadRows) {
      const guid = String(row.chat_guid ?? '');
      const count = Number(row.unread_count ?? 0);
      if (guid && count > 0) {
        unreadByChat[guid] = count;
      }
    }

    const receiptRows = this.prepare(
        `SELECT c.guid AS chat_guid, MAX(recent.date_read) AS latest_read
         FROM (
           SELECT ROWID, date_read
           FROM message
           WHERE is_from_me = 1
             AND COALESCE(associated_message_type, 0) = 0
             AND COALESCE(item_type, 0) = 0
             AND date_read > 0
           ORDER BY ROWID DESC
           LIMIT 50
         ) recent
         JOIN chat_message_join cmj ON cmj.message_id = recent.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
         GROUP BY c.ROWID`
      )
      .all() as Array<Record<string, unknown>>;

    const outgoingReadByChat: Record<string, number> = {};
    for (const row of receiptRows) {
      const guid = String(row.chat_guid ?? '');
      const latestReadMs = appleDateToUnixMs(row.latest_read);
      if (guid && latestReadMs > 0) {
        outgoingReadByChat[guid] = latestReadMs;
      }
    }

    return { unreadByChat, outgoingReadByChat };
  }

  public getChatByGuid(chatGuid: string): ChatSummary | null {
    const filteredExpr = this.buildFilteredSqlExpr('c');
    const unreadPredicate = this.buildUnreadMessagePredicate('c', 'm2');
    const row = this.prepare(
        `SELECT c.ROWID AS chat_row_id, c.guid, c.chat_identifier, c.display_name, c.service_name, c.style,
                (${filteredExpr}) AS is_filtered_chat,
                (
                  SELECT lm.date
                  FROM chat_message_join cmj
                  JOIN message lm ON lm.ROWID = cmj.message_id
                  WHERE cmj.chat_id = c.ROWID
                    AND COALESCE(lm.associated_message_type, 0) = 0
                    AND COALESCE(lm.item_type, 0) = 0
                  ORDER BY lm.date DESC, lm.ROWID DESC
                  LIMIT 1
                ) AS last_msg_date,
                (
                  SELECT COUNT(*)
                  FROM chat_message_join cmj2
                  JOIN message m2 ON m2.ROWID = cmj2.message_id
                  WHERE cmj2.chat_id = c.ROWID
                    AND ${unreadPredicate}
                ) AS unread_count
         FROM chat c
         WHERE c.guid = ?
         LIMIT 1`
      )
      .get(chatGuid) as Record<string, unknown> | undefined;
    if (!row) return null;

    const chatRowId = Number(row.chat_row_id);
    const participants = this.getParticipantsByChatIds([chatRowId]).get(chatRowId) ?? [];
    const style = Number(row.style ?? 45);
    const isGroup = style === 43 || participants.length > 1;
    const rawDisplay = typeof row.display_name === 'string' ? row.display_name.trim() : '';
    const chatIdentifier = String(row.chat_identifier ?? '');

    const displayName =
      rawDisplay ||
      (isGroup && participants.length > 0
        ? participants.map((p) => p.displayName.split(' ')[0]).join(', ')
        : participants[0]?.displayName ?? this.contacts.resolve(chatIdentifier));

    const isKnownContact =
      participants.some((p) => this.contacts.has(p.handle)) ||
      this.contacts.has(chatIdentifier);

    return {
      rowId: chatRowId,
      guid: String(row.guid ?? ''),
      chatIdentifier,
      displayName,
      service: normalizeService(row.service_name),
      isGroup,
      participants,
      lastMessageText: '',
      lastMessageDate: appleDateToUnixMs(row.last_msg_date),
      lastMessageFromMe: false,
      lastMessageHasAttachment: false,
      unreadCount: Number(row.unread_count ?? 0),
      isFiltered: Boolean(row.is_filtered_chat),
      isKnownContact,
    };
  }

  public getMessages(
    chatGuid: string,
    limit = 60,
    beforeRowId?: number
  ): { chat: ChatSummary; messages: MessageItem[]; hasMore: boolean } | null {
    const chat = this.getChatByGuid(chatGuid);
    if (!chat) return null;

    const attrCol = this.schema.hasAttributedBody ? 'm.attributedBody,' : 'NULL AS attributedBody,';
    const emojiCol = this.schema.hasAssociatedMessageEmoji
      ? 'm.associated_message_emoji,'
      : 'NULL AS associated_message_emoji,';
    const threadCol = this.schema.hasThreadOriginatorGuid
      ? 'm.thread_originator_guid,'
      : 'NULL AS thread_originator_guid,';

    const beforeClause = beforeRowId ? 'AND m.ROWID < ?' : '';
    const params: Array<string | number> = [chat.rowId];
    if (beforeRowId) params.push(beforeRowId);
    params.push(limit + 1);

    // Fetch primary (non-tapback) messages newest-first, then reverse to chronological order
    const rawRows = this.prepare(
        `SELECT
           m.ROWID AS row_id,
           m.guid,
           m.text,
           ${attrCol}
           ${threadCol}
           m.is_from_me,
           m.service,
           m.date,
           m.date_delivered,
           m.date_read,
           m.is_delivered,
           m.is_read,
           m.is_sent,
           m.error,
           m.cache_has_attachments,
           h.id AS sender_handle
         FROM chat_message_join cmj
         JOIN message m ON m.ROWID = cmj.message_id
         LEFT JOIN handle h ON h.ROWID = m.handle_id
         WHERE cmj.chat_id = ?
           AND COALESCE(m.associated_message_type, 0) = 0
           AND COALESCE(m.item_type, 0) = 0
           ${beforeClause}
         ORDER BY m.date DESC, m.ROWID DESC
         LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;

    const hasMore = rawRows.length > limit;
    const pageRows = (hasMore ? rawRows.slice(0, limit) : rawRows).reverse();

    const messageRowIds = pageRows.map((r) => Number(r.row_id));
    const messageGuids = new Set(pageRows.map((r) => String(r.guid ?? '')));

    const attachmentsByMsgId = this.loadAttachmentsForMessages(messageRowIds);
    const reactionsByTargetGuid = this.loadReactionsForChat(
      chat.rowId,
      messageGuids,
      emojiCol
    );

    const messages: MessageItem[] = pageRows.map((row) => {
      const rowId = Number(row.row_id);
      const guid = String(row.guid ?? '');
      const isFromMe = Boolean(row.is_from_me);
      const senderHandle = isFromMe
        ? 'me'
        : String(row.sender_handle ?? chat.chatIdentifier ?? '');
      const senderName = isFromMe ? 'Me' : this.contacts.resolve(senderHandle);
      const deliveredMs = appleDateToUnixMs(row.date_delivered);
      const readMs = appleDateToUnixMs(row.date_read);

      return {
        rowId,
        guid,
        chatGuid: chat.guid,
        text: this.extractText(row),
        isFromMe,
        senderHandle,
        senderName,
        service: normalizeService(row.service || chat.service),
        date: appleDateToUnixMs(row.date),
        dateDelivered: deliveredMs > 0 ? deliveredMs : null,
        dateRead: readMs > 0 ? readMs : null,
        isDelivered: Boolean(row.is_delivered) || deliveredMs > 0,
        isRead: Boolean(row.is_read) || readMs > 0,
        isSent: Boolean(row.is_sent),
        errorCode: Number(row.error ?? 0),
        replyToGuid:
          typeof row.thread_originator_guid === 'string' && row.thread_originator_guid
            ? row.thread_originator_guid
            : null,
        attachments: attachmentsByMsgId.get(rowId) ?? [],
        reactions: reactionsByTargetGuid.get(guid) ?? [],
      };
    });

    return { chat, messages, hasMore };
  }

  private loadAttachmentsForMessages(messageRowIds: number[]): Map<number, AttachmentInfo[]> {
    const map = new Map<number, AttachmentInfo[]>();
    if (messageRowIds.length === 0) return map;

    const placeholders = messageRowIds.map(() => '?').join(',');
    const rows = this.prepare(
        `SELECT
           maj.message_id,
           a.guid,
           a.mime_type,
           a.transfer_name,
           a.filename,
           a.total_bytes
         FROM message_attachment_join maj
         JOIN attachment a ON a.ROWID = maj.attachment_id
         WHERE maj.message_id IN (${placeholders})`
      )
      .all(...messageRowIds) as Array<Record<string, unknown>>;

    for (const row of rows) {
      const msgId = Number(row.message_id);
      const guid = String(row.guid ?? '');
      const mimeType = String(row.mime_type ?? 'application/octet-stream');
      const transferName =
        String(row.transfer_name ?? '') ||
        path.basename(String(row.filename ?? 'attachment'));
      const lowerMime = mimeType.toLowerCase();
      const lowerName = transferName.toLowerCase();

      const isImage =
        lowerMime.startsWith('image/') ||
        /\.(jpg|jpeg|png|gif|webp|heic|heif)$/.test(lowerName);
      const isVideo =
        lowerMime.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/.test(lowerName);
      const isAudio =
        lowerMime.startsWith('audio/') || /\.(caf|m4a|mp3|ogg|wav)$/.test(lowerName);

      const list = map.get(msgId) ?? [];
      list.push({
        guid,
        mimeType,
        transferName,
        totalBytes: Number(row.total_bytes ?? 0),
        isImage,
        isVideo,
        isAudio,
        url: `/api/attachments/${encodeURIComponent(guid)}`,
      });
      map.set(msgId, list);
    }
    return map;
  }

  private loadReactionsForChat(
    chatRowId: number,
    targetGuids: Set<string>,
    emojiCol: string
  ): Map<string, Reaction[]> {
    const byTarget = new Map<string, Map<string, Reaction>>();
    if (targetGuids.size === 0) return new Map();

    const rows = this.prepare(
        `SELECT
           m.associated_message_guid,
           m.associated_message_type,
           ${emojiCol}
           m.is_from_me,
           m.date,
           h.id AS sender_handle
         FROM chat_message_join cmj
         JOIN message m ON m.ROWID = cmj.message_id
         LEFT JOIN handle h ON h.ROWID = m.handle_id
         WHERE cmj.chat_id = ?
           AND m.associated_message_type BETWEEN 2000 AND 3006
         ORDER BY m.date ASC, m.ROWID ASC`
      )
      .all(chatRowId) as Array<Record<string, unknown>>;

    for (const row of rows) {
      const rawTarget = String(row.associated_message_guid ?? '');
      if (!rawTarget) continue;
      const targetGuid = stripAssociatedGuidPrefix(rawTarget);
      if (!targetGuids.has(targetGuid)) continue;

      const parsed = mapReactionType(
        Number(row.associated_message_type ?? 0),
        typeof row.associated_message_emoji === 'string'
          ? row.associated_message_emoji
          : null
      );
      if (!parsed) continue;

      const isFromMe = Boolean(row.is_from_me);
      const senderHandle = isFromMe ? 'me' : String(row.sender_handle ?? 'unknown');
      const senderName = isFromMe ? 'Me' : this.contacts.resolve(senderHandle);

      let senderReactions = byTarget.get(targetGuid);
      if (!senderReactions) {
        senderReactions = new Map<string, Reaction>();
        byTarget.set(targetGuid, senderReactions);
      }

      if (parsed.kind === 'remove') {
        senderReactions.delete(senderHandle);
      } else {
        senderReactions.set(senderHandle, {
          type: parsed.type,
          emoji: parsed.emoji,
          senderHandle,
          senderName,
          isFromMe,
          date: appleDateToUnixMs(row.date),
        });
      }
    }

    const result = new Map<string, Reaction[]>();
    for (const [guid, map] of byTarget.entries()) {
      const list = Array.from(map.values());
      if (list.length > 0) result.set(guid, list);
    }
    return result;
  }

  public getAttachmentFile(
    attachmentGuid: string
  ): { filePath: string; mimeType: string; transferName: string } | null {
    const row = this.prepare(
        `SELECT filename, mime_type, transfer_name
         FROM attachment
         WHERE guid = ?
         LIMIT 1`
      )
      .get(attachmentGuid) as Record<string, unknown> | undefined;

    if (!row || typeof row.filename !== 'string' || !row.filename) return null;
    const resolved = path.resolve(expandTilde(row.filename));
    if (!fs.existsSync(resolved)) return null;

    return {
      filePath: resolved,
      mimeType: String(row.mime_type ?? 'application/octet-stream'),
      transferName: String(row.transfer_name ?? '') || path.basename(resolved),
    };
  }

  public getNewMessagesSince(lastRowId: number): {
    maxRowId: number;
    messages: MessageItem[];
    affectedChatGuids: string[];
  } {
    if (!this.isReadable()) {
      return { maxRowId: lastRowId, messages: [], affectedChatGuids: [] };
    }
    const attrCol = this.schema.hasAttributedBody ? 'm.attributedBody,' : 'NULL AS attributedBody,';
    const threadCol = this.schema.hasThreadOriginatorGuid
      ? 'm.thread_originator_guid,'
      : 'NULL AS thread_originator_guid,';
    const filteredExpr = this.buildFilteredSqlExpr('c', 'm');

    const rows = this.prepare(
        `SELECT
           m.ROWID AS row_id,
           m.guid,
           m.text,
           ${attrCol}
           ${threadCol}
           m.is_from_me,
           m.service,
           m.date,
           m.date_delivered,
           m.date_read,
           m.is_delivered,
           m.is_read,
           m.is_sent,
           m.error,
           COALESCE(m.associated_message_type, 0) AS associated_message_type,
           COALESCE(m.item_type, 0) AS item_type,
           (${filteredExpr}) AS is_filtered_row,
           c.guid AS chat_guid,
           c.chat_identifier,
           h.id AS sender_handle
         FROM message m
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
         LEFT JOIN handle h ON h.ROWID = m.handle_id
         WHERE m.ROWID > ?
         ORDER BY m.ROWID ASC
         LIMIT 100`
      )
      .all(lastRowId) as Array<Record<string, unknown>>;

    if (rows.length === 0) {
      return { maxRowId: lastRowId, messages: [], affectedChatGuids: [] };
    }

    let maxRowId = lastRowId;
    const affectedChats = new Set<string>();
    const primaryRows: Array<Record<string, unknown>> = [];

    for (const row of rows) {
      const rowId = Number(row.row_id);
      if (rowId > maxRowId) maxRowId = rowId;
      if (Boolean(row.is_filtered_row)) continue;
      affectedChats.add(String(row.chat_guid ?? ''));
      if (Number(row.associated_message_type) === 0 && Number(row.item_type) === 0) {
        primaryRows.push(row);
      }
    }

    const attachmentsByMsgId = this.loadAttachmentsForMessages(
      primaryRows.map((r) => Number(r.row_id))
    );

    const messages: MessageItem[] = primaryRows.map((row) => {
      const rowId = Number(row.row_id);
      const isFromMe = Boolean(row.is_from_me);
      const senderHandle = isFromMe
        ? 'me'
        : String(row.sender_handle ?? row.chat_identifier ?? '');
      const senderName = isFromMe ? 'Me' : this.contacts.resolve(senderHandle);
      const deliveredMs = appleDateToUnixMs(row.date_delivered);
      const readMs = appleDateToUnixMs(row.date_read);

      return {
        rowId,
        guid: String(row.guid ?? ''),
        chatGuid: String(row.chat_guid ?? ''),
        text: this.extractText(row),
        isFromMe,
        senderHandle,
        senderName,
        service: normalizeService(row.service),
        date: appleDateToUnixMs(row.date),
        dateDelivered: deliveredMs > 0 ? deliveredMs : null,
        dateRead: readMs > 0 ? readMs : null,
        isDelivered: Boolean(row.is_delivered) || deliveredMs > 0,
        isRead: Boolean(row.is_read) || readMs > 0,
        isSent: Boolean(row.is_sent),
        errorCode: Number(row.error ?? 0),
        replyToGuid:
          typeof row.thread_originator_guid === 'string' && row.thread_originator_guid
            ? row.thread_originator_guid
            : null,
        attachments: attachmentsByMsgId.get(rowId) ?? [],
        reactions: [],
      };
    });

    return {
      maxRowId,
      messages,
      affectedChatGuids: Array.from(affectedChats),
    };
  }

  public searchMessages(
    query: string,
    limit = 30
  ): Array<{
    chatGuid: string;
    chatDisplayName: string;
    messageRowId: number;
    text: string;
    senderName: string;
    isFromMe: boolean;
    date: number;
    service: MessageService;
  }> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const attrCol = this.schema.hasAttributedBody ? 'm.attributedBody,' : 'NULL AS attributedBody,';
    const filteredExpr = this.buildFilteredSqlExpr('c', 'm');

    // Scan recent 2000 messages so attributedBody-only messages are searchable too
    const rows = this.prepare(
        `SELECT
           m.ROWID AS row_id,
           m.text,
           ${attrCol}
           m.is_from_me,
           m.service,
           m.date,
           c.guid AS chat_guid,
           c.display_name,
           c.chat_identifier,
           h.id AS sender_handle
         FROM message m
         JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
         JOIN chat c ON c.ROWID = cmj.chat_id
         LEFT JOIN handle h ON h.ROWID = m.handle_id
         WHERE COALESCE(m.associated_message_type, 0) = 0
           AND COALESCE(m.item_type, 0) = 0
           AND NOT (${filteredExpr})
         ORDER BY m.date DESC, m.ROWID DESC
         LIMIT 2000`
      )
      .all() as Array<Record<string, unknown>>;

    const hits: Array<{
      chatGuid: string;
      chatDisplayName: string;
      messageRowId: number;
      text: string;
      senderName: string;
      isFromMe: boolean;
      date: number;
      service: MessageService;
    }> = [];

    for (const row of rows) {
      const text = this.extractText(row);
      const isFromMe = Boolean(row.is_from_me);
      const senderHandle = isFromMe
        ? 'me'
        : String(row.sender_handle ?? row.chat_identifier ?? '');
      const senderName = isFromMe ? 'Me' : this.contacts.resolve(senderHandle);
      const rawChatName = typeof row.display_name === 'string' ? row.display_name.trim() : '';
      const chatDisplayName =
        rawChatName || this.contacts.resolve(String(row.chat_identifier ?? ''));

      if (
        text.toLowerCase().includes(q) ||
        chatDisplayName.toLowerCase().includes(q) ||
        senderName.toLowerCase().includes(q)
      ) {
        hits.push({
          chatGuid: String(row.chat_guid ?? ''),
          chatDisplayName,
          messageRowId: Number(row.row_id),
          text,
          senderName,
          isFromMe,
          date: appleDateToUnixMs(row.date),
          service: normalizeService(row.service),
        });
        if (hits.length >= limit) break;
      }
    }

    return hits;
  }
}
