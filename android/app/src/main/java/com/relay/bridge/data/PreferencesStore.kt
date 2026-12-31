package com.relay.bridge.data

import android.content.Context
import android.net.Uri
import org.json.JSONObject

class PreferencesStore(context: Context) {
    private val prefs = context.getSharedPreferences("relay_bridge_prefs", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString(KEY_SERVER_URL, "") ?: ""
        set(value) = prefs.edit().putString(KEY_SERVER_URL, normalizeServerUrl(value)).apply()

    var authToken: String
        get() = prefs.getString(KEY_AUTH_TOKEN, "") ?: ""
        set(value) = prefs.edit().putString(KEY_AUTH_TOKEN, value.trim()).apply()

    var themeMode: String
        get() = prefs.getString(KEY_THEME_MODE, "system") ?: "system"
        set(value) = prefs.edit().putString(KEY_THEME_MODE, value).apply()

    var backgroundSyncEnabled: Boolean
        get() = prefs.getBoolean(KEY_BG_SYNC, true)
        set(value) = prefs.edit().putBoolean(KEY_BG_SYNC, value).apply()

    val isPaired: Boolean
        get() = serverUrl.isNotBlank() && authToken.isNotBlank()

    fun saveCredentials(url: String, token: String) {
        prefs.edit()
            .putString(KEY_SERVER_URL, normalizeServerUrl(url))
            .putString(KEY_AUTH_TOKEN, token.trim())
            .apply()
    }

    fun clearCredentials() {
        prefs.edit()
            .remove(KEY_SERVER_URL)
            .remove(KEY_AUTH_TOKEN)
            .apply()
    }

    fun getReadMarkers(): Map<String, Long> {
        val raw = prefs.getString(KEY_READ_MARKERS, "{}") ?: "{}"
        val map = mutableMapOf<String, Long>()
        runCatching {
            val obj = JSONObject(raw)
            val keys = obj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                map[k] = obj.optLong(k, 0L)
            }
        }
        return map
    }

    fun markChatRead(chatGuid: String, timestampMs: Long) {
        val current = getReadMarkers().toMutableMap()
        val prev = current[chatGuid] ?: 0L
        if (timestampMs > prev) {
            current[chatGuid] = timestampMs
            saveReadMarkers(current)
        }
    }

    fun clearChatReadMarker(chatGuid: String) {
        val current = getReadMarkers().toMutableMap()
        if (current.remove(chatGuid) != null) {
            saveReadMarkers(current)
        }
    }

    private fun saveReadMarkers(markers: Map<String, Long>) {
        val obj = JSONObject()
        markers.forEach { (k, v) -> obj.put(k, v) }
        prefs.edit().putString(KEY_READ_MARKERS, obj.toString()).apply()
    }

    companion object {
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_AUTH_TOKEN = "auth_token"
        private const val KEY_THEME_MODE = "theme_mode"
        private const val KEY_BG_SYNC = "background_sync_enabled"
        private const val KEY_READ_MARKERS = "read_markers_json"

        fun normalizeServerUrl(raw: String): String {
            var cleaned = raw.trim()
            if (cleaned.isEmpty()) return ""
            if (!cleaned.startsWith("http://", ignoreCase = true) &&
                !cleaned.startsWith("https://", ignoreCase = true)
            ) {
                cleaned = "https://$cleaned"
            }
            val parsed = runCatching { Uri.parse(cleaned) }.getOrNull()
            if (parsed != null && !parsed.scheme.isNullOrBlank() && !parsed.host.isNullOrBlank()) {
                val portPart = if (parsed.port != -1) ":${parsed.port}" else ""
                return "${parsed.scheme}://${parsed.host}$portPart"
            }
            return cleaned.trimEnd('/')
        }

        /**
         * If the user pastes a full pairing link like https://mac.ts.net/?pair=TOKEN,
         * extracts both the normalized base URL and the token automatically.
         */
        fun parsePairingInput(rawUrl: String, rawToken: String): Pair<String, String> {
            val trimmedUrl = rawUrl.trim()
            val trimmedToken = rawToken.trim()
            val uri = runCatching {
                Uri.parse(
                    if (trimmedUrl.startsWith("http://") || trimmedUrl.startsWith("https://")) {
                        trimmedUrl
                    } else {
                        "https://$trimmedUrl"
                    }
                )
            }.getOrNull()

            val extractedToken = uri?.getQueryParameter("pair")?.trim().orEmpty()
            val finalUrl = normalizeServerUrl(trimmedUrl)
            val finalToken = trimmedToken.ifEmpty { extractedToken }
            return finalUrl to finalToken
        }
    }
}
