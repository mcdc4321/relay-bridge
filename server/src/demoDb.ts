import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { encodeAttributedBodyForTest } from './attributedBody.js';
import { unixMsToAppleNanos } from './chatDb.js';
import type {
  MessageSender,
  SendAttachmentRequest,
  SendReactionRequest,
  SendResult,
  SendTextRequest,
  SetChatReadStateRequest,
  SetChatReadStateResult,
} from './sender.js';
import { sanitizeUploadFilename } from './sender.js';

export const DEMO_CONTACTS: Record<string, string> = {
  '+14155550192': 'Sarah Chen',
  '+14155550144': 'Marcus Vance',
  '+14155550178': 'Priya Nair',
  '+14155550131': 'Alex Rivera',
  '+14155550110': 'Mom',
  '+14155550188': "Dr. Patel's Office",
  '89203': 'Chase Alerts',
};

const DEMO_AUTO_REPLIES: Record<string, string[]> = {
  'iMessage;-;+14155550192': [
    'Got it! Sending that from your Pixel works ridiculously fast 🙌',
    'Perfect — see you at 5:30! Grabbing a table near the patio.',
    'Wait does the blue bubble show up on my end too? Yep, totally normal iMessage!',
  ],
  'iMessage;+;chat849201948271': [
    'Awesome, adding that to the packing list 🏔️',
    'Sounds good! I will bring the camp stove and extra coffee.',
  ],
  'iMessage;-;+14155550110': [
    'Okay honey, drive safe! Love you ❤️',
    'Just took the lasagna out of the oven!',
  ],
  'SMS;-;+14155550188': [
    'Thank you! Your confirmation has been received by Dr. Patel’s office.',
  ],
};

export interface DemoEnvironment {
  dbPath: string;
  attachmentsDir: string;
  sender: DemoMessageSender;
  triggerIncomingDemoMessage(chatGuid?: string, text?: string): void;
  close(): void;
}

export class DemoMessageSender implements MessageSender {
  private replyCounter = 0;

  constructor(
    private readonly dbPath: string,
    private readonly attachmentsDir: string,
    private readonly onDbMutated?: () => void
  ) {}

  public async sendText(req: SendTextRequest): Promise<SendResult> {
    const body = req.text.trim();
    if (!body) throw new Error('Message text cannot be empty');

    const db = new DatabaseSync(this.dbPath);
    let chatGuid = req.chatGuid ?? '';
    try {
      let chatRow: { ROWID: number; guid: string; service_name: string } | undefined;

      if (chatGuid) {
        chatRow = db
          .prepare('SELECT ROWID, guid, service_name FROM chat WHERE guid = ?')
          .get(chatGuid) as { ROWID: number; guid: string; service_name: string } | undefined;
      }

      if (!chatRow && req.recipient) {
        const recipient = req.recipient.trim();
        const service = req.service === 'SMS' ? 'SMS' : 'iMessage';
        chatGuid = `${service};-;${recipient}`;
        chatRow = db
          .prepare('SELECT ROWID, guid, service_name FROM chat WHERE guid = ?')
          .get(chatGuid) as { ROWID: number; guid: string; service_name: string } | undefined;

        if (!chatRow) {
          let handleRow = db
            .prepare('SELECT ROWID FROM handle WHERE id = ? AND service = ?')
            .get(recipient, service) as { ROWID: number } | undefined;
          if (!handleRow) {
            const res = db
              .prepare('INSERT INTO handle (id, service) VALUES (?, ?)')
              .run(recipient, service);
            handleRow = { ROWID: Number(res.lastInsertRowid) };
          }
          const chatRes = db
            .prepare(
              'INSERT INTO chat (guid, chat_identifier, display_name, service_name, style) VALUES (?, ?, ?, ?, 45)'
            )
            .run(chatGuid, recipient, '', service);
          const newChatId = Number(chatRes.lastInsertRowid);
          db.prepare('INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)').run(
            newChatId,
            handleRow.ROWID
          );
          chatRow = { ROWID: newChatId, guid: chatGuid, service_name: service };
        }
      }

      if (!chatRow) {
        throw new Error(`Chat not found: ${chatGuid}`);
      }

      const now = unixMsToAppleNanos(Date.now());
      const guid = `demo-msg-${crypto.randomUUID()}`;
      const attrBlob = encodeAttributedBodyForTest(body);

      const res = db
        .prepare(
          `INSERT INTO message
           (guid, text, attributedBody, handle_id, service, date, date_read, date_delivered,
            is_from_me, is_delivered, is_read, is_sent, error, cache_has_attachments,
            associated_message_type, item_type)
           VALUES (?, ?, ?, 0, ?, ?, 0, ?, 1, 1, 0, 1, 0, 0, 0, 0)`
        )
        .run(guid, body, attrBlob, chatRow.service_name, now, now);

      const msgRowId = Number(res.lastInsertRowid);
      db.prepare(
        'INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)'
      ).run(chatRow.ROWID, msgRowId, now);
      this.markChatReadInDb(db, chatRow.ROWID, now);

      chatGuid = chatRow.guid;
    } finally {
      db.close();
    }

    this.onDbMutated?.();

    // Schedule a realistic incoming reply in demo mode so live two-way sync is immediately visible
    const replies = DEMO_AUTO_REPLIES[chatGuid];
    if (replies && replies.length > 0) {
      const replyText = replies[this.replyCounter % replies.length];
      this.replyCounter++;
      setTimeout(() => {
        try {
          this.insertIncomingMessage(chatGuid, replyText);
        } catch {
          // Ignore if demo closed
        }
      }, 1600);
    }

    return {
      ok: true,
      chatGuid,
      queuedAt: Date.now(),
      mode: 'demo',
    };
  }

