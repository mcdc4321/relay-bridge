package com.relay.bridge.ui

import android.app.Application
import android.net.Uri
import android.provider.OpenableColumns
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.relay.bridge.BuildConfig
import com.relay.bridge.RelayApp
import com.relay.bridge.data.AppUpdateInfo
import com.relay.bridge.data.BridgeDiagnostics
import com.relay.bridge.data.ChatSummary
import com.relay.bridge.data.MessageItem
import com.relay.bridge.data.PreferencesStore
import com.relay.bridge.data.RelayEventBus
import com.relay.bridge.data.RelayWsEvent
import com.relay.bridge.data.SearchHit
import com.relay.bridge.service.ApkInstaller
import com.relay.bridge.service.NotificationHelper
import com.relay.bridge.service.RelaySyncService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File

data class RelayUiState(
    val isPaired: Boolean = false,
    val serverUrl: String = "",
    val backupServerUrls: List<String> = emptyList(),
    val themeMode: String = "system",
    val backgroundSyncEnabled: Boolean = true,
    val isPairingBusy: Boolean = false,
    val pairingError: String? = null,
    val isUpdatingServerUrl: Boolean = false,
    val updateServerUrlError: String? = null,
    val chats: List<ChatSummary> = emptyList(),
    val isLoadingChats: Boolean = false,
    val chatsError: String? = null,
    val activeFilter: String = "all",
    val searchQuery: String = "",
    val searchResults: List<SearchHit> = emptyList(),
    val isSearching: Boolean = false,
    val readMarkers: Map<String, Long> = emptyMap(),
    val localForceUnread: Set<String> = emptySet(),
    val activeChatGuid: String? = null,
    val activeChat: ChatSummary? = null,
    val messages: List<MessageItem> = emptyList(),
    val optimisticMessages: List<MessageItem> = emptyList(),
    val hasMoreMessages: Boolean = false,
    val isLoadingMessages: Boolean = false,
    val isLoadingOlderMessages: Boolean = false,
    val isSending: Boolean = false,
    val replyingTo: MessageItem? = null,
    val diagnostics: BridgeDiagnostics? = null,
    val updateInfo: AppUpdateInfo? = null,
    val isCheckingUpdate: Boolean = false,
    val isDownloadingUpdate: Boolean = false,
    val updateDownloadProgress: Float = 0f,
    val pendingInstallApkPath: String? = null,
    val toastMessage: String? = null,
) {
    val hasApkUpdate: Boolean
        get() = updateInfo != null &&
            updateInfo.apkReady &&
            updateInfo.apkVersionCode > BuildConfig.VERSION_CODE

    val isUsingLanOnlyUrl: Boolean
        get() = PreferencesStore.isPrivateLanUrl(serverUrl)
}

class RelayViewModel(application: Application) : AndroidViewModel(application) {
    private val app: RelayApp = RelayApp.instance
    private val prefs = app.preferences
    private val api = app.apiClient

    private val _uiState = MutableStateFlow(
        RelayUiState(
            isPaired = prefs.isPaired,
            serverUrl = prefs.serverUrl,
            backupServerUrls = prefs.getBackupServerUrls(),
            themeMode = prefs.themeMode,
            backgroundSyncEnabled = prefs.backgroundSyncEnabled,
            readMarkers = prefs.getReadMarkers(),
        )
    )
    val uiState: StateFlow<RelayUiState> = _uiState.asStateFlow()
    val isLiveConnected: StateFlow<Boolean> = RelayEventBus.isLiveConnected

    private var searchJob: Job? = null
    private var refreshChatsJob: Job? = null
    private var activeMessagesJob: Job? = null

    init {
        if (prefs.serverUrl.isNotBlank()) {
            RelayEventBus.setActiveServerUrl(prefs.serverUrl)
        }
        viewModelScope.launch {
            RelayEventBus.events.collect { event ->
                handleWsEvent(event)
            }
        }
        viewModelScope.launch {
            RelayEventBus.activeServerUrl.collect { activeUrl ->
                if (activeUrl.isNotBlank() && activeUrl != _uiState.value.serverUrl) {
                    _uiState.update {
                        it.copy(
                            serverUrl = activeUrl,
                            backupServerUrls = prefs.getBackupServerUrls(),
                        )
                    }
                    RelaySyncService.reconnect(app)
                }
            }
        }
        if (prefs.isPaired) {
            refreshChats()
            refreshDiagnosticsAndEndpointsSilently()
            fetchUpdateStatusSilently()
            RelaySyncService.start(app)
        }
    }

