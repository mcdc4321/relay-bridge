package com.relay.bridge.ui.screens

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.relay.bridge.R
import com.relay.bridge.data.PreferencesStore
import com.relay.bridge.ui.theme.LocalRelayColors

@Composable
fun PairingScreen(
    isBusy: Boolean,
    error: String?,
    onConnect: (serverUrl: String, token: String) -> Unit,
) {
    val colors = LocalRelayColors.current
    var serverUrl by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    val typedLanWarning = serverUrl.isNotBlank() && PreferencesStore.isPrivateLanUrl(serverUrl)

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.appBg)
            .imePadding()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        contentAlignment = Alignment.Center,
    ) {
        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(24.dp),
            colors = CardDefaults.cardColors(containerColor = colors.surface),
            elevation = CardDefaults.cardElevation(defaultElevation = 3.dp),
        ) {
            Column(
                modifier = Modifier.padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Image(
                        painter = painterResource(id = R.mipmap.ic_launcher),
                        contentDescription = "Relay icon",
                        modifier = Modifier
                            .size(56.dp)
                            .clip(RoundedCornerShape(14.dp)),
                    )
                    Column {
                        Text(
                            text = "Relay",
                            fontSize = 24.sp,
                            fontWeight = FontWeight.Bold,
                            color = colors.textPrimary,
                        )
                        Text(
                            text = "Your iPhone messages, synced privately via your Mac.",
                            fontSize = 13.5.sp,
                            color = colors.textSecondary,
                            lineHeight = 18.sp,
                        )
                    }
                }

                Spacer(modifier = Modifier.height(4.dp))

                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = { serverUrl = it },
                    label = { Text("Mac Tailscale URL (or Pairing Link)") },
                    placeholder = { Text("https://macbook-pro.tailXXXX.ts.net") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                )

                if (typedLanWarning) {
                    Text(
                        text = "Heads up: That looks like a home Wi-Fi IP. Use your Mac's Tailscale URL (https://...ts.net or 100.x.y.z) so Relay works anywhere on 5G — or connect once at home and Relay will auto-upgrade to Tailscale.",
                        color = colors.offlineAmber,
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                    )
                }

                OutlinedTextField(
                    value = token,
                    onValueChange = { token = it },
                    label = { Text("Bridge Pairing Token") },
                    placeholder = { Text("Paste token (auto-filled if in link)") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                )

                if (!error.isNullOrBlank()) {
                    Text(
                        text = error,
                        color = colors.danger,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                        lineHeight = 18.sp,
                    )
                }

                Button(
                    onClick = { onConnect(serverUrl, token) },
                    enabled = !isBusy && serverUrl.isNotBlank(),
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(50.dp),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.imessageBubble,
                        contentColor = Color.White,
                    ),
                ) {
                    if (isBusy) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(20.dp),
                            color = Color.White,
                            strokeWidth = 2.2.dp,
                        )
                        Spacer(modifier = Modifier.width(10.dp))
                        Text("Connecting…", fontWeight = FontWeight.SemiBold)
                    } else {
                        Text("Connect to Mac Bridge", fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
                    }
                }

                Text(
                    text = "Tip: Make sure Tailscale is switched ON on your Pixel. You can paste either your Tailscale URL + token separately, or paste the full pairing link from Relay's Settings.",
                    fontSize = 12.5.sp,
                    color = colors.textMuted,
                    lineHeight = 17.sp,
                )
            }
        }
    }
}
