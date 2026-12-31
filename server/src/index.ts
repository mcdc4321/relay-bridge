import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { ChatDatabase } from './chatDb.js';
import { ConfigStore } from './config.js';
import { ContactResolver } from './contacts.js';
import { createDemoEnvironment, DEMO_CONTACTS } from './demoDb.js';
import { PushNotifier } from './push.js';
import { MacOSMessageSender, type MessageSender } from './sender.js';
import { reconcileChatUnreadCount, RelayBridgeServer } from './server.js';
import { AutoUpdater, readProjectVersion } from './updater.js';
import { ChatDbWatcher } from './watcher.js';

interface CliArgs {
  demo: boolean;
  host: string;
  port: number;
  dbPath?: string;
  configDir?: string;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    demo: process.env.RELAY_DEMO === '1' || process.env.RELAY_DEMO === 'true',
    host: process.env.RELAY_HOST || '0.0.0.0',
    port: Number(process.env.RELAY_PORT || 8787),
    dbPath: process.env.RELAY_CHAT_DB,
    configDir: process.env.RELAY_CONFIG_DIR,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--demo') {
      args.demo = true;
    } else if (a === '--host' && argv[i + 1]) {
      args.host = argv[++i];
    } else if (a === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]);
    } else if (a === '--db' && argv[i + 1]) {
      args.dbPath = argv[++i];
    } else if (a === '--config-dir' && argv[i + 1]) {
      args.configDir = argv[++i];
    }
  }
  return args;
}

