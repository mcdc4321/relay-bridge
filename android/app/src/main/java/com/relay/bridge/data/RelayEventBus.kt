package com.relay.bridge.data

import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow

object RelayEventBus {
    private val _events = MutableSharedFlow<RelayWsEvent>(extraBufferCapacity = 32)
    val events: SharedFlow<RelayWsEvent> = _events.asSharedFlow()

    private val _isLiveConnected = MutableStateFlow(false)
    val isLiveConnected: StateFlow<Boolean> = _isLiveConnected.asStateFlow()

    private val _lastError = MutableStateFlow<String?>(null)
    val lastError: StateFlow<String?> = _lastError.asStateFlow()

    private val _activeServerUrl = MutableStateFlow("")
    val activeServerUrl: StateFlow<String> = _activeServerUrl.asStateFlow()

    @Volatile
    var foregroundChatGuid: String? = null

    @Volatile
    var isAppInForeground: Boolean = false

    fun emit(event: RelayWsEvent) {
        _events.tryEmit(event)
    }

    fun setConnectionState(connected: Boolean, error: String? = null) {
        _isLiveConnected.value = connected
        _lastError.value = error
    }

    fun setActiveServerUrl(url: String) {
        _activeServerUrl.value = url
    }
}