    private fun refreshDiagnosticsAndEndpointsSilently() {
        if (!prefs.isPaired) return
        viewModelScope.launch {
            val diag = runCatching { api.getDiagnostics() }.getOrNull() ?: return@launch
            _uiState.update {
                it.copy(
                    diagnostics = diag,
                    serverUrl = prefs.serverUrl,
                    backupServerUrls = prefs.getBackupServerUrls(),
                )
            }
            val upgraded = runCatching { api.tryAutoUpgradeFromLan() }.getOrNull()
            if (upgraded != null) {
                _uiState.update {
                    it.copy(
                        serverUrl = upgraded,
                        backupServerUrls = prefs.getBackupServerUrls(),
                        toastMessage = "Switched to Tailscale ($upgraded) so Relay works anywhere",
                    )
                }
                RelaySyncService.reconnect(app)
            }
        }
    }

    private fun handleWsEvent(event: RelayWsEvent) {
        when (event) {
            is RelayWsEvent.NewMessages -> {
                refreshChats(silent = true)
                val currentGuid = _uiState.value.activeChatGuid
                if (currentGuid != null && event.affectedChatGuids.contains(currentGuid)) {
                    _uiState.update {
                        it.copy(optimisticMessages = it.optimisticMessages.filterNot { m -> m.chatGuid == currentGuid })
                    }
                    refreshActiveMessages(silent = true, markRead = true)
                }
            }
            is RelayWsEvent.ReadStateUpdated -> {
                for ((guid, count) in event.unreadCounts) {
                    if (count > 0) {
                        prefs.clearChatReadMarker(guid)
                    }
                }
                val changedSet = event.changedChatGuids.toSet()
                _uiState.update { state ->
                    val updatedChats = state.chats.map { chat ->
                        val nextCount = event.unreadCounts[chat.guid]
                        if (nextCount != null) chat.copy(unreadCount = nextCount) else chat
                    }
                    state.copy(
                        chats = updatedChats,
                        readMarkers = prefs.getReadMarkers(),
                        localForceUnread = state.localForceUnread - changedSet,
                    )
                }
                refreshChats(silent = true)
                val currentGuid = _uiState.value.activeChatGuid
                if (currentGuid != null && changedSet.contains(currentGuid)) {
                    refreshActiveMessages(silent = true, markRead = false)
                }
            }
            is RelayWsEvent.ChatUpdated -> {
                refreshChats(silent = true)
                val currentGuid = _uiState.value.activeChatGuid
                if (currentGuid != null && event.chatGuids.contains(currentGuid)) {
                    refreshActiveMessages(silent = true, markRead = false)
                }
            }
            is RelayWsEvent.AppUpdateAvailable -> {
                fetchUpdateStatusSilently()
            }
            is RelayWsEvent.Connected -> {
                api.ingestEndpoints(event.endpoints)
                _uiState.update {
                    it.copy(
                        serverUrl = prefs.serverUrl,
                        backupServerUrls = prefs.getBackupServerUrls(),
                        chatsError = null,
                    )
                }
                refreshChats(silent = true)
                fetchUpdateStatusSilently()
            }
        }
    }

    fun clearToast() {
        _uiState.update { it.copy(toastMessage = null) }
    }

    fun notifyCopied() {
        showToast("Copied to clipboard")
    }

    private fun showToast(msg: String) {
        _uiState.update { it.copy(toastMessage = msg) }
    }

    fun clearUpdateServerUrlError() {
        _uiState.update { it.copy(updateServerUrlError = null) }
    }

