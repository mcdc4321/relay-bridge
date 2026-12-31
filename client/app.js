// Relay — Pixel-first Mac-to-Pixel Messaging PWA Client

const AVATAR_PALETTE = [
  ['#2563EB', '#1D4ED8'],
  ['#0D9488', '#0F766E'],
  ['#D97706', '#B45309'],
  ['#E11D48', '#BE123C'],
  ['#0284C7', '#0369A1'],
  ['#16A34A', '#15803D'],
  ['#475569', '#334155'],
  ['#EA580C', '#C2410C'],
];

const state = {
  authenticated: false,
  mode: 'macos-live',
  chats: [],
  activeChatGuid: null,
  activeChat: null,
  messages: [],
  hasMoreMessages: false,
  filter: 'all',
  searchQuery: '',
  searchTimer: null,
  pendingFile: null,
  pendingPreviewUrl: null,
  sending: false,
  ws: null,
  wsConnected: false,
  wsRetryMs: 1200,
  wsReconnectTimer: null,
  swRegistration: null,
  pushSubscribed: false,
  newMessageService: 'iMessage',
  optimisticMessages: [],
};

const $ = (id) => document.getElementById(id);

const els = {
  pairView: $('pair-view'),
  pairForm: $('pair-form'),
  pairTokenInput: $('pair-token-input'),
  pairError: $('pair-error'),
  pairSubmitBtn: $('pair-submit-btn'),
  demoEnterWrap: $('demo-enter-wrap'),
  demoEnterBtn: $('demo-enter-btn'),

  appShell: $('app-shell'),
  demoModeTag: $('demo-mode-tag'),
  wsStatus: $('ws-status'),
  btnNewMessage: $('btn-new-message'),
  btnSettings: $('btn-settings'),
  btnEmptyNew: $('btn-empty-new'),
  searchInput: $('search-input'),
  btnClearSearch: $('btn-clear-search'),
  dbWarningBanner: $('db-warning-banner'),
  chatList: $('chat-list'),
  searchResults: $('search-results'),

  emptyChatState: $('empty-chat-state'),
  activeChatContainer: $('active-chat-container'),
  btnBackInbox: $('btn-back-inbox'),
  threadAvatar: $('thread-avatar'),
  threadTitle: $('thread-title'),
  threadSubtitle: $('thread-subtitle'),
  threadServiceBadge: $('thread-service-badge'),
  btnSimulateIncoming: $('btn-simulate-incoming'),
  messagesScroll: $('messages-scroll'),
  loadOlderWrap: $('load-older-wrap'),
  btnLoadOlder: $('btn-load-older'),
  messagesList: $('messages-list'),

  attachmentPreview: $('attachment-preview'),
  attachmentThumb: $('attachment-thumb'),
  attachmentName: $('attachment-name'),
  attachmentSize: $('attachment-size'),
  btnRemoveAttachment: $('btn-remove-attachment'),

  composerForm: $('composer-form'),
  fileInput: $('file-input'),
  btnAttach: $('btn-attach'),
  messageInput: $('message-input'),
  btnSend: $('btn-send'),

  modalNewMessage: $('modal-new-message'),
  newMessageForm: $('new-message-form'),
  newRecipientInput: $('new-recipient-input'),
  newBodyInput: $('new-body-input'),
  newMsgError: $('new-msg-error'),
  btnSubmitNewMsg: $('btn-submit-new-msg'),

  modalSettings: $('modal-settings'),
  pushStatusText: $('push-status-text'),
  btnTogglePush: $('btn-toggle-push'),
  btnTestPush: $('btn-test-push'),
  themeSegmented: $('theme-segmented'),
  settingsQrImg: $('settings-qr-img'),
  settingsPairUrl: $('settings-pair-url'),
  btnCopyPair: $('btn-copy-pair'),
  diagnosticsGrid: $('diagnostics-grid'),
  btnLogout: $('btn-logout'),

  lightbox: $('lightbox'),
  lightboxImg: $('lightbox-img'),
  lightboxCaption: $('lightbox-caption'),
  lightboxDownload: $('lightbox-download'),
  btnCloseLightbox: $('btn-close-lightbox'),

  toast: $('toast'),
};

// ==================== Helpers ====================

async function syncChatReadState(chatGuid, read, upToTimestamp) {
  if (!chatGuid) return;
  const chat = state.chats.find((c) => c.guid === chatGuid);
  if (chat) {
    chat.unreadCount = read ? 0 : Math.max(1, chat.unreadCount || 0);
    renderChatList();
  }
  try {
    await apiJson(`/api/chats/${encodeURIComponent(chatGuid)}/read`, {
      method: 'POST',
      body: JSON.stringify({
        read,
        ...(upToTimestamp ? { upToTimestamp } : {}),
      }),
    });
  } catch {
    // Graceful fallback if connected to an older bridge without /read
  }
}

