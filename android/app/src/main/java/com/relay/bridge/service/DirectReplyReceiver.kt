package com.relay.bridge.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import com.relay.bridge.RelayApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

class DirectReplyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        val chatGuid = intent.getStringExtra(NotificationHelper.EXTRA_CHAT_GUID).orEmpty()
        val notifId = intent.getIntExtra(NotificationHelper.EXTRA_NOTIFICATION_ID, -1)
        if (chatGuid.isEmpty()) return

        when (action) {
            NotificationHelper.ACTION_DIRECT_REPLY -> {
                val remoteInput = RemoteInput.getResultsFromIntent(intent) ?: return
                val replyText = remoteInput.getCharSequence(NotificationHelper.KEY_DIRECT_REPLY)
                    ?.toString()
                    ?.trim()
                    .orEmpty()
                if (replyText.isEmpty()) return

                val pendingResult = goAsync()
                CoroutineScope(Dispatchers.IO).launch {
                    try {
                        RelayApp.instance.apiClient.sendText(chatGuid = chatGuid, text = replyText)
                        if (notifId != -1) {
                            NotificationManagerCompat.from(context).cancel(notifId)
                        }
                    } catch (_: Exception) {
                        // Keep notification intact if send failed so user can retry in app
                    } finally {
                        pendingResult.finish()
                    }
                }
            }

            NotificationHelper.ACTION_MARK_READ -> {
                val messageDate = intent.getLongExtra(
                    NotificationHelper.EXTRA_MESSAGE_DATE,
                    System.currentTimeMillis()
                )
                if (notifId != -1) {
                    runCatching { NotificationManagerCompat.from(context).cancel(notifId) }
                }
                val pendingResult = goAsync()
                CoroutineScope(Dispatchers.IO).launch {
                    try {
                        val synced = RelayApp.instance.apiClient.setChatReadState(
                            chatGuid = chatGuid,
                            read = true,
                            upToTimestamp = messageDate,
                        )
                        if (!synced) {
                            RelayApp.instance.preferences.markChatRead(chatGuid, messageDate)
                        } else {
                            RelayApp.instance.preferences.clearChatReadMarker(chatGuid)
                        }
                    } catch (_: Exception) {
                        RelayApp.instance.preferences.markChatRead(chatGuid, messageDate)
                    } finally {
                        pendingResult.finish()
                    }
                }
            }
        }
    }
}
