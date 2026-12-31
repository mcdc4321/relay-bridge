import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  cleanMessageText,
  encodeAttributedBodyForTest,
  parseAttributedBody,
} from '../src/attributedBody.js';
import { appleDateToUnixMs, ChatDatabase, stripAssociatedGuidPrefix } from '../src/chatDb.js';
import { ConfigStore } from '../src/config.js';
import { ContactResolver, formatHandleFallback, normalizePhoneKey } from '../src/contacts.js';
import { createDemoEnvironment, DEMO_CONTACTS } from '../src/demoDb.js';
import { PushNotifier } from '../src/push.js';
import { RelayBridgeServer } from '../src/server.js';
import { ChatDbWatcher } from '../src/watcher.js';

test('attributedBody decodes short (<128B), medium (0x81 int16), and emoji UTF-8 payloads accurately', () => {
  const shortText = 'Hello from iPhone!';
  assert.equal(parseAttributedBody(encodeAttributedBodyForTest(shortText)), shortText);

  // 150+ byte UTF-8 payload crossing the 0x81 signed int16 length prefix boundary
  const mediumText =
    'Keeping my iPhone as my primary line, and syncing all iMessages & SMS directly to my Pixel in real time → including multi-byte emoji 🙌🔥 and exact last char!';
  assert.ok(Buffer.byteLength(mediumText, 'utf8') > 150);
  assert.equal(parseAttributedBody(encodeAttributedBodyForTest(mediumText)), mediumText);

  // >300 byte payload ensuring 2-byte little-endian length (high byte > 0) decodes cleanly
  const longText = `${mediumText} `.repeat(5).trim();
  assert.ok(Buffer.byteLength(longText, 'utf8') > 700);
  assert.equal(parseAttributedBody(encodeAttributedBodyForTest(longText)), longText);

  // Strips inline attachment placeholder U+FFFC
  const withPlaceholder = '\uFFFCPhoto from coffee shop ☕';
  assert.equal(
    parseAttributedBody(encodeAttributedBodyForTest(withPlaceholder)),
    'Photo from coffee shop ☕'
  );
  assert.equal(cleanMessageText('\uFFFC'), '');
});

test('ContactResolver normalizes phone variants and formats unknown numbers', () => {
  assert.equal(normalizePhoneKey('+1 (415) 555-0192'), '4155550192');
  assert.equal(normalizePhoneKey('415-555-0192'), '4155550192');
  assert.equal(formatHandleFallback('+14155550192'), '(415) 555-0192');

  const resolver = new ContactResolver();
  resolver.loadFromMap({
    '+1 (415) 555-0192': 'Sarah Chen',
    'Alex@iCloud.com': 'Alex Rivera',
  });

  assert.equal(resolver.resolve('4155550192'), 'Sarah Chen');
  assert.equal(resolver.resolve('+14155550192'), 'Sarah Chen');
  assert.equal(resolver.resolve('alex@icloud.com'), 'Alex Rivera');
  assert.equal(resolver.resolve('+12125550100'), '(212) 555-0100');
});

test('Apple timestamp conversion and associated GUID stripping', () => {
  // 2001-01-01T00:00:10Z in nanoseconds vs seconds
  assert.equal(appleDateToUnixMs(10_000_000_000), 978307210000);
  assert.equal(appleDateToUnixMs(10), 978307210000);
  assert.equal(stripAssociatedGuidPrefix('p:0/ABC-123'), 'ABC-123');
  assert.equal(stripAssociatedGuidPrefix('bp:XYZ-999'), 'XYZ-999');
});