function getEffectiveUnreadCount(chat) {
  return chat.unreadCount || 0;
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function avatarStyleFor(name) {
  const pair = AVATAR_PALETTE[hashString(name || 'Relay') % AVATAR_PALETTE.length];
  return `linear-gradient(135deg, ${pair[0]}, ${pair[1]})`;
}

function initialsFor(name) {
  const cleaned = (name || '?').replace(/[^\p{L}\p{N}\s]/gu, '').trim();
  if (!cleaned) return '#';
  const parts = cleaned.split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function formatShortTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();

  if (sameDay) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return 'Yesterday';
  }

  const diffDays = (now.getTime() - d.getTime()) / (24 * 60 * 60 * 1000);
  if (diffDays < 7) {
    return d.toLocaleDateString([], { weekday: 'short' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatDividerTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const timeStr = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `Today · ${timeStr}`;

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return `Yesterday · ${timeStr}`;
  }

  return `${d.toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })} · ${timeStr}`;
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

let toastTimer = null;
function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.add('hidden');
  }, 3000);
}

async function apiJson(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/auth/pair') {
    handleUnauthorized();
    throw new Error(data.error || 'Session expired');
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const output = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

// ==================== Theme ====================

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === 'light' || theme === 'dark') {
    root.setAttribute('data-theme', theme);
  } else {
    root.removeAttribute('data-theme');
  }
  try {
    localStorage.setItem('relay_theme', theme);
  } catch {
    // ignore
  }
  for (const btn of els.themeSegmented.querySelectorAll('.seg-btn')) {
    btn.classList.toggle('active', btn.dataset.theme === theme);
  }
}

function initTheme() {
  let saved = 'system';
  try {
    saved = localStorage.getItem('relay_theme') || 'system';
  } catch {
    saved = 'system';
  }
  applyTheme(saved);
}

// ==================== Auth & Bootstrap ====================

async function bootstrap() {
  initTheme();
  bindEvents();
  void registerServiceWorker();

  const params = new URLSearchParams(window.location.search);
  const pairToken = params.get('pair');
  const targetChatFromUrl = params.get('chat');

  if (pairToken) {
    // Strip token from browser URL immediately before network request
    const cleanUrl = targetChatFromUrl
      ? `/?chat=${encodeURIComponent(targetChatFromUrl)}`
      : '/';
    window.history.replaceState({}, '', cleanUrl);
    try {
      await apiJson('/api/auth/pair', {
        method: 'POST',
        body: JSON.stringify({ token: pairToken }),
      });
      showToast('Paired with Mac bridge');
    } catch (err) {
      els.pairError.textContent = err.message;
      els.pairError.classList.remove('hidden');
    }
  }

  try {
    const status = await apiJson('/api/auth/status');
    state.mode = status.mode || 'macos-live';
    if (status.authenticated) {
      await enterApp(targetChatFromUrl);
    } else {
      showPairView(Boolean(status.demoQuickEnter));
    }
  } catch {
    showPairView(false);
  }
}

function showPairView(demoQuickEnter) {
  state.authenticated = false;
  els.appShell.classList.add('hidden');
  els.pairView.classList.remove('hidden');
  els.demoEnterWrap.classList.toggle('hidden', !demoQuickEnter);
  els.pairTokenInput.focus();
}

function handleUnauthorized() {
  disconnectWs();
  showPairView(state.mode === 'demo');
}

async function enterApp(initialChatGuid = null) {
  state.authenticated = true;
  els.pairView.classList.add('hidden');
  els.appShell.classList.remove('hidden');

  const isDemo = state.mode === 'demo';
  els.demoModeTag.classList.toggle('hidden', !isDemo);
  els.btnSimulateIncoming.classList.toggle('hidden', !isDemo);

  await refreshChats();
  connectWebSocket();

  if (initialChatGuid) {
    await openChat(initialChatGuid);
  } else if (window.innerWidth > 780 && state.chats.length > 0 && !state.activeChatGuid) {
    await openChat(state.chats[0].guid, { pushMobileView: false });
  }
}

// ==================== Service Worker & Web Push ====================

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    state.swRegistration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'open_chat' && event.data.chatGuid) {
        void openChat(event.data.chatGuid);
      }
    });
    await refreshPushStatus();
  } catch {
    // SW unavailable (e.g. insecure non-localhost HTTP)
  }
}

