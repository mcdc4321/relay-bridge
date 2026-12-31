import webpush from 'web-push';
import type { ConfigStore } from './config.js';
import type { MessageItem } from './types.js';

export interface PushPayload {
  title: string;
  body: string;
  chatGuid?: string;
  service?: string;
  timestamp: number;
  tag?: string;
}

export class PushNotifier {
  constructor(private readonly configStore: ConfigStore) {
    const cfg = configStore.get();
    webpush.setVapidDetails(cfg.vapidSubject, cfg.vapidPublicKey, cfg.vapidPrivateKey);
  }

  public getPublicKey(): string {
    return this.configStore.get().vapidPublicKey;
  }

  public async notifyMessages(
    messages: MessageItem[],
    chatTitleLookup: (chatGuid: string) => string
  ): Promise<void> {
    const incoming = messages.filter((m) => !m.isFromMe);
    if (incoming.length === 0) return;

    const subs = this.configStore.getSubscriptions();
    if (subs.length === 0) return;

    for (const msg of incoming) {
      const chatTitle = chatTitleLookup(msg.chatGuid) || msg.senderName || 'New Message';
      const title =
        chatTitle !== msg.senderName && msg.senderName
          ? `${msg.senderName} · ${chatTitle}`
          : chatTitle;
      const body =
        msg.text ||
        (msg.attachments.length > 0
          ? `Sent ${msg.attachments.length === 1 ? 'an attachment' : `${msg.attachments.length} attachments`}`
          : 'New message');

      await this.broadcastPayload({
        title,
        body: body.slice(0, 220),
        chatGuid: msg.chatGuid,
        service: msg.service,
        timestamp: msg.date || Date.now(),
        tag: `relay-${msg.chatGuid}`,
      });
    }
  }

  public async sendTestNotification(): Promise<{ sent: number; failed: number }> {
    return this.broadcastPayload({
      title: 'Relay Bridge Connected',
      body: 'Incoming iPhone messages will appear right here on your Pixel.',
      timestamp: Date.now(),
      tag: 'relay-test',
    });
  }

  private async broadcastPayload(
    payload: PushPayload
  ): Promise<{ sent: number; failed: number }> {
    const subs = this.configStore.getSubscriptions();
    const serialized = JSON.stringify(payload);
    let sent = 0;
    let failed = 0;

    await Promise.all(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              expirationTime: sub.expirationTime ?? null,
              keys: sub.keys,
            },
            serialized,
            { TTL: 60 * 60 }
          );
          sent++;
        } catch (err) {
          failed++;
          const statusCode =
            err && typeof err === 'object' && 'statusCode' in err
              ? Number((err as { statusCode?: unknown }).statusCode)
              : 0;
          if (statusCode === 404 || statusCode === 410) {
            this.configStore.removeSubscription(sub.endpoint);
          }
        }
      })
    );

    return { sent, failed };
  }
}