function getLanIp(): string | null {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return null;
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const projectRoot = path.resolve(__dirname, '..', '..');
  const clientDir = path.join(projectRoot, 'client');
  const demoPhotoPath = path.join(projectRoot, 'server', 'assets', 'demo-coffee.jpg');
  const bridgeVersion = readProjectVersion(projectRoot);

  const configStore = new ConfigStore(cli.configDir, process.env.RELAY_AUTH_TOKEN);
  const contacts = new ContactResolver(configStore.contactsOverridePath);

  let mode: 'macos-live' | 'demo' = cli.demo ? 'demo' : 'macos-live';
  let dbPath =
    cli.dbPath ?? path.join(os.homedir(), 'Library', 'Messages', 'chat.db');
  let sender: MessageSender;
  let triggerDemoIncoming: ((chatGuid?: string, text?: string) => void) | undefined;
  let watcherRef: ChatDbWatcher | null = null;

  if (mode === 'demo') {
    const demoDir = path.join(configStore.configDir, 'demo-data');
    const demoEnv = createDemoEnvironment(demoDir, demoPhotoPath, () => {
      watcherRef?.checkNow();
    });
    dbPath = demoEnv.dbPath;
    sender = demoEnv.sender;
    triggerDemoIncoming = demoEnv.triggerIncomingDemoMessage;
    contacts.loadFromMap(DEMO_CONTACTS, 'demo contacts');
  } else {
    contacts.loadFromMacOS();
    sender = new MacOSMessageSender();
  }

  const chatDb = new ChatDatabase(dbPath, contacts);
  const pushNotifier = new PushNotifier(configStore);

  let serverRef: RelayBridgeServer | null = null;
  const watcher = new ChatDbWatcher(
    chatDb,
    ({ messages, affectedChatGuids }) => {
      if (!serverRef) return;
      for (const msg of messages) {
        if (msg.isFromMe) {
          configStore.clearForceUnread(msg.chatGuid);
        } else {
          configStore.clearReadMarkerForNewAppleUnread(msg.chatGuid);
        }
      }
      if (messages.length > 0) {
        serverRef.broadcast({
          type: 'new_messages',
          messages,
          affectedChatGuids,
        });
        void pushNotifier.notifyMessages(messages, (guid) => {
          return chatDb.getChatByGuid(guid)?.displayName ?? '';
        });
      } else if (affectedChatGuids.length > 0) {
        serverRef.broadcast({
          type: 'chat_updated',
          chatGuids: affectedChatGuids,
        });
      }
    },
    1200,
    ({ unreadByChat, clearedChatGuids, newlyUnreadChatGuids, changedChatGuids, receiptChatGuids }) => {
      if (!serverRef) return;
      for (const guid of clearedChatGuids) {
        configStore.clearForceUnread(guid);
      }
      for (const guid of newlyUnreadChatGuids) {
        configStore.clearReadMarkerForNewAppleUnread(guid);
      }
      const unreadCounts: Record<string, number> = {};
      for (const guid of changedChatGuids) {
        const chat = chatDb.getChatByGuid(guid);
        const appleUnread = chat?.unreadCount ?? unreadByChat[guid] ?? 0;
        const lastDate = chat?.lastMessageDate ?? 0;
        unreadCounts[guid] = reconcileChatUnreadCount(
          appleUnread,
          lastDate,
          configStore.getReadState(guid)
        );
      }
      serverRef.broadcast({
        type: 'read_state_updated',
        unreadCounts,
        clearedChatGuids,
        changedChatGuids,
      });
      if (receiptChatGuids.length > 0) {
        serverRef.broadcast({
          type: 'chat_updated',
          chatGuids: receiptChatGuids,
        });
      }
    }
  );
  watcherRef = watcher;

  let shutdownRef: (() => Promise<void>) | null = null;
  const updater = new AutoUpdater({
    projectRoot,
    configDir: configStore.configDir,
    currentBridgeVersion: bridgeVersion,
    configStore,
    mode,
    onAppUpdateAvailable: (manifest) => {
      serverRef?.broadcast({
        type: 'app_update_available',
        bridgeVersion: manifest.bridgeVersion,
        apkVersionCode: manifest.apkVersionCode,
        apkVersionName: manifest.apkVersionName,
        releaseNotes: manifest.releaseNotes || '',
      });
    },
    onBeforeRestart: async () => {
      await shutdownRef?.();
    },
  });

  const server = new RelayBridgeServer({
    mode,
    autoAuthInDemo: mode === 'demo' && !process.argv.includes('--require-auth'),
    host: cli.host,
    port: cli.port,
    clientDir,
    bridgeVersion,
    configStore,
    chatDb,
    contacts,
    sender,
    pushNotifier,
    watcher,
    updater,
    triggerDemoIncoming,
  });
  serverRef = server;

  const bound = await server.listen();
  watcher.start();
  updater.start();

  // Periodically refresh macOS Contacts so newly added iPhone contacts resolve automatically
  let contactsRefreshTimer: NodeJS.Timeout | null = null;
  if (mode === 'macos-live') {
    contactsRefreshTimer = setInterval(() => {
      try {
        contacts.loadFromMacOS();
      } catch {
        // Ignore transient AddressBook lock
      }
    }, 10 * 60 * 1000);
    contactsRefreshTimer.unref?.();
  }

  const token = configStore.get().authToken;
  const lanIp = getLanIp();
  const localUrl = `http://localhost:${bound.port}`;
  const lanUrl = lanIp ? `http://${lanIp}:${bound.port}` : localUrl;
  const pairUrl = `${lanUrl}/?pair=${encodeURIComponent(token)}`;

  console.log('');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  Relay Bridge v${bridgeVersion} (${mode === 'demo' ? 'DEMO SIMULATOR' : 'macOS LIVE'})`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  Local URL:      ${localUrl}`);
  if (lanIp) {
    console.log(`  LAN URL:        ${lanUrl}`);
  }
  console.log(`  Pairing Token:  ${token}`);
  console.log(`  Config Dir:     ${configStore.configDir}`);
  console.log(`  Messages DB:    ${dbPath}`);
  console.log(
    `  DB Status:      ${chatDb.isReadable() ? 'Connected (read-only)' : `ERROR: ${chatDb.getLastError()}`}`
  );
  console.log(`  Contacts:       ${contacts.getStats().count} loaded (${contacts.getStats().source})`);
  console.log(
    `  Auto-Updates:   ${configStore.get().autoUpdateEnabled ? `Enabled (${configStore.get().updateRepo})` : 'Disabled'}`
  );
  console.log('');
  console.log('  Remote HTTPS (Recommended for Pixel PWA & Push):');
  console.log(`    tailscale serve --bg ${bound.port}`);
  console.log('');

  try {
    const asciiQr = await QRCode.toString(pairUrl, { type: 'terminal', small: true });
    console.log('  Scan on your Pixel to pair (same Wi-Fi):');
    console.log(asciiQr);
  } catch {
    console.log(`  Pair URL: ${pairUrl}`);
  }
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  const shutdown = async () => {
    if (contactsRefreshTimer) {
      clearInterval(contactsRefreshTimer);
      contactsRefreshTimer = null;
    }
    updater.stop();
    watcher.stop();
    await server.close();
    chatDb.close();
    process.exit(0);
  };
  shutdownRef = shutdown;
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main().catch((err) => {
  console.error('Fatal Relay Bridge error:', err);
  process.exit(1);
});
