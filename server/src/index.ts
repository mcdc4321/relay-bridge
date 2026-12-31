import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { ChatDatabase } from './chatDb.js';
import { ConfigStore } from './config.js';
import { ContactResolver } from './contacts.js';
import { createDemoEnvironment, DEMO_CONTACTS } from './demoDb.js';
import { NetworkDiscovery } from './network.js';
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

function startAcSleepPrevention(): ChildProcess | null {
  if (process.platform !== 'darwin') return null;
  try {
    // -s prevents idle sleep only while plugged into AC power; -w ties lifetime to this process
    const proc = spawn('/usr/bin/caffeinate', ['-s', '-w', String(process.pid)], {
      stdio: 'ignore',
    });
    proc.on('error', () => {
      // ignore if caffeinate is unavailable
    });
    proc.unref();
    return proc;
  } catch {
    return null;
  }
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
  const network = new NetworkDiscovery(cli.port, mode);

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
    network,
    triggerDemoIncoming,
  });
  serverRef = server;

  const bound = await server.listen();
  watcher.start();
  updater.start();
  const endpoints = await network.refresh({ autoConfigureServe: mode === 'macos-live' });
  network.start();

  const caffeinateProc = mode === 'macos-live' ? startAcSleepPrevention() : null;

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
  const localUrl = `http://localhost:${bound.port}`;
  const preferredUrl = endpoints.preferredUrl || localUrl;
  const pairUrl = `${preferredUrl}/?pair=${encodeURIComponent(token)}`;

  console.log('');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  Relay Bridge v${bridgeVersion} (${mode === 'demo' ? 'DEMO SIMULATOR' : 'macOS LIVE'})`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  if (endpoints.tailscaleHttpsUrl) {
    console.log(`  Anywhere URL:   ${endpoints.tailscaleHttpsUrl}  (Works on 5G & any Wi-Fi)`);
  }
  if (endpoints.tailscaleDirectUrl) {
    console.log(`  Tailscale IP:   ${endpoints.tailscaleDirectUrl}`);
  }
  if (endpoints.lanUrl) {
    console.log(`  Home Wi-Fi URL: ${endpoints.lanUrl}`);
  }
  console.log(`  Local URL:      ${localUrl}`);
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
  if (!endpoints.tailscaleHttpsUrl && !endpoints.tailscaleDirectUrl) {
    console.log('');
    console.log('  Tip: Install & sign into Tailscale on Mac + Pixel so Relay works anywhere:');
    console.log(`    tailscale serve --bg ${bound.port}`);
  }
  console.log('');

  try {
    const asciiQr = await QRCode.toString(pairUrl, { type: 'terminal', small: true });
    console.log(
      endpoints.tailscaleHttpsUrl || endpoints.tailscaleDirectUrl
        ? '  Scan on your Pixel to pair (works anywhere via Tailscale):'
        : '  Scan on your Pixel to pair (same Wi-Fi):'
    );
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
    if (caffeinateProc && !caffeinateProc.killed) {
      try {
        caffeinateProc.kill();
      } catch {
        // ignore
      }
    }
    network.stop();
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
