package com.relay.bridge.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import kotlin.math.abs

data class RelayColors(
    val appBg: Color,
    val surface: Color,
    val surfaceSubtle: Color,
    val textPrimary: Color,
    val textSecondary: Color,
    val textMuted: Color,
    val hairline: Color,
    val imessageBubble: Color,
    val imessageTint: Color,
    val imessageSoft: Color,
    val smsBubble: Color,
    val smsTint: Color,
    val smsSoft: Color,
    val incomingBubble: Color,
    val incomingText: Color,
    val liveGreen: Color,
    val offlineAmber: Color,
    val danger: Color,
)

private val LightRelayColors = RelayColors(
    appBg = Color(0xFFF4F6F9),
    surface = Color(0xFFFFFFFF),
    surfaceSubtle = Color(0xFFEEF1F5),
    textPrimary = Color(0xFF0F172A),
    textSecondary = Color(0xFF516075),
    textMuted = Color(0xFF7F8DA1),
    hairline = Color(0x140F172A),
    imessageBubble = Color(0xFF0A84FF),
    imessageTint = Color(0xFF0072E5),
    imessageSoft = Color(0x1C0072E5),
    smsBubble = Color(0xFF1F9D4C),
    smsTint = Color(0xFF1B8C42),
    smsSoft = Color(0x1F1B8C42),
    incomingBubble = Color(0xFFE7ECF2),
    incomingText = Color(0xFF0F172A),
    liveGreen = Color(0xFF22C55E),
    offlineAmber = Color(0xFFF59E0B),
    danger = Color(0xFFD92D20),
)

private val DarkRelayColors = RelayColors(
    appBg = Color(0xFF101317),
    surface = Color(0xFF171B22),
    surfaceSubtle = Color(0xFF20252F),
    textPrimary = Color(0xFFF1F5F9),
    textSecondary = Color(0xFFA1AEBF),
    textMuted = Color(0xFF707E91),
    hairline = Color(0x14FFFFFF),
    imessageBubble = Color(0xFF0A84FF),
    imessageTint = Color(0xFF4DA3FF),
    imessageSoft = Color(0x284DA3FF),
    smsBubble = Color(0xFF24A854),
    smsTint = Color(0xFF4ADE80),
    smsSoft = Color(0x244ADE80),
    incomingBubble = Color(0xFF252B36),
    incomingText = Color(0xFFF1F5F9),
    liveGreen = Color(0xFF22C55E),
    offlineAmber = Color(0xFFF59E0B),
    danger = Color(0xFFF87171),
)

val LocalRelayColors = staticCompositionLocalOf { LightRelayColors }

@Composable
fun RelayTheme(
    themeMode: String = "system",
    content: @Composable () -> Unit,
) {
    val isDark = when (themeMode) {
        "dark" -> true
        "light" -> false
        else -> isSystemInDarkTheme()
    }
    val relayColors = if (isDark) DarkRelayColors else LightRelayColors
    val m3Scheme = if (isDark) {
        darkColorScheme(
            primary = relayColors.imessageBubble,
            onPrimary = Color.White,
            background = relayColors.appBg,
            onBackground = relayColors.textPrimary,
            surface = relayColors.surface,
            onSurface = relayColors.textPrimary,
            surfaceVariant = relayColors.surfaceSubtle,
            onSurfaceVariant = relayColors.textSecondary,
            outline = relayColors.hairline,
            error = relayColors.danger,
        )
    } else {
        lightColorScheme(
            primary = relayColors.imessageBubble,
            onPrimary = Color.White,
            background = relayColors.appBg,
            onBackground = relayColors.textPrimary,
            surface = relayColors.surface,
            onSurface = relayColors.textPrimary,
            surfaceVariant = relayColors.surfaceSubtle,
            onSurfaceVariant = relayColors.textSecondary,
            outline = relayColors.hairline,
            error = relayColors.danger,
        )
    }

    CompositionLocalProvider(LocalRelayColors provides relayColors) {
        MaterialTheme(
            colorScheme = m3Scheme,
            content = content,
        )
    }
}

private val AvatarPalette = listOf(
    Color(0xFF2563EB),
    Color(0xFF0D9488),
    Color(0xFFD97706),
    Color(0xFFE11D48),
    Color(0xFF0284C7),
    Color(0xFF16A34A),
    Color(0xFF475569),
    Color(0xFFEA580C),
)

fun avatarColorFor(name: String): Color {
    var h = 2166136261L
    for (ch in name.ifBlank { "Relay" }) {
        h = h xor ch.code.toLong()
        h = (h * 16777619L) and 0xffffffffL
    }
    return AvatarPalette[abs((h % AvatarPalette.size).toInt())]
}

fun initialsFor(name: String): String {
    val cleaned = name.replace(Regex("[^\\p{L}\\p{N}\\s]"), "").trim()
    if (cleaned.isEmpty()) return "#"
    val parts = cleaned.split(Regex("\\s+"))
    return if (parts.size == 1) {
        parts[0].take(2).uppercase(Locale.getDefault())
    } else {
        "${parts.first().first()}${parts.last().first()}".uppercase(Locale.getDefault())
    }
}

fun formatShortTime(ts: Long): String {
    if (ts <= 0L) return ""
    val target = Calendar.getInstance().apply { timeInMillis = ts }
    val now = Calendar.getInstance()
    val sameDay = target.get(Calendar.YEAR) == now.get(Calendar.YEAR) &&
        target.get(Calendar.DAY_OF_YEAR) == now.get(Calendar.DAY_OF_YEAR)
    if (sameDay) {
        return SimpleDateFormat("h:mm a", Locale.getDefault()).format(Date(ts))
    }
    val yesterday = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -1) }
    val isYesterday = target.get(Calendar.YEAR) == yesterday.get(Calendar.YEAR) &&
        target.get(Calendar.DAY_OF_YEAR) == yesterday.get(Calendar.DAY_OF_YEAR)
    if (isYesterday) return "Yesterday"
    val diffDays = (now.timeInMillis - ts) / (24 * 60 * 60 * 1000L)
    return if (diffDays in 0..6) {
        SimpleDateFormat("EEE", Locale.getDefault()).format(Date(ts))
    } else {
        SimpleDateFormat("MMM d", Locale.getDefault()).format(Date(ts))
    }
}

fun formatDividerTime(ts: Long): String {
    if (ts <= 0L) return ""
    val timeStr = SimpleDateFormat("h:mm a", Locale.getDefault()).format(Date(ts))
    val target = Calendar.getInstance().apply { timeInMillis = ts }
    val now = Calendar.getInstance()
    val sameDay = target.get(Calendar.YEAR) == now.get(Calendar.YEAR) &&
        target.get(Calendar.DAY_OF_YEAR) == now.get(Calendar.DAY_OF_YEAR)
    if (sameDay) return "Today · $timeStr"

    val yesterday = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -1) }
    val isYesterday = target.get(Calendar.YEAR) == yesterday.get(Calendar.YEAR) &&
        target.get(Calendar.DAY_OF_YEAR) == yesterday.get(Calendar.DAY_OF_YEAR)
    if (isYesterday) return "Yesterday · $timeStr"

    val datePart = SimpleDateFormat("EEE, MMM d", Locale.getDefault()).format(Date(ts))
    return "$datePart · $timeStr"
}
