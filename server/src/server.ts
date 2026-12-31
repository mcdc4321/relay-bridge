import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import QRCode from 'qrcode';
import { WebSocket, WebSocketServer } from 'ws';
import type { ChatDatabase } from './chatDb.js';
import type { ConfigStore } from './config.js';
import type { ContactResolver } from './contacts.js';
import { maybeTranscodeHeic } from './heic.js';
import type { PushNotifier } from './push.js';
import type { MessageSender } from './sender.js';
import type {
  BridgeDiagnostics,
  PushSubscriptionRecord,
  ReadStateEntry,
  ServerEvent,
} from './types.js';
import type { ChatDbWatcher } from './watcher.js';
import type { AutoUpdater } from './updater.js';
import type { NetworkDiscovery } from './network.js';

export function reconcileChatUnreadCount(
  appleUnreadCount: number,
  lastMessageDate: number,
  readState?: ReadStateEntry
): number {
  if (readState?.forceUnread) {
    return Math.max(1, appleUnreadCount);
  }
  if (
    readState &&
    readState.readAt > 0 &&
    lastMessageDate > 0 &&
    readState.readAt >= lastMessageDate
  ) {
    return 0;
  }
  return appleUnreadCount;
}

export interface BridgeServerOptions {
  mode: 'macos-live' | 'demo';
  autoAuthInDemo?: boolean;
  host: string;
  port: number;
  clientDir: string;
  bridgeVersion?: string;
  configStore: ConfigStore;
  chatDb: ChatDatabase;
  contacts: ContactResolver;
  sender: MessageSender;
  pushNotifier: PushNotifier;
  watcher: ChatDbWatcher;
  updater?: AutoUpdater;
  network?: NetworkDiscovery;
  triggerDemoIncoming?: (chatGuid?: string, text?: string) => void;
}