  public async sendAttachment(req: SendAttachmentRequest): Promise<SendResult> {
    if (!req.chatGuid) throw new Error('chatGuid is required');
    if (!req.data || req.data.length === 0) throw new Error('Empty attachment');

    fs.mkdirSync(this.attachmentsDir, { recursive: true });
    const safeName = sanitizeUploadFilename(req.filename);
    const savedPath = path.join(this.attachmentsDir, safeName);
    fs.writeFileSync(savedPath, req.data);

    const db = new DatabaseSync(this.dbPath);
    try {
      const chatRow = db
        .prepare('SELECT ROWID, guid, service_name FROM chat WHERE guid = ?')
        .get(req.chatGuid) as { ROWID: number; guid: string; service_name: string } | undefined;
      if (!chatRow) throw new Error(`Chat not found: ${req.chatGuid}`);

      const now = unixMsToAppleNanos(Date.now());
      const msgGuid = `demo-msg-${crypto.randomUUID()}`;
      const caption = (req.caption ?? '').trim();

      const msgRes = db
        .prepare(
          `INSERT INTO message
           (guid, text, attributedBody, handle_id, service, date, date_read, date_delivered,
            is_from_me, is_delivered, is_read, is_sent, error, cache_has_attachments,
            associated_message_type, item_type)
           VALUES (?, ?, NULL, 0, ?, ?, 0, ?, 1, 1, 0, 1, 0, 1, 0, 0)`
        )
        .run(msgGuid, caption || null, chatRow.service_name, now, now);

      const msgRowId = Number(msgRes.lastInsertRowid);
      db.prepare(
        'INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)'
      ).run(chatRow.ROWID, msgRowId, now);

      const attGuid = `demo-att-${crypto.randomUUID()}`;
      const attRes = db
        .prepare(
          'INSERT INTO attachment (guid, filename, mime_type, transfer_name, total_bytes) VALUES (?, ?, ?, ?, ?)'
        )
        .run(attGuid, savedPath, req.mimeType, req.filename, req.data.length);

      db.prepare(
        'INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)'
      ).run(msgRowId, Number(attRes.lastInsertRowid));
      this.markChatReadInDb(db, chatRow.ROWID, now);
    } finally {
      db.close();
    }

    this.onDbMutated?.();
    return {
      ok: true,
      chatGuid: req.chatGuid,
      queuedAt: Date.now(),
      mode: 'demo',
    };
  }

