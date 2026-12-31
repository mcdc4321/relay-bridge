package com.relay.bridge

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import coil.ImageLoader
import com.relay.bridge.data.PreferencesStore
import com.relay.bridge.data.RelayApiClient
import com.relay.bridge.service.NotificationHelper
import java.io.File

class RelayApp : Application() {
    lateinit var preferences: PreferencesStore
        private set
    lateinit var apiClient: RelayApiClient
        private set
    lateinit var imageLoader: ImageLoader
        private set

    override fun onCreate() {
        super.onCreate()
        instance = this
        preferences = PreferencesStore(this)
        apiClient = RelayApiClient(preferences)
        imageLoader = apiClient.createImageLoader(this)
        createNotificationChannels()
        pruneStaleUpdateApks()
    }

    private fun pruneStaleUpdateApks() {
        runCatching {
            val dir = File(cacheDir, "updates")
            if (!dir.exists()) return
            val cutoff = System.currentTimeMillis() - 60 * 60 * 1000L
            dir.listFiles()?.forEach { file ->
                if (file.isFile && file.lastModified() < cutoff) {
                    file.delete()
                }
            }
        }
    }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(NotificationManager::class.java)

        val statusChannel = NotificationChannel(
            NotificationHelper.CHANNEL_SYNC_STATUS,
            "Mac Bridge Connection",
            NotificationManager.IMPORTANCE_MIN
        ).apply {
            description = "Keeps Relay connected to your Mac bridge in the background."
            setShowBadge(false)
        }

        val messageChannel = NotificationChannel(
            NotificationHelper.CHANNEL_MESSAGES,
            "iPhone Messages",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Incoming iMessage, SMS, and RCS alerts from your iPhone."
            enableVibration(true)
            setShowBadge(true)
        }

        nm.createNotificationChannel(statusChannel)
        nm.createNotificationChannel(messageChannel)
    }

    companion object {
        lateinit var instance: RelayApp
            private set
    }
}
