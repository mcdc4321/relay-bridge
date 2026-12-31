package com.relay.bridge.ui.screens

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.relay.bridge.BuildConfig
import com.relay.bridge.ui.RelayUiState
import com.relay.bridge.ui.theme.LocalRelayColors

@Composable
fun ChangeBridgeUrlDialog(
    currentUrl: String,
    isBusy: Boolean,
    error: String?,
    onDismiss: () -> Unit,
    onSave: (String) -> Unit,
) {
    val colors = LocalRelayColors.current
    var urlInput by remember(currentUrl) {
        mutableStateOf(if (currentUrl.startsWith("https://")) currentUrl else "")
    }

    AlertDialog(
        onDismissRequest = { if (!isBusy) onDismiss() },
        containerColor = colors.surface,
        title = { Text("Change Mac Bridge URL", fontWeight = FontWeight.Bold, color = colors.textPrimary) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "Enter your Mac's Tailscale URL so Relay works anywhere (5G & any Wi-Fi). Your existing pairing token is kept automatically.",
                    fontSize = 13.sp,
                    color = colors.textSecondary,
                    lineHeight = 18.sp,
                )
                if (currentUrl.isNotBlank()) {
                    Text(
                        text = "Current: $currentUrl",
                        fontSize = 12.sp,
                        color = colors.textMuted,
                    )
                }
                OutlinedTextField(
                    value = urlInput,
                    onValueChange = { urlInput = it },
                    label = { Text("Tailscale URL or IP (or Pairing Link)") },
                    placeholder = { Text("https://macbook-pro.tailXXXX.ts.net") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                )
                if (!error.isNullOrBlank()) {
                    Text(
                        text = error,
                        color = colors.danger,
                        fontSize = 12.5.sp,
                        lineHeight = 17.sp,
                    )
                }
                Text(
                    text = "Tip: Find your Mac's Tailscale URL by running `tailscale serve status` on your Mac, or open the Tailscale app on your Pixel and copy your Mac's name or 100.x.y.z IP.",
                    fontSize = 11.5.sp,
                    color = colors.textMuted,
                    lineHeight = 16.sp,
                )
            }
        },
        confirmButton = {
            Button(
                onClick = { onSave(urlInput) },
                enabled = !isBusy && urlInput.isNotBlank(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.imessageBubble,
                    contentColor = Color.White,
                ),
            ) {
                if (isBusy) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        color = Color.White,
                        strokeWidth = 2.dp,
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                    Text("Testing…")
                } else {
                    Text("Save & Connect")
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !isBusy) { Text("Cancel") }
        },
    )
}