  public async sendReaction(req: SendReactionRequest): Promise<SendResult> {
    if (!req.chatGuid) throw new Error('chatGuid is required');
    const codeMap: Record<SendReactionRequest['reactionType'], number> = {
      love: 2000,
      like: 2001,
      dislike: 2002,
      laugh: 2003,
      emphasize: 2004,
      question: 2005,
      emoji: 2006,
    };
    const associatedType = codeMap[req.reactionType] ?? 2006;

    const db = new DatabaseSync(this.dbPath);
    try {
      const chatRow = db
        .prepare('SELECT ROWID, service_name FROM chat WHERE guid = ?')
        .get(req.chatGuid) as { ROWID: number; service_name: string } | undefined;
      if (!chatRow) throw new Error(`Chat not found: ${req.chatGuid}`);

      const now = unixMsToAppleNanos(Date.now());
      const guid = `demo-react-${crypto.randomUUID()}`;
      const assocGuid = req.targetGuid ? `p:0/${req.targetGuid}` : null;

      const res = db
        .prepare(
          `INSERT INTO message
           (guid, text, attributedBody, handle_id, service, date, date_read, date_delivered,
            is_from_me, is_delivered, is_read, is_sent, error, cache_has_attachments,
            associated_message_guid, associated_message_type, associated_message_emoji, item_type)
           VALUES (?, '', NULL, 0, ?, ?, ?, ?, 1, 1, 1, 1, 0, 0, ?, ?, ?, 0)`
        )
        .run(
          guid,
          chatRow.service_name,
          now,
          now,
          now,
          assocGuid,
          associatedType,
          req.emoji ?? null
        );

      db.prepare(
        'INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)'
      ).run(chatRow.ROWID, Number(res.lastInsertRowid), now);
      this.markChatReadInDb(db, chatRow.ROWID, now);
    } finally {
      db.close();
    }

    this.onDbMutated?.();
    return {
      ok: true,
      chatGuid: req.chatGuid,
      queuedAt: Date.now(),
      mode: 'demo',
    };
  }

  private markChatReadInDb(db: DatabaseSync, chatId: number, readNanos: bigint): void {
    db.prepare(
      `UPDATE message
       SET is_read = 1,
           date_read = CASE WHEN COALESCE(date_read, 0) = 0 THEN ? ELSE date_read END
       WHERE is_from_me = 0
         AND ROWID IN (SELECT message_id FROM chat_message_join WHERE chat_id = ?)`
    ).run(readNanos, chatId);

    const maxStmt = db.prepare(
      `SELECT COALESCE(MAX(m.date), 0) AS max_date
       FROM chat_message_join cmj
       JOIN message m ON m.ROWID = cmj.message_id
       WHERE cmj.chat_id = ?
         AND COALESCE(m.associated_message_type, 0) = 0
         AND COALESCE(m.item_type, 0) = 0`
    );
    maxStmt.setReadBigInts(true);
    const maxRow = maxStmt.get(chatId) as { max_date: bigint | number } | undefined;

    const lastReadTs =
      maxRow && BigInt(maxRow.max_date ?? 0) > readNanos
        ? BigInt(maxRow.max_date)
        : readNanos;
    db.prepare('UPDATE chat SET last_read_message_timestamp = ? WHERE ROWID = ?').run(
      lastReadTs,
      chatId
    );
  }

