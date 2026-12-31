import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SendTextRequest {
  chatGuid?: string;
  recipient?: string;
  service?: 'iMessage' | 'SMS';
  text: string;
}

export interface SendAttachmentRequest {
  chatGuid: string;
  filename: string;
  mimeType: string;
  data: Buffer;
  caption?: string;
}

export interface SendReactionRequest {
  chatGuid: string;
  targetGuid?: string;
  targetText?: string;
  reactionType: 'love' | 'like' | 'dislike' | 'laugh' | 'emphasize' | 'question' | 'emoji';
  emoji?: string;
}

export interface SetChatReadStateRequest {
  chatGuid: string;
  chatIdentifier: string;
  participants: string[];
  service: 'iMessage' | 'SMS' | 'RCS' | 'Other';
  isGroup: boolean;
  read: boolean;
}

export interface SetChatReadStateResult {
  ok: boolean;
  macSynced: boolean;
  note?: string;
}

export interface SendResult {
  ok: boolean;
  chatGuid?: string;
  queuedAt: number;
  mode: 'macos-applescript' | 'demo';
}

export interface MessageSender {
  sendText(req: SendTextRequest): Promise<SendResult>;
  sendAttachment(req: SendAttachmentRequest): Promise<SendResult>;
  sendReaction(req: SendReactionRequest): Promise<SendResult>;
  setChatReadState(req: SetChatReadStateRequest): Promise<SetChatReadStateResult>;
}

export function formatFallbackReactionText(req: SendReactionRequest): string {
  const snippetRaw = (req.targetText ?? '').replace(/\s+/g, ' ').trim();
  const snippet =
    snippetRaw.length > 60 ? `${snippetRaw.slice(0, 57)}…` : snippetRaw;
  const targetPhrase = snippet ? `“${snippet}”` : 'a message';

  switch (req.reactionType) {
    case 'love':
      return `Loved ${targetPhrase}`;
    case 'like':
      return `Liked ${targetPhrase}`;
    case 'dislike':
      return `Disliked ${targetPhrase}`;
    case 'laugh':
      return `Laughed at ${targetPhrase}`;
    case 'emphasize':
      return `Emphasized ${targetPhrase}`;
    case 'question':
      return `Questioned ${targetPhrase}`;
    default: {
      const icon = (req.emoji ?? '✨').trim() || '✨';
      return `Reacted ${icon} to ${targetPhrase}`;
    }
  }
}

const SEND_TO_CHAT_SCRIPT = `
on run argv
  set targetChatId to item 1 of argv
  set msgText to item 2 of argv
  tell application "Messages"
    set targetChat to first chat whose id is targetChatId
    send msgText to targetChat
  end tell
end run
`;

const SEND_TO_NEW_RECIPIENT_SCRIPT = `
on run argv
  set targetHandle to item 1 of argv
  set msgText to item 2 of argv
  set preferredService to item 3 of argv
  tell application "Messages"
    if preferredService is "SMS" then
      set targetAccount to 1st account whose service type = SMS
    else
      set targetAccount to 1st account whose service type = iMessage
    end if
    set targetParticipant to participant targetHandle of targetAccount
    send msgText to targetParticipant
  end tell
end run
`;

// Convert POSIX path to POSIX file OUTSIDE the tell block so macOS
// AppleScript sandboxing grants Messages.app read entitlement to the file.
const SEND_FILE_TO_CHAT_SCRIPT = `
on run argv
  set targetChatId to item 1 of argv
  set filePosixPath to item 2 of argv
  set captionText to item 3 of argv
  set attachedFile to POSIX file filePosixPath
  tell application "Messages"
    set targetChat to first chat whose id is targetChatId
    send attachedFile to targetChat
    if captionText is not "" then
      send captionText to targetChat
    end if
  end tell
end run
`;

const SET_READ_STATE_MENU_SCRIPT = `
on run argv
  set menuLabel to item 1 of argv
  tell application "System Events"
    if not (exists process "Messages") then return "not_running"
    tell process "Messages"
      if exists menu "Conversation" of menu bar 1 then
        tell menu "Conversation" of menu bar 1
          if exists menu item menuLabel then
            if enabled of menu item menuLabel then
              click menu item menuLabel
              return "synced"
            else
              return "already"
            end if
          end if
        end tell
      end if
    end tell
  end tell
  return "unavailable"
end run
`;