async function refreshPushStatus() {
  if (!('PushManager' in window) || !('Notification' in window)) {
    els.pushStatusText.textContent = 'Web Push not supported in this browser.';
    els.btnTogglePush.disabled = true;
    els.btnTestPush.classList.add('hidden');
    return;
  }

  if (!window.isSecureContext) {
    els.pushStatusText.textContent =
      'Requires HTTPS (run `tailscale serve --bg 8787` on your Mac).';
    els.btnTogglePush.disabled = true;
    els.btnTestPush.classList.add('hidden');
    return;
  }

  const reg = state.swRegistration || (await navigator.serviceWorker.ready.catch(() => null));
  if (!reg) {
    els.pushStatusText.textContent = 'Service worker initializing...';
    return;
  }
  state.swRegistration = reg;

  const existing = await reg.pushManager.getSubscription();
  state.pushSubscribed = Boolean(existing);

  if (existing) {
    els.pushStatusText.textContent = 'Enabled on this device';
    els.btnTogglePush.textContent = 'Disable Push';
    els.btnTogglePush.classList.remove('btn-primary');
    els.btnTogglePush.classList.add('btn-secondary');
    els.btnTogglePush.disabled = false;
    els.btnTestPush.classList.remove('hidden');
  } else {
    els.pushStatusText.textContent =
      Notification.permission === 'denied'
        ? 'Blocked in browser notification settings'
        : 'Not enabled yet';
    els.btnTogglePush.textContent = 'Enable Push';
    els.btnTogglePush.classList.add('btn-primary');
    els.btnTogglePush.classList.remove('btn-secondary');
    els.btnTogglePush.disabled = Notification.permission === 'denied';
    els.btnTestPush.classList.add('hidden');
  }
}

async function togglePushSubscription() {
  const reg = state.swRegistration || (await navigator.serviceWorker.ready);
  const existing = await reg.pushManager.getSubscription();

  if (existing) {
    await apiJson('/api/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint: existing.endpoint }),
    });
    await existing.unsubscribe();
    showToast('Push notifications disabled');
    await refreshPushStatus();
    return;
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    showToast('Notification permission was not granted');
    await refreshPushStatus();
    return;
  }

  const { publicKey } = await apiJson('/api/push/vapid-key');
  const subscription = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey),
  });

  await apiJson('/api/push/subscribe', {
    method: 'POST',
    body: JSON.stringify({
      subscription: subscription.toJSON(),
      deviceLabel: navigator.userAgent.includes('Pixel') ? 'Google Pixel' : 'Relay Client',
    }),
  });
  showToast('Push notifications enabled');
  await refreshPushStatus();
}

// ==================== WebSocket Live Sync ====================

function setWsStatus(connected) {
  state.wsConnected = connected;
  els.wsStatus.classList.toggle('offline', !connected);
  const label = els.wsStatus.querySelector('.sync-label');
  if (label) label.textContent = connected ? 'Live' : 'Reconnecting';
}

function connectWebSocket() {
  disconnectWs();
  if (!state.authenticated) return;

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
  state.ws = ws;

  ws.addEventListener('open', () => {
    state.wsRetryMs = 1200;
    setWsStatus(true);
  });

  ws.addEventListener('message', (event) => {
    try {
      const payload = JSON.parse(event.data);
      handleServerEvent(payload);
    } catch {
      // ignore
    }
  });

  ws.addEventListener('close', () => {
    setWsStatus(false);
    if (!state.authenticated) return;
    state.wsReconnectTimer = setTimeout(() => {
      state.wsRetryMs = Math.min(state.wsRetryMs * 1.6, 15_000);
      connectWebSocket();
    }, state.wsRetryMs);
  });

  ws.addEventListener('error', () => {
    ws.close();
  });
}

function disconnectWs() {
  if (state.wsReconnectTimer) {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = null;
  }
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      // ignore
    }
    state.ws = null;
  }
}

function handleServerEvent(event) {
  if (event.type === 'new_messages') {
    const affected = new Set(event.affectedChatGuids || []);
    void refreshChats();

    if (state.activeChatGuid && affected.has(state.activeChatGuid)) {
      // Clear matched optimistic placeholders and refresh thread
      state.optimisticMessages = state.optimisticMessages.filter(
        (opt) => opt.chatGuid !== state.activeChatGuid
      );
      void refreshActiveMessages({ scrollToBottom: true, markRead: true });
    } else if (Array.isArray(event.messages)) {
      const incoming = event.messages.find((m) => !m.isFromMe);
      if (incoming) {
        showToast(`${incoming.senderName}: ${incoming.text || 'Sent an attachment'}`);
      }
    }
  } else if (event.type === 'read_state_updated') {
    const unreadMap = event.unreadCounts || {};
    let touched = false;
    for (const chat of state.chats) {
      if (Object.prototype.hasOwnProperty.call(unreadMap, chat.guid)) {
        chat.unreadCount = Number(unreadMap[chat.guid] || 0);
        touched = true;
      }
    }
    if (touched) {
      renderChatList();
    }
    void refreshChats();
    if (
      state.activeChatGuid &&
      Array.isArray(event.changedChatGuids) &&
      event.changedChatGuids.includes(state.activeChatGuid)
    ) {
      void refreshActiveMessages({ scrollToBottom: false, markRead: false });
    }
  } else if (event.type === 'app_update_available') {
    showToast(`Relay v${event.apkVersionName || event.bridgeVersion} update ready`);
  } else if (event.type === 'chat_updated') {
    void refreshChats();
    if (
      state.activeChatGuid &&
      Array.isArray(event.chatGuids) &&
      event.chatGuids.includes(state.activeChatGuid)
    ) {
      void refreshActiveMessages({ scrollToBottom: false, markRead: false });
    }
  }
}