  public async setChatReadState(req: SetChatReadStateRequest): Promise<SetChatReadStateResult> {
    const db = new DatabaseSync(this.dbPath);
    try {
      const chatRow = db
        .prepare('SELECT ROWID FROM chat WHERE guid = ?')
        .get(req.chatGuid) as { ROWID: number } | undefined;
      if (!chatRow) {
        return { ok: true, macSynced: false, note: 'Chat not found in demo DB' };
      }

      const now = unixMsToAppleNanos(Date.now());
      if (req.read) {
        this.markChatReadInDb(db, chatRow.ROWID, now);
      } else {
        const latestIncoming = db
          .prepare(
            `SELECT m.ROWID AS row_id
             FROM chat_message_join cmj
             JOIN message m ON m.ROWID = cmj.message_id
             WHERE cmj.chat_id = ?
               AND m.is_from_me = 0
               AND COALESCE(m.associated_message_type, 0) = 0
               AND COALESCE(m.item_type, 0) = 0
             ORDER BY m.date DESC, m.ROWID DESC
             LIMIT 1`
          )
          .get(chatRow.ROWID) as { row_id: number } | undefined;

        if (latestIncoming) {
          db.prepare('UPDATE message SET is_read = 0, date_read = 0 WHERE ROWID = ?').run(
            latestIncoming.row_id
          );
          db.prepare('UPDATE chat SET last_read_message_timestamp = 0 WHERE ROWID = ?').run(
            chatRow.ROWID
          );
        }
      }
    } finally {
      db.close();
    }

    return { ok: true, macSynced: true };
  }

  public insertIncomingMessage(chatGuid: string, text: string): void {
    const db = new DatabaseSync(this.dbPath);
    try {
      const chatRow = db
        .prepare('SELECT ROWID, service_name FROM chat WHERE guid = ?')
        .get(chatGuid) as { ROWID: number; service_name: string } | undefined;
      if (!chatRow) return;

      const handleRow = db
        .prepare(
          'SELECT handle_id FROM chat_handle_join WHERE chat_id = ? LIMIT 1'
        )
        .get(chatRow.ROWID) as { handle_id: number } | undefined;

      const now = unixMsToAppleNanos(Date.now());
      const guid = `demo-in-${crypto.randomUUID()}`;
      const attrBlob = encodeAttributedBodyForTest(text);

      const res = db
        .prepare(
          `INSERT INTO message
           (guid, text, attributedBody, handle_id, service, date, date_read, date_delivered,
            is_from_me, is_delivered, is_read, is_sent, error, cache_has_attachments,
            associated_message_type, item_type)
           VALUES (?, NULL, ?, ?, ?, ?, 0, ?, 0, 1, 0, 1, 0, 0, 0, 0)`
        )
        .run(guid, attrBlob, handleRow?.handle_id ?? 0, chatRow.service_name, now, now);

      db.prepare(
        'INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)'
      ).run(chatRow.ROWID, Number(res.lastInsertRowid), now);
    } finally {
      db.close();
    }
    this.onDbMutated?.();
  }
}