export function sanitizeUploadFilename(originalName: string): string {
  const base = path.basename(originalName || 'upload.bin');
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  const stamp = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  return `${stamp}-${cleaned || 'file.bin'}`;
}

export class MacOSMessageSender implements MessageSender {
  private readonly uploadDir: string;
  private shortcutsCache: { names: Set<string>; fetchedAt: number } | null = null;
  private readSyncQueue: Promise<unknown> = Promise.resolve();

  constructor(uploadDir?: string) {
    // ~/Pictures/RelayUploads is inside Messages.app's sandbox-accessible Pictures domain
    this.uploadDir = uploadDir ?? path.join(os.homedir(), 'Pictures', 'RelayUploads');
  }

  private async runAppleScript(script: string, args: string[]): Promise<string> {
    if (process.platform !== 'darwin') {
      throw new Error(
        'Live sending requires macOS Messages.app. Start with --demo to test sending without a Mac.'
      );
    }

    try {
      const { stdout } = await execFileAsync('osascript', ['-e', script, '--', ...args], {
        timeout: 15_000,
      });
      return String(stdout ?? '').trim();
    } catch (err) {
      const stderr =
        err && typeof err === 'object' && 'stderr' in err
          ? String((err as { stderr?: unknown }).stderr ?? '').trim()
          : '';
      const msg = stderr || (err instanceof Error ? err.message : String(err));
      if (msg.includes('Not authorized') || msg.includes('-1743')) {
        throw new Error(
          'macOS Automation permission required: enable Terminal / Node -> Messages in System Settings -> Privacy & Security -> Automation.'
        );
      }
      throw new Error(`Messages.app failed to send: ${msg}`);
    }
  }

