package com.relay.bridge.data

import org.json.JSONArray
import org.json.JSONObject

data class Participant(
    val handle: String,
    val displayName: String,
    val service: String,
)

data class AttachmentInfo(
    val guid: String,
    val mimeType: String,
    val transferName: String,
    val totalBytes: Long,
    val isImage: Boolean,
    val isVideo: Boolean,
    val isAudio: Boolean,
    val url: String,
)

data class Reaction(
    val type: String,
    val emoji: String,
    val senderHandle: String,
    val senderName: String,
    val isFromMe: Boolean,
    val date: Long,
)

data class MessageItem(
    val rowId: Long,
    val guid: String,
    val chatGuid: String,
    val text: String,
    val isFromMe: Boolean,
    val senderHandle: String,
    val senderName: String,
    val service: String,
    val date: Long,
    val dateDelivered: Long?,
    val dateRead: Long?,
    val isDelivered: Boolean,
    val isRead: Boolean,
    val isSent: Boolean,
    val errorCode: Int,
    val replyToGuid: String?,
    val attachments: List<AttachmentInfo>,
    val reactions: List<Reaction>,
    val isOptimistic: Boolean = false,
)

data class ChatSummary(
    val rowId: Long,
    val guid: String,
    val chatIdentifier: String,
    val displayName: String,
    val service: String,
    val isGroup: Boolean,
    val participants: List<Participant>,
    val lastMessageText: String,
    val lastMessageDate: Long,
    val lastMessageFromMe: Boolean,
    val lastMessageHasAttachment: Boolean,
    val unreadCount: Int,
    val isFiltered: Boolean,
    val isKnownContact: Boolean,
)

data class MessagesPage(
    val chat: ChatSummary,
    val messages: List<MessageItem>,
    val hasMore: Boolean,
)

data class SearchHit(
    val chatGuid: String,
    val chatDisplayName: String,
    val messageRowId: Long,
    val text: String,
    val senderName: String,
    val isFromMe: Boolean,
    val date: Long,
    val service: String,
)

data class BridgeEndpoints(
    val tailscaleHttpsUrl: String?,
    val tailscaleDirectUrl: String?,
    val lanUrl: String?,
    val preferredUrl: String?,
    val allUrls: List<String>,
    val tailscaleRunning: Boolean,
)

data class BridgeDiagnostics(
    val mode: String,
    val bridgeVersion: String,
    val autoUpdateEnabled: Boolean,
    val platform: String,
    val nodeVersion: String,
    val chatDbReadable: Boolean,
    val chatDbError: String?,
    val totalChats: Int,
    val totalMessages: Int,
    val contactsLoaded: Int,
    val contactsSource: String,
    val connectedClients: Int,
    val uptimeSeconds: Long,
    val endpoints: BridgeEndpoints? = null,
)

data class AppUpdateInfo(
    val bridgeVersion: String,
    val latestBridgeVersion: String,
    val bridgeUpdateAvailable: Boolean,
    val bridgeUpdating: Boolean,
    val autoUpdateEnabled: Boolean,
    val updateRepo: String,
    val lastCheckedAt: Long?,
    val lastError: String?,
    val apkVersionCode: Int,
    val apkVersionName: String,
    val apkSha256: String,
    val apkSizeBytes: Long,
    val releaseNotes: String,
    val apkReady: Boolean,
)

sealed class RelayWsEvent {
    data class Connected(
        val mode: String,
        val endpoints: BridgeEndpoints? = null,
    ) : RelayWsEvent()
    data class NewMessages(
        val messages: List<MessageItem>,
        val affectedChatGuids: List<String>,
    ) : RelayWsEvent()
    data class ChatUpdated(val chatGuids: List<String>) : RelayWsEvent()
    data class ReadStateUpdated(
        val unreadCounts: Map<String, Int>,
        val clearedChatGuids: List<String>,
        val changedChatGuids: List<String>,
    ) : RelayWsEvent()
    data class AppUpdateAvailable(
        val bridgeVersion: String,
        val apkVersionCode: Int,
        val apkVersionName: String,
        val releaseNotes: String,
    ) : RelayWsEvent()
}

object RelayJsonParser {
    fun parseParticipant(obj: JSONObject): Participant = Participant(
        handle = obj.optString("handle", ""),
        displayName = obj.optString("displayName", ""),
        service = obj.optString("service", "iMessage"),
    )

    fun parseAttachment(obj: JSONObject): AttachmentInfo = AttachmentInfo(
        guid = obj.optString("guid", ""),
        mimeType = obj.optString("mimeType", "application/octet-stream"),
        transferName = obj.optString("transferName", "attachment"),
        totalBytes = obj.optLong("totalBytes", 0L),
        isImage = obj.optBoolean("isImage", false),
        isVideo = obj.optBoolean("isVideo", false),
        isAudio = obj.optBoolean("isAudio", false),
        url = obj.optString("url", ""),
    )

