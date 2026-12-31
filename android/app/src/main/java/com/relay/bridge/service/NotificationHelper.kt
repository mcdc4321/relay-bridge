package com.relay.bridge.service

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import com.relay.bridge.MainActivity
import com.relay.bridge.R
import com.relay.bridge.data.MessageItem
import java.util.concurrent.ConcurrentHashMap

object NotificationHelper {
    private data class StackedMessage(
        val senderName: String,
        val text: String,
        val timestamp: Long,
    )

    private const val MAX_STACKED_MESSAGES = 8
    private val stackedByChat = ConcurrentHashMap<String, MutableList<StackedMessage>>()

    const val CHANNEL_SYNC_STATUS = "relay_sync_status"
    const val CHANNEL_MESSAGES = "relay_incoming_messages"
    const val SYNC_NOTIFICATION_ID = 1001
    const val TEST_NOTIFICATION_ID = 1002
    const val KEY_DIRECT_REPLY = "key_relay_direct_reply"
    const val EXTRA_CHAT_GUID = "extra_chat_guid"
    const val EXTRA_NOTIFICATION_ID = "extra_notification_id"
    const val EXTRA_MESSAGE_DATE = "extra_message_date"
    const val ACTION_DIRECT_REPLY = "com.relay.bridge.ACTION_DIRECT_REPLY"
    const val ACTION_MARK_READ = "com.relay.bridge.ACTION_MARK_READ"

    fun canPostNotifications(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        }
        return true
    }

    fun buildSyncStatusNotification(context: Context, connected: Boolean): Notification {
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            context,
            0,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        return NotificationCompat.Builder(context, CHANNEL_SYNC_STATUS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(if (connected) "Relay connected to Mac" else "Relay reconnecting…")
            .setContentText(
                if (connected) "Listening for incoming iPhone messages"
                else "Waiting for Tailscale or Mac bridge"
            )
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(pi)
            .build()
    }

    fun notificationIdForChat(chatGuid: String): Int =
        2000 + (chatGuid.hashCode() and 0x7fffffff) % 50_000

    fun showIncomingMessageNotification(
        context: Context,
        message: MessageItem,
        conversationTitle: String,
    ) {
        if (!canPostNotifications(context)) return

        val notifId = notificationIdForChat(message.chatGuid)
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_CHAT_GUID, message.chatGuid)
        }
        val contentPi = PendingIntent.getActivity(
            context,
            notifId,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val replyIntent = Intent(context, DirectReplyReceiver::class.java).apply {
            action = ACTION_DIRECT_REPLY
            putExtra(EXTRA_CHAT_GUID, message.chatGuid)
            putExtra(EXTRA_NOTIFICATION_ID, notifId)
        }
        val replyFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val replyPi = PendingIntent.getBroadcast(context, notifId, replyIntent, replyFlags)

        val remoteInput = RemoteInput.Builder(KEY_DIRECT_REPLY)
            .setLabel("Reply via iPhone…")
            .build()

        val replyAction = NotificationCompat.Action.Builder(
            R.drawable.ic_notification,
            "Reply",
            replyPi
        )
            .addRemoteInput(remoteInput)
            .setAllowGeneratedReplies(true)
            .build()

        val markReadIntent = Intent(context, DirectReplyReceiver::class.java).apply {
            action = ACTION_MARK_READ
            putExtra(EXTRA_CHAT_GUID, message.chatGuid)
            putExtra(EXTRA_NOTIFICATION_ID, notifId)
            putExtra(EXTRA_MESSAGE_DATE, message.date)
        }
        val markReadPi = PendingIntent.getBroadcast(
            context,
            notifId + 60_000,
            markReadIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val markReadAction = NotificationCompat.Action.Builder(
            0,
            "Mark as read",
            markReadPi
        )
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
            .setShowsUserInterface(false)
            .build()

        val senderLabel = message.senderName.ifBlank { conversationTitle.ifBlank { "iPhone Message" } }
        val mePerson = Person.Builder().setName("Me").build()

        val bodyText = message.text.ifBlank {
            if (message.attachments.isNotEmpty()) {
                if (message.attachments.size == 1) "Sent an attachment"
                else "Sent ${message.attachments.size} attachments"
            } else {
                "New message"
            }
        }

        val ts = message.date.takeIf { it > 0 } ?: System.currentTimeMillis()
        val history = stackedByChat.compute(message.chatGuid) { _, existing ->
            val list = existing ?: mutableListOf()
            list.add(StackedMessage(senderName = senderLabel, text = bodyText, timestamp = ts))
            while (list.size > MAX_STACKED_MESSAGES) {
                list.removeAt(0)
            }
            list
        } ?: listOf(StackedMessage(senderLabel, bodyText, ts))

        val style = NotificationCompat.MessagingStyle(mePerson)
            .setConversationTitle(
                conversationTitle.takeIf { it.isNotBlank() && it != senderLabel }
            )
        for (item in history.toList()) {
            val person = Person.Builder().setName(item.senderName).build()
            style.addMessage(item.text, item.timestamp, person)
        }

        val notification = NotificationCompat.Builder(context, CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_notification)
            .setStyle(style)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(contentPi)
            .addAction(replyAction)
            .addAction(markReadAction)
            .build()

        runCatching {
            NotificationManagerCompat.from(context).notify(notifId, notification)
        }
    }

    fun showTestNotification(context: Context) {
        if (!canPostNotifications(context)) return
        val openIntent = Intent(context, MainActivity::class.java)
        val pi = PendingIntent.getActivity(
            context,
            TEST_NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Relay Connected")
            .setContentText("Incoming iPhone messages will pop up right here on your Pixel.")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()

        runCatching {
            NotificationManagerCompat.from(context).notify(TEST_NOTIFICATION_ID, notification)
        }
    }

    fun cancelChatNotification(context: Context, chatGuid: String) {
        stackedByChat.remove(chatGuid)
        runCatching {
            NotificationManagerCompat.from(context).cancel(notificationIdForChat(chatGuid))
        }
    }
}
