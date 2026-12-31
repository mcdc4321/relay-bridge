package com.relay.bridge.service

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.relay.bridge.RelayApp
import com.relay.bridge.data.RelayEventBus
import com.relay.bridge.data.RelayJsonParser
import com.relay.bridge.data.RelayWsEvent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

class RelaySyncService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val wsLock = Any()
    private var activeWebSocket: WebSocket? = null
    private var reconnectJob: Job? = null
    private var retryDelayMs = 2_000L
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var isConnecting = false
    private var lastNetworkHandle: Long? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startAsForeground(connected = false)
        registerNetworkWatcher()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }

        val prefs = RelayApp.instance.preferences
        if (!prefs.isPaired || !prefs.backgroundSyncEnabled) {
            stopSelf()
            return START_NOT_STICKY
        }

        if (intent?.action == ACTION_RECONNECT) {
            synchronized(wsLock) { retryDelayMs = 2_000L }
            connectNow()
            return START_STICKY
        }

        // Keep existing healthy WebSocket alive instead of reconnecting on every Activity.onResume
        val shouldConnect = synchronized(wsLock) {
            activeWebSocket == null && !isConnecting
        }
        if (shouldConnect) {
            connectNow()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        unregisterNetworkWatcher()
        val socketToClose: WebSocket?
        synchronized(wsLock) {
            reconnectJob?.cancel()
            reconnectJob = null
            socketToClose = activeWebSocket
            activeWebSocket = null
            isConnecting = false
        }
        socketToClose?.close(1000, "Service stopped")
        RelayEventBus.setConnectionState(false)
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun startAsForeground(connected: Boolean) {
        val notification = NotificationHelper.buildSyncStatusNotification(this, connected)
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    NotificationHelper.SYNC_NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
                )
            } else {
                startForeground(NotificationHelper.SYNC_NOTIFICATION_ID, notification)
            }
        }
    }

    private fun updateStatusNotification(connected: Boolean) {
        if (!NotificationHelper.canPostNotifications(this)) return
        runCatching {
            NotificationManagerCompat.from(this).notify(
                NotificationHelper.SYNC_NOTIFICATION_ID,
                NotificationHelper.buildSyncStatusNotification(this, connected)
            )
        }
    }

    private fun connectNow() {
        val app = RelayApp.instance
        if (!app.preferences.isPaired) {
            val prevSocket = synchronized(wsLock) {
                reconnectJob?.cancel()
                reconnectJob = null
                val s = activeWebSocket
                activeWebSocket = null
                isConnecting = false
                s
            }
            prevSocket?.cancel()
            stopSelf()
            return
        }

        val prevSocket: WebSocket?
        synchronized(wsLock) {
            reconnectJob?.cancel()
            reconnectJob = null
            prevSocket = activeWebSocket
            activeWebSocket = null
            isConnecting = true

            val newSocket = app.apiClient.openWebSocket(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    val isCurrent = synchronized(wsLock) {
                        if (activeWebSocket !== webSocket) {
                            false
                        } else {
                            isConnecting = false
                            retryDelayMs = 2_000L
                            true
                        }
                    }
                    if (isCurrent) {
                        RelayEventBus.setConnectionState(true, null)
                        updateStatusNotification(true)
                    } else {
                        webSocket.close(1000, "Superseded")
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val isCurrent = synchronized(wsLock) { activeWebSocket === webSocket }
                    if (!isCurrent) return
                    val event = RelayJsonParser.parseWsEvent(text) ?: return
                    RelayEventBus.emit(event)

                    when (event) {
                        is RelayWsEvent.Connected -> {
                            app.apiClient.ingestEndpoints(event.endpoints)
                            serviceScope.launch {
                                val upgraded = app.apiClient.tryAutoUpgradeFromLan()
                                if (upgraded != null) {
                                    connectNow()
                                }
                            }
                        }
                        is RelayWsEvent.NewMessages -> {
                            for (msg in event.messages) {
                                if (msg.isFromMe) {
                                    // Replied from iPhone or Mac -> clear Pixel notification for this thread
                                    NotificationHelper.cancelChatNotification(this@RelaySyncService, msg.chatGuid)
                                } else {
                                    val viewingThisChat =
                                        RelayEventBus.isAppInForeground &&
                                            RelayEventBus.foregroundChatGuid == msg.chatGuid
                                    if (!viewingThisChat) {
                                        NotificationHelper.showIncomingMessageNotification(
                                            context = this@RelaySyncService,
                                            message = msg,
                                            conversationTitle = msg.senderName
                                        )
                                    }
                                }
                            }
                        }
                        is RelayWsEvent.ReadStateUpdated -> {
                            for (guid in event.clearedChatGuids) {
                                NotificationHelper.cancelChatNotification(this@RelaySyncService, guid)
                            }
                        }
                        else -> Unit
                    }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    val wasCurrent = synchronized(wsLock) {
                        if (activeWebSocket === webSocket) {
                            activeWebSocket = null
                            isConnecting = false
                            true
                        } else {
                            false
                        }
                    }
                    if (wasCurrent) {
                        RelayEventBus.setConnectionState(false, reason.ifBlank { null })
                        updateStatusNotification(false)
                        scheduleReconnect(tryFailover = false)
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    val wasCurrent = synchronized(wsLock) {
                        if (activeWebSocket === webSocket) {
                            activeWebSocket = null
                            isConnecting = false
                            true
                        } else {
                            false
                        }
                    }
                    if (wasCurrent) {
                        RelayEventBus.setConnectionState(false, t.message)
                        updateStatusNotification(false)
                        scheduleReconnect(tryFailover = true)
                    }
                }
            })
            activeWebSocket = newSocket
            if (newSocket == null) {
                isConnecting = false
            }
        }
        prevSocket?.cancel()
    }

    private fun scheduleReconnect(tryFailover: Boolean) {
        synchronized(wsLock) {
            reconnectJob?.cancel()
            val delayMs = retryDelayMs
            retryDelayMs = (retryDelayMs * 1.7).toLong().coerceAtMost(30_000L)
            reconnectJob = serviceScope.launch {
                if (tryFailover) {
                    val switched = runCatching {
                        RelayApp.instance.apiClient.failoverToReachableEndpoint(excludeCurrent = true)
                    }.getOrNull()
                    if (switched != null) {
                        synchronized(wsLock) { retryDelayMs = 2_000L }
                        connectNow()
                        return@launch
                    }
                }
                delay(delayMs)
                connectNow()
            }
        }
    }

    private fun registerNetworkWatcher() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val handle = network.networkHandle
                val (networkChanged, needsConnect) = synchronized(wsLock) {
                    val prev = lastNetworkHandle
                    lastNetworkHandle = handle
                    val changed = prev != null && prev != handle
                    val disconnected = activeWebSocket == null && !isConnecting && !RelayEventBus.isLiveConnected.value
                    if (changed || disconnected) {
                        retryDelayMs = 2_000L
                    }
                    changed to disconnected
                }

                if (networkChanged) {
                    // Phone switched between Wi-Fi and 5G — probe all endpoints and re-bind socket on new interface
                    serviceScope.launch {
                        val winner = runCatching {
                            RelayApp.instance.apiClient.failoverToReachableEndpoint(excludeCurrent = false)
                        }.getOrNull()
                        if (winner != null || !RelayEventBus.isLiveConnected.value) {
                            connectNow()
                        }
                    }
                } else if (needsConnect) {
                    serviceScope.launch {
                        runCatching {
                            RelayApp.instance.apiClient.failoverToReachableEndpoint(excludeCurrent = false)
                        }
                        connectNow()
                    }
                }
            }
        }
        networkCallback = cb
        runCatching { cm.registerDefaultNetworkCallback(cb) }
    }

    private fun unregisterNetworkWatcher() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        networkCallback?.let { runCatching { cm.unregisterNetworkCallback(it) } }
        networkCallback = null
    }

    companion object {
        private const val ACTION_START = "com.relay.bridge.ACTION_START_SYNC"
        private const val ACTION_RECONNECT = "com.relay.bridge.ACTION_RECONNECT_SYNC"
        private const val ACTION_STOP = "com.relay.bridge.ACTION_STOP_SYNC"

        fun start(context: Context) {
            val prefs = RelayApp.instance.preferences
            if (!prefs.isPaired || !prefs.backgroundSyncEnabled) return
            val intent = Intent(context, RelaySyncService::class.java).apply {
                action = ACTION_START
            }
            runCatching {
                ContextCompat.startForegroundService(context, intent)
            }
        }

        fun reconnect(context: Context) {
            val prefs = RelayApp.instance.preferences
            if (!prefs.isPaired || !prefs.backgroundSyncEnabled) return
            val intent = Intent(context, RelaySyncService::class.java).apply {
                action = ACTION_RECONNECT
            }
            runCatching {
                ContextCompat.startForegroundService(context, intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, RelaySyncService::class.java).apply {
                action = ACTION_STOP
            }
            runCatching { context.startService(intent) }
        }
    }
}