    fun updateServerUrl(rawInput: String, onSuccess: () -> Unit) {
        val (cleanUrl, extractedToken) = PreferencesStore.parsePairingInput(rawInput, "")
        if (cleanUrl.isBlank()) {
            _uiState.update {
                it.copy(updateServerUrlError = "Enter your Mac's Tailscale URL (e.g. https://macbook-pro....ts.net) or Tailscale IP (100.x.y.z)")
            }
            return
        }
        val tokenToUse = extractedToken.ifBlank { prefs.authToken }
        if (tokenToUse.isBlank()) {
            _uiState.update {
                it.copy(updateServerUrlError = "Missing pairing token. Paste a full pairing link or sign out and pair again.")
            }
            return
        }

        _uiState.update { it.copy(isUpdatingServerUrl = true, updateServerUrlError = null) }
        viewModelScope.launch {
            try {
                val diag = api.testConnection(cleanUrl, tokenToUse)
                prefs.authToken = tokenToUse
                prefs.promoteServerUrl(cleanUrl)
                api.ingestEndpoints(diag.endpoints)
                val upgraded = runCatching { api.tryAutoUpgradeFromLan() }.getOrNull()
                val activeUrl = upgraded ?: prefs.serverUrl
                RelayEventBus.setActiveServerUrl(activeUrl)
                _uiState.update {
                    it.copy(
                        serverUrl = activeUrl,
                        backupServerUrls = prefs.getBackupServerUrls(),
                        diagnostics = diag,
                        chatsError = null,
                        isUpdatingServerUrl = false,
                        updateServerUrlError = null,
                        toastMessage = "Connected to $activeUrl",
                    )
                }
                RelaySyncService.reconnect(app)
                refreshChats()
                fetchUpdateStatusSilently()
                onSuccess()
            } catch (e: Exception) {
                val hint = formatConnectionError(e.message, cleanUrl)
                _uiState.update {
                    it.copy(
                        isUpdatingServerUrl = false,
                        updateServerUrlError = hint,
                    )
                }
            }
        }
    }

