package com.relay.bridge

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.relay.bridge.data.RelayEventBus
import com.relay.bridge.service.NotificationHelper
import com.relay.bridge.service.RelaySyncService
import com.relay.bridge.ui.RelayViewModel
import com.relay.bridge.ui.screens.ChangeBridgeUrlDialog
import com.relay.bridge.ui.screens.ChatScreen
import com.relay.bridge.ui.screens.InboxScreen
import com.relay.bridge.ui.screens.NewMessageDialog
import com.relay.bridge.ui.screens.PairingScreen
import com.relay.bridge.ui.screens.SettingsDialog
import com.relay.bridge.ui.theme.RelayTheme

class MainActivity : ComponentActivity() {
    private val viewModel: RelayViewModel by viewModels()

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ ->
        // Service works regardless; granting enables Pixel lock-screen alerts
        RelaySyncService.start(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        requestNotificationPermissionIfNeeded()
        handleDeepLinkIntent(intent)

        setContent {
            val state by viewModel.uiState.collectAsState()
            val isLiveConnected by viewModel.isLiveConnected.collectAsState()
            val snackbarHostState = remember { SnackbarHostState() }
            var showNewMessage by remember { mutableStateOf(false) }
            var showSettings by remember { mutableStateOf(false) }
            var showChangeBridgeUrl by remember { mutableStateOf(false) }

            LaunchedEffect(state.toastMessage) {
                val msg = state.toastMessage
                if (!msg.isNullOrBlank()) {
                    snackbarHostState.showSnackbar(msg)
                    viewModel.clearToast()
                }
            }

            RelayTheme(themeMode = state.themeMode) {
                Box(modifier = Modifier.fillMaxSize()) {
                    when {
                        !state.isPaired -> {
                            PairingScreen(
                                isBusy = state.isPairingBusy,
                                error = state.pairingError,
                                onConnect = { url, token -> viewModel.pairWithBridge(url, token) },
                            )
                        }
                        state.activeChatGuid != null -> {
                            BackHandler { viewModel.closeChat() }
                            ChatScreen(
                                state = state,
                                onBack = { viewModel.closeChat() },
                                onMarkUnread = { viewModel.markActiveChatUnread() },
                                onLoadOlder = { viewModel.loadOlderMessages() },
                                onSend = { text, uri -> viewModel.sendMessage(text, uri) },
                                onStartReply = { viewModel.startReply(it) },
                                onCancelReply = { viewModel.cancelReply() },
                                onReact = { msg, type, emoji -> viewModel.reactToMessage(msg, type, emoji) },
                                onCopiedToast = { viewModel.notifyCopied() },
                            )
                        }
                        else -> {
                            InboxScreen(
                                state = state,
                                isLiveConnected = isLiveConnected,
                                effectiveUnread = { viewModel.effectiveUnreadCount(it) },
                                onSelectChat = { viewModel.openChat(it) },
                                onToggleReadState = { guid, markRead -> viewModel.toggleChatReadState(guid, markRead) },
                                onSelectFilter = { viewModel.setFilter(it) },
                                onSearchChange = { viewModel.setSearchQuery(it) },
                                onRefresh = { viewModel.refreshChats() },
                                onInstallUpdate = { viewModel.downloadAndInstallUpdate() },
                                onOpenChangeBridgeUrl = {
                                    viewModel.clearUpdateServerUrlError()
                                    showChangeBridgeUrl = true
                                },
                                onOpenNewMessage = { showNewMessage = true },
                                onOpenSettings = { showSettings = true },
                            )
                        }
                    }

                    SnackbarHost(
                        hostState = snackbarHostState,
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .navigationBarsPadding()
                            .padding(bottom = 76.dp, start = 16.dp, end = 16.dp),
                    )
                }

                if (showNewMessage) {
                    NewMessageDialog(
                        isSending = state.isSending,
                        onDismiss = { showNewMessage = false },
                        onSend = { recipient, service, body ->
                            viewModel.startNewConversation(recipient, service, body) {
                                showNewMessage = false
                            }
                        },
                    )
                }

                if (showSettings) {
                    SettingsDialog(
                        state = state,
                        isLiveConnected = isLiveConnected,
                        onDismiss = { showSettings = false },
                        onLoadDiagnostics = { viewModel.loadDiagnostics() },
                        onCheckUpdates = { viewModel.checkForUpdatesNow() },
                        onInstallUpdate = { viewModel.downloadAndInstallUpdate() },
                        onOpenChangeBridgeUrl = {
                            viewModel.clearUpdateServerUrlError()
                            showChangeBridgeUrl = true
                        },
                        onToggleBackgroundSync = { viewModel.setBackgroundSyncEnabled(it) },
                        onSendTestNotification = { viewModel.sendTestNotification() },
                        onSelectTheme = { viewModel.setThemeMode(it) },
                        onSignOut = { viewModel.signOut() },
                    )
                }

                if (showChangeBridgeUrl) {
                    ChangeBridgeUrlDialog(
                        currentUrl = state.serverUrl,
                        isBusy = state.isUpdatingServerUrl,
                        error = state.updateServerUrlError,
                        onDismiss = {
                            viewModel.clearUpdateServerUrlError()
                            showChangeBridgeUrl = false
                        },
                        onSave = { rawUrl ->
                            viewModel.updateServerUrl(rawUrl) {
                                showChangeBridgeUrl = false
                            }
                        },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleDeepLinkIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        RelayEventBus.isAppInForeground = true
        if (RelayApp.instance.preferences.isPaired) {
            RelaySyncService.start(this)
            viewModel.refreshChats(silent = true)
            viewModel.resumePendingInstallIfReady()
            if (viewModel.uiState.value.activeChatGuid != null) {
                viewModel.refreshActiveMessages(silent = true, markRead = true)
            }
        }
    }

    override fun onPause() {
        RelayEventBus.isAppInForeground = false
        super.onPause()
    }

    private fun handleDeepLinkIntent(intent: Intent?) {
        val chatGuid = intent?.getStringExtra(NotificationHelper.EXTRA_CHAT_GUID)
        if (!chatGuid.isNullOrBlank() && RelayApp.instance.preferences.isPaired) {
            viewModel.openChat(chatGuid)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }
}