@Composable
fun NewMessageDialog(
    isSending: Boolean,
    onDismiss: () -> Unit,
    onSend: (recipient: String, service: String, text: String) -> Unit,
) {
    val colors = LocalRelayColors.current
    var recipient by remember { mutableStateOf("") }
    var service by remember { mutableStateOf("iMessage") }
    var body by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        title = { Text("New Message", fontWeight = FontWeight.Bold, color = colors.textPrimary) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedTextField(
                    value = recipient,
                    onValueChange = { recipient = it },
                    label = { Text("Phone number or Apple ID email") },
                    placeholder = { Text("+14155550199") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                )

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(
                        selected = service == "iMessage",
                        onClick = { service = "iMessage" },
                        label = { Text("iMessage") },
                    )
                    FilterChip(
                        selected = service == "SMS",
                        onClick = { service = "SMS" },
                        label = { Text("SMS / Text") },
                    )
                }

                OutlinedTextField(
                    value = body,
                    onValueChange = { body = it },
                    label = { Text("Message") },
                    minLines = 3,
                    maxLines = 5,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                )
            }
        },
        confirmButton = {
            Button(
                onClick = { onSend(recipient, service, body) },
                enabled = !isSending && recipient.isNotBlank() && body.isNotBlank(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = if (service == "SMS") colors.smsBubble else colors.imessageBubble,
                    contentColor = Color.White,
                ),
            ) {
                Text(if (isSending) "Sending…" else "Send")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
}

@Composable
fun SettingsDialog(
    state: RelayUiState,
    isLiveConnected: Boolean,
    onDismiss: () -> Unit,
    onLoadDiagnostics: () -> Unit,
    onCheckUpdates: () -> Unit,
    onInstallUpdate: () -> Unit,
    onOpenChangeBridgeUrl: () -> Unit,
    onToggleBackgroundSync: (Boolean) -> Unit,
    onSendTestNotification: () -> Unit,
    onSelectTheme: (String) -> Unit,
    onSignOut: () -> Unit,
) {
    val colors = LocalRelayColors.current
    val context = LocalContext.current

    LaunchedEffect(Unit) {
        onLoadDiagnostics()
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        title = { Text("Settings & Mac Bridge", fontWeight = FontWeight.Bold, color = colors.textPrimary) },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                // Background sync & notifications
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Live Background Alerts", fontWeight = FontWeight.SemiBold, fontSize = 14.5.sp, color = colors.textPrimary)
                        Text(
                            "Keep listening for iPhone texts & enable lock-screen Direct Reply.",
                            fontSize = 12.5.sp,
                            color = colors.textSecondary,
                        )
                    }
                    Switch(
                        checked = state.backgroundSyncEnabled,
                        onCheckedChange = onToggleBackgroundSync,
                    )
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = onSendTestNotification) {
                        Text("Test Alert", fontSize = 13.sp)
                    }
                    OutlinedButton(onClick = {
                        val intent = Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.fromParts("package", context.packageName, null)
                        )
                        context.startActivity(intent)
                    }) {
                        Text("Battery Settings", fontSize = 13.sp)
                    }
                }

                Text(
                    "Tip: In Battery Settings → App battery usage, pick Unrestricted so Pixel never pauses notifications over 5G.",
                    fontSize = 12.sp,
                    color = colors.textMuted,
                    lineHeight = 16.sp,
                )

                HorizontalDivider(color = colors.hairline)

                // Automatic Updates
                Text("Automatic Updates", fontWeight = FontWeight.SemiBold, fontSize = 14.5.sp, color = colors.textPrimary)
                DiagRow("Pixel App", "v${BuildConfig.VERSION_NAME}")
                val bridgeVer = state.updateInfo?.bridgeVersion
                    ?: state.diagnostics?.bridgeVersion
                    ?: "Older bridge"
                DiagRow(
                    "Mac Bridge",
                    if (state.updateInfo?.bridgeUpdating == true) "Updating…" else "v$bridgeVer"
                )
                val info = state.updateInfo
                if (state.isDownloadingUpdate) {
                    LinearProgressIndicator(
                        progress = { state.updateDownloadProgress.coerceIn(0f, 1f) },
                        modifier = Modifier.fillMaxWidth(),
                        color = colors.imessageBubble,
                    )
                    Text(
                        "Downloading Relay v${info?.apkVersionName.orEmpty()} (${(state.updateDownloadProgress * 100).toInt()}%)…",
                        fontSize = 12.sp,
                        color = colors.textSecondary,
                    )
                } else {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(
                            onClick = onCheckUpdates,
                            enabled = !state.isCheckingUpdate,
                        ) {
                            Text(
                                if (state.isCheckingUpdate) "Checking…" else "Check for Updates",
                                fontSize = 13.sp,
                            )
                        }
                        if (state.hasApkUpdate && info != null) {
                            Button(
                                onClick = onInstallUpdate,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.imessageBubble,
                                    contentColor = Color.White,
                                ),
                            ) {
                                Text("Update v${info.apkVersionName}", fontSize = 13.sp)
                            }
                        }
                    }
                }
                if (!info?.lastError.isNullOrBlank()) {
                    Text(
                        info?.lastError.orEmpty(),
                        fontSize = 11.5.sp,
                        color = colors.danger,
                    )
                }

                HorizontalDivider(color = colors.hairline)

                // Theme picker
                Text("Appearance", fontWeight = FontWeight.SemiBold, fontSize = 14.5.sp, color = colors.textPrimary)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("system" to "System", "light" to "Light", "dark" to "Dark").forEach { (key, label) ->
                        FilterChip(
                            selected = state.themeMode == key,
                            onClick = { onSelectTheme(key) },
                            label = { Text(label) },
                        )
                    }
                }

                HorizontalDivider(color = colors.hairline)

                // Bridge Health & Anywhere Routing
                Text("Mac Bridge Health", fontWeight = FontWeight.SemiBold, fontSize = 14.5.sp, color = colors.textPrimary)
                DiagRow("Active URL", state.serverUrl.ifBlank { "Not configured" })
                DiagRow(
                    "Reachability",
                    if (state.isUsingLanOnlyUrl) "Home Wi-Fi only" else "Works anywhere (Remote)"
                )
                if (state.backupServerUrls.isNotEmpty()) {
                    DiagRow("Auto-Failover", "${state.backupServerUrls.size} backup address(es) saved")
                }
                DiagRow("Live Socket", if (isLiveConnected) "Connected" else "Reconnecting…")
                val diag = state.diagnostics
                if (diag != null) {
                    DiagRow(
                        "Messages DB",
                        if (diag.chatDbReadable) "Connected (${diag.totalChats} chats)" else (diag.chatDbError ?: "Unavailable")
                    )
                    DiagRow("Contacts", "${diag.contactsLoaded} loaded (${diag.contactsSource})")
                }
                OutlinedButton(
                    onClick = {
                        onDismiss()
                        onOpenChangeBridgeUrl()
                    }
                ) {
                    Text("Change / Add Bridge URL", fontSize = 13.sp)
                }

                Spacer(modifier = Modifier.height(4.dp))
                HorizontalDivider(color = colors.hairline)

                TextButton(
                    onClick = {
                        onDismiss()
                        onSignOut()
                    }
                ) {
                    Text("Sign Out & Unpair Device", color = colors.danger, fontWeight = FontWeight.SemiBold)
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("Done") }
        },
    )
}

@Composable
private fun DiagRow(label: String, value: String) {
    val colors = LocalRelayColors.current
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(label, fontSize = 12.5.sp, color = colors.textMuted)
        Text(
            value,
            fontSize = 12.5.sp,
            color = colors.textPrimary,
            fontWeight = FontWeight.Medium,
            modifier = Modifier.padding(start = 12.dp),
        )
    }
}