// ==================== Chats & Messages ====================

async function refreshChats() {
  try {
    const scope = state.filter === 'filtered' ? 'filtered' : 'inbox';
    const data = await apiJson(`/api/chats?limit=80&scope=${scope}`);
    state.chats = data.chats || [];
    els.dbWarningBanner.classList.add('hidden');
    renderChatList();
  } catch (err) {
    els.dbWarningBanner.textContent = err.message;
    els.dbWarningBanner.classList.remove('hidden');
  }
}

function renderChatList() {
  const container = els.chatList;
  container.innerHTML = '';

  const filtered = state.chats.filter((chat) => {
    if (state.filter === 'known') return Boolean(chat.isKnownContact);
    if (state.filter === 'unread') return getEffectiveUnreadCount(chat) > 0;
    if (state.filter === 'iMessage') return chat.service === 'iMessage';
    if (state.filter === 'SMS') return chat.service === 'SMS' || chat.service === 'RCS';
    return true;
  });

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.textContent =
      state.filter === 'unread'
        ? 'You are all caught up.'
        : state.filter === 'filtered'
          ? 'No filtered spam or junk threads.'
          : state.filter === 'known'
            ? 'No known contact conversations found.'
            : 'No conversations found.';
    container.appendChild(empty);
    return;
  }

  for (const chat of filtered) {
    const unread = getEffectiveUnreadCount(chat);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chat-item';
    if (chat.guid === state.activeChatGuid) btn.classList.add('selected');
    if (unread > 0) btn.classList.add('unread');
    btn.dataset.chatGuid = chat.guid;

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.style.background = avatarStyleFor(chat.displayName);
    avatar.textContent = initialsFor(chat.displayName);

    const body = document.createElement('div');
    body.className = 'chat-item-body';

    const top = document.createElement('div');
    top.className = 'chat-item-top';

    const name = document.createElement('span');
    name.className = 'chat-name';
    name.textContent = chat.displayName;

    const time = document.createElement('span');
    time.className = 'chat-time';
    time.textContent = formatShortTime(chat.lastMessageDate);

    top.append(name, time);

    const bottom = document.createElement('div');
    bottom.className = 'chat-item-bottom';

    const preview = document.createElement('span');
    preview.className = 'chat-preview';
    const prefix = chat.lastMessageFromMe ? 'You: ' : '';
    preview.textContent = `${prefix}${chat.lastMessageText || 'Attachment'}`;

    const right = document.createElement('div');
    right.className = 'chat-meta-right';

    const dot = document.createElement('span');
    dot.className = `service-dot ${chat.service === 'SMS' || chat.service === 'RCS' ? 'sms' : ''}`;
    dot.title = chat.service;
    right.appendChild(dot);

    if (unread > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = unread > 99 ? '99+' : String(unread);
      right.appendChild(badge);
    }

    bottom.append(preview, right);
    body.append(top, bottom);
    btn.append(avatar, body);

    btn.addEventListener('click', () => {
      void openChat(chat.guid);
    });
    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const markRead = unread > 0;
      void syncChatReadState(chat.guid, markRead, chat.lastMessageDate);
      showToast(markRead ? 'Marked as read' : 'Marked as unread');
    });

    container.appendChild(btn);
  }
}

async function openChat(chatGuid, { pushMobileView = true } = {}) {
  state.activeChatGuid = chatGuid;
  if (pushMobileView) {
    els.appShell.dataset.mobileView = 'chat';
  }
  els.emptyChatState.classList.add('hidden');
  els.activeChatContainer.classList.remove('hidden');

  await refreshActiveMessages({ scrollToBottom: true, markRead: true });
  renderChatList();
  updateComposerUI();
}