const SESSION_COOKIE = 'relay_session';

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBodyBuffer(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<T> {
  const buf = await readBodyBuffer(req, maxBytes);
  if (buf.length === 0) return {} as T;
  try {
    return JSON.parse(buf.toString('utf8')) as T;
  } catch {
    throw new HttpError(400, 'Malformed JSON request body');
  }
}

function pipeFileStream(
  res: ServerResponse,
  filePath: string,
  opts?: { start?: number; end?: number }
): void {
  const stream = fs.createReadStream(filePath, opts);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 404, { error: 'File no longer available' });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

function parseIntParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

interface AliveWebSocket extends WebSocket {
  isAlive?: boolean;
}

export class RelayBridgeServer {
  public readonly httpServer: http.Server;
  public readonly wss: WebSocketServer;
  private readonly startedAt = Date.now();
  private readonly authAttempts = new Map<string, { count: number; resetAt: number }>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: BridgeServerOptions) {
    this.httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        const status =
          err instanceof HttpError
            ? err.statusCode
            : err instanceof URIError
              ? 400
              : 500;
        const message = err instanceof Error ? err.message : 'Internal server error';
        if (!res.headersSent) {
          sendJson(res, status, { error: message });
        }
      });
    });

    this.wss = new WebSocketServer({ noServer: true });
    this.setupWebSockets();
  }

  private setupWebSockets(): void {
    this.httpServer.on('upgrade', (req, socket, head) => {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      } catch {
        socket.destroy();
        return;
      }
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }

      if (!this.isAuthorized(req, url.searchParams.get('token'))) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });

    this.wss.on('connection', (rawWs) => {
      const ws = rawWs as AliveWebSocket;
      ws.isAlive = true;
      ws.on('pong', () => {
        ws.isAlive = true;
      });
      ws.on('error', () => {
        // Prevent uncaught socket error crash; close event cleans up
      });

      const hello: ServerEvent = {
        type: 'connected',
        mode: this.opts.mode,
        serverTime: Date.now(),
        bridgeVersion: this.opts.bridgeVersion ?? '1.4.0',
        endpoints: this.opts.network?.getEndpoints(),
      };
      ws.send(JSON.stringify(hello));

      ws.on('message', (raw) => {
        ws.isAlive = true;
        try {
          const parsed = JSON.parse(String(raw)) as { type?: string };
          if (parsed.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong', ts: Date.now() } satisfies ServerEvent));
          }
        } catch {
          // Ignore malformed frames
        }
      });
    });

    this.heartbeatTimer = setInterval(() => {
      for (const rawClient of this.wss.clients) {
        const client = rawClient as AliveWebSocket;
        if (client.isAlive === false) {
          client.terminate();
          continue;
        }
        client.isAlive = false;
        if (client.readyState === WebSocket.OPEN) {
          client.ping();
        }
      }
    }, 30_000);
    this.heartbeatTimer.unref?.();
  }

  public broadcast(event: ServerEvent): void {
    const serialized = JSON.stringify(event);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  public async listen(): Promise<{ host: string; port: number }> {
    return new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.opts.port, this.opts.host, () => {
        const addr = this.httpServer.address();
        const actualPort =
          addr && typeof addr === 'object' ? addr.port : this.opts.port;
        resolve({ host: this.opts.host, port: actualPort });
      });
    });
  }

  public async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of this.wss.clients) {
      client.terminate();
    }
    this.wss.close();
    await new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve());
    });
  }

  private isAuthorized(req: IncomingMessage, queryToken?: string | null): boolean {
    const cookies = parseCookies(req.headers.cookie);
    if (
      this.opts.mode === 'demo' &&
      this.opts.autoAuthInDemo &&
      cookies['relay_demo_signed_out'] !== '1'
    ) {
      return true;
    }
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      if (this.opts.configStore.verifyToken(authHeader.slice(7).trim())) {
        return true;
      }
    }
    if (this.opts.configStore.verifyToken(cookies[SESSION_COOKIE])) {
      return true;
    }
    if (queryToken && this.opts.configStore.verifyToken(queryToken)) {
      return true;
    }
    return false;
  }

  private checkAuthRateLimit(ip: string): boolean {
    const now = Date.now();
    // Periodically evict expired records so the map cannot grow unboundedly
    if (this.authAttempts.size > 64) {
      for (const [key, entry] of this.authAttempts.entries()) {
        if (entry.resetAt < now) this.authAttempts.delete(key);
      }
    }
    const record = this.authAttempts.get(ip);
    if (!record || record.resetAt < now) {
      this.authAttempts.set(ip, { count: 1, resetAt: now + 5 * 60_000 });
      return true;
    }
    record.count++;
    return record.count <= 15;
  }

  private setSessionCookie(req: IncomingMessage, res: ServerResponse, token: string): void {
    const isSecure =
      req.headers['x-forwarded-proto'] === 'https' ||
      Boolean((req.socket as { encrypted?: boolean }).encrypted);
    const parts = [
      `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      'Max-Age=31536000',
    ];
    if (isSecure) parts.push('Secure');
    res.setHeader('Set-Cookie', [
      parts.join('; '),
      'relay_demo_signed_out=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
    ]);
  }

  private getBaseUrl(req: IncomingMessage): string {
    const proto =
      req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${this.opts.port}`;
    return `${proto}://${host}`;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    // Security headers on all responses
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');

    // --- Public auth endpoints ---
    if (pathname === '/api/auth/status' && method === 'GET') {
      const authenticated = this.isAuthorized(req);
      sendJson(res, 200, {
        authenticated,
        mode: this.opts.mode,
        demoQuickEnter: this.opts.mode === 'demo',
      });
      return;
    }

    if (pathname === '/api/auth/pair' && method === 'POST') {
      const ip = req.socket.remoteAddress ?? 'unknown';
      if (!this.checkAuthRateLimit(ip)) {
        sendJson(res, 429, { error: 'Too many pairing attempts. Wait a few minutes and try again.' });
        return;
      }
      const body = await readJsonBody<{ token?: string }>(req);
      const token = (body.token ?? '').trim();
      if (!this.opts.configStore.verifyToken(token)) {
        sendJson(res, 401, { error: 'Invalid pairing token.' });
        return;
      }
      this.setSessionCookie(req, res, token);
      sendJson(res, 200, { ok: true, mode: this.opts.mode });
      return;
    }

    if (pathname === '/api/auth/demo-login' && method === 'POST') {
      if (this.opts.mode !== 'demo') {
        sendJson(res, 403, { error: 'Demo login is only available in --demo mode.' });
        return;
      }
      this.setSessionCookie(req, res, this.opts.configStore.get().authToken);
      sendJson(res, 200, { ok: true, mode: 'demo' });
      return;
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      const cookiesToSet = [
        `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
      ];
      if (this.opts.mode === 'demo' && this.opts.autoAuthInDemo) {
        cookiesToSet.push('relay_demo_signed_out=1; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600');
      }
      res.setHeader('Set-Cookie', cookiesToSet);
      sendJson(res, 200, { ok: true });
      return;
    }

    // --- Protected API endpoints ---
    if (pathname.startsWith('/api/')) {
      if (!this.isAuthorized(req)) {
        sendJson(res, 401, { error: 'Unauthorized. Pair your Pixel with your Mac bridge token.' });
        return;
      }
      await this.handleAuthenticatedApi(req, res, method, url);
      return;
    }

    // --- Static PWA files ---
    await this.serveStatic(res, pathname);
  }

  private async handleAuthenticatedApi(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    url: URL
  ): Promise<void> {
    const pathname = url.pathname;

    // GET /api/chats
    if (pathname === '/api/chats' && method === 'GET') {
      if (!this.opts.chatDb.isReadable()) {
        sendJson(res, 503, {
          error: this.opts.chatDb.getLastError() ?? 'Messages database unavailable',
          chats: [],
        });
        return;
      }
      const limit = parseIntParam(url.searchParams.get('limit'), 60, 1, 200);
      const offset = parseIntParam(url.searchParams.get('offset'), 0, 0, 100_000);
      const service = url.searchParams.get('service') ?? 'all';
      const rawScope = url.searchParams.get('scope');
      const scope: 'inbox' | 'filtered' | 'all' =
        rawScope === 'filtered' || rawScope === 'all' ? rawScope : 'inbox';
      const readStates = this.opts.configStore.getAllReadStates();
      const chats = this.opts.chatDb.listChats(limit, offset, service, scope).map((chat) => ({
        ...chat,
        unreadCount: reconcileChatUnreadCount(
          chat.unreadCount,
          chat.lastMessageDate,
          readStates[chat.guid]
        ),
      }));
      sendJson(res, 200, { chats });
      return;
    }

    // GET /api/chats/:guid/messages
    const chatMessagesMatch = pathname.match(/^\/api\/chats\/([^/]+)\/messages$/);
    if (chatMessagesMatch && method === 'GET') {
      const chatGuid = decodeURIComponent(chatMessagesMatch[1]);
      const limit = parseIntParam(url.searchParams.get('limit'), 60, 1, 200);
      const beforeParam = url.searchParams.get('beforeRowId');
      const parsedBefore =
        beforeParam !== null && beforeParam.trim() !== '' ? Number(beforeParam) : undefined;
      const beforeRowId =
        parsedBefore !== undefined && Number.isFinite(parsedBefore) && parsedBefore > 0
          ? Math.floor(parsedBefore)
          : undefined;
      const result = this.opts.chatDb.getMessages(chatGuid, limit, beforeRowId);
      if (!result) {
        sendJson(res, 404, { error: 'Conversation not found' });
        return;
      }
      const readState = this.opts.configStore.getReadState(chatGuid);
      result.chat.unreadCount = reconcileChatUnreadCount(
        result.chat.unreadCount,
        result.chat.lastMessageDate,
        readState
      );
      sendJson(res, 200, result);
      return;
    }

    // POST /api/chats/:guid/read
    const chatReadMatch = pathname.match(/^\/api\/chats\/([^/]+)\/read$/);
    if (chatReadMatch && method === 'POST') {
      const chatGuid = decodeURIComponent(chatReadMatch[1]);
      const chat = this.opts.chatDb.getChatByGuid(chatGuid);
      if (!chat) {
        sendJson(res, 404, { error: 'Conversation not found' });
        return;
      }
      const body = await readJsonBody<{ read?: boolean; upToTimestamp?: number }>(req);
      const markRead = body.read !== false;
      const upToTs =
        typeof body.upToTimestamp === 'number' && body.upToTimestamp > 0
          ? body.upToTimestamp
          : chat.lastMessageDate > 0
            ? chat.lastMessageDate
            : Date.now();

      const entry = this.opts.configStore.setReadState(chatGuid, markRead, upToTs);

      let macSynced = false;
      let note: string | undefined;
      const shouldPushToMac =
        this.opts.configStore.get().syncReadToMacApp &&
        ((markRead && chat.unreadCount > 0) || (!markRead && chat.unreadCount === 0));

      if (shouldPushToMac) {
        const syncRes = await this.opts.sender.setChatReadState({
          chatGuid: chat.guid,
          chatIdentifier: chat.chatIdentifier,
          participants: chat.participants.map((p) => p.handle),
          service: chat.service,
          isGroup: chat.isGroup,
          read: markRead,
        });
        macSynced = syncRes.macSynced;
        note = syncRes.note;
        if (macSynced) {
          if (this.opts.mode === 'demo') {
            this.opts.watcher.syncReadSnapshot();
          } else {
            setTimeout(() => this.opts.watcher.checkNow(), 500);
          }
        }
      } else if (markRead && chat.unreadCount === 0) {
        macSynced = true;
      }

      const refreshedChat = this.opts.chatDb.getChatByGuid(chatGuid) ?? chat;
      const reconciledUnread = reconcileChatUnreadCount(
        refreshedChat.unreadCount,
        refreshedChat.lastMessageDate,
        entry
      );

      this.broadcast({
        type: 'read_state_updated',
        unreadCounts: { [chatGuid]: reconciledUnread },
        clearedChatGuids: markRead ? [chatGuid] : [],
        changedChatGuids: [chatGuid],
      });

      sendJson(res, 200, {
        ok: true,
        chatGuid,
        read: markRead,
        unreadCount: reconciledUnread,
        macSynced,
        note,
      });
      return;
    }

    // GET /api/search?q=...
    if (pathname === '/api/search' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const results = this.opts.chatDb.searchMessages(q, 40);
      sendJson(res, 200, { results });
      return;
    }

    // POST /api/messages/send
    if (pathname === '/api/messages/send' && method === 'POST') {
      const body = await readJsonBody<{
        chatGuid?: string;
        recipient?: string;
        service?: 'iMessage' | 'SMS';
        text?: string;
      }>(req);

      const text = (body.text ?? '').trim();
      if (!text) {
        sendJson(res, 400, { error: 'Message text is required' });
        return;
      }
      const result = await this.opts.sender.sendText({
        chatGuid: body.chatGuid,
        recipient: body.recipient,
        service: body.service,
        text,
      });
      this.markReadLocallyAfterOutgoing(result.chatGuid ?? body.chatGuid);
      // Nudge watcher immediately so outgoing message propagates to all clients fast
      setTimeout(() => this.opts.watcher.checkNow(), 250);
      setTimeout(() => this.opts.watcher.checkNow(), 1100);
      sendJson(res, 200, result);
      return;
    }

    // POST /api/messages/react
    if (pathname === '/api/messages/react' && method === 'POST') {
      const body = await readJsonBody<{
        chatGuid?: string;
        targetGuid?: string;
        targetText?: string;
        reactionType?: 'love' | 'like' | 'dislike' | 'laugh' | 'emphasize' | 'question' | 'emoji';
        emoji?: string;
      }>(req);

      if (!body.chatGuid) {
        sendJson(res, 400, { error: 'chatGuid is required' });
        return;
      }
      const result = await this.opts.sender.sendReaction({
        chatGuid: body.chatGuid,
        targetGuid: body.targetGuid,
        targetText: body.targetText,
        reactionType: body.reactionType ?? 'emoji',
        emoji: body.emoji,
      });
      this.markReadLocallyAfterOutgoing(body.chatGuid);
      setTimeout(() => this.opts.watcher.checkNow(), 250);
      setTimeout(() => this.opts.watcher.checkNow(), 1100);
      sendJson(res, 200, result);
      return;
    }

    // POST /api/messages/send-attachment (raw binary upload with metadata in headers)
    if (pathname === '/api/messages/send-attachment' && method === 'POST') {
      const chatGuid = decodeURIComponent(String(req.headers['x-chat-guid'] ?? ''));
      const filename = decodeURIComponent(String(req.headers['x-filename'] ?? 'photo.jpg'));
      const caption = decodeURIComponent(String(req.headers['x-caption'] ?? ''));
      const mimeType = String(req.headers['content-type'] ?? 'application/octet-stream');

      if (!chatGuid) {
        sendJson(res, 400, { error: 'Missing x-chat-guid header' });
        return;
      }

      const data = await readBodyBuffer(req, 25 * 1024 * 1024);
      const result = await this.opts.sender.sendAttachment({
        chatGuid,
        filename,
        mimeType,
        data,
        caption,
      });
      this.markReadLocallyAfterOutgoing(chatGuid);
      setTimeout(() => this.opts.watcher.checkNow(), 300);
      setTimeout(() => this.opts.watcher.checkNow(), 1200);
      sendJson(res, 200, result);
      return;
    }

    // GET /api/attachments/:guid
    const attachmentMatch = pathname.match(/^\/api\/attachments\/([^/]+)$/);
    if (attachmentMatch && method === 'GET') {
      const guid = decodeURIComponent(attachmentMatch[1]);
      const found = this.opts.chatDb.getAttachmentFile(guid);
      if (!found) {
        sendJson(res, 404, { error: 'Attachment not found' });
        return;
      }

      const prepared = await maybeTranscodeHeic(
        found.filePath,
        found.mimeType,
        this.opts.configStore.heicCacheDir
      );
      this.streamFileWithRanges(req, res, prepared.filePath, prepared.mimeType, found.transferName);
      return;
    }

    // Web Push endpoints
    if (pathname === '/api/push/vapid-key' && method === 'GET') {
      sendJson(res, 200, { publicKey: this.opts.pushNotifier.getPublicKey() });
      return;
    }

    if (pathname === '/api/push/subscribe' && method === 'POST') {
      const body = await readJsonBody<{
        subscription?: {
          endpoint?: string;
          expirationTime?: number | null;
          keys?: { p256dh?: string; auth?: string };
        };
        deviceLabel?: string;
      }>(req);

      const sub = body.subscription;
      if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) {
        sendJson(res, 400, { error: 'Invalid PushSubscription payload' });
        return;
      }

      const record: PushSubscriptionRecord = {
        endpoint: sub.endpoint,
        expirationTime: sub.expirationTime ?? null,
        keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
        deviceLabel: body.deviceLabel || 'Pixel Device',
        createdAt: Date.now(),
      };
      this.opts.configStore.addSubscription(record);
      sendJson(res, 200, { ok: true, count: this.opts.configStore.getSubscriptions().length });
      return;
    }

    if (pathname === '/api/push/unsubscribe' && method === 'POST') {
      const body = await readJsonBody<{ endpoint?: string }>(req);
      if (body.endpoint) {
        this.opts.configStore.removeSubscription(body.endpoint);
      }
      sendJson(res, 200, { ok: true, count: this.opts.configStore.getSubscriptions().length });
      return;
    }

    if (pathname === '/api/push/test' && method === 'POST') {
      const outcome = await this.opts.pushNotifier.sendTestNotification();
      sendJson(res, 200, outcome);
      return;
    }

    // GET /api/diagnostics
    if (pathname === '/api/diagnostics' && method === 'GET') {
      const readable = this.opts.chatDb.isReadable();
      const counts = this.opts.chatDb.getCounts();
      const contactStats = this.opts.contacts.getStats();
      const endpoints = this.opts.network?.getEndpointsAndRefreshIfStale();
      const diagnostics: BridgeDiagnostics = {
        mode: this.opts.mode,
        bridgeVersion: this.opts.bridgeVersion ?? '1.4.0',
        autoUpdateEnabled: this.opts.configStore.get().autoUpdateEnabled,
        platform: process.platform,
        nodeVersion: process.version,
        chatDbPath: this.opts.chatDb.dbPath,
        chatDbReadable: readable,
        chatDbError: this.opts.chatDb.getLastError() ?? undefined,
        totalChats: counts.totalChats,
        totalMessages: counts.totalMessages,
        contactsLoaded: contactStats.count,
        contactsSource: contactStats.source,
        pushSubscribers: this.opts.configStore.getSubscriptions().length,
        connectedClients: this.wss.clients.size,
        uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
        endpoints,
      };
      sendJson(res, 200, diagnostics);
      return;
    }

    // GET /api/app-update/latest
    if (pathname === '/api/app-update/latest' && method === 'GET') {
      if (!this.opts.updater) {
        const cfg = this.opts.configStore.get();
        sendJson(res, 200, {
          bridgeVersion: this.opts.bridgeVersion ?? '1.4.0',
          latestBridgeVersion: this.opts.bridgeVersion ?? '1.4.0',
          bridgeUpdateAvailable: false,
          bridgeUpdating: false,
          autoUpdateEnabled: cfg.autoUpdateEnabled,
          updateRepo: cfg.updateRepo,
          lastCheckedAt: null,
          lastError: null,
          apk: null,
        });
        return;
      }
      sendJson(res, 200, this.opts.updater.getStatus());
      return;
    }

    // POST /api/app-update/check
    if (pathname === '/api/app-update/check' && method === 'POST') {
      if (!this.opts.updater) {
        sendJson(res, 503, { error: 'Auto-updater is not configured on this bridge' });
        return;
      }
      const status = await this.opts.updater.checkNow({
        applyBridgeUpdate: true,
        forceRefresh: true,
      });
      sendJson(res, 200, status);
      return;
    }

    // GET /api/app-update/download
    if (pathname === '/api/app-update/download' && method === 'GET') {
      const apk = this.opts.updater?.getCachedApk();
      if (!apk) {
        sendJson(res, 404, { error: 'No cached Relay.apk update available yet. Check for updates first.' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': apk.sizeBytes,
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${apk.filename.replace(/["\r\n]/g, '_')}"`,
        'X-Relay-Sha256': apk.sha256,
      });
      pipeFileStream(res, apk.filePath);
      return;
    }

    // GET /api/pairing-qr
    if (pathname === '/api/pairing-qr' && method === 'GET') {
      const token = this.opts.configStore.get().authToken;
      const endpoints = this.opts.network
        ? await this.opts.network.refresh({ autoConfigureServe: false })
        : undefined;
      const preferredBase =
        endpoints?.tailscaleHttpsUrl ?? endpoints?.tailscaleDirectUrl ?? this.getBaseUrl(req);
      const pairUrl = `${preferredBase}/?pair=${encodeURIComponent(token)}`;
      const qrDataUrl = await QRCode.toDataURL(pairUrl, {
        margin: 2,
        width: 240,
        color: { dark: '#0B1220', light: '#FFFFFF' },
      });
      sendJson(res, 200, { pairUrl, token, qrDataUrl, endpoints });
      return;
    }

    // POST /api/demo/simulate-incoming (demo mode only)
    if (pathname === '/api/demo/simulate-incoming' && method === 'POST') {
      if (this.opts.mode !== 'demo' || !this.opts.triggerDemoIncoming) {
        sendJson(res, 404, { error: 'Not available outside demo mode' });
        return;
      }
      const body = await readJsonBody<{ chatGuid?: string; text?: string }>(req);
      this.opts.triggerDemoIncoming(body.chatGuid, body.text);
      this.opts.watcher.checkNow();
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
  }

  private markReadLocallyAfterOutgoing(chatGuid?: string): void {
    if (!chatGuid) return;
    const chat = this.opts.chatDb.getChatByGuid(chatGuid);
    const upToTs = chat && chat.lastMessageDate > 0 ? chat.lastMessageDate : Date.now();
    this.opts.configStore.setReadState(chatGuid, true, upToTs);
    this.broadcast({
      type: 'read_state_updated',
      unreadCounts: { [chatGuid]: 0 },
      clearedChatGuids: [chatGuid],
      changedChatGuids: [chatGuid],
    });
  }

  private streamFileWithRanges(
    req: IncomingMessage,
    res: ServerResponse,
    filePath: string,
    mimeType: string,
    transferName: string
  ): void {
    const stat = fs.statSync(filePath);
    const total = stat.size;
    const range = req.headers.range;
    const safeDispositionName = transferName.replace(/["\r\n]/g, '_');

    const baseHeaders: Record<string, string | number> = {
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=86400',
      'Content-Disposition': `inline; filename="${safeDispositionName}"`,
    };

    if (range) {
      const match = range.match(/bytes=(\d*)-(\d*)/);
      if (match) {
        const start = match[1] ? Number(match[1]) : 0;
        const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
        if (start >= 0 && end >= start && start < total) {
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': end - start + 1,
          });
          pipeFileStream(res, filePath, { start, end });
          return;
        }
      }
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': total,
    });
    pipeFileStream(res, filePath);
  }

  private async serveStatic(res: ServerResponse, pathname: string): Promise<void> {
    const cleanPath = pathname === '/' ? '/index.html' : pathname;
    const candidate = path.resolve(this.opts.clientDir, `.${cleanPath}`);
    const rootWithSep = this.opts.clientDir.endsWith(path.sep)
      ? this.opts.clientDir
      : `${this.opts.clientDir}${path.sep}`;

    if (!candidate.startsWith(rootWithSep) && candidate !== this.opts.clientDir) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    let targetFile = candidate;
    if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
      targetFile = path.join(this.opts.clientDir, 'index.html');
    }

    const ext = path.extname(targetFile).toLowerCase();
    const mime = STATIC_MIME[ext] ?? 'application/octet-stream';
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'Cache-Control':
        ext === '.html' || path.basename(targetFile) === 'sw.js'
          ? 'no-cache'
          : 'public, max-age=3600',
    };
    if (path.basename(targetFile) === 'sw.js') {
      headers['Service-Worker-Allowed'] = '/';
    }

    const content = fs.readFileSync(targetFile);
    res.writeHead(200, { ...headers, 'Content-Length': String(content.length) });
    res.end(content);
  }
}