export function createDemoEnvironment(
  baseDir: string,
  demoPhotoAssetPath: string,
  onDbMutated?: () => void
): DemoEnvironment {
  fs.mkdirSync(baseDir, { recursive: true });
  const attachmentsDir = path.join(baseDir, 'attachments');
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const dbPath = path.join(baseDir, 'demo-chat.db');
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(`${dbPath}${suffix}`);
    } catch {
      // ignore
    }
  }

  let coffeeAttachmentPath = '';
  if (fs.existsSync(demoPhotoAssetPath)) {
    coffeeAttachmentPath = path.join(attachmentsDir, 'morning-coffee.jpg');
    fs.copyFileSync(demoPhotoAssetPath, coffeeAttachmentPath);
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE handle (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      service TEXT NOT NULL
    );

    CREATE TABLE chat (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT NOT NULL UNIQUE,
      chat_identifier TEXT NOT NULL,
      display_name TEXT DEFAULT '',
      service_name TEXT NOT NULL,
      style INTEGER NOT NULL DEFAULT 45,
      is_filtered INTEGER DEFAULT 0,
      is_blackholed INTEGER DEFAULT 0,
      is_archived INTEGER DEFAULT 0,
      last_read_message_timestamp INTEGER DEFAULT 0
    );

    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT NOT NULL UNIQUE,
      text TEXT,
      attributedBody BLOB,
      handle_id INTEGER DEFAULT 0,
      service TEXT NOT NULL,
      date INTEGER NOT NULL,
      date_read INTEGER DEFAULT 0,
      date_delivered INTEGER DEFAULT 0,
      is_from_me INTEGER DEFAULT 0,
      is_delivered INTEGER DEFAULT 1,
      is_read INTEGER DEFAULT 1,
      is_sent INTEGER DEFAULT 1,
      is_spam INTEGER DEFAULT 0,
      error INTEGER DEFAULT 0,
      cache_has_attachments INTEGER DEFAULT 0,
      associated_message_guid TEXT,
      associated_message_type INTEGER DEFAULT 0,
      associated_message_emoji TEXT,
      thread_originator_guid TEXT,
      item_type INTEGER DEFAULT 0
    );

    CREATE TABLE chat_handle_join (
      chat_id INTEGER NOT NULL,
      handle_id INTEGER NOT NULL
    );

    CREATE TABLE chat_message_join (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      message_date INTEGER NOT NULL
    );

    CREATE TABLE attachment (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT NOT NULL UNIQUE,
      filename TEXT NOT NULL,
      mime_type TEXT,
      transfer_name TEXT,
      total_bytes INTEGER DEFAULT 0
    );

    CREATE TABLE message_attachment_join (
      message_id INTEGER NOT NULL,
      attachment_id INTEGER NOT NULL
    );
  `);

  const insertHandle = db.prepare('INSERT INTO handle (id, service) VALUES (?, ?)');
  const hSarah = Number(insertHandle.run('+14155550192', 'iMessage').lastInsertRowid);
  const hMarcus = Number(insertHandle.run('+14155550144', 'iMessage').lastInsertRowid);
  const hPriya = Number(insertHandle.run('+14155550178', 'iMessage').lastInsertRowid);
  const hAlex = Number(insertHandle.run('+14155550131', 'iMessage').lastInsertRowid);
  const hMom = Number(insertHandle.run('+14155550110', 'iMessage').lastInsertRowid);
  const hClinic = Number(insertHandle.run('+14155550188', 'SMS').lastInsertRowid);
  const hBank = Number(insertHandle.run('89203', 'SMS').lastInsertRowid);

  const insertChat = db.prepare(
    'INSERT INTO chat (guid, chat_identifier, display_name, service_name, style) VALUES (?, ?, ?, ?, ?)'
  );
  const cSarah = Number(
    insertChat.run('iMessage;-;+14155550192', '+14155550192', '', 'iMessage', 45).lastInsertRowid
  );
  const cGroup = Number(
    insertChat.run(
      'iMessage;+;chat849201948271',
      'chat849201948271',
      'Weekend Trip 🏔️',
      'iMessage',
      43
    ).lastInsertRowid
  );
  const cMom = Number(
    insertChat.run('iMessage;-;+14155550110', '+14155550110', '', 'iMessage', 45).lastInsertRowid
  );
  const cClinic = Number(
    insertChat.run('SMS;-;+14155550188', '+14155550188', '', 'SMS', 45).lastInsertRowid
  );
  const cBank = Number(
    insertChat.run('SMS;-;89203', '89203', '', 'SMS', 45).lastInsertRowid
  );

  const linkHandle = db.prepare('INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)');
  linkHandle.run(cSarah, hSarah);
  linkHandle.run(cGroup, hMarcus);
  linkHandle.run(cGroup, hPriya);
  linkHandle.run(cGroup, hAlex);
  linkHandle.run(cMom, hMom);
  linkHandle.run(cClinic, hClinic);
  linkHandle.run(cBank, hBank);

  const now = Date.now();
  const min = 60_000;

  const addMessage = (opts: {
    chatId: number;
    guid: string;
    text?: string | null;
    attributedOnly?: string;
    handleId?: number;
    service: string;
    offsetMs: number;
    isFromMe?: boolean;
    isRead?: boolean;
    associatedGuid?: string | null;
    associatedType?: number;
    associatedEmoji?: string | null;
    replyToGuid?: string | null;
    attachmentPath?: string;
    attachmentMime?: string;
    attachmentName?: string;
  }) => {
    const ts = unixMsToAppleNanos(now + opts.offsetMs);
    const attrBlob =
      opts.attributedOnly !== undefined
        ? encodeAttributedBodyForTest(opts.attributedOnly)
        : opts.text
          ? encodeAttributedBodyForTest(opts.text)
          : null;
    const plainText = opts.attributedOnly !== undefined ? null : (opts.text ?? null);
    const hasAtt = opts.attachmentPath ? 1 : 0;

    const res = db
      .prepare(
        `INSERT INTO message
         (guid, text, attributedBody, handle_id, service, date, date_read, date_delivered,
          is_from_me, is_delivered, is_read, is_sent, error, cache_has_attachments,
          associated_message_guid, associated_message_type, associated_message_emoji,
          thread_originator_guid, item_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, 0, ?, ?, ?, ?, ?, 0)`
      )
      .run(
        opts.guid,
        plainText,
        attrBlob,
        opts.isFromMe ? 0 : (opts.handleId ?? 0),
        opts.service,
        ts,
        opts.isRead === false ? 0 : ts,
        ts,
        opts.isFromMe ? 1 : 0,
        opts.isRead === false ? 0 : 1,
        hasAtt,
        opts.associatedGuid ?? null,
        opts.associatedType ?? 0,
        opts.associatedEmoji ?? null,
        opts.replyToGuid ?? null
      );

    const msgId = Number(res.lastInsertRowid);
    db.prepare(
      'INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)'
    ).run(opts.chatId, msgId, ts);

    if (opts.attachmentPath && fs.existsSync(opts.attachmentPath)) {
      const size = fs.statSync(opts.attachmentPath).size;
      const attRes = db
        .prepare(
          'INSERT INTO attachment (guid, filename, mime_type, transfer_name, total_bytes) VALUES (?, ?, ?, ?, ?)'
        )
        .run(
          `att-${opts.guid}`,
          opts.attachmentPath,
          opts.attachmentMime ?? 'image/jpeg',
          opts.attachmentName ?? path.basename(opts.attachmentPath),
          size
        );
      db.prepare(
        'INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)'
      ).run(msgId, Number(attRes.lastInsertRowid));
    }
  };

  // --- Conversation 1: Sarah Chen (iMessage + photo + >128B attributedBody + tapback) ---
  addMessage({
    chatId: cSarah,
    guid: 'msg-sarah-1',
    text: 'Wait did you end up getting the new Pixel?!',
    handleId: hSarah,
    service: 'iMessage',
    offsetMs: -42 * min,
  });
  addMessage({
    chatId: cSarah,
    guid: 'msg-sarah-2',
    // Deliberately stored ONLY in attributedBody and >150 bytes to exercise the 0x81 signed int16 length path!
    attributedOnly:
      'Yes!! Keeping my iPhone as my primary line, and I set up Relay on my Mac so all my iMessages and texts sync right over to the Pixel in real time — including photos and replies.',
    service: 'iMessage',
    offsetMs: -39 * min,
    isFromMe: true,
  });
  addMessage({
    chatId: cSarah,
    guid: 'msg-sarah-2-tapback',
    text: 'Loved your message',
    handleId: hSarah,
    service: 'iMessage',
    offsetMs: -38 * min,
    associatedGuid: 'p:0/msg-sarah-2',
    associatedType: 2000,
  });
  addMessage({
    chatId: cSarah,
    guid: 'msg-sarah-3',
    text: 'Already grabbed us iced lattes and a croissant at Tartine ☕🥐',
    handleId: hSarah,
    service: 'iMessage',
    offsetMs: -14 * min,
    attachmentPath: coffeeAttachmentPath || undefined,
    attachmentMime: 'image/jpeg',
    attachmentName: 'morning-coffee.jpg',
  });
  addMessage({
    chatId: cSarah,
    guid: 'msg-sarah-4',
    attributedOnly: 'Still on for 5:30 tonight? Let me know if you want me to save a spot on the patio!',
    handleId: hSarah,
    service: 'iMessage',
    offsetMs: -3 * min,
    isRead: false,
  });

  // --- Conversation 2: Weekend Trip Group Chat ---
  addMessage({
    chatId: cGroup,
    guid: 'msg-grp-1',
    text: 'Booked the cabin in Tahoe for Friday–Sunday! Check-in is at 4pm.',
    handleId: hMarcus,
    service: 'iMessage',
    offsetMs: -180 * min,
  });
  addMessage({
    chatId: cGroup,
    guid: 'msg-grp-2',
    text: 'Legend 🙌 I can drive up from SF around 1pm if anyone wants to carpool.',
    handleId: hPriya,
    service: 'iMessage',
    offsetMs: -165 * min,
  });
  addMessage({
    chatId: cGroup,
    guid: 'msg-grp-3',
    text: 'Count me in! I will bring snacks and the Bluetooth speaker.',
    service: 'iMessage',
    offsetMs: -152 * min,
    isFromMe: true,
  });
  addMessage({
    chatId: cGroup,
    guid: 'msg-grp-4',
    text: 'Should we stop for groceries in Truckee or pack everything beforehand?',
    handleId: hAlex,
    service: 'iMessage',
    offsetMs: -24 * min,
    isRead: false,
  });
  addMessage({
    chatId: cGroup,
    guid: 'msg-grp-4-react',
    text: 'Liked',
    handleId: hPriya,
    service: 'iMessage',
    offsetMs: -23 * min,
    associatedGuid: 'p:0/msg-grp-3',
    associatedType: 2001,
  });

  // --- Conversation 3: Mom (iMessage, unread) ---
  addMessage({
    chatId: cMom,
    guid: 'msg-mom-1',
    text: 'Are you coming over for dinner on Sunday? Dad is making garlic bread.',
    handleId: hMom,
    service: 'iMessage',
    offsetMs: -55 * min,
    isRead: false,
  });

  // --- Conversation 4: Dr. Patel's Office (SMS green bubble) ---
  addMessage({
    chatId: cClinic,
    guid: 'msg-sms-1',
    text: "Reminder: Your dental checkup with Dr. Patel is scheduled for Tuesday at 10:30 AM. Reply YES to confirm or call (415) 555-0188 to reschedule.",
    handleId: hClinic,
    service: 'SMS',
    offsetMs: -260 * min,
  });

  // --- Conversation 5: Chase Alerts (SMS 2FA / alert) ---
  addMessage({
    chatId: cBank,
    guid: 'msg-bank-1',
    text: 'Your one-time verification code is 482915. Do not share this code with anyone.',
    handleId: hBank,
    service: 'SMS',
    offsetMs: -410 * min,
  });

  // --- Filtered Spam Thread (hidden from main inbox, visible only under Filtered tab) ---
  const hSpam = Number(insertHandle.run('+18005550199', 'SMS').lastInsertRowid);
  const cSpam = Number(
    db
      .prepare(
        'INSERT INTO chat (guid, chat_identifier, display_name, service_name, style, is_filtered) VALUES (?, ?, ?, ?, 45, 2)'
      )
      .run('SMS;-;+18005550199', '+18005550199', '', 'SMS').lastInsertRowid
  );
  linkHandle.run(cSpam, hSpam);
  addMessage({
    chatId: cSpam,
    guid: 'msg-spam-1',
    text: 'URGENT: Unpaid road toll balance detected. Pay immediately at bogus-link.invalid',
    handleId: hSpam,
    service: 'SMS',
    offsetMs: -5 * min,
    isRead: false,
  });

  db.close();

  const sender = new DemoMessageSender(dbPath, attachmentsDir, onDbMutated);

  return {
    dbPath,
    attachmentsDir,
    sender,
    triggerIncomingDemoMessage(chatGuid = 'iMessage;-;+14155550192', text?: string) {
      const msg =
        text ||
        `Ping from iPhone at ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} — synced live!`;
      sender.insertIncomingMessage(chatGuid, msg);
    },
    close() {
      // Demo files remain reusable/cleanable on next start
    },
  };
}