async function refreshActiveMessages({ scrollToBottom = false, markRead = false } = {}) {
  if (!state.activeChatGuid) return;
  try {
    const data = await apiJson(
      `/api/chats/${encodeURIComponent(state.activeChatGuid)}/messages?limit=70`
    );
    state.activeChat = data.chat;
    state.messages = data.messages || [];
    state.hasMoreMessages = Boolean(data.hasMore);

    if (markRead) {
      const latestTs =
        state.messages.length > 0
          ? state.messages[state.messages.length - 1].date
          : data.chat?.lastMessageDate || Date.now();
      const activeInList = state.chats.find((c) => c.guid === state.activeChatGuid);
      if ((activeInList?.unreadCount || 0) > 0 || (data.chat?.unreadCount || 0) > 0) {
        void syncChatReadState(state.activeChatGuid, true, latestTs);
      }
    }

    renderThreadHeader();
    renderMessages();
    if (scrollToBottom) {
      scrollMessagesToBottom();
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function loadOlderMessages() {
  if (!state.activeChatGuid || state.messages.length === 0) return;
  const oldest = state.messages[0].rowId;
  const prevHeight = els.messagesScroll.scrollHeight;
  try {
    const data = await apiJson(
      `/api/chats/${encodeURIComponent(state.activeChatGuid)}/messages?limit=60&beforeRowId=${oldest}`
    );
    state.messages = [...(data.messages || []), ...state.messages];
    state.hasMoreMessages = Boolean(data.hasMore);
    renderMessages();
    els.messagesScroll.scrollTop = els.messagesScroll.scrollHeight - prevHeight;
  } catch (err) {
    showToast(err.message);
  }
}

function renderThreadHeader() {
  const chat = state.activeChat;
  if (!chat) return;

  els.threadAvatar.style.background = avatarStyleFor(chat.displayName);
  els.threadAvatar.textContent = initialsFor(chat.displayName);
  els.threadTitle.textContent = chat.displayName;

  if (chat.isGroup && chat.participants?.length > 0) {
    els.threadSubtitle.textContent = `${chat.participants.length} people · ${chat.participants
      .map((p) => p.displayName.split(' ')[0])
      .join(', ')}`;
  } else {
    els.threadSubtitle.textContent = chat.chatIdentifier || '';
  }

  const isSms = chat.service === 'SMS' || chat.service === 'RCS';
  els.threadServiceBadge.textContent = chat.service;
  els.threadServiceBadge.classList.toggle('sms', isSms);
  els.messageInput.placeholder = isSms ? `Text Message (${chat.service})` : 'iMessage';
  els.btnSend.classList.toggle('sms', isSms);
}

function renderMessages() {
  const list = els.messagesList;
  list.innerHTML = '';

  els.loadOlderWrap.classList.toggle('hidden', !state.hasMoreMessages);

  const combined = [
    ...state.messages,
    ...state.optimisticMessages.filter((m) => m.chatGuid === state.activeChatGuid),
  ];

  const isGroup = Boolean(state.activeChat?.isGroup);
  const lastOutgoingIdx = (() => {
    for (let i = combined.length - 1; i >= 0; i--) {
      if (combined[i].isFromMe) return i;
    }
    return -1;
  })();

  let prevMsg = null;

  combined.forEach((msg, index) => {
    const showTimeDivider =
      !prevMsg || msg.date - prevMsg.date > 20 * 60 * 1000;

    if (showTimeDivider && msg.date) {
      const divider = document.createElement('div');
      divider.className = 'time-divider';
      divider.textContent = formatDividerTime(msg.date);
      list.appendChild(divider);
    }

    const groupedWithPrev =
      Boolean(prevMsg) &&
      !showTimeDivider &&
      prevMsg.isFromMe === msg.isFromMe &&
      prevMsg.senderHandle === msg.senderHandle &&
      msg.date - prevMsg.date < 4 * 60 * 1000;

    const row = document.createElement('div');
    row.className = `msg-row ${msg.isFromMe ? 'from-me' : 'from-them'}`;
    if (groupedWithPrev) row.classList.add('grouped');
    if (msg.service === 'SMS' || msg.service === 'RCS') row.classList.add('sms');
    if (msg.optimistic) row.classList.add('optimistic');
    if (msg.reactions?.length > 0) row.classList.add('has-reactions');

    if (isGroup && !msg.isFromMe && !groupedWithPrev) {
      const label = document.createElement('div');
      label.className = 'msg-sender-label';
      label.textContent = msg.senderName;
      row.appendChild(label);
    }

    const bubbleWrap = document.createElement('div');
    bubbleWrap.className = 'bubble-wrap';

    // Attachments
    if (msg.attachments && msg.attachments.length > 0) {
      const attStack = document.createElement('div');
      attStack.className = 'att-stack';

      for (const att of msg.attachments) {
        if (att.isImage) {
          const imgBtn = document.createElement('button');
          imgBtn.type = 'button';
          imgBtn.className = 'att-image-btn';
          const img = document.createElement('img');
          img.className = 'att-image';
          img.src = att.url;
          img.alt = att.transferName || 'Photo attachment';
          img.loading = 'lazy';
          imgBtn.appendChild(img);
          imgBtn.addEventListener('click', () => openLightbox(att.url, att.transferName));
          attStack.appendChild(imgBtn);
        } else if (att.isVideo) {
          const video = document.createElement('video');
          video.className = 'att-video';
          video.src = att.url;
          video.controls = true;
          video.playsInline = true;
          attStack.appendChild(video);
        } else if (att.isAudio) {
          const audio = document.createElement('audio');
          audio.className = 'att-audio';
          audio.src = att.url;
          audio.controls = true;
          attStack.appendChild(audio);
        } else {
          const link = document.createElement('a');
          link.className = 'att-file-card';
          link.href = att.url;
          link.download = att.transferName || 'attachment';
          link.textContent = `📎 ${att.transferName} (${formatBytes(att.totalBytes)})`;
          attStack.appendChild(link);
        }
      }
      bubbleWrap.appendChild(attStack);
    }

    // Text bubble
    if (msg.text) {
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.textContent = msg.text;
      bubbleWrap.appendChild(bubble);
    }

    // Reactions / Tapbacks
    if (msg.reactions && msg.reactions.length > 0) {
      const strip = document.createElement('div');
      strip.className = 'reactions-strip';
      for (const reaction of msg.reactions) {
        const pill = document.createElement('span');
        pill.className = 'reaction-pill';
        pill.textContent = reaction.emoji;
        pill.title = `${reaction.senderName} reacted`;
        strip.appendChild(pill);
      }
      bubbleWrap.appendChild(strip);
    }

    row.appendChild(bubbleWrap);

    // Receipt under latest outgoing message
    if (index === lastOutgoingIdx && msg.isFromMe) {
      const receipt = document.createElement('div');
      receipt.className = 'msg-receipt';
      if (msg.optimistic) {
        receipt.textContent = 'Sending via Mac…';
      } else if (msg.errorCode) {
        receipt.textContent = 'Not Delivered';
      } else if (msg.dateRead) {
        receipt.textContent = `Read ${formatShortTime(msg.dateRead)}`;
      } else if (msg.isDelivered) {
        receipt.textContent = 'Delivered';
      } else if (msg.isSent) {
        receipt.textContent = 'Sent';
      }
      if (receipt.textContent) row.appendChild(receipt);
    }

    list.appendChild(row);
    prevMsg = msg;
  });
}

function scrollMessagesToBottom() {
  requestAnimationFrame(() => {
    els.messagesScroll.scrollTop = els.messagesScroll.scrollHeight;
  });
}

// ==================== Sending Messages & Attachments ====================

function updateComposerUI() {
  const hasText = els.messageInput.value.trim().length > 0;
  const hasFile = Boolean(state.pendingFile);
  els.btnSend.disabled = state.sending || (!hasText && !hasFile) || !state.activeChatGuid;
}

function clearPendingAttachment() {
  state.pendingFile = null;
  if (state.pendingPreviewUrl) {
    URL.revokeObjectURL(state.pendingPreviewUrl);
    state.pendingPreviewUrl = null;
  }
  els.fileInput.value = '';
  els.attachmentPreview.classList.add('hidden');
  els.attachmentThumb.classList.add('hidden');
  updateComposerUI();
}

function autoResizeTextarea() {
  const ta = els.messageInput;
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 132)}px`;
}

async function handleSendSubmit(event) {
  event.preventDefault();
  if (!state.activeChatGuid || state.sending) return;

  const text = els.messageInput.value.trim();
  const file = state.pendingFile;
  if (!text && !file) return;

  state.sending = true;
  updateComposerUI();

  const chatGuid = state.activeChatGuid;
  const service = state.activeChat?.service || 'iMessage';

  // Show immediate optimistic bubble
  const optimisticId = `opt-${Date.now()}`;
  state.optimisticMessages.push({
    rowId: Number.MAX_SAFE_INTEGER,
    guid: optimisticId,
    chatGuid,
    text: text || (file ? `Sending ${file.name}…` : ''),
    isFromMe: true,
    senderHandle: 'me',
    senderName: 'Me',
    service,
    date: Date.now(),
    attachments: [],
    reactions: [],
    optimistic: true,
  });

  els.messageInput.value = '';
  autoResizeTextarea();
  renderMessages();
  scrollMessagesToBottom();

  try {
    if (file) {
      const res = await fetch('/api/messages/send-attachment', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'x-chat-guid': encodeURIComponent(chatGuid),
          'x-filename': encodeURIComponent(file.name),
          'x-caption': encodeURIComponent(text),
        },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to send attachment');
      clearPendingAttachment();
    } else {
      await apiJson('/api/messages/send', {
        method: 'POST',
        body: JSON.stringify({ chatGuid, text }),
      });
    }

    // Fallback refresh in case WS update is slightly delayed
    setTimeout(() => {
      state.optimisticMessages = state.optimisticMessages.filter((m) => m.guid !== optimisticId);
      void refreshActiveMessages({ scrollToBottom: true });
      void refreshChats();
    }, 900);
  } catch (err) {
    state.optimisticMessages = state.optimisticMessages.filter((m) => m.guid !== optimisticId);
    renderMessages();
    els.messageInput.value = text;
    autoResizeTextarea();
    showToast(err.message);
  } finally {
    state.sending = false;
    updateComposerUI();
  }
}

// ==================== Search ====================

async function runSearch(query) {
  const q = query.trim();
  els.btnClearSearch.classList.toggle('hidden', !q);
  if (!q) {
    els.searchResults.classList.add('hidden');
    els.chatList.classList.remove('hidden');
    return;
  }

  try {
    const { results } = await apiJson(`/api/search?q=${encodeURIComponent(q)}`);
    els.chatList.classList.add('hidden');
    els.searchResults.classList.remove('hidden');
    els.searchResults.innerHTML = '';

    if (!results || results.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'list-empty';
      empty.textContent = `No messages matching "${q}"`;
      els.searchResults.appendChild(empty);
      return;
    }

    for (const hit of results) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chat-item';

      const avatar = document.createElement('div');
      avatar.className = 'avatar';
      avatar.style.background = avatarStyleFor(hit.chatDisplayName);
      avatar.textContent = initialsFor(hit.chatDisplayName);

      const body = document.createElement('div');
      body.className = 'chat-item-body';

      const top = document.createElement('div');
      top.className = 'chat-item-top';
      const name = document.createElement('span');
      name.className = 'chat-name';
      name.textContent = hit.chatDisplayName;
      const time = document.createElement('span');
      time.className = 'chat-time';
      time.textContent = formatShortTime(hit.date);
      top.append(name, time);

      const preview = document.createElement('span');
      preview.className = 'chat-preview';
      preview.textContent = `${hit.isFromMe ? 'You: ' : ''}${hit.text}`;

      body.append(top, preview);
      btn.append(avatar, body);

      btn.addEventListener('click', () => {
        els.searchInput.value = '';
        els.btnClearSearch.classList.add('hidden');
        els.searchResults.classList.add('hidden');
        els.chatList.classList.remove('hidden');
        void openChat(hit.chatGuid);
      });

      els.searchResults.appendChild(btn);
    }
  } catch (err) {
    showToast(err.message);
  }
}

// ==================== Modals & Lightbox ====================

function openModal(id) {
  const el = $(id);
  if (el) el.classList.remove('hidden');
}

function closeModal(id) {
  const el = $(id);
  if (el) el.classList.add('hidden');
}

async function openSettingsModal() {
  openModal('modal-settings');
  void refreshPushStatus();

  try {
    const [diag, qr] = await Promise.all([
      apiJson('/api/diagnostics'),
      apiJson('/api/pairing-qr'),
    ]);

    els.settingsQrImg.src = qr.qrDataUrl;
    els.settingsQrImg.classList.remove('hidden');
    els.settingsPairUrl.textContent = qr.pairUrl;
    els.btnCopyPair.dataset.pairUrl = qr.pairUrl;

    const rows = [
      ['Bridge Mode', diag.mode === 'demo' ? 'Demo Simulator' : 'macOS Live'],
      ['Messages DB', diag.chatDbReadable ? 'Connected (read-only)' : diag.chatDbError || 'Unavailable'],
      ['Conversations', `${diag.totalChats} chats · ${diag.totalMessages} messages`],
      ['Contacts', `${diag.contactsLoaded} loaded (${diag.contactsSource})`],
      ['Live Clients', `${diag.connectedClients} WebSocket · ${diag.pushSubscribers} Push`],
      ['Host Runtime', `${diag.platform} · Node ${diag.nodeVersion}`],
    ];

    els.diagnosticsGrid.innerHTML = '';
    for (const [label, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      els.diagnosticsGrid.append(dt, dd);
    }
  } catch (err) {
    showToast(err.message);
  }
}

function openLightbox(url, caption) {
  els.lightboxImg.src = url;
  els.lightboxCaption.textContent = caption || 'Attachment';
  els.lightboxDownload.href = url;
  els.lightboxDownload.download = caption || 'attachment';
  els.lightbox.classList.remove('hidden');
}

function closeLightbox() {
  els.lightbox.classList.add('hidden');
  els.lightboxImg.src = '';
}

// ==================== Event Wiring ====================

function bindEvents() {
  // Pairing form
  els.pairForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.pairError.classList.add('hidden');
    els.pairSubmitBtn.disabled = true;
    try {
      await apiJson('/api/auth/pair', {
        method: 'POST',
        body: JSON.stringify({ token: els.pairTokenInput.value.trim() }),
      });
      els.pairTokenInput.value = '';
      await enterApp();
    } catch (err) {
      els.pairError.textContent = err.message;
      els.pairError.classList.remove('hidden');
    } finally {
      els.pairSubmitBtn.disabled = false;
    }
  });

  els.demoEnterBtn.addEventListener('click', async () => {
    try {
      await apiJson('/api/auth/demo-login', { method: 'POST', body: '{}' });
      await enterApp();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Filters
  document.querySelectorAll('.filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const prevFilter = state.filter;
      document.querySelectorAll('.filter-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.filter = chip.dataset.filter || 'all';
      if (prevFilter === 'filtered' || state.filter === 'filtered') {
        void refreshChats();
      } else {
        renderChatList();
      }
    });
  });

  // Search
  els.searchInput.addEventListener('input', () => {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      void runSearch(els.searchInput.value);
    }, 180);
  });

  els.btnClearSearch.addEventListener('click', () => {
    els.searchInput.value = '';
    void runSearch('');
    els.searchInput.focus();
  });

  // Navigation
  els.btnBackInbox.addEventListener('click', () => {
    els.appShell.dataset.mobileView = 'inbox';
  });

  els.btnLoadOlder.addEventListener('click', () => {
    void loadOlderMessages();
  });

  // Composer
  els.composerForm.addEventListener('submit', (e) => void handleSendSubmit(e));
  els.messageInput.addEventListener('input', () => {
    autoResizeTextarea();
    updateComposerUI();
  });
  els.messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 780) {
      e.preventDefault();
      if (!els.btnSend.disabled) {
        els.composerForm.requestSubmit();
      }
    }
  });

  els.btnAttach.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', () => {
    const file = els.fileInput.files?.[0];
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      showToast('Files must be under 25 MB');
      els.fileInput.value = '';
      return;
    }
    state.pendingFile = file;
    els.attachmentName.textContent = file.name;
    els.attachmentSize.textContent = formatBytes(file.size);
    els.attachmentPreview.classList.remove('hidden');
    if (file.type.startsWith('image/')) {
      if (state.pendingPreviewUrl) URL.revokeObjectURL(state.pendingPreviewUrl);
      state.pendingPreviewUrl = URL.createObjectURL(file);
      els.attachmentThumb.src = state.pendingPreviewUrl;
      els.attachmentThumb.classList.remove('hidden');
    } else {
      els.attachmentThumb.classList.add('hidden');
    }
    updateComposerUI();
  });
  els.btnRemoveAttachment.addEventListener('click', clearPendingAttachment);

  // Demo incoming button
  els.btnSimulateIncoming.addEventListener('click', async () => {
    if (!state.activeChatGuid) return;
    try {
      await apiJson('/api/demo/simulate-incoming', {
        method: 'POST',
        body: JSON.stringify({ chatGuid: state.activeChatGuid }),
      });
    } catch (err) {
      showToast(err.message);
    }
  });

  // New message modal
  const openNewMessage = () => {
    els.newMsgError.classList.add('hidden');
    openModal('modal-new-message');
    els.newRecipientInput.focus();
  };
  els.btnNewMessage.addEventListener('click', openNewMessage);
  els.btnEmptyNew.addEventListener('click', openNewMessage);

  els.modalNewMessage.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      els.modalNewMessage
        .querySelectorAll('.seg-btn')
        .forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.newMessageService = btn.dataset.service || 'iMessage';
    });
  });

  els.newMessageForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.newMsgError.classList.add('hidden');
    const recipient = els.newRecipientInput.value.trim();
    const text = els.newBodyInput.value.trim();
    if (!recipient || !text) return;

    els.btnSubmitNewMsg.disabled = true;
    try {
      const result = await apiJson('/api/messages/send', {
        method: 'POST',
        body: JSON.stringify({
          recipient,
          service: state.newMessageService,
          text,
        }),
      });
      els.newRecipientInput.value = '';
      els.newBodyInput.value = '';
      closeModal('modal-new-message');
      showToast('Message sent via Mac');
      setTimeout(async () => {
        await refreshChats();
        if (result.chatGuid) {
          await openChat(result.chatGuid);
        }
      }, 600);
    } catch (err) {
      els.newMsgError.textContent = err.message;
      els.newMsgError.classList.remove('hidden');
    } finally {
      els.btnSubmitNewMsg.disabled = false;
    }
  });

  // Settings modal
  els.btnSettings.addEventListener('click', () => void openSettingsModal());
  els.btnTogglePush.addEventListener('click', () => void togglePushSubscription());
  els.btnTestPush.addEventListener('click', async () => {
    try {
      const res = await apiJson('/api/push/test', { method: 'POST', body: '{}' });
      showToast(
        res.sent > 0
          ? 'Test notification dispatched to your Pixel'
          : 'No active push subscription found'
      );
    } catch (err) {
      showToast(err.message);
    }
  });

  els.themeSegmented.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => applyTheme(btn.dataset.theme || 'system'));
  });

  els.btnCopyPair.addEventListener('click', async () => {
    const url = els.btnCopyPair.dataset.pairUrl;
    if (!url) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(url);
        showToast('Pairing link copied');
        return;
      }
      throw new Error('fallback');
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        showToast(ok ? 'Pairing link copied' : 'Copy failed — select link manually');
      } catch {
        showToast('Copy failed — select link manually');
      }
    }
  });

  els.btnLogout.addEventListener('click', async () => {
    await apiJson('/api/auth/logout', { method: 'POST', body: '{}' }).catch(() => {});
    closeModal('modal-settings');
    handleUnauthorized();
  });

  // Modal close buttons & backdrop clicks
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  // Lightbox
  els.btnCloseLightbox.addEventListener('click', closeLightbox);
  els.lightbox.addEventListener('click', (e) => {
    if (e.target === els.lightbox) closeLightbox();
  });

  // Global keyboard & visibility sync
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeLightbox();
      closeModal('modal-new-message');
      closeModal('modal-settings');
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authenticated) {
      void refreshChats();
      if (state.activeChatGuid) void refreshActiveMessages({ scrollToBottom: false });
      if (!state.wsConnected) connectWebSocket();
    }
  });

  window.addEventListener('online', () => {
    if (state.authenticated) {
      connectWebSocket();
      void refreshChats();
    }
  });
}

void bootstrap();