test('End-to-end HTTP API, auth cookie, Range attachments, WebSockets, and two-way send', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-bridge-test-'));
  const demoPhoto = path.resolve(process.cwd(), 'server/assets/demo-coffee.jpg');
  const clientDir = path.resolve(process.cwd(), 'client');

  const configStore = new ConfigStore(path.join(tmpDir, 'cfg'));
  const contacts = new ContactResolver();
  contacts.loadFromMap(DEMO_CONTACTS, 'test');

  let watcherRef: ChatDbWatcher | null = null;
  const demoEnv = createDemoEnvironment(path.join(tmpDir, 'demo'), demoPhoto, () => {
    watcherRef?.checkNow();
  });

  const chatDb = new ChatDatabase(demoEnv.dbPath, contacts);
  const pushNotifier = new PushNotifier(configStore);

  let serverRef: RelayBridgeServer | null = null;
  const watcher = new ChatDbWatcher(
    chatDb,
    ({ messages, affectedChatGuids }) => {
      if (messages.length > 0) {
        serverRef?.broadcast({ type: 'new_messages', messages, affectedChatGuids });
      }
    },
    200
  );
  watcherRef = watcher;

  const server = new RelayBridgeServer({
    mode: 'demo',
    host: '127.0.0.1',
    port: 0,
    clientDir,
    configStore,
    chatDb,
    contacts,
    sender: demoEnv.sender,
    pushNotifier,
    watcher,
    triggerDemoIncoming: demoEnv.triggerIncomingDemoMessage,
  });
  serverRef = server;

  const { port } = await server.listen();
  watcher.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = configStore.get().authToken;

  try {
    // 1. Unauthenticated requests must be rejected
    const unauthRes = await fetch(`${baseUrl}/api/chats`);
    assert.equal(unauthRes.status, 401);

    // 1a. Malformed JSON must return HTTP 400 (not 500)
    const badJsonRes = await fetch(`${baseUrl}/api/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(badJsonRes.status, 400);

    // 1b. Demo quick-enter endpoint works in demo mode
    const demoLoginRes = await fetch(`${baseUrl}/api/auth/demo-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(demoLoginRes.status, 200);
    assert.ok((demoLoginRes.headers.get('set-cookie') ?? '').includes('relay_session='));

    // 2. Pair with valid token and capture session cookie
    const pairRes = await fetch(`${baseUrl}/api/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(pairRes.status, 200);
    const setCookie = pairRes.headers.get('set-cookie') ?? '';
    assert.ok(setCookie.includes('relay_session='), 'Expected HttpOnly relay_session cookie');
    assert.ok(setCookie.includes('HttpOnly'));
    const cookieHeader = setCookie.split(';')[0];

    // 3. List chats & verify contacts + attributedBody decoding + group chats + spam filtering
    const chatsRes = await fetch(`${baseUrl}/api/chats`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(chatsRes.status, 200);
    const chatsData = (await chatsRes.json()) as {
      chats: Array<{
        guid: string;
        displayName: string;
        service: string;
        isGroup: boolean;
        isFiltered: boolean;
        isKnownContact: boolean;
      }>;
    };
    assert.ok(chatsData.chats.length >= 5);
    assert.equal(
      chatsData.chats.some((c) => c.guid === 'SMS;-;+18005550199'),
      false,
      'Filtered spam chat must not appear in default inbox'
    );
    const sarahChat = chatsData.chats.find((c) => c.displayName === 'Sarah Chen');
    assert.ok(sarahChat, 'Expected Sarah Chen resolved from Contacts');
    assert.equal(sarahChat.isKnownContact, true);
    const groupChat = chatsData.chats.find((c) => c.isGroup);
    assert.ok(groupChat, 'Expected group chat');
    assert.equal(groupChat.displayName, 'Weekend Trip 🏔️');

    // 3b. Filtered spam chat is still accessible under scope=filtered
    const filteredRes = await fetch(`${baseUrl}/api/chats?scope=filtered`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(filteredRes.status, 200);
    const filteredData = (await filteredRes.json()) as {
      chats: Array<{ guid: string; isFiltered: boolean }>;
    };
    assert.ok(
      filteredData.chats.some((c) => c.guid === 'SMS;-;+18005550199' && c.isFiltered),
      'Filtered spam chat should appear under scope=filtered'
    );

    // 3c. Non-numeric limit/offset/beforeRowId query params degrade gracefully (HTTP 200, not 500)
    const badParamsChatsRes = await fetch(`${baseUrl}/api/chats?limit=abc&offset=xyz`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(badParamsChatsRes.status, 200);
    const badParamsMsgsRes = await fetch(
      `${baseUrl}/api/chats/${encodeURIComponent(sarahChat.guid)}/messages?limit=abc&beforeRowId=nope`,
      { headers: { Cookie: cookieHeader } }
    );
    assert.equal(badParamsMsgsRes.status, 200);

    // 4. Fetch messages for Sarah -> verify attributedBody-only >150B text, reaction, and attachment
    const msgsRes = await fetch(
      `${baseUrl}/api/chats/${encodeURIComponent(sarahChat.guid)}/messages`,
      { headers: { Cookie: cookieHeader } }
    );
    assert.equal(msgsRes.status, 200);
    const msgsData = (await msgsRes.json()) as {
      messages: Array<{
        guid: string;
        text: string;
        reactions: Array<{ emoji: string }>;
        attachments: Array<{ url: string; isImage: boolean }>;
      }>;
    };
    const longAttrMsg = msgsData.messages.find((m) => m.guid === 'msg-sarah-2');
    assert.ok(longAttrMsg);
    assert.ok(longAttrMsg.text.includes('including photos and replies.'));
    assert.equal(longAttrMsg.reactions[0]?.emoji, '❤️');

    const photoMsg = msgsData.messages.find((m) => m.attachments.length > 0);
    assert.ok(photoMsg);
    assert.equal(photoMsg.attachments[0].isImage, true);

    // 5. Attachment streaming & Range 206 support
    const attRes = await fetch(`${baseUrl}${photoMsg.attachments[0].url}`, {
      headers: { Cookie: cookieHeader, Range: 'bytes=0-1023' },
    });
    assert.equal(attRes.status, 206);
    assert.equal(attRes.headers.get('content-type'), 'image/jpeg');
    const partialBuf = Buffer.from(await attRes.arrayBuffer());
    assert.equal(partialBuf.length, 1024);

    // 6. Search inside attributedBody-only text
    const searchRes = await fetch(`${baseUrl}/api/search?q=patio`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(searchRes.status, 200);
    const searchData = (await searchRes.json()) as { results: Array<{ text: string }> };
    assert.ok(searchData.results.some((r) => r.text.includes('patio')));

    // 7. Authenticated WebSocket receives live message broadcast when sending a reply
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Cookie: cookieHeader },
    });

    const receivedLiveMessage = new Promise<{ text: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS broadcast')), 4000);
      ws.on('message', (raw) => {
        const evt = JSON.parse(String(raw)) as {
          type: string;
          messages?: Array<{ text: string }>;
        };
        if (evt.type === 'new_messages' && evt.messages) {
          const hit = evt.messages.find((m) => m.text === 'On my way from Pixel!');
          if (hit) {
            clearTimeout(timer);
            resolve(hit);
          }
        }
      });
    });

    await new Promise<void>((resolve) => ws.once('open', () => resolve()));

    const sendRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ chatGuid: sarahChat.guid, text: 'On my way from Pixel!' }),
    });
    assert.equal(sendRes.status, 200);

    const liveMsg = await receivedLiveMessage;
    assert.equal(liveMsg.text, 'On my way from Pixel!');
    ws.close();

    // 8. Attachment upload endpoint
    const uploadRes = await fetch(`${baseUrl}/api/messages/send-attachment`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'image/png',
        'x-chat-guid': encodeURIComponent(sarahChat.guid),
        'x-filename': encodeURIComponent('pixel-test.png'),
        'x-caption': encodeURIComponent('Shot on Pixel'),
      },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });
    assert.equal(uploadRes.status, 200);

    // 8b. Tapback reaction endpoint
    const reactRes = await fetch(`${baseUrl}/api/messages/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        chatGuid: sarahChat.guid,
        targetGuid: 'msg-sarah-1',
        targetText: 'Wait did you end up getting the new Pixel?!',
        reactionType: 'laugh',
        emoji: '😂',
      }),
    });
    assert.equal(reactRes.status, 200);
    const afterReactRes = await fetch(
      `${baseUrl}/api/chats/${encodeURIComponent(sarahChat.guid)}/messages`,
      { headers: { Cookie: cookieHeader } }
    );
    const afterReactData = (await afterReactRes.json()) as {
      messages: Array<{ guid: string; reactions: Array<{ emoji: string }> }>;
    };
    const msg1 = afterReactData.messages.find((m) => m.guid === 'msg-sarah-1');
    assert.ok(msg1?.reactions.some((r) => r.emoji === '😂'), 'Expected 😂 reaction attached to msg-sarah-1');

    // 9. VAPID key & Push subscription persistence
    const vapidRes = await fetch(`${baseUrl}/api/push/vapid-key`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(vapidRes.status, 200);
    const vapidData = (await vapidRes.json()) as { publicKey: string };
    assert.ok(vapidData.publicKey.length > 30);

    const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/test-endpoint',
          keys: { p256dh: 'test-p256dh-key', auth: 'test-auth-key' },
        },
        deviceLabel: 'Google Pixel',
      }),
    });
    assert.equal(subRes.status, 200);
    assert.equal(configStore.getSubscriptions().length, 1);
  } finally {
    watcher.stop();
    await server.close();
    chatDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Two-way read/unread sync, ghost unread filtering, and live watcher broadcasts', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { unixMsToAppleNanos } = await import('../src/chatDb.js');
  const { reconcileChatUnreadCount } = await import('../src/server.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-read-sync-test-'));
  const demoPhoto = path.resolve(process.cwd(), 'server/assets/demo-coffee.jpg');
  const clientDir = path.resolve(process.cwd(), 'client');

  const configStore = new ConfigStore(path.join(tmpDir, 'cfg'));
  const contacts = new ContactResolver();
  contacts.loadFromMap(DEMO_CONTACTS, 'test');

  let watcherRef: ChatDbWatcher | null = null;
  const demoEnv = createDemoEnvironment(path.join(tmpDir, 'demo'), demoPhoto, () => {
    watcherRef?.checkNow();
  });

  // Insert an old ghost unread message (2 days old) into Dr. Patel's Office while setting
  // last_read_message_timestamp to the newer read message, verifying ghost rows do not inflate unreadCount.
  {
    const db = new DatabaseSync(demoEnv.dbPath);
    try {
      const clinic = db
        .prepare("SELECT ROWID FROM chat WHERE guid = 'SMS;-;+14155550188'")
        .get() as { ROWID: number };
      const latestMsgStmt = db.prepare(
        `SELECT m.date FROM chat_message_join cmj JOIN message m ON m.ROWID = cmj.message_id
         WHERE cmj.chat_id = ? ORDER BY m.date DESC LIMIT 1`
      );
      latestMsgStmt.setReadBigInts(true);
      const latestMsg = latestMsgStmt.get(clinic.ROWID) as { date: bigint | number };
      const ghostTs = unixMsToAppleNanos(Date.now() - 48 * 60 * 60 * 1000);
      const res = db
        .prepare(
          `INSERT INTO message
           (guid, text, handle_id, service, date, date_read, date_delivered,
            is_from_me, is_delivered, is_read, is_sent, error, cache_has_attachments,
            associated_message_type, item_type)
           VALUES ('msg-ghost-old', 'Old appointment reminder', 0, 'SMS', ?, 0, ?, 0, 1, 0, 1, 0, 0, 0, 0)`
        )
        .run(ghostTs, ghostTs);
      db.prepare(
        'INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)'
      ).run(clinic.ROWID, Number(res.lastInsertRowid), ghostTs);
      db.prepare('UPDATE chat SET last_read_message_timestamp = ? WHERE ROWID = ?').run(
        latestMsg.date,
        clinic.ROWID
      );
    } finally {
      db.close();
    }
  }

  const chatDb = new ChatDatabase(demoEnv.dbPath, contacts);
  const pushNotifier = new PushNotifier(configStore);

  let serverRef: RelayBridgeServer | null = null;
  const watcher = new ChatDbWatcher(
    chatDb,
    ({ messages, affectedChatGuids }) => {
      for (const msg of messages) {
        if (msg.isFromMe) configStore.clearForceUnread(msg.chatGuid);
        else configStore.clearReadMarkerForNewAppleUnread(msg.chatGuid);
      }
      if (messages.length > 0) {
        serverRef?.broadcast({ type: 'new_messages', messages, affectedChatGuids });
      }
    },
    200,
    ({ unreadByChat, clearedChatGuids, newlyUnreadChatGuids, changedChatGuids, receiptChatGuids }) => {
      for (const guid of clearedChatGuids) configStore.clearForceUnread(guid);
      for (const guid of newlyUnreadChatGuids) configStore.clearReadMarkerForNewAppleUnread(guid);
      const unreadCounts: Record<string, number> = {};
      for (const guid of changedChatGuids) {
        const chat = chatDb.getChatByGuid(guid);
        unreadCounts[guid] = reconcileChatUnreadCount(
          chat?.unreadCount ?? unreadByChat[guid] ?? 0,
          chat?.lastMessageDate ?? 0,
          configStore.getReadState(guid)
        );
      }
      serverRef?.broadcast({
        type: 'read_state_updated',
        unreadCounts,
        clearedChatGuids,
        changedChatGuids,
      });
      if (receiptChatGuids.length > 0) {
        serverRef?.broadcast({ type: 'chat_updated', chatGuids: receiptChatGuids });
      }
    }
  );
  watcherRef = watcher;

  const server = new RelayBridgeServer({
    mode: 'demo',
    host: '127.0.0.1',
    port: 0,
    clientDir,
    configStore,
    chatDb,
    contacts,
    sender: demoEnv.sender,
    pushNotifier,
    watcher,
    triggerDemoIncoming: demoEnv.triggerIncomingDemoMessage,
  });
  serverRef = server;

  const { port } = await server.listen();
  watcher.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = configStore.get().authToken;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
  const wsEvents: Array<Record<string, unknown>> = [];
  ws.on('message', (raw) => {
    try {
      wsEvents.push(JSON.parse(String(raw)) as Record<string, unknown>);
    } catch {
      // ignore
    }
  });
  await new Promise<void>((resolve) => ws.once('open', () => resolve()));

  const waitForWsEvent = (
    predicate: (evt: Record<string, unknown>) => boolean,
    label: string
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const existing = wsEvents.find(predicate);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 3000);
      const onMsg = (raw: WebSocket.RawData) => {
        const evt = JSON.parse(String(raw)) as Record<string, unknown>;
        if (predicate(evt)) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(evt);
        }
      };
      ws.on('message', onMsg);
    });

  try {
    const sarahGuid = 'iMessage;-;+14155550192';
    const momGuid = 'iMessage;-;+14155550110';
    const clinicGuid = 'SMS;-;+14155550188';

    // 1. Verify ghost unread row in Dr. Patel's Office is ignored, while Mom & Sarah are unread
    const initialChats = (await (
      await fetch(`${baseUrl}/api/chats`, { headers: authHeaders })
    ).json()) as { chats: Array<{ guid: string; unreadCount: number }> };
    assert.equal(initialChats.chats.find((c) => c.guid === clinicGuid)?.unreadCount, 0);
    assert.equal(initialChats.chats.find((c) => c.guid === momGuid)?.unreadCount, 1);
    assert.equal(initialChats.chats.find((c) => c.guid === sarahGuid)?.unreadCount, 1);

    // 2. Pixel marks Mom as Read -> persists across /api/chats and broadcasts read_state_updated
    wsEvents.length = 0;
    const markReadPromise = waitForWsEvent(
      (e) =>
        e.type === 'read_state_updated' &&
        Array.isArray(e.clearedChatGuids) &&
        e.clearedChatGuids.includes(momGuid),
      'mom read_state_updated'
    );
    const readRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(momGuid)}/read`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ read: true }),
    });
    assert.equal(readRes.status, 200);
    const readBody = (await readRes.json()) as { ok: boolean; unreadCount: number; macSynced: boolean };
    assert.equal(readBody.ok, true);
    assert.equal(readBody.unreadCount, 0);
    assert.equal(readBody.macSynced, true);
    await markReadPromise;

    const afterReadChats = (await (
      await fetch(`${baseUrl}/api/chats`, { headers: authHeaders })
    ).json()) as { chats: Array<{ guid: string; unreadCount: number }> };
    assert.equal(afterReadChats.chats.find((c) => c.guid === momGuid)?.unreadCount, 0);

    // 3. Pixel marks Dr. Patel's Office as Unread -> persists and broadcasts unread >= 1
    wsEvents.length = 0;
    const markUnreadPromise = waitForWsEvent(
      (e) =>
        e.type === 'read_state_updated' &&
        typeof e.unreadCounts === 'object' &&
        e.unreadCounts !== null &&
        Number((e.unreadCounts as Record<string, number>)[clinicGuid] ?? 0) >= 1,
      'clinic unread read_state_updated'
    );
    const unreadRes = await fetch(`${baseUrl}/api/chats/${encodeURIComponent(clinicGuid)}/read`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ read: false }),
    });
    assert.equal(unreadRes.status, 200);
    const unreadBody = (await unreadRes.json()) as { ok: boolean; unreadCount: number };
    assert.ok(unreadBody.unreadCount >= 1);
    await markUnreadPromise;

    const afterUnreadChats = (await (
      await fetch(`${baseUrl}/api/chats`, { headers: authHeaders })
    ).json()) as { chats: Array<{ guid: string; unreadCount: number }> };
    assert.ok((afterUnreadChats.chats.find((c) => c.guid === clinicGuid)?.unreadCount ?? 0) >= 1);

    // 4. Simulate iPhone/Mac reading Sarah directly in SQLite (no new ROWID!) -> watcher emits clearedChatGuids
    wsEvents.length = 0;
    const appleReadPromise = waitForWsEvent(
      (e) =>
        e.type === 'read_state_updated' &&
        Array.isArray(e.clearedChatGuids) &&
        e.clearedChatGuids.includes(sarahGuid),
      'apple sarah cleared read_state_updated'
    );
    {
      const db = new DatabaseSync(demoEnv.dbPath);
      try {
        const nowApple = unixMsToAppleNanos(Date.now());
        db.prepare(
          `UPDATE message SET is_read = 1, date_read = ?
           WHERE guid = 'msg-sarah-4'`
        ).run(nowApple);
        db.prepare(
          `UPDATE chat SET last_read_message_timestamp = ?
           WHERE guid = ?`
        ).run(nowApple, sarahGuid);
      } finally {
        db.close();
      }
    }
    watcher.checkNow();
    await appleReadPromise;

    // 5. Simulate iPhone/Mac marking Mom as Unread again (even though Relay had previously read Mom!)
    wsEvents.length = 0;
    const appleUnreadPromise = waitForWsEvent(
      (e) =>
        e.type === 'read_state_updated' &&
        typeof e.unreadCounts === 'object' &&
        e.unreadCounts !== null &&
        Number((e.unreadCounts as Record<string, number>)[momGuid] ?? 0) >= 1,
      'apple mom marked unread'
    );
    {
      const db = new DatabaseSync(demoEnv.dbPath);
      try {
        db.prepare("UPDATE message SET is_read = 0, date_read = 0 WHERE guid = 'msg-mom-1'").run();
        db.prepare('UPDATE chat SET last_read_message_timestamp = 0 WHERE guid = ?').run(momGuid);
      } finally {
        db.close();
      }
    }
    watcher.checkNow();
    await appleUnreadPromise;

    // 6. Simulate outgoing read receipt update in SQLite (friend reads our sent message)
    wsEvents.length = 0;
    const receiptPromise = waitForWsEvent(
      (e) =>
        e.type === 'chat_updated' &&
        Array.isArray(e.chatGuids) &&
        e.chatGuids.includes(sarahGuid),
      'outgoing read receipt chat_updated'
    );
    {
      const db = new DatabaseSync(demoEnv.dbPath);
      try {
        const futureApple = unixMsToAppleNanos(Date.now() + 5000);
        db.prepare("UPDATE message SET date_read = ? WHERE guid = 'msg-sarah-2'").run(futureApple);
      } finally {
        db.close();
      }
    }
    watcher.checkNow();
    await receiptPromise;
  } finally {
    ws.close();
    watcher.stop();
    await server.close();
    chatDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AutoUpdater verifies SHA-256, caches Relay.apk for Pixel download, self-updates bridge files, and rejects tampered assets', async () => {
  const { execFileSync } = await import('node:child_process');
  const crypto = await import('node:crypto');
  const http = await import('node:http');
  const { AutoUpdater, compareSemver, sha256File } = await import('../src/updater.js');

  assert.equal(compareSemver('1.4.0', '1.3.0'), 1);
  assert.equal(compareSemver('1.10.0', '1.9.0'), 1);
  assert.equal(compareSemver('v1.3.0', '1.3.0'), 0);
  assert.equal(compareSemver('1.2.9', '1.3.0'), -1);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-updater-test-'));
  const fakeProjectDir = path.join(tmpDir, 'installed-app');
  const bundleSrcDir = path.join(tmpDir, 'release-src', 'relay-bridge');
  const assetsDir = path.join(tmpDir, 'release-assets');

  fs.mkdirSync(path.join(fakeProjectDir, 'dist', 'src'), { recursive: true });
  fs.mkdirSync(path.join(fakeProjectDir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeProjectDir, 'package.json'),
    JSON.stringify({ name: 'relay-bridge', version: '1.3.0', dependencies: { ws: '^8.18.0' } })
  );
  fs.writeFileSync(path.join(fakeProjectDir, 'dist', 'src', 'index.js'), 'console.log("v1.3.0");\n');

  // Build realistic v1.4.0 tarball asset
  fs.mkdirSync(path.join(bundleSrcDir, 'dist', 'src'), { recursive: true });
  fs.mkdirSync(path.join(bundleSrcDir, 'client'), { recursive: true });
  fs.mkdirSync(path.join(bundleSrcDir, 'scripts'), { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  fs.writeFileSync(
    path.join(bundleSrcDir, 'package.json'),
    JSON.stringify({ name: 'relay-bridge', version: '1.4.0', dependencies: { ws: '^8.18.0' } })
  );
  fs.writeFileSync(path.join(bundleSrcDir, 'dist', 'src', 'index.js'), 'console.log("v1.4.0");\n');
  fs.writeFileSync(path.join(bundleSrcDir, 'client', 'index.html'), '<html>v1.4.0</html>');
  fs.writeFileSync(path.join(bundleSrcDir, 'scripts', 'install-mac.sh'), '#!/usr/bin/env bash\necho ok\n');

  const tarballPath = path.join(assetsDir, 'relay-bridge.tar.gz');
  execFileSync('tar', ['-czf', tarballPath, '-C', path.join(tmpDir, 'release-src'), 'relay-bridge']);
  const tarballSha = await sha256File(tarballPath);

  const apkBytes = crypto.randomBytes(8192);
  const apkPath = path.join(assetsDir, 'Relay.apk');
  fs.writeFileSync(apkPath, apkBytes);
  const apkSha = await sha256File(apkPath);

  let tamperApk = false;
  let manifestPayload = {
    schemaVersion: 1,
    tag: 'v1.4.0',
    bridgeVersion: '1.4.0',
    bridgeTarballName: 'relay-bridge.tar.gz',
    bridgeTarballSha256: tarballSha,
    apkVersionCode: 5,
    apkVersionName: '1.4.0',
    apkFilename: 'Relay.apk',
    apkSha256: apkSha,
    releaseNotes: 'Test auto-update release',
    publishedAt: new Date().toISOString(),
  };

  let mockPort = 0;
  const mockGithub = http.createServer((req, res) => {
    const u = req.url ?? '/';
    if (u === '/releases/latest') {
      const base = `http://127.0.0.1:${mockPort}`;
      const body = JSON.stringify({
        tag_name: manifestPayload.tag,
        assets: [
          { name: 'manifest.json', browser_download_url: `${base}/assets/manifest.json`, size: 512 },
          { name: 'relay-bridge.tar.gz', browser_download_url: `${base}/assets/relay-bridge.tar.gz`, size: fs.statSync(tarballPath).size },
          { name: 'Relay.apk', browser_download_url: `${base}/assets/Relay.apk`, size: apkBytes.length },
        ],
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    if (u === '/assets/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manifestPayload));
      return;
    }
    if (u === '/assets/relay-bridge.tar.gz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      fs.createReadStream(tarballPath).pipe(res);
      return;
    }
    if (u === '/assets/Relay.apk') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive' });
      res.end(tamperApk ? Buffer.from('corrupted-apk-bytes') : apkBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    mockGithub.listen(0, '127.0.0.1', () => {
      const addr = mockGithub.address();
      mockPort = addr && typeof addr === 'object' ? addr.port : 0;
      resolve();
    });
  });

  const configStore = new ConfigStore(path.join(tmpDir, 'cfg'));
  const contacts = new ContactResolver();
  contacts.loadFromMap(DEMO_CONTACTS, 'test');
  const demoPhoto = path.resolve(process.cwd(), 'server/assets/demo-coffee.jpg');
  const demoEnv = createDemoEnvironment(path.join(tmpDir, 'demo'), demoPhoto);
  const chatDb = new ChatDatabase(demoEnv.dbPath, contacts);
  const pushNotifier = new PushNotifier(configStore);
  const watcher = new ChatDbWatcher(chatDb, () => {}, 5000);

  let restartCalled = false;
  let notifiedVersion = '';

  const updater = new AutoUpdater({
    projectRoot: fakeProjectDir,
    configDir: configStore.configDir,
    currentBridgeVersion: '1.3.0',
    configStore,
    mode: 'demo',
    releaseApiUrlOverride: `http://127.0.0.1:${mockPort}/assets/manifest.json`,
    allowBridgeSelfUpdate: true,
    onAppUpdateAvailable: (m) => {
      notifiedVersion = m.apkVersionName;
      server.broadcast({
        type: 'app_update_available',
        bridgeVersion: m.bridgeVersion,
        apkVersionCode: m.apkVersionCode,
        apkVersionName: m.apkVersionName,
        releaseNotes: m.releaseNotes,
      });
    },
    onBeforeRestart: () => {
      restartCalled = true;
    },
  });

  const server = new RelayBridgeServer({
    mode: 'demo',
    host: '127.0.0.1',
    port: 0,
    clientDir: path.resolve(process.cwd(), 'client'),
    bridgeVersion: '1.3.0',
    configStore,
    chatDb,
    contacts,
    sender: demoEnv.sender,
    pushNotifier,
    watcher,
    updater,
  });

  const { port } = await server.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = {
    Authorization: `Bearer ${configStore.get().authToken}`,
    'Content-Type': 'application/json',
  };

  try {
    // 1. Tampered APK must be rejected by SHA-256 verification
    tamperApk = true;
    const tamperRes = await fetch(`${baseUrl}/api/app-update/check`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(tamperRes.status, 200);
    const tamperStatus = (await tamperRes.json()) as { lastError: string | null; apk: unknown };
    assert.ok(tamperStatus.lastError?.includes('SHA-256'), 'Expected SHA-256 verification failure');
    assert.equal(tamperStatus.apk, null);

    // 2. Valid release caches Relay.apk, broadcasts update, self-updates bridge files, and triggers restart
    tamperApk = false;
    const checkRes = await fetch(`${baseUrl}/api/app-update/check`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(checkRes.status, 200);
    const status = (await checkRes.json()) as {
      bridgeVersion: string;
      latestBridgeVersion: string;
      bridgeUpdating: boolean;
      lastError: string | null;
      apk: { versionCode: number; versionName: string; sha256: string; ready: boolean } | null;
    };
    assert.equal(status.lastError, null);
    assert.equal(status.latestBridgeVersion, '1.4.0');
    assert.equal(status.bridgeUpdating, true);
    assert.equal(status.apk?.versionCode, 5);
    assert.equal(status.apk?.versionName, '1.4.0');
    assert.equal(status.apk?.ready, true);
    assert.equal(notifiedVersion, '1.4.0');

    // Verify fakeProjectDir was updated in place to v1.4.0 with executable scripts
    const updatedPkg = JSON.parse(
      fs.readFileSync(path.join(fakeProjectDir, 'package.json'), 'utf8')
    ) as { version: string };
    assert.equal(updatedPkg.version, '1.4.0');
    assert.ok(
      fs.readFileSync(path.join(fakeProjectDir, 'dist', 'src', 'index.js'), 'utf8').includes('v1.4.0')
    );
    const scriptMode = fs.statSync(path.join(fakeProjectDir, 'scripts', 'install-mac.sh')).mode;
    assert.ok((scriptMode & 0o111) !== 0, 'Expected install-mac.sh to remain executable');

    // 3. Pixel download endpoint streams exact APK bytes + SHA-256 header
    const dlRes = await fetch(`${baseUrl}/api/app-update/download`, {
      headers: { Authorization: authHeaders.Authorization },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.equal(dlRes.headers.get('x-relay-sha256'), apkSha);
    const downloaded = Buffer.from(await dlRes.arrayBuffer());
    assert.deepEqual(downloaded, apkBytes);

    // Wait briefly for the 1.5s graceful restart callback
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(restartCalled, true, 'Expected onBeforeRestart callback to fire');
  } finally {
    updater.stop();
    watcher.stop();
    await server.close();
    await new Promise<void>((resolve) => mockGithub.close(() => resolve()));
    chatDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('NetworkDiscovery classifies Tailscale vs LAN IPs and parses Tailscale Serve HTTPS URLs', async () => {
  const {
    isPrivateLanIp,
    isTailscaleCgnatIp,
    parseTailscaleServeForPort,
    NetworkDiscovery,
  } = await import('../src/network.js');

  assert.equal(isTailscaleCgnatIp('100.64.0.1'), true);
  assert.equal(isTailscaleCgnatIp('100.101.42.9'), true);
  assert.equal(isTailscaleCgnatIp('100.127.255.254'), true);
  assert.equal(isTailscaleCgnatIp('100.63.0.1'), false);
  assert.equal(isTailscaleCgnatIp('192.168.1.3'), false);

  assert.equal(isPrivateLanIp('192.168.1.3'), true);
  assert.equal(isPrivateLanIp('10.0.0.42'), true);
  assert.equal(isPrivateLanIp('172.16.5.4'), true);
  assert.equal(isPrivateLanIp('100.101.42.9'), false);
  assert.equal(isPrivateLanIp('8.8.8.8'), false);

  const sampleServeJson = {
    TCP: { '443': { HTTPS: true } },
    Web: {
      'macbook-pro.tail1234.ts.net:443': {
        Handlers: {
          '/': { Proxy: 'http://127.0.0.1:8787' },
        },
      },
    },
  };
  assert.equal(
    parseTailscaleServeForPort(sampleServeJson, 8787),
    'https://macbook-pro.tail1234.ts.net'
  );
  assert.equal(parseTailscaleServeForPort(sampleServeJson, 9999), null);

  const discovery = new NetworkDiscovery(8787, 'demo');
  const endpoints = discovery.getEndpointsAndRefreshIfStale();
  assert.ok(typeof endpoints.preferredUrl === 'string' && endpoints.preferredUrl.startsWith('http'));
  assert.ok(Array.isArray(endpoints.allUrls));
});
