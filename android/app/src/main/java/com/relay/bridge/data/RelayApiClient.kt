package com.relay.bridge.data

import android.content.Context
import coil.ImageLoader
import coil.disk.DiskCache
import coil.memory.MemoryCache
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

class RelayApiClient(private val store: PreferencesStore) {
    private class HttpStatusException(val code: Int, message: String) : IOException(message)

    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private val probeClient: OkHttpClient = httpClient.newBuilder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(4, TimeUnit.SECONDS)
        .writeTimeout(4, TimeUnit.SECONDS)
        .pingInterval(0, TimeUnit.SECONDS)
        .build()

    private val failoverMutex = Mutex()

    private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8").replace("+", "%20")

    private fun buildRequest(
        path: String,
        serverUrl: String = store.serverUrl,
        token: String = store.authToken,
    ): Request.Builder {
        val base = PreferencesStore.normalizeServerUrl(serverUrl)
        return Request.Builder()
            .url("$base$path")
            .header("Authorization", "Bearer $token")
    }

    fun buildFullUrl(relativePath: String): String {
        val base = store.serverUrl.trimEnd('/')
        val path = if (relativePath.startsWith("/")) relativePath else "/$relativePath"
        return "$base$path"
    }

    fun createImageLoader(context: Context): ImageLoader {
        val authClient = httpClient.newBuilder()
            .addInterceptor { chain ->
                val token = store.authToken
                val req = if (token.isNotBlank()) {
                    chain.request().newBuilder()
                        .header("Authorization", "Bearer $token")
                        .build()
                } else {
                    chain.request()
                }
                chain.proceed(req)
            }
            .build()
        return ImageLoader.Builder(context)
            .okHttpClient(authClient)
            .memoryCache {
                MemoryCache.Builder(context)
                    .maxSizePercent(0.25)
                    .build()
            }
            .diskCache {
                DiskCache.Builder()
                    .directory(File(context.cacheDir, "image_cache"))
                    .maxSizeBytes(60L * 1024L * 1024L)
                    .build()
            }
            .crossfade(true)
            .build()
    }

    fun ingestEndpoints(endpoints: BridgeEndpoints?) {
        if (endpoints == null) return
        val urls = buildList {
            endpoints.tailscaleHttpsUrl?.let { add(it) }
            endpoints.tailscaleDirectUrl?.let { add(it) }
            endpoints.lanUrl?.let { add(it) }
            addAll(endpoints.allUrls)
        }
        store.mergeDiscoveredEndpoints(urls)
    }

