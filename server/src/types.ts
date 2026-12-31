export type MessageService = 'iMessage' | 'SMS' | 'RCS' | 'Other';

export interface Participant {
  handle: string;
  displayName: string;
  service: MessageService;
}

export interface AttachmentInfo {
  guid: string;
  mimeType: string;
  transferName: string;
  totalBytes: number;
  isImage: boolean;
  isVideo: boolean;
  isAudio: boolean;
  url: string;
}

export interface Reaction {
  type: 'love' | 'like' | 'dislike' | 'laugh' | 'emphasize' | 'question' | 'emoji';
  emoji: string;
  senderHandle: string;
  senderName: string;
  isFromMe: boolean;
  date: number;
}

export interface MessageItem {
  rowId: number;
  guid: string;
  chatGuid: string;
  text: string;
  isFromMe: boolean;
  senderHandle: string;
  senderName: string;
  service: MessageService;
  date: number; // Unix epoch ms
  dateDelivered: number | null;
  dateRead: number | null;
  isDelivered: boolean;
  isRead: boolean;
  isSent: boolean;
  errorCode: number;
  replyToGuid: string | null;
  attachments: AttachmentInfo[];
  reactions: Reaction[];
}

export interface ChatSummary {
  rowId: number;
  guid: string;
  chatIdentifier: string;
  displayName: string;
  service: MessageService;
  isGroup: boolean;
  participants: Participant[];
  lastMessageText: string;
  lastMessageDate: number;
  lastMessageFromMe: boolean;
  lastMessageHasAttachment: boolean;
  unreadCount: number;
  isFiltered: boolean;
  isKnownContact: boolean;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
  deviceLabel?: string;
  createdAt: number;
}

export interface ReadStateEntry {
  readAt: number; // Unix ms up to which Relay marked this chat read
  forceUnread: boolean;
  updatedAt: number;
}

export interface BridgeConfig {
  authToken: string;
  vapidPublicKey: string;
  vapidPrivateKey: string;
  vapidSubject: string;
  subscriptions: PushSubscriptionRecord[];
  readStates: Record<string, ReadStateEntry>;
  syncReadToMacApp: boolean;
  autoUpdateEnabled: boolean;
  updateRepo: string;
}

export interface BridgeEndpoints {
  tailscaleHttpsUrl: string | null;
  tailscaleDirectUrl: string | null;
  lanUrl: string | null;
  preferredUrl: string;
  allUrls: string[];
  tailscaleRunning: boolean;
}

export interface BridgeDiagnostics {
  mode: 'macos-live' | 'demo';
  bridgeVersion: string;
  autoUpdateEnabled: boolean;
  platform: string;
  nodeVersion: string;
  chatDbPath: string;
  chatDbReadable: boolean;
  chatDbError?: string;
  totalChats: number;
  totalMessages: number;
  contactsLoaded: number;
  contactsSource: string;
  pushSubscribers: number;
  connectedClients: number;
  uptimeSeconds: number;
  endpoints?: BridgeEndpoints;
}

export type ServerEvent =
  | {
      type: 'connected';
      mode: 'macos-live' | 'demo';
      serverTime: number;
      bridgeVersion?: string;
      endpoints?: BridgeEndpoints;
    }
  | { type: 'new_messages'; messages: MessageItem[]; affectedChatGuids: string[] }
  | { type: 'chat_updated'; chatGuids: string[] }
  | {
      type: 'read_state_updated';
      unreadCounts: Record<string, number>;
      clearedChatGuids: string[];
      changedChatGuids: string[];
    }
  | {
      type: 'app_update_available';
      bridgeVersion: string;
      apkVersionCode: number;
      apkVersionName: string;
      releaseNotes: string;
    }
  | { type: 'pong'; ts: number };