    fun pairWithBridge(rawUrl: String, rawToken: String) {
        val (cleanUrl, cleanToken) = PreferencesStore.parsePairingInput(rawUrl, rawToken)
        if (cleanUrl.isBlank()) {
            _uiState.update { it.copy(pairingError = "Enter your Mac's Tailscale URL (e.g. https://macbook-pro....ts.net)") }
            return
        }
        if (cleanToken.isBlank()) {
            _uiState.update { it.copy(pairingError = "Enter your Pairing Token from Mac Terminal") }
            return
        }

        _uiState.update { it.copy(isPairingBusy = true, pairingError = null) }
        viewModelScope.launch {
            try {
                val diag = api.testConnection(cleanUrl, cleanToken)
                prefs.saveCredentials(cleanUrl, cleanToken)
                api.ingestEndpoints(diag.endpoints)
                val upgraded = runCatching { api.tryAutoUpgradeFromLan() }.getOrNull()
                val activeUrl = upgraded ?: cleanUrl
                RelayEventBus.setActiveServerUrl(activeUrl)
                _uiState.update {
                    it.copy(
                        isPaired = true,
                        serverUrl = activeUrl,
                        backupServerUrls = prefs.getBackupServerUrls(),
                        isPairingBusy = false,
                        pairingError = null,
                        diagnostics = diag,
                        toastMessage = if (upgraded != null) {
                            "Connected & upgraded to Tailscale ($upgraded)"
                        } else {
                            "Connected to Mac Bridge"
                        },
                    )
                }
                RelaySyncService.start(app)
                refreshChats()
                fetchUpdateStatusSilently()
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isPairingBusy = false,
                        pairingError = formatConnectionError(e.message, cleanUrl),
                    )
                }
            }
        }
    }

    fun signOut() {
        RelaySyncService.stop(app)
        prefs.clearCredentials()
        RelayEventBus.setActiveServerUrl("")
        RelayEventBus.foregroundChatGuid = null
        _uiState.update {
            RelayUiState(
                isPaired = false,
                themeMode = prefs.themeMode,
                backgroundSyncEnabled = prefs.backgroundSyncEnabled,
            )
        }
    }

    fun setThemeMode(mode: String) {
        prefs.themeMode = mode
        _uiState.update { it.copy(themeMode = mode) }
    }

    fun setBackgroundSyncEnabled(enabled: Boolean) {
        prefs.backgroundSyncEnabled = enabled
        _uiState.update { it.copy(backgroundSyncEnabled = enabled) }
        if (enabled) {
            RelaySyncService.start(app)
            showToast("Background sync & notifications enabled")
        } else {
            RelaySyncService.stop(app)
            showToast("Background sync paused")
        }
    }

    fun setFilter(filter: String) {
        val prev = _uiState.value.activeFilter
        _uiState.update { it.copy(activeFilter = filter) }
        if (prev == "filtered" || filter == "filtered") {
            refreshChats()
        }
    }

    fun setSearchQuery(query: String) {
        _uiState.update { it.copy(searchQuery = query) }
        searchJob?.cancel()
        val trimmed = query.trim()
        if (trimmed.isEmpty()) {
            _uiState.update { it.copy(searchResults = emptyList(), isSearching = false) }
            return
        }
        searchJob = viewModelScope.launch {
            delay(220)
            _uiState.update { it.copy(isSearching = true) }
            try {
                val hits = api.searchMessages(trimmed)
                _uiState.update { it.copy(searchResults = hits, isSearching = false) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update { it.copy(isSearching = false, toastMessage = e.message) }
            }
        }
    }

    fun refreshChats(silent: Boolean = false) {
        if (!prefs.isPaired) return
        if (!silent) _uiState.update { it.copy(isLoadingChats = true) }
        val scope = if (_uiState.value.activeFilter == "filtered") "filtered" else "inbox"
        refreshChatsJob?.cancel()
        refreshChatsJob = viewModelScope.launch {
            if (silent) delay(120)
            try {
                val chats = api.getChats(limit = 80, scope = scope)
                _uiState.update {
                    it.copy(
                        chats = chats,
                        serverUrl = prefs.serverUrl,
                        backupServerUrls = prefs.getBackupServerUrls(),
                        isLoadingChats = false,
                        chatsError = null,
                        readMarkers = prefs.getReadMarkers(),
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isLoadingChats = false,
                        chatsError = formatConnectionError(e.message, prefs.serverUrl),
                    )
                }
            }
        }
    }

    private fun formatConnectionError(rawMessage: String?, targetUrl: String): String {
        val msg = rawMessage.orEmpty()
        val isNetworkFailure = msg.contains("failed to connect", ignoreCase = true) ||
            msg.contains("Unable to resolve host", ignoreCase = true) ||
            msg.contains("timeout", ignoreCase = true) ||
            msg.contains("timed out", ignoreCase = true) ||
            msg.contains("EHOSTUNREACH", ignoreCase = true) ||
            msg.contains("ENETUNREACH", ignoreCase = true)

        if (!isNetworkFailure && msg.isNotBlank()) {
            return msg
        }

        if (PreferencesStore.isPrivateLanUrl(targetUrl)) {
            return "Can't reach Mac at $targetUrl from this network (home Wi-Fi address only). Tap \"Change Bridge URL\" to enter your Mac's Tailscale address (https://...ts.net) so Relay works anywhere."
        }
        return "Can't reach Mac at $targetUrl. Make sure Tailscale is switched ON on your Pixel and your Mac is awake with Relay running."
    }

    fun openChat(chatGuid: String) {
        RelayEventBus.foregroundChatGuid = chatGuid
        NotificationHelper.cancelChatNotification(app, chatGuid)
        val existingSummary = _uiState.value.chats.find { it.guid == chatGuid }
        val wasUnread = (existingSummary?.unreadCount ?: 0) > 0 ||
            _uiState.value.localForceUnread.contains(chatGuid)
        _uiState.update { state ->
            state.copy(
                activeChatGuid = chatGuid,
                activeChat = existingSummary ?: state.activeChat,
                chats = state.chats.map { chat ->
                    if (chat.guid == chatGuid) chat.copy(unreadCount = 0) else chat
                },
                localForceUnread = state.localForceUnread - chatGuid,
                messages = if (state.activeChatGuid == chatGuid) state.messages else emptyList(),
                isLoadingMessages = true,
                isLoadingOlderMessages = false,
                replyingTo = null,
                searchQuery = "",
                searchResults = emptyList(),
            )
        }
        refreshActiveMessages(silent = false, markRead = true, forceSyncRead = wasUnread)
    }

    fun closeChat() {
        RelayEventBus.foregroundChatGuid = null
        _uiState.update {
            it.copy(
                activeChatGuid = null,
                activeChat = null,
                messages = emptyList(),
                isLoadingOlderMessages = false,
                replyingTo = null,
            )
        }
        refreshChats(silent = true)
    }

    fun toggleChatReadState(chatGuid: String, markRead: Boolean) {
        val existing = _uiState.value.chats.find { it.guid == chatGuid }
        val latestTs = existing?.lastMessageDate?.takeIf { it > 0L } ?: System.currentTimeMillis()
        if (markRead) {
            NotificationHelper.cancelChatNotification(app, chatGuid)
        } else {
            prefs.clearChatReadMarker(chatGuid)
        }
        _uiState.update { state ->
            state.copy(
                chats = state.chats.map { chat ->
                    if (chat.guid == chatGuid) {
                        chat.copy(unreadCount = if (markRead) 0 else maxOf(1, chat.unreadCount))
                    } else chat
                },
                readMarkers = prefs.getReadMarkers(),
                localForceUnread = if (markRead) state.localForceUnread - chatGuid else state.localForceUnread + chatGuid,
            )
        }
        showToast(if (markRead) "Marked as read" else "Marked as unread")
        viewModelScope.launch {
            try {
                val serverSynced = api.setChatReadState(
                    chatGuid = chatGuid,
                    read = markRead,
                    upToTimestamp = latestTs,
                )
                if (serverSynced) {
                    prefs.clearChatReadMarker(chatGuid)
                    _uiState.update {
                        it.copy(
                            readMarkers = prefs.getReadMarkers(),
                            localForceUnread = it.localForceUnread - chatGuid,
                        )
                    }
                } else if (markRead) {
                    prefs.markChatRead(chatGuid, latestTs)
                    _uiState.update { it.copy(readMarkers = prefs.getReadMarkers()) }
                }
            } catch (e: Exception) {
                showToast(e.message ?: "Could not sync read status")
            }
        }
    }

    fun markActiveChatUnread() {
        val guid = _uiState.value.activeChatGuid ?: return
        val latestTs = _uiState.value.messages.lastOrNull()?.date
            ?: _uiState.value.activeChat?.lastMessageDate
            ?: System.currentTimeMillis()
        prefs.clearChatReadMarker(guid)
        RelayEventBus.foregroundChatGuid = null
        _uiState.update { state ->
            state.copy(
                activeChatGuid = null,
                activeChat = null,
                messages = emptyList(),
                replyingTo = null,
                chats = state.chats.map { chat ->
                    if (chat.guid == guid) chat.copy(unreadCount = maxOf(1, chat.unreadCount)) else chat
                },
                readMarkers = prefs.getReadMarkers(),
                localForceUnread = state.localForceUnread + guid,
            )
        }
        showToast("Marked as unread")
        viewModelScope.launch {
            try {
                val serverSynced = api.setChatReadState(
                    chatGuid = guid,
                    read = false,
                    upToTimestamp = latestTs,
                )
                if (serverSynced) {
                    _uiState.update { it.copy(localForceUnread = it.localForceUnread - guid) }
                }
            } catch (e: Exception) {
                showToast(e.message ?: "Could not sync unread status")
            }
        }
    }

    fun startReply(message: MessageItem) {
        _uiState.update { it.copy(replyingTo = message) }
    }

    fun cancelReply() {
        _uiState.update { it.copy(replyingTo = null) }
    }

    fun reactToMessage(message: MessageItem, reactionType: String, emoji: String) {
        val guid = _uiState.value.activeChatGuid ?: return
        viewModelScope.launch {
            try {
                api.sendReaction(
                    chatGuid = guid,
                    targetGuid = message.guid,
                    targetText = message.text.ifBlank {
                        if (message.attachments.isNotEmpty()) "an attachment" else ""
                    },
                    reactionType = reactionType,
                    emoji = emoji,
                )
                showToast("Sent $emoji reaction")
                delay(700)
                refreshActiveMessages(silent = true, markRead = false)
                refreshChats(silent = true)
            } catch (e: Exception) {
                showToast(e.message ?: "Failed to send reaction")
            }
        }
    }

    fun refreshActiveMessages(
        silent: Boolean = false,
        markRead: Boolean = false,
        forceSyncRead: Boolean = false,
    ) {
        val guid = _uiState.value.activeChatGuid ?: return
        if (!silent) _uiState.update { it.copy(isLoadingMessages = true) }
        activeMessagesJob?.cancel()
        activeMessagesJob = viewModelScope.launch {
            try {
                val page = api.getMessages(guid, limit = 70)
                val latestTs = page.messages.lastOrNull()?.date
                    ?: page.chat.lastMessageDate.takeIf { it > 0L }
                    ?: System.currentTimeMillis()
                _uiState.update {
                    if (it.activeChatGuid != guid) it
                    else it.copy(
                        activeChat = page.chat,
                        messages = page.messages,
                        hasMoreMessages = page.hasMore,
                        isLoadingMessages = false,
                    )
                }
                if (markRead && (forceSyncRead || page.chat.unreadCount > 0)) {
                    NotificationHelper.cancelChatNotification(app, guid)
                    val serverSynced = runCatching {
                        api.setChatReadState(
                            chatGuid = guid,
                            read = true,
                            upToTimestamp = latestTs,
                        )
                    }.getOrDefault(false)
                    if (serverSynced) {
                        prefs.clearChatReadMarker(guid)
                    } else {
                        prefs.markChatRead(guid, latestTs)
                    }
                    _uiState.update { state ->
                        state.copy(
                            readMarkers = prefs.getReadMarkers(),
                            localForceUnread = state.localForceUnread - guid,
                            chats = state.chats.map { c ->
                                if (c.guid == guid) c.copy(unreadCount = 0) else c
                            },
                        )
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _uiState.update { it.copy(isLoadingMessages = false, toastMessage = e.message) }
            }
        }
    }

    fun loadOlderMessages() {
        val state = _uiState.value
        val guid = state.activeChatGuid ?: return
        if (state.isLoadingOlderMessages) return
        val oldestId = state.messages.firstOrNull()?.rowId ?: return
        _uiState.update { it.copy(isLoadingOlderMessages = true) }
        viewModelScope.launch {
            try {
                val page = api.getMessages(guid, limit = 60, beforeRowId = oldestId)
                _uiState.update {
                    if (it.activeChatGuid != guid) {
                        it.copy(isLoadingOlderMessages = false)
                    } else {
                        it.copy(
                            messages = (page.messages + it.messages).distinctBy { m -> m.rowId },
                            hasMoreMessages = page.hasMore,
                            isLoadingOlderMessages = false,
                        )
                    }
                }
            } catch (e: CancellationException) {
                _uiState.update { it.copy(isLoadingOlderMessages = false) }
                throw e
            } catch (e: Exception) {
                _uiState.update { it.copy(isLoadingOlderMessages = false) }
                showToast(e.message ?: "Failed to load older messages")
            }
        }
    }

    fun sendMessage(text: String, attachmentUri: Uri? = null) {
        val guid = _uiState.value.activeChatGuid ?: return
        val trimmed = text.trim()
        if (trimmed.isEmpty() && attachmentUri == null) return
        if (_uiState.value.isSending) return

        val replyTarget = _uiState.value.replyingTo
        val finalText = if (replyTarget != null && trimmed.isNotEmpty()) {
            val rawQuote = replyTarget.text.replace(Regex("\\s+"), " ").trim().ifBlank { "Attachment" }
            val shortQuote = if (rawQuote.length > 68) "${rawQuote.take(65)}…" else rawQuote
            "↩ “$shortQuote”\n$trimmed"
        } else {
            trimmed
        }

        val service = _uiState.value.activeChat?.service ?: "iMessage"
        val optimisticGuid = "opt-${System.nanoTime()}"
        val optimistic = MessageItem(
            rowId = Long.MAX_VALUE,
            guid = optimisticGuid,
            chatGuid = guid,
            text = finalText.ifEmpty { "Sending photo…" },
            isFromMe = true,
            senderHandle = "me",
            senderName = "Me",
            service = service,
            date = System.currentTimeMillis(),
            dateDelivered = null,
            dateRead = null,
            isDelivered = false,
            isRead = false,
            isSent = false,
            errorCode = 0,
            replyToGuid = replyTarget?.guid,
            attachments = emptyList(),
            reactions = emptyList(),
            isOptimistic = true,
        )

        _uiState.update {
            it.copy(
                isSending = true,
                replyingTo = null,
                optimisticMessages = it.optimisticMessages + optimistic,
            )
        }

        viewModelScope.launch {
            try {
                if (attachmentUri != null) {
                    val (filename, mimeType, bytes) = readUriBytes(attachmentUri)
                    api.sendAttachment(
                        chatGuid = guid,
                        filename = filename,
                        mimeType = mimeType,
                        bytes = bytes,
                        caption = finalText,
                    )
                } else {
                    api.sendText(chatGuid = guid, text = finalText)
                }

                delay(900)
                _uiState.update {
                    it.copy(
                        isSending = false,
                        optimisticMessages = it.optimisticMessages.filterNot { m -> m.guid == optimisticGuid },
                    )
                }
                refreshActiveMessages(silent = true)
                refreshChats(silent = true)
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isSending = false,
                        optimisticMessages = it.optimisticMessages.filterNot { m -> m.guid == optimisticGuid },
                        toastMessage = e.message ?: "Failed to send message",
                    )
                }
            }
        }
    }

    fun startNewConversation(recipient: String, service: String, text: String, onSuccess: () -> Unit) {
        val cleanRecipient = recipient.trim()
        val cleanText = text.trim()
        if (cleanRecipient.isEmpty() || cleanText.isEmpty()) return

        _uiState.update { it.copy(isSending = true) }
        viewModelScope.launch {
            try {
                val createdGuid = api.sendText(
                    recipient = cleanRecipient,
                    service = service,
                    text = cleanText,
                )
                _uiState.update { it.copy(isSending = false, toastMessage = "Message sent via Mac") }
                onSuccess()
                delay(700)
                refreshChats(silent = true)
                if (!createdGuid.isNullOrBlank()) {
                    openChat(createdGuid)
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(isSending = false, toastMessage = e.message ?: "Failed to send")
                }
            }
        }
    }

    fun loadDiagnostics() {
        viewModelScope.launch {
            try {
                val diag = api.getDiagnostics()
                val upgraded = runCatching { api.tryAutoUpgradeFromLan() }.getOrNull()
                _uiState.update {
                    it.copy(
                        diagnostics = diag,
                        serverUrl = upgraded ?: prefs.serverUrl,
                        backupServerUrls = prefs.getBackupServerUrls(),
                    )
                }
                if (upgraded != null) {
                    RelaySyncService.reconnect(app)
                    showToast("Upgraded to Tailscale ($upgraded)")
                }
            } catch (e: Exception) {
                showToast(formatConnectionError(e.message, prefs.serverUrl))
            }
        }
        fetchUpdateStatusSilently()
    }

    fun fetchUpdateStatusSilently() {
        if (!prefs.isPaired) return
        viewModelScope.launch {
            runCatching { api.getLatestUpdate() }.getOrNull()?.let { info ->
                _uiState.update { it.copy(updateInfo = info) }
            }
        }
    }

    fun checkForUpdatesNow() {
        if (!prefs.isPaired || _uiState.value.isCheckingUpdate) return
        _uiState.update { it.copy(isCheckingUpdate = true) }
        viewModelScope.launch {
            try {
                val info = api.checkForUpdates()
                _uiState.update { it.copy(isCheckingUpdate = false, updateInfo = info) }
                when {
                    info.bridgeUpdating -> showToast("Mac bridge updating to v${info.latestBridgeVersion}…")
                    info.apkReady && info.apkVersionCode > BuildConfig.VERSION_CODE ->
                        showToast("Update v${info.apkVersionName} ready to install!")
                    !info.lastError.isNullOrBlank() ->
                        showToast("Update check failed: ${info.lastError}")
                    else ->
                        showToast("You're up to date (v${BuildConfig.VERSION_NAME})")
                }
            } catch (e: Exception) {
                _uiState.update { it.copy(isCheckingUpdate = false) }
                val msg = if (e.message?.contains("404") == true) {
                    "Update your Mac bridge once to enable automatic updates"
                } else {
                    e.message ?: "Could not check for updates"
                }
                showToast(msg)
            }
        }
    }

    fun downloadAndInstallUpdate() {
        val info = _uiState.value.updateInfo ?: return
        if (_uiState.value.isDownloadingUpdate) return

        val updatesDir = File(app.cacheDir, "updates")
        val apkFile = File(updatesDir, "Relay-${info.apkVersionName}.apk")
        _uiState.update {
            it.copy(
                isDownloadingUpdate = true,
                updateDownloadProgress = 0.02f,
            )
        }

        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    updatesDir.listFiles()?.forEach { old -> if (old.isFile) old.delete() }
                }
                api.downloadUpdateApk(
                    destFile = apkFile,
                    expectedSha256 = info.apkSha256,
                    onProgress = { pct ->
                        _uiState.update { it.copy(updateDownloadProgress = pct) }
                    },
                )
                _uiState.update {
                    it.copy(
                        isDownloadingUpdate = false,
                        updateDownloadProgress = 1f,
                        pendingInstallApkPath = apkFile.absolutePath,
                    )
                }
                if (RelayEventBus.isAppInForeground) {
                    val launched = runCatching { ApkInstaller.installApk(app, apkFile) }.getOrDefault(false)
                    if (launched) {
                        _uiState.update { it.copy(pendingInstallApkPath = null) }
                    } else {
                        showToast("Allow 'Install unknown apps' for Relay, then come back to finish updating")
                    }
                } else {
                    showToast("Update downloaded — reopen Relay to finish installing")
                }
            } catch (e: Exception) {
                _uiState.update {
                    it.copy(
                        isDownloadingUpdate = false,
                        updateDownloadProgress = 0f,
                        toastMessage = e.message ?: "Failed to download update",
                    )
                }
            }
        }
    }

    fun resumePendingInstallIfReady() {
        val path = _uiState.value.pendingInstallApkPath ?: return
        val file = File(path)
        if (!file.exists()) {
            _uiState.update { it.copy(pendingInstallApkPath = null) }
            return
        }
        if (ApkInstaller.canInstallApks(app)) {
            _uiState.update { it.copy(pendingInstallApkPath = null) }
            runCatching { ApkInstaller.installApk(app, file) }
        }
    }

    fun sendTestNotification() {
        NotificationHelper.showTestNotification(app)
        showToast("Test notification sent")
    }

    fun effectiveUnreadCount(chat: ChatSummary): Int {
        if (_uiState.value.localForceUnread.contains(chat.guid)) {
            return maxOf(1, chat.unreadCount)
        }
        val seenAt = _uiState.value.readMarkers[chat.guid] ?: 0L
        if (seenAt >= chat.lastMessageDate && chat.lastMessageDate > 0L) return 0
        return chat.unreadCount
    }

    private suspend fun readUriBytes(uri: Uri): Triple<String, String, ByteArray> =
        withContext(Dispatchers.IO) {
            val maxBytes = 25 * 1024 * 1024
            val resolver = app.contentResolver
            val mimeType = resolver.getType(uri) ?: "image/jpeg"
            var filename = "pixel-photo.jpg"
            resolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                null,
                null,
                null,
            )?.use { c ->
                if (c.moveToFirst()) {
                    val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameIdx >= 0) {
                        c.getString(nameIdx)?.takeIf { it.isNotBlank() }?.let { filename = it }
                    }
                    val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
                    if (sizeIdx >= 0 && !c.isNull(sizeIdx)) {
                        val reportedSize = c.getLong(sizeIdx)
                        if (reportedSize > maxBytes) {
                            throw IllegalStateException("Attachment exceeds 25 MB limit")
                        }
                    }
                }
            }
            val bytes = resolver.openInputStream(uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(32 * 1024)
                var total = 0
                while (true) {
                    val read = input.read(buf)
                    if (read == -1) break
                    total += read
                    if (total > maxBytes) {
                        throw IllegalStateException("Attachment exceeds 25 MB limit")
                    }
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            } ?: throw IllegalStateException("Could not read selected file")
            Triple(filename, mimeType, bytes)
        }
}