    fun parseReaction(obj: JSONObject): Reaction = Reaction(
        type = obj.optString("type", "like"),
        emoji = obj.optString("emoji", "👍"),
        senderHandle = obj.optString("senderHandle", ""),
        senderName = obj.optString("senderName", ""),
        isFromMe = obj.optBoolean("isFromMe", false),
        date = obj.optLong("date", 0L),
    )

    fun parseMessage(obj: JSONObject): MessageItem {
        val attArr = obj.optJSONArray("attachments") ?: JSONArray()
        val attachments = buildList(attArr.length()) {
            for (i in 0 until attArr.length()) {
                attArr.optJSONObject(i)?.let { add(parseAttachment(it)) }
            }
        }
        val reactArr = obj.optJSONArray("reactions") ?: JSONArray()
        val reactions = buildList(reactArr.length()) {
            for (i in 0 until reactArr.length()) {
                reactArr.optJSONObject(i)?.let { add(parseReaction(it)) }
            }
        }
        return MessageItem(
            rowId = obj.optLong("rowId", 0L),
            guid = obj.optString("guid", ""),
            chatGuid = obj.optString("chatGuid", ""),
            text = obj.optString("text", ""),
            isFromMe = obj.optBoolean("isFromMe", false),
            senderHandle = obj.optString("senderHandle", ""),
            senderName = obj.optString("senderName", ""),
            service = obj.optString("service", "iMessage"),
            date = obj.optLong("date", 0L),
            dateDelivered = if (obj.isNull("dateDelivered")) null else obj.optLong("dateDelivered", 0L).takeIf { it > 0 },
            dateRead = if (obj.isNull("dateRead")) null else obj.optLong("dateRead", 0L).takeIf { it > 0 },
            isDelivered = obj.optBoolean("isDelivered", false),
            isRead = obj.optBoolean("isRead", false),
            isSent = obj.optBoolean("isSent", false),
            errorCode = obj.optInt("errorCode", 0),
            replyToGuid = obj.optString("replyToGuid", "").takeIf { it.isNotEmpty() && it != "null" },
            attachments = attachments,
            reactions = reactions,
        )
    }

    fun parseChat(obj: JSONObject): ChatSummary {
        val pArr = obj.optJSONArray("participants") ?: JSONArray()
        val participants = buildList(pArr.length()) {
            for (i in 0 until pArr.length()) {
                pArr.optJSONObject(i)?.let { add(parseParticipant(it)) }
            }
        }
        return ChatSummary(
            rowId = obj.optLong("rowId", 0L),
            guid = obj.optString("guid", ""),
            chatIdentifier = obj.optString("chatIdentifier", ""),
            displayName = obj.optString("displayName", "Unknown"),
            service = obj.optString("service", "iMessage"),
            isGroup = obj.optBoolean("isGroup", false),
            participants = participants,
            lastMessageText = obj.optString("lastMessageText", ""),
            lastMessageDate = obj.optLong("lastMessageDate", 0L),
            lastMessageFromMe = obj.optBoolean("lastMessageFromMe", false),
            lastMessageHasAttachment = obj.optBoolean("lastMessageHasAttachment", false),
            unreadCount = obj.optInt("unreadCount", 0),
            isFiltered = obj.optBoolean("isFiltered", false),
            isKnownContact = obj.optBoolean("isKnownContact", true),
        )
    }

    fun parseEndpoints(obj: JSONObject?): BridgeEndpoints? {
        if (obj == null) return null
        val urlsArr = obj.optJSONArray("allUrls") ?: JSONArray()
        val urls = buildList(urlsArr.length()) {
            for (i in 0 until urlsArr.length()) {
                val u = urlsArr.optString(i, "").trim()
                if (u.isNotEmpty() && u != "null") add(u)
            }
        }
        return BridgeEndpoints(
            tailscaleHttpsUrl = obj.optString("tailscaleHttpsUrl", "").takeIf { it.isNotEmpty() && it != "null" },
            tailscaleDirectUrl = obj.optString("tailscaleDirectUrl", "").takeIf { it.isNotEmpty() && it != "null" },
            lanUrl = obj.optString("lanUrl", "").takeIf { it.isNotEmpty() && it != "null" },
            preferredUrl = obj.optString("preferredUrl", "").takeIf { it.isNotEmpty() && it != "null" },
            allUrls = urls,
            tailscaleRunning = obj.optBoolean("tailscaleRunning", false),
        )
    }