    private suspend fun probeEndpoint(url: String, token: String): Pair<String, BridgeDiagnostics>? =
        withContext(Dispatchers.IO) {
            runCatching {
                val req = buildRequest("/api/diagnostics", url, token).get().build()
                probeClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) return@runCatching null
                    val bodyStr = resp.body?.string().orEmpty()
                    val json = JSONObject(bodyStr)
                    url to RelayJsonParser.parseDiagnostics(json)
                }
            }.getOrNull()
        }

    /**
     * If currently connected over a home-only LAN IP, silently checks whether any
     * saved Tailscale/Anywhere address is reachable right now and promotes it.
     */
    suspend fun tryAutoUpgradeFromLan(): String? {
        val current = store.serverUrl
        val token = store.authToken
        if (token.isBlank() || !PreferencesStore.isPrivateLanUrl(current)) return null

        val anywhereCandidates = store.getAllCandidateUrls()
            .filter { PreferencesStore.isAnywhereUrl(it) && !it.equals(current, ignoreCase = true) }
            .sortedBy { PreferencesStore.endpointPriority(it) }
        if (anywhereCandidates.isEmpty()) return null

        return failoverMutex.withLock {
            if (!PreferencesStore.isPrivateLanUrl(store.serverUrl)) return@withLock null
            val results = coroutineScope {
                anywhereCandidates.map { url -> async { probeEndpoint(url, token) } }.awaitAll()
            }.filterNotNull()

            val best = results.minByOrNull { PreferencesStore.endpointPriority(it.first) } ?: return@withLock null
            store.promoteServerUrl(best.first)
            ingestEndpoints(best.second.endpoints)
            RelayEventBus.setActiveServerUrl(best.first)
            best.first
        }
    }

    /**
     * Probes all known endpoints in parallel and switches to the highest-priority
     * reachable address (Tailscale HTTPS > Tailscale IP > Public > Home Wi-Fi LAN).
     */
    suspend fun failoverToReachableEndpoint(excludeCurrent: Boolean = true): String? {
        val token = store.authToken
        if (token.isBlank()) return null

        return failoverMutex.withLock {
            val current = store.serverUrl
            val candidates = store.getAllCandidateUrls()
                .filter { !excludeCurrent || !it.equals(current, ignoreCase = true) }
                .sortedBy { PreferencesStore.endpointPriority(it) }
            if (candidates.isEmpty()) return@withLock null

            val reachable = coroutineScope {
                candidates.map { url -> async { probeEndpoint(url, token) } }.awaitAll()
            }.filterNotNull()

            val best = reachable.minByOrNull { PreferencesStore.endpointPriority(it.first) } ?: return@withLock null
            if (!best.first.equals(current, ignoreCase = true)) {
                store.promoteServerUrl(best.first)
                RelayEventBus.setActiveServerUrl(best.first)
            }
            ingestEndpoints(best.second.endpoints)
            best.first
        }
    }

    private suspend fun executeJsonSingle(
        request: Request,
        client: OkHttpClient = httpClient,
    ): JSONObject = withContext(Dispatchers.IO) {
        client.newCall(request).execute().use { resp ->
            val bodyStr = resp.body?.string().orEmpty()
            val json = runCatching { JSONObject(bodyStr) }.getOrNull()
            if (!resp.isSuccessful) {
                val errMsg = json?.optString("error")?.takeIf { it.isNotBlank() }
                    ?: when (resp.code) {
                        401 -> "Invalid pairing token (401). Double-check your token from Mac Terminal."
                        else -> "Server error (HTTP ${resp.code})"
                    }
                throw HttpStatusException(resp.code, errMsg)
            }
            json ?: JSONObject()
        }
    }

    private suspend fun executeJsonWithFailover(
        client: OkHttpClient = httpClient,
        build: () -> Request,
    ): JSONObject {
        val initialUrl = store.serverUrl
        return try {
            executeJsonSingle(build(), client)
        } catch (e: HttpStatusException) {
            throw e
        } catch (e: IOException) {
            val switched = failoverToReachableEndpoint(excludeCurrent = true)
            if (switched != null && !switched.equals(initialUrl, ignoreCase = true)) {
                executeJsonSingle(build(), client)
            } else {
                throw e
            }
        }
    }

    suspend fun testConnection(serverUrl: String, token: String): BridgeDiagnostics {
        val req = buildRequest("/api/diagnostics", serverUrl, token).get().build()
        val diag = RelayJsonParser.parseDiagnostics(executeJsonSingle(req))
        ingestEndpoints(diag.endpoints)
        return diag
    }

    suspend fun getDiagnostics(): BridgeDiagnostics {
        val json = executeJsonWithFailover { buildRequest("/api/diagnostics").get().build() }
        val diag = RelayJsonParser.parseDiagnostics(json)
        ingestEndpoints(diag.endpoints)
        return diag
    }

    suspend fun getChats(limit: Int = 80, scope: String = "inbox"): List<ChatSummary> {
        val json = executeJsonWithFailover {
            buildRequest("/api/chats?limit=$limit&scope=$scope").get().build()
        }
        val arr = json.optJSONArray("chats") ?: JSONArray()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                arr.optJSONObject(i)?.let { add(RelayJsonParser.parseChat(it)) }
            }
        }
    }

    suspend fun getMessages(
        chatGuid: String,
        limit: Int = 70,
        beforeRowId: Long? = null,
    ): MessagesPage {
        val beforeQuery = if (beforeRowId != null) "&beforeRowId=$beforeRowId" else ""
        val path = "/api/chats/${enc(chatGuid)}/messages?limit=$limit$beforeQuery"
        val json = executeJsonWithFailover { buildRequest(path).get().build() }
        val chat = RelayJsonParser.parseChat(json.getJSONObject("chat"))
        val arr = json.optJSONArray("messages") ?: JSONArray()
        val messages = buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                arr.optJSONObject(i)?.let { add(RelayJsonParser.parseMessage(it)) }
            }
        }
        return MessagesPage(
            chat = chat,
            messages = messages,
            hasMore = json.optBoolean("hasMore", false),
        )
    }

    suspend fun searchMessages(query: String): List<SearchHit> {
        val path = "/api/search?q=${enc(query)}"
        val json = executeJsonWithFailover { buildRequest(path).get().build() }
        val arr = json.optJSONArray("results") ?: JSONArray()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                add(
                    SearchHit(
                        chatGuid = obj.optString("chatGuid", ""),
                        chatDisplayName = obj.optString("chatDisplayName", ""),
                        messageRowId = obj.optLong("messageRowId", 0L),
                        text = obj.optString("text", ""),
                        senderName = obj.optString("senderName", ""),
                        isFromMe = obj.optBoolean("isFromMe", false),
                        date = obj.optLong("date", 0L),
                        service = obj.optString("service", "iMessage"),
                    )
                )
            }
        }
    }

    suspend fun sendText(
        chatGuid: String? = null,
        recipient: String? = null,
        service: String = "iMessage",
        text: String,
    ): String? {
        val payload = JSONObject().apply {
            if (!chatGuid.isNullOrBlank()) put("chatGuid", chatGuid)
            if (!recipient.isNullOrBlank()) put("recipient", recipient)
            put("service", service)
            put("text", text)
        }
        val bodyStr = payload.toString()
        val mediaType = "application/json; charset=utf-8".toMediaType()
        val resp = executeJsonWithFailover {
            buildRequest("/api/messages/send").post(bodyStr.toRequestBody(mediaType)).build()
        }
        return resp.optString("chatGuid", "").takeIf { it.isNotEmpty() }
    }

    suspend fun sendReaction(
        chatGuid: String,
        targetGuid: String,
        targetText: String,
        reactionType: String,
        emoji: String,
    ) {
        val payload = JSONObject().apply {
            put("chatGuid", chatGuid)
            put("targetGuid", targetGuid)
            put("targetText", targetText)
            put("reactionType", reactionType)
            put("emoji", emoji)
        }
        val bodyStr = payload.toString()
        val mediaType = "application/json; charset=utf-8".toMediaType()
        try {
            executeJsonWithFailover {
                buildRequest("/api/messages/react").post(bodyStr.toRequestBody(mediaType)).build()
            }
        } catch (e: IOException) {
            // Backward compatibility if Mac bridge hasn't been updated yet (HTTP 404)
            if (e.message?.contains("404") == true || e.message?.contains("Unknown API route") == true) {
                val snippet = targetText.replace(Regex("\\s+"), " ").trim().let {
                    if (it.length > 60) "${it.take(57)}…" else it
                }
                val targetPhrase = if (snippet.isNotEmpty()) "“$snippet”" else "a message"
                val fallback = when (reactionType) {
                    "love" -> "Loved $targetPhrase"
                    "like" -> "Liked $targetPhrase"
                    "dislike" -> "Disliked $targetPhrase"
                    "laugh" -> "Laughed at $targetPhrase"
                    "emphasize" -> "Emphasized $targetPhrase"
                    "question" -> "Questioned $targetPhrase"
                    else -> "Reacted $emoji to $targetPhrase"
                }
                sendText(chatGuid = chatGuid, text = fallback)
            } else {
                throw e
            }
        }
    }

    suspend fun sendAttachment(
        chatGuid: String,
        filename: String,
        mimeType: String,
        bytes: ByteArray,
        caption: String = "",
    ) {
        val mediaType = (mimeType.ifBlank { "application/octet-stream" }).toMediaType()
        executeJsonWithFailover {
            buildRequest("/api/messages/send-attachment")
                .header("x-chat-guid", enc(chatGuid))
                .header("x-filename", enc(filename))
                .header("x-caption", enc(caption))
                .post(bytes.toRequestBody(mediaType))
                .build()
        }
    }

    suspend fun setChatReadState(
        chatGuid: String,
        read: Boolean,
        upToTimestamp: Long? = null,
    ): Boolean {
        val payload = JSONObject().apply {
            put("read", read)
            if (upToTimestamp != null && upToTimestamp > 0L) {
                put("upToTimestamp", upToTimestamp)
            }
        }
        val bodyStr = payload.toString()
        val mediaType = "application/json; charset=utf-8".toMediaType()
        val path = "/api/chats/${enc(chatGuid)}/read"
        return try {
            executeJsonWithFailover {
                buildRequest(path).post(bodyStr.toRequestBody(mediaType)).build()
            }
            true
        } catch (e: IOException) {
            // Gracefully tolerate older Mac bridge versions that do not yet expose /read
            if (e.message?.contains("404") == true || e.message?.contains("Unknown API route") == true) {
                false
            } else {
                throw e
            }
        }
    }

    suspend fun getLatestUpdate(): AppUpdateInfo? {
        return try {
            val json = executeJsonWithFailover { buildRequest("/api/app-update/latest").get().build() }
            RelayJsonParser.parseUpdateInfo(json)
        } catch (e: IOException) {
            if (e.message?.contains("404") == true || e.message?.contains("Unknown API route") == true) {
                null
            } else {
                throw e
            }
        }
    }

    suspend fun checkForUpdates(): AppUpdateInfo {
        val mediaType = "application/json; charset=utf-8".toMediaType()
        val updateClient = httpClient.newBuilder()
            .readTimeout(90, TimeUnit.SECONDS)
            .build()
        val json = executeJsonWithFailover(client = updateClient) {
            buildRequest("/api/app-update/check").post("{}".toRequestBody(mediaType)).build()
        }
        return RelayJsonParser.parseUpdateInfo(json)
    }

    suspend fun downloadUpdateApk(
        destFile: File,
        expectedSha256: String,
        onProgress: (Float) -> Unit,
    ) = withContext(Dispatchers.IO) {
        destFile.parentFile?.mkdirs()
        val tmpFile = File(destFile.parentFile, "${destFile.name}.tmp")
        val req = buildRequest("/api/app-update/download").get().build()
        val dlClient = httpClient.newBuilder()
            .readTimeout(120, TimeUnit.SECONDS)
            .build()

        dlClient.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                throw IOException("Download failed (HTTP ${resp.code})")
            }
            val body = resp.body ?: throw IOException("Empty APK response")
            val total = body.contentLength().takeIf { it > 0L } ?: 0L
            val headerSha = resp.header("X-Relay-Sha256")?.trim()?.lowercase().orEmpty()
            val targetSha = expectedSha256.trim().lowercase().ifEmpty { headerSha }

            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            val buffer = ByteArray(16 * 1024)

            try {
                body.byteStream().use { input ->
                    FileOutputStream(tmpFile).use { output ->
                        while (true) {
                            val read = input.read(buffer)
                            if (read == -1) break
                            output.write(buffer, 0, read)
                            digest.update(buffer, 0, read)
                            downloaded += read
                            if (total > 0L) {
                                onProgress((downloaded.toFloat() / total.toFloat()).coerceIn(0f, 1f))
                            }
                        }
                        output.flush()
                    }
                }
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (targetSha.isNotEmpty() && actualSha != targetSha) {
                    tmpFile.delete()
                    throw IOException("Update file failed SHA-256 integrity check")
                }
                if (destFile.exists()) destFile.delete()
                if (!tmpFile.renameTo(destFile)) {
                    tmpFile.copyTo(destFile, overwrite = true)
                    tmpFile.delete()
                }
                onProgress(1f)
            } catch (e: Exception) {
                tmpFile.delete()
                throw e
            }
        }
    }

    fun openWebSocket(listener: WebSocketListener): WebSocket? {
        val base = PreferencesStore.normalizeServerUrl(store.serverUrl)
        val token = store.authToken
        if (base.isBlank() || token.isBlank()) return null

        val hostPart = base.replace(WS_SCHEME_REGEX, "")
        val scheme = if (base.startsWith("http://", ignoreCase = true)) "ws" else "wss"
        val wsUrl = "$scheme://$hostPart/ws"

        val req = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer $token")
            .build()

        return httpClient.newWebSocket(req, listener)
    }

    companion object {
        private val WS_SCHEME_REGEX = Regex("^https?://", RegexOption.IGNORE_CASE)
    }
}
