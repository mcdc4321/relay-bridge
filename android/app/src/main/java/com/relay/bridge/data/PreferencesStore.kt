package com.relay.bridge.data

import android.content.Context
import android.net.Uri
import org.json.JSONArray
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
        val normalized = normalizeServerUrl(url)
        val existingBackups = getBackupServerUrls()
            .filter { it.isNotBlank() && !it.equals(normalized, ignoreCase = true) }
        prefs.edit()
            .putString(KEY_SERVER_URL, normalized)
            .putString(KEY_AUTH_TOKEN, token.trim())
            .putString(KEY_BACKUP_URLS, encodeUrlList(existingBackups))
            .apply()
    }

    fun promoteServerUrl(newActiveUrl: String) {
        val normalized = normalizeServerUrl(newActiveUrl)
        if (normalized.isBlank()) return
        val prevActive = serverUrl
        val merged = buildList {
            if (prevActive.isNotBlank() && !prevActive.equals(normalized, ignoreCase = true)) {
                add(prevActive)
            }
            addAll(getBackupServerUrls())
        }.map { normalizeServerUrl(it) }
            .filter { it.isNotBlank() && !it.equals(normalized, ignoreCase = true) }
            .distinctBy { it.lowercase() }
            .sortedBy { endpointPriority(it) }
            .take(MAX_BACKUP_URLS)

        prefs.edit()
            .putString(KEY_SERVER_URL, normalized)
            .putString(KEY_BACKUP_URLS, encodeUrlList(merged))
            .apply()
    }

    fun mergeDiscoveredEndpoints(discoveredUrls: List<String>) {
        if (discoveredUrls.isEmpty()) return
        val active = serverUrl
        val combined = buildList {
            addAll(discoveredUrls)
            addAll(getBackupServerUrls())
        }.map { normalizeServerUrl(it) }
            .filter { it.isNotBlank() && !it.equals(active, ignoreCase = true) }
            .distinctBy { it.lowercase() }
            .sortedBy { endpointPriority(it) }
            .take(MAX_BACKUP_URLS)

        prefs.edit().putString(KEY_BACKUP_URLS, encodeUrlList(combined)).apply()
    }

    fun getBackupServerUrls(): List<String> {
        val raw = prefs.getString(KEY_BACKUP_URLS, "[]") ?: "[]"
        val out = mutableListOf<String>()
        runCatching {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val u = normalizeServerUrl(arr.optString(i, ""))
                if (u.isNotBlank()) out.add(u)
            }
        }
        return out.distinctBy { it.lowercase() }
    }

    fun getAllCandidateUrls(): List<String> {
        val active = serverUrl
        return buildList {
            if (active.isNotBlank()) add(active)
            addAll(getBackupServerUrls())
        }.distinctBy { it.lowercase() }
    }

    fun clearCredentials() {
        prefs.edit()
            .remove(KEY_SERVER_URL)
            .remove(KEY_AUTH_TOKEN)
            .remove(KEY_BACKUP_URLS)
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

    private fun encodeUrlList(urls: List<String>): String {
        val arr = JSONArray()
        urls.forEach { arr.put(it) }
        return arr.toString()
    }

    companion object {
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_BACKUP_URLS = "backup_server_urls_json"
        private const val KEY_AUTH_TOKEN = "auth_token"
        private const val KEY_THEME_MODE = "theme_mode"
        private const val KEY_BG_SYNC = "background_sync_enabled"
        private const val KEY_READ_MARKERS = "read_markers_json"
        private const val MAX_BACKUP_URLS = 6

        private val RAW_IPV4_HOST_REGEX = Regex("^\\d{1,3}(?:\\.\\d{1,3}){3}(?::\\d+)?(?:/.*)?$")

        fun normalizeServerUrl(raw: String): String {
            var cleaned = raw.trim()
            if (cleaned.isEmpty()) return ""
            if (!cleaned.startsWith("http://", ignoreCase = true) &&
                !cleaned.startsWith("https://", ignoreCase = true)
            ) {
                cleaned = if (RAW_IPV4_HOST_REGEX.matches(cleaned)) {
                    val hasPort = cleaned.substringBefore("/").contains(":")
                    if (hasPort) "http://$cleaned" else "http://${cleaned.substringBefore("/")}:8787"
                } else {
                    "https://$cleaned"
                }
            }
            val parsed = runCatching { Uri.parse(cleaned) }.getOrNull()
            if (parsed != null && !parsed.scheme.isNullOrBlank() && !parsed.host.isNullOrBlank()) {
                val portPart = if (parsed.port != -1) ":${parsed.port}" else ""
                return "${parsed.scheme?.lowercase()}://${parsed.host?.lowercase()}$portPart"
            }
            return cleaned.trimEnd('/')
        }

        fun extractHost(url: String): String {
            val normalized = normalizeServerUrl(url)
            return runCatching { Uri.parse(normalized).host?.lowercase().orEmpty() }.getOrDefault("")
        }

        fun isTailscaleIpHost(host: String): Boolean {
            val parts = host.split(".").mapNotNull { it.toIntOrNull() }
            if (parts.size != 4 || parts.any { it !in 0..255 }) return false
            return parts[0] == 100 && parts[1] in 64..127
        }

        fun isPrivateLanUrl(url: String): Boolean {
            val host = extractHost(url)
            if (host.isBlank()) return false
            if (host == "localhost" || host.endsWith(".local")) return true
            if (isTailscaleIpHost(host)) return false
            val parts = host.split(".").mapNotNull { it.toIntOrNull() }
            if (parts.size != 4 || parts.any { it !in 0..255 }) return false
            return parts[0] == 10 ||
                parts[0] == 127 ||
                (parts[0] == 192 && parts[1] == 168) ||
                (parts[0] == 172 && parts[1] in 16..31)
        }

        fun isAnywhereUrl(url: String): Boolean {
            val normalized = normalizeServerUrl(url)
            return normalized.isNotBlank() && !isPrivateLanUrl(normalized)
        }

        fun endpointPriority(url: String): Int {
            val normalized = normalizeServerUrl(url)
            val host = extractHost(normalized)
            return when {
                normalized.startsWith("https://") && host.endsWith(".ts.net") -> 0
                isTailscaleIpHost(host) -> 1
                !isPrivateLanUrl(normalized) -> 2
                else -> 3
            }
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
                    if (trimmedUrl.startsWith("http://", ignoreCase = true) ||
                        trimmedUrl.startsWith("https://", ignoreCase = true)
                    ) {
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