    fun parseDiagnostics(obj: JSONObject): BridgeDiagnostics = BridgeDiagnostics(
        mode = obj.optString("mode", "macos-live"),
        bridgeVersion = obj.optString("bridgeVersion", "1.0.0"),
        autoUpdateEnabled = obj.optBoolean("autoUpdateEnabled", false),
        platform = obj.optString("platform", "darwin"),
        nodeVersion = obj.optString("nodeVersion", ""),
        chatDbReadable = obj.optBoolean("chatDbReadable", false),
        chatDbError = obj.optString("chatDbError", "").takeIf { it.isNotEmpty() && it != "null" },
        totalChats = obj.optInt("totalChats", 0),
        totalMessages = obj.optInt("totalMessages", 0),
        contactsLoaded = obj.optInt("contactsLoaded", 0),
        contactsSource = obj.optString("contactsSource", ""),
        connectedClients = obj.optInt("connectedClients", 0),
        uptimeSeconds = obj.optLong("uptimeSeconds", 0L),
        endpoints = parseEndpoints(obj.optJSONObject("endpoints")),
    )

    fun parseUpdateInfo(obj: JSONObject): AppUpdateInfo {
        val apkObj = obj.optJSONObject("apk")
        return AppUpdateInfo(
            bridgeVersion = obj.optString("bridgeVersion", "1.4.0"),
            latestBridgeVersion = obj.optString("latestBridgeVersion", obj.optString("bridgeVersion", "1.4.0")),
            bridgeUpdateAvailable = obj.optBoolean("bridgeUpdateAvailable", false),
            bridgeUpdating = obj.optBoolean("bridgeUpdating", false),
            autoUpdateEnabled = obj.optBoolean("autoUpdateEnabled", true),
            updateRepo = obj.optString("updateRepo", ""),
            lastCheckedAt = if (obj.isNull("lastCheckedAt")) null else obj.optLong("lastCheckedAt", 0L).takeIf { it > 0L },
            lastError = obj.optString("lastError", "").takeIf { it.isNotEmpty() && it != "null" },
            apkVersionCode = apkObj?.optInt("versionCode", 0) ?: 0,
            apkVersionName = apkObj?.optString("versionName", "") ?: "",
            apkSha256 = apkObj?.optString("sha256", "") ?: "",
            apkSizeBytes = apkObj?.optLong("sizeBytes", 0L) ?: 0L,
            releaseNotes = apkObj?.optString("releaseNotes", "") ?: "",
            apkReady = apkObj?.optBoolean("ready", false) ?: false,
        )
    }

    fun parseWsEvent(raw: String): RelayWsEvent? {
        val obj = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        return when (obj.optString("type")) {
            "connected" -> RelayWsEvent.Connected(
                mode = obj.optString("mode", "macos-live"),
                endpoints = parseEndpoints(obj.optJSONObject("endpoints")),
            )
            "new_messages" -> {
                val mArr = obj.optJSONArray("messages") ?: JSONArray()
                val msgs = buildList(mArr.length()) {
                    for (i in 0 until mArr.length()) {
                        mArr.optJSONObject(i)?.let { add(parseMessage(it)) }
                    }
                }
                val gArr = obj.optJSONArray("affectedChatGuids") ?: JSONArray()
                val guids = buildList(gArr.length()) {
                    for (i in 0 until gArr.length()) {
                        val g = gArr.optString(i, "")
                        if (g.isNotEmpty()) add(g)
                    }
                }
                RelayWsEvent.NewMessages(msgs, guids)
            }
            "chat_updated" -> {
                val gArr = obj.optJSONArray("chatGuids") ?: JSONArray()
                val guids = buildList(gArr.length()) {
                    for (i in 0 until gArr.length()) {
                        val g = gArr.optString(i, "")
                        if (g.isNotEmpty()) add(g)
                    }
                }
                RelayWsEvent.ChatUpdated(guids)
            }
            "read_state_updated" -> {
                val countsObj = obj.optJSONObject("unreadCounts")
                val unreadCounts = buildMap<String, Int> {
                    if (countsObj != null) {
                        val keys = countsObj.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            put(k, countsObj.optInt(k, 0))
                        }
                    }
                }
                val clearedArr = obj.optJSONArray("clearedChatGuids") ?: JSONArray()
                val cleared = buildList(clearedArr.length()) {
                    for (i in 0 until clearedArr.length()) {
                        val g = clearedArr.optString(i, "")
                        if (g.isNotEmpty()) add(g)
                    }
                }
                val changedArr = obj.optJSONArray("changedChatGuids") ?: JSONArray()
                val changed = buildList(changedArr.length()) {
                    for (i in 0 until changedArr.length()) {
                        val g = changedArr.optString(i, "")
                        if (g.isNotEmpty()) add(g)
                    }
                }
                RelayWsEvent.ReadStateUpdated(
                    unreadCounts = unreadCounts,
                    clearedChatGuids = cleared,
                    changedChatGuids = changed,
                )
            }
            "app_update_available" -> RelayWsEvent.AppUpdateAvailable(
                bridgeVersion = obj.optString("bridgeVersion", ""),
                apkVersionCode = obj.optInt("apkVersionCode", 0),
                apkVersionName = obj.optString("apkVersionName", ""),
                releaseNotes = obj.optString("releaseNotes", ""),
            )
            else -> null
        }
    }
}
