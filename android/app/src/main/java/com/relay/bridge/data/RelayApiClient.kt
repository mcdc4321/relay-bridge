package com.relay.bridge.data

import android.content.Context
import coil.ImageLoader
import coil.disk.DiskCache
import coil.memory.MemoryCache
import kotlinx.coroutines.Dispatchers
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
    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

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

    private suspend fun executeJson(request: Request): JSONObject = withContext(Dispatchers.IO) {
        httpClient.newCall(request).execute().use { resp ->
            val bodyStr = resp.body?.string().orEmpty()
            val json = runCatching { JSONObject(bodyStr) }.getOrNull()
            if (!resp.isSuccessful) {
                val errMsg = json?.optString("error")?.takeIf { it.isNotBlank() }
                    ?: when (resp.code) {
                        401 -> "Invalid pairing token (401). Double-check your token from Mac Terminal."
                        else -> "Server error (HTTP ${resp.code})"
                    }
                throw IOException(errMsg)
            }
            json ?: JSONObject()
        }
    }

    suspend fun testConnection(serverUrl: String, token: String): BridgeDiagnostics {
        val req = buildRequest("/api/diagnostics", serverUrl, token).get().build()
        return RelayJsonParser.parseDiagnostics(executeJson(req))
    }

    suspend fun getDiagnostics(): BridgeDiagnostics {
        val req = buildRequest("/api/diagnostics").get().build()
        return RelayJsonParser.parseDiagnostics(executeJson(req))
    }

    suspend fun getChats(limit: Int = 80, scope: String = "inbox"): List<ChatSummary> {
        val req = buildRequest("/api/chats?limit=$limit&scope=$scope").get().build()
        val json = executeJson(req)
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
        val req = buildRequest("/api/chats/${enc(chatGuid)}/messages?limit=$limit$beforeQuery")
            .get()
            .build()
        val json = executeJson(req)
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
        val req = buildRequest("/api/search?q=${enc(query)}").get().build()
        val json = executeJson(req)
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
        val body = payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType())
        val req = buildRequest("/api/messages/send").post(body).build()
        val resp = executeJson(req)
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
        val body = payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType())
        val req = buildRequest("/api/messages/react").post(body).build()
        try {
            executeJson(req)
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
        val req = buildRequest("/api/messages/send-attachment")
            .header("x-chat-guid", enc(chatGuid))
            .header("x-filename", enc(filename))
            .header("x-caption", enc(caption))
            .post(bytes.toRequestBody(mediaType))
            .build()
        executeJson(req)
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
        val body = payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType())
        val req = buildRequest("/api/chats/${enc(chatGuid)}/read").post(body).build()
        return try {
            executeJson(req)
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
        val req = buildRequest("/api/app-update/latest").get().build()
        return try {
            RelayJsonParser.parseUpdateInfo(executeJson(req))
        } catch (e: IOException) {
            if (e.message?.contains("404") == true || e.message?.contains("Unknown API route") == true) {
                null
            } else {
                throw e
            }
        }
    }

    suspend fun checkForUpdates(): AppUpdateInfo {
        val body = "{}".toRequestBody("application/json; charset=utf-8".toMediaType())
        val req = buildRequest("/api/app-update/check").post(body).build()
        val updateClient = httpClient.newBuilder()
            .readTimeout(90, TimeUnit.SECONDS)
            .build()
        return withContext(Dispatchers.IO) {
            updateClient.newCall(req).execute().use { resp ->
                val bodyStr = resp.body?.string().orEmpty()
                val json = runCatching { JSONObject(bodyStr) }.getOrNull()
                if (!resp.isSuccessful) {
                    val errMsg = json?.optString("error")?.takeIf { it.isNotBlank() }
                        ?: "Server error (HTTP ${resp.code})"
                    throw IOException(errMsg)
                }
                RelayJsonParser.parseUpdateInfo(json ?: JSONObject())
            }
        }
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