  private async getInstalledShortcuts(): Promise<Set<string>> {
    const now = Date.now();
    if (this.shortcutsCache && now - this.shortcutsCache.fetchedAt < 60_000) {
      return this.shortcutsCache.names;
    }
    try {
      const { stdout } = await execFileAsync('shortcuts', ['list'], { timeout: 2500 });
      const names = new Set(
        String(stdout ?? '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      );
      this.shortcutsCache = { names, fetchedAt: now };
      return names;
    } catch {
      this.shortcutsCache = { names: new Set(), fetchedAt: now };
      return this.shortcutsCache.names;
    }
  }

  public async sendText(req: SendTextRequest): Promise<SendResult> {
    const body = req.text.trim();
    if (!body) throw new Error('Message text cannot be empty');

    if (req.chatGuid) {
      await this.runAppleScript(SEND_TO_CHAT_SCRIPT, [req.chatGuid, body]);
      return {
        ok: true,
        chatGuid: req.chatGuid,
        queuedAt: Date.now(),
        mode: 'macos-applescript',
      };
    }

    const recipient = (req.recipient ?? '').trim();
    if (!recipient) {
      throw new Error('Either chatGuid or recipient is required');
    }

    const preferredService = req.service === 'SMS' ? 'SMS' : 'iMessage';
    await this.runAppleScript(SEND_TO_NEW_RECIPIENT_SCRIPT, [
      recipient,
      body,
      preferredService,
    ]);

    return {
      ok: true,
      chatGuid: `${preferredService};-;${recipient}`,
      queuedAt: Date.now(),
      mode: 'macos-applescript',
    };
  }

  public async sendAttachment(req: SendAttachmentRequest): Promise<SendResult> {
    if (!req.chatGuid) throw new Error('chatGuid is required for attachments');
    if (!req.data || req.data.length === 0) throw new Error('Attachment file is empty');
    if (req.data.length > 25 * 1024 * 1024) {
      throw new Error('Attachment exceeds 25 MB limit');
    }

    fs.mkdirSync(this.uploadDir, { recursive: true });
    const safeName = sanitizeUploadFilename(req.filename);
    const targetPath = path.join(this.uploadDir, safeName);
    fs.writeFileSync(targetPath, req.data);

    try {
      await this.runAppleScript(SEND_FILE_TO_CHAT_SCRIPT, [
        req.chatGuid,
        targetPath,
        (req.caption ?? '').trim(),
      ]);
    } finally {
      // Clean up temporary uploads older than 30 minutes (keep recent briefly while Messages copies)
      this.pruneOldUploads();
    }

    return {
      ok: true,
      chatGuid: req.chatGuid,
      queuedAt: Date.now(),
      mode: 'macos-applescript',
    };
  }

  public async sendReaction(req: SendReactionRequest): Promise<SendResult> {
    if (!req.chatGuid) throw new Error('chatGuid is required for reactions');
    const text = formatFallbackReactionText(req);
    return this.sendText({ chatGuid: req.chatGuid, text });
  }

  public async setChatReadState(req: SetChatReadStateRequest): Promise<SetChatReadStateResult> {
    if (process.platform !== 'darwin') {
      return {
        ok: true,
        macSynced: false,
        note: 'Synced on Relay bridge (Mac sync only runs on macOS).',
      };
    }

    const next = this.readSyncQueue.then(
      () => this.executeMacReadStateSync(req),
      () => this.executeMacReadStateSync(req)
    );
    this.readSyncQueue = next.catch(() => undefined);
    return next;
  }

  private async executeMacReadStateSync(
    req: SetChatReadStateRequest
  ): Promise<SetChatReadStateResult> {
    // 1. Optional macOS Shortcut hook (SIP-safe, zero Accessibility needed if user created it)
    const shortcutName = req.read ? 'Relay Mark Read' : 'Relay Mark Unread';
    try {
      const shortcuts = await this.getInstalledShortcuts();
      if (shortcuts.has(shortcutName)) {
        const tmpFile = path.join(
          os.tmpdir(),
          `relay-read-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`
        );
        try {
          fs.writeFileSync(tmpFile, req.chatIdentifier || req.chatGuid, 'utf8');
          await execFileAsync('shortcuts', ['run', shortcutName, '-i', tmpFile], {
            timeout: 6000,
          });
          return { ok: true, macSynced: true };
        } finally {
          try {
            fs.unlinkSync(tmpFile);
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // Fall through to Messages.app background open + menu click
    }

    // 2. Best-effort SIP-safe sync via Messages.app URL open (-g = background, no focus steal)
    //    and Conversation -> Mark as Read / Mark as Unread menu click via System Events.
    const handles = req.isGroup
      ? req.participants.map((p) => p.trim()).filter(Boolean)
      : [req.chatIdentifier.trim()].filter(Boolean);

    if (handles.length === 0) {
      return {
        ok: true,
        macSynced: false,
        note: 'Synced across Relay devices (no handle available to target in Messages.app).',
      };
    }

    try {
      const url = `sms://open?addresses=${handles.map((h) => encodeURIComponent(h)).join(',')}`;
      await execFileAsync('open', ['-g', url], { timeout: 4000 });
      await new Promise((resolve) => setTimeout(resolve, 300));

      const menuLabel = req.read ? 'Mark as Read' : 'Mark as Unread';
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', SET_READ_STATE_MENU_SCRIPT, '--', menuLabel],
        { timeout: 5000 }
      );
      const outcome = String(stdout ?? '').trim();
      if (outcome === 'synced' || outcome === 'already') {
        return { ok: true, macSynced: true };
      }
      return {
        ok: true,
        macSynced: false,
        note: 'Synced on Relay. Messages.app window must be open (or reply to sync directly to iPhone).',
      };
    } catch (err) {
      const stderr =
        err && typeof err === 'object' && 'stderr' in err
          ? String((err as { stderr?: unknown }).stderr ?? '').trim()
          : '';
      const msg = stderr || (err instanceof Error ? err.message : String(err));
      if (
        msg.includes('-1719') ||
        msg.includes('-25211') ||
        msg.toLowerCase().includes('assistive access') ||
        msg.toLowerCase().includes('not allowed')
      ) {
        return {
          ok: true,
          macSynced: false,
          note: 'Synced across Relay devices. To also push Read/Unread without replying back to Mac & iPhone, enable Accessibility for Node in macOS System Settings -> Privacy & Security -> Accessibility.',
        };
      }
      return {
        ok: true,
        macSynced: false,
        note: `Synced across Relay devices (Mac Messages sync skipped: ${msg}).`,
      };
    }
  }

  private pruneOldUploads(): void {
    try {
      const cutoff = Date.now() - 30 * 60 * 1000;
      for (const name of fs.readdirSync(this.uploadDir)) {
        const full = path.join(this.uploadDir, name);
        const stat = fs.statSync(full);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(full);
        }
      }
    } catch {
      // Best-effort cleanup
    }
  }
}
