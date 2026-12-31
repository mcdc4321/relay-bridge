package com.relay.bridge.ui.screens

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.MarkChatUnread
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil.compose.AsyncImage
import com.relay.bridge.RelayApp
import com.relay.bridge.data.AttachmentInfo
import com.relay.bridge.data.ChatSummary
import com.relay.bridge.data.MessageItem
import com.relay.bridge.ui.RelayUiState
import com.relay.bridge.ui.theme.LocalRelayColors
import com.relay.bridge.ui.theme.avatarColorFor
import com.relay.bridge.ui.theme.formatDividerTime
import com.relay.bridge.ui.theme.formatShortTime
import com.relay.bridge.ui.theme.initialsFor

private data class QuickReactionOption(
    val type: String,
    val emoji: String,
    val label: String,
)

private val PrimaryTapbacks = listOf(
    QuickReactionOption("love", "❤️", "Love"),
    QuickReactionOption("like", "👍", "Like"),
    QuickReactionOption("dislike", "👎", "Dislike"),
    QuickReactionOption("laugh", "😂", "Laugh"),
    QuickReactionOption("emphasize", "‼️", "Emphasize"),
    QuickReactionOption("question", "❓", "Question"),
)

private val ExtraEmojis = listOf(
    "🔥", "🙌", "😮", "😢", "🎉", "🙏", "💯", "👀", "🥰", "🤯", "👏", "🫡"
)

private data class ParsedBubbleText(
    val inlineQuote: String?,
    val body: String,
)

private fun parseQuotedReplyText(raw: String): ParsedBubbleText {
    if (raw.startsWith("↩ “")) {
        val closeIdx = raw.indexOf("”\n")
        if (closeIdx > 3) {
            val quote = raw.substring(3, closeIdx)
            val body = raw.substring(closeIdx + 2)
            return ParsedBubbleText(quote, body)
        }
    }
    return ParsedBubbleText(null, raw)
}

@Composable
fun ChatScreen(
    state: RelayUiState,
    onBack: () -> Unit,
    onMarkUnread: () -> Unit,
    onLoadOlder: () -> Unit,
    onSend: (text: String, attachmentUri: Uri?) -> Unit,
    onStartReply: (MessageItem) -> Unit,
    onCancelReply: () -> Unit,
    onReact: (message: MessageItem, reactionType: String, emoji: String) -> Unit,
    onCopiedToast: () -> Unit,
) {
    val colors = LocalRelayColors.current
    val haptic = LocalHapticFeedback.current
    val clipboard = LocalClipboardManager.current
    val composerFocus = remember { FocusRequester() }

    val chat = state.activeChat
    val isSms = chat?.service == "SMS" || chat?.service == "RCS"

    var draftText by remember(state.activeChatGuid) { mutableStateOf("") }
    var pendingPhotoUri by remember(state.activeChatGuid) { mutableStateOf<Uri?>(null) }
    var lightboxUrl by remember { mutableStateOf<String?>(null) }
    var selectedMessageForActions by remember { mutableStateOf<MessageItem?>(null) }

    val photoPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia()
    ) { uri ->
        if (uri != null) pendingPhotoUri = uri
    }

    val combinedMessages = remember(state.messages, state.optimisticMessages, state.activeChatGuid) {
        state.messages + state.optimisticMessages.filter { it.chatGuid == state.activeChatGuid }
    }

    val messagesByGuid = remember(combinedMessages) {
        combinedMessages.associateBy { it.guid }
    }

    val listState = rememberLazyListState()
    val newestMessageKey = combinedMessages.lastOrNull()?.let { "${it.guid}:${it.rowId}" }
    var lastScrolledChatGuid by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(state.activeChatGuid, newestMessageKey) {
        if (combinedMessages.isNotEmpty()) {
            val headerOffset = if (state.hasMoreMessages) 1 else 0
            val targetIdx = combinedMessages.lastIndex + headerOffset
            if (lastScrolledChatGuid != state.activeChatGuid) {
                lastScrolledChatGuid = state.activeChatGuid
                listState.scrollToItem(targetIdx)
            } else {
                listState.animateScrollToItem(targetIdx)
            }
        }
    }

    LaunchedEffect(state.replyingTo) {
        if (state.replyingTo != null) {
            runCatching { composerFocus.requestFocus() }
        }
    }

    val lastOutgoingIndex = remember(combinedMessages) {
        combinedMessages.indexOfLast { it.isFromMe }
    }

    Scaffold(
        containerColor = colors.appBg,
        topBar = {
            ThreadTopBar(
                chat = chat,
                isSms = isSms,
                onBack = onBack,
                onMarkUnread = onMarkUnread,
            )
        },
        bottomBar = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.surface)
                    .imePadding()
                    .navigationBarsPadding()
            ) {
                HorizontalDivider(color = colors.hairline)

                // Quoted Reply Strip above composer
                val replyTarget = state.replyingTo
                if (replyTarget != null) {
                    val accent = if (isSms) colors.smsTint else colors.imessageTint
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 7.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .background(colors.surfaceSubtle)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(
                            modifier = Modifier
                                .width(3.dp)
                                .height(34.dp)
                                .clip(RoundedCornerShape(2.dp))
                                .background(accent)
                        )
                        Spacer(modifier = Modifier.width(10.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "Replying to ${if (replyTarget.isFromMe) "yourself" else replyTarget.senderName}",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = accent,
                                maxLines = 1,
                            )
                            Text(
                                text = parseQuotedReplyText(replyTarget.text).body
                                    .ifBlank { "Attachment" },
                                fontSize = 13.sp,
                                color = colors.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        IconButton(
                            onClick = onCancelReply,
                            modifier = Modifier.size(32.dp),
                        ) {
                            Icon(
                                Icons.Rounded.Close,
                                contentDescription = "Cancel reply",
                                tint = colors.textSecondary,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }

                if (pendingPhotoUri != null) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 8.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(colors.surfaceSubtle)
                            .padding(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        AsyncImage(
                            model = pendingPhotoUri,
                            contentDescription = "Selected photo",
                            contentScale = ContentScale.Crop,
                            modifier = Modifier
                                .size(48.dp)
                                .clip(RoundedCornerShape(10.dp)),
                        )
                        Spacer(modifier = Modifier.width(10.dp))
                        Text(
                            text = "Photo ready to send",
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Medium,
                            color = colors.textPrimary,
                            modifier = Modifier.weight(1f),
                        )
                        IconButton(onClick = { pendingPhotoUri = null }) {
                            Icon(
                                Icons.Rounded.Close,
                                contentDescription = "Remove photo",
                                tint = colors.textSecondary,
                            )
                        }
                    }
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.Bottom,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    IconButton(
                        onClick = {
                            photoPicker.launch(
                                PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
                            )
                        },
                        modifier = Modifier
                            .size(40.dp)
                            .clip(CircleShape)
                            .background(colors.surfaceSubtle),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Add,
                            contentDescription = "Attach photo",
                            tint = colors.textSecondary,
                        )
                    }

                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 40.dp, max = 130.dp)
                            .clip(RoundedCornerShape(22.dp))
                            .background(colors.surfaceSubtle)
                            .border(1.dp, colors.hairline, RoundedCornerShape(22.dp))
                            .padding(horizontal = 15.dp, vertical = 10.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        if (draftText.isEmpty()) {
                            Text(
                                text = when {
                                    replyTarget != null -> "Write a reply…"
                                    isSms -> "Text Message (${chat?.service ?: "SMS"})"
                                    else -> "iMessage"
                                },
                                color = colors.textMuted,
                                fontSize = 15.sp,
                            )
                        }
                        BasicTextField(
                            value = draftText,
                            onValueChange = { draftText = it },
                            textStyle = TextStyle(
                                color = colors.textPrimary,
                                fontSize = 15.sp,
                                lineHeight = 20.sp,
                            ),
                            cursorBrush = SolidColor(if (isSms) colors.smsBubble else colors.imessageBubble),
                            modifier = Modifier
                                .fillMaxWidth()
                                .focusRequester(composerFocus),
                        )
                    }

                    val canSend = !state.isSending && (draftText.isNotBlank() || pendingPhotoUri != null)
                    val sendBg = if (isSms) colors.smsBubble else colors.imessageBubble

                    IconButton(
                        onClick = {
                            val t = draftText
                            val uri = pendingPhotoUri
                            draftText = ""
                            pendingPhotoUri = null
                            onSend(t, uri)
                        },
                        enabled = canSend,
                        modifier = Modifier
                            .size(40.dp)
                            .clip(CircleShape)
                            .background(if (canSend) sendBg else sendBg.copy(alpha = 0.35f)),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ArrowUpward,
                            contentDescription = "Send",
                            tint = Color.White,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }
        },
    ) { paddingValues ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(paddingValues)
        ) {
            if (state.isLoadingMessages && combinedMessages.isEmpty()) {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = colors.imessageBubble)
                }
            } else {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 12.dp),
                ) {
                    if (state.hasMoreMessages) {
                        item(key = "load-older") {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(bottom = 10.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                TextButton(
                                    onClick = onLoadOlder,
                                    enabled = !state.isLoadingOlderMessages,
                                ) {
                                    Text(
                                        text = if (state.isLoadingOlderMessages) {
                                            "Loading earlier…"
                                        } else {
                                            "Load earlier messages"
                                        },
                                        color = if (state.isLoadingOlderMessages) {
                                            colors.textMuted
                                        } else {
                                            colors.imessageTint
                                        },
                                    )
                                }
                            }
                        }
                    }

                    itemsIndexed(
                        items = combinedMessages,
                        key = { _, item -> "${item.guid}:${item.rowId}" }
                    ) { index, msg ->
                        val prev = combinedMessages.getOrNull(index - 1)
                        val showDivider = prev == null || (msg.date - prev.date) > 20 * 60 * 1000L
                        val grouped = prev != null &&
                            !showDivider &&
                            prev.isFromMe == msg.isFromMe &&
                            prev.senderHandle == msg.senderHandle &&
                            (msg.date - prev.date) < 4 * 60 * 1000L

                        if (showDivider && msg.date > 0L) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(top = 12.dp, bottom = 8.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = formatDividerTime(msg.date),
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.textMuted,
                                )
                            }
                        }

                        val referencedMsg = msg.replyToGuid?.let { messagesByGuid[it] }

                        MessageBubbleRow(
                            message = msg,
                            referencedMessage = referencedMsg,
                            isGroup = chat?.isGroup == true,
                            groupedWithPrev = grouped,
                            showReceipt = index == lastOutgoingIndex && msg.isFromMe,
                            onImageClick = { fullUrl -> lightboxUrl = fullUrl },
                            onLongPress = {
                                if (!msg.isOptimistic) {
                                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                    selectedMessageForActions = msg
                                }
                            },
                        )
                    }
                }
            }
        }
    }

    // Long-press Emoji Reaction & Response Overlay
    val actionTarget = selectedMessageForActions
    if (actionTarget != null) {
        MessageActionsDialog(
            message = actionTarget,
            onDismiss = { selectedMessageForActions = null },
            onSelectReaction = { type, emoji ->
                selectedMessageForActions = null
                onReact(actionTarget, type, emoji)
            },
            onReply = {
                selectedMessageForActions = null
                onStartReply(actionTarget)
            },
            onCopy = {
                val cleanCopy = parseQuotedReplyText(actionTarget.text).body
                    .ifBlank { actionTarget.text }
                if (cleanCopy.isNotBlank()) {
                    clipboard.setText(AnnotatedString(cleanCopy))
                    onCopiedToast()
                }
                selectedMessageForActions = null
            },
        )
    }

    if (lightboxUrl != null) {
        Dialog(
            onDismissRequest = { lightboxUrl = null },
            properties = DialogProperties(usePlatformDefaultWidth = false),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.94f))
                    .clickable { lightboxUrl = null },
                contentAlignment = Alignment.Center,
            ) {
                AsyncImage(
                    model = lightboxUrl,
                    imageLoader = RelayApp.instance.imageLoader,
                    contentDescription = "Full photo",
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(12.dp),
                )
                IconButton(
                    onClick = { lightboxUrl = null },
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .statusBarsPadding()
                        .padding(12.dp),
                ) {
                    Icon(Icons.Rounded.Close, contentDescription = "Close", tint = Color.White)
                }
            }
        }
    }
}

@Composable
private fun MessageActionsDialog(
    message: MessageItem,
    onDismiss: () -> Unit,
    onSelectReaction: (type: String, emoji: String) -> Unit,
    onReply: () -> Unit,
    onCopy: () -> Unit,
) {
    val colors = LocalRelayColors.current
    var showMoreEmojis by remember { mutableStateOf(false) }
    val previewText = parseQuotedReplyText(message.text).body
        .ifBlank { if (message.attachments.isNotEmpty()) "Attachment" else "" }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.45f))
                .clickable(onClick = onDismiss)
                .padding(horizontal = 20.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(enabled = false) {},
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Primary Tapback Reaction Pill Bar
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = colors.surface,
                    shadowElevation = 10.dp,
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        PrimaryTapbacks.forEach { option ->
                            Box(
                                modifier = Modifier
                                    .size(42.dp)
                                    .clip(CircleShape)
                                    .clickable { onSelectReaction(option.type, option.emoji) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(text = option.emoji, fontSize = 23.sp)
                            }
                        }
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(colors.surfaceSubtle)
                                .clickable { showMoreEmojis = !showMoreEmojis },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = if (showMoreEmojis) Icons.Rounded.Close else Icons.Rounded.Add,
                                contentDescription = "More emojis",
                                tint = colors.textPrimary,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }

                // Expandable Extra Emoji Row
                AnimatedVisibility(visible = showMoreEmojis) {
                    Surface(
                        shape = RoundedCornerShape(20.dp),
                        color = colors.surface,
                        shadowElevation = 8.dp,
                    ) {
                        Row(
                            modifier = Modifier
                                .horizontalScroll(rememberScrollState())
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            ExtraEmojis.forEach { emoji ->
                                Box(
                                    modifier = Modifier
                                        .size(40.dp)
                                        .clip(CircleShape)
                                        .clickable { onSelectReaction("emoji", emoji) },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(text = emoji, fontSize = 22.sp)
                                }
                            }
                        }
                    }
                }

                // Message Preview Snippet
                if (previewText.isNotBlank()) {
                    Surface(
                        shape = RoundedCornerShape(18.dp),
                        color = if (message.isFromMe) colors.imessageBubble else colors.incomingBubble,
                        shadowElevation = 4.dp,
                        modifier = Modifier.widthIn(max = 310.dp),
                    ) {
                        Text(
                            text = previewText,
                            color = if (message.isFromMe) Color.White else colors.incomingText,
                            fontSize = 14.5.sp,
                            maxLines = 4,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                        )
                    }
                }

                // Action Sheet (Reply / Copy)
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = colors.surface,
                    shadowElevation = 8.dp,
                    modifier = Modifier.widthIn(min = 220.dp, max = 280.dp),
                ) {
                    Column {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(onClick = onReply)
                                .padding(horizontal = 18.dp, vertical = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "Reply",
                                fontSize = 15.5.sp,
                                fontWeight = FontWeight.Medium,
                                color = colors.textPrimary,
                            )
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.Reply,
                                contentDescription = "Reply",
                                tint = colors.textSecondary,
                                modifier = Modifier.size(20.dp),
                            )
                        }

                        if (previewText.isNotBlank()) {
                            HorizontalDivider(color = colors.hairline)
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable(onClick = onCopy)
                                    .padding(horizontal = 18.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = "Copy Text",
                                    fontSize = 15.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.textPrimary,
                                )
                                Icon(
                                    imageVector = Icons.Rounded.ContentCopy,
                                    contentDescription = "Copy text",
                                    tint = colors.textSecondary,
                                    modifier = Modifier.size(19.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ThreadTopBar(
    chat: ChatSummary?,
    isSms: Boolean,
    onBack: () -> Unit,
    onMarkUnread: () -> Unit,
) {
    val colors = LocalRelayColors.current
    val title = chat?.displayName ?: "Conversation"
    val subtitle = when {
        chat == null -> ""
        chat.isGroup && chat.participants.isNotEmpty() ->
            "${chat.participants.size} people · ${chat.participants.joinToString(", ") { it.displayName.substringBefore(" ") }}"
        else -> chat.chatIdentifier
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.surface)
            .statusBarsPadding()
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 6.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = "Back",
                    tint = colors.textPrimary,
                )
            }

            Box(
                modifier = Modifier
                    .size(38.dp)
                    .clip(CircleShape)
                    .background(avatarColorFor(title)),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = initialsFor(title),
                    color = Color.White,
                    fontWeight = FontWeight.Bold,
                    fontSize = 14.sp,
                )
            }

            Spacer(modifier = Modifier.width(10.dp))

            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = title,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Bold,
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (subtitle.isNotBlank()) {
                    Text(
                        text = subtitle,
                        fontSize = 12.sp,
                        color = colors.textMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            Spacer(modifier = Modifier.width(6.dp))

            Surface(
                shape = RoundedCornerShape(999.dp),
                color = if (isSms) colors.smsSoft else colors.imessageSoft,
            ) {
                Text(
                    text = chat?.service ?: "iMessage",
                    color = if (isSms) colors.smsTint else colors.imessageTint,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                )
            }

            IconButton(onClick = onMarkUnread) {
                Icon(
                    imageVector = Icons.Rounded.MarkChatUnread,
                    contentDescription = "Mark as unread",
                    tint = colors.textSecondary,
                    modifier = Modifier.size(21.dp),
                )
            }
        }
        HorizontalDivider(color = colors.hairline)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MessageBubbleRow(
    message: MessageItem,
    referencedMessage: MessageItem?,
    isGroup: Boolean,
    groupedWithPrev: Boolean,
    showReceipt: Boolean,
    onImageClick: (String) -> Unit,
    onLongPress: () -> Unit,
) {
    val colors = LocalRelayColors.current
    val isSms = message.service == "SMS" || message.service == "RCS"
    val parsedText = remember(message.text) { parseQuotedReplyText(message.text) }
    val quoteSnippet = parsedText.inlineQuote
        ?: referencedMessage?.let { parseQuotedReplyText(it.text).body.ifBlank { "Attachment" } }
    val quoteAuthor = referencedMessage?.let { if (it.isFromMe) "You" else it.senderName }

    val topPadding = when {
        message.reactions.isNotEmpty() -> 16.dp
        groupedWithPrev -> 3.dp
        else -> 10.dp
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = topPadding)
            .alpha(if (message.isOptimistic) 0.72f else 1f),
        horizontalAlignment = if (message.isFromMe) Alignment.End else Alignment.Start,
    ) {
        if (isGroup && !message.isFromMe && !groupedWithPrev) {
            Text(
                text = message.senderName,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.textSecondary,
                modifier = Modifier.padding(start = 12.dp, bottom = 3.dp),
            )
        }

        if (!quoteSnippet.isNullOrBlank()) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = colors.surfaceSubtle,
                modifier = Modifier
                    .padding(bottom = 3.dp)
                    .widthIn(max = 260.dp)
                    .border(1.dp, colors.hairline, RoundedCornerShape(12.dp)),
            ) {
                Column(modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)) {
                    if (!quoteAuthor.isNullOrBlank()) {
                        Text(
                            text = "Replied to $quoteAuthor",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textMuted,
                            maxLines = 1,
                        )
                    }
                    Text(
                        text = quoteSnippet,
                        fontSize = 12.5.sp,
                        color = colors.textSecondary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        Box {
            Column(
                horizontalAlignment = if (message.isFromMe) Alignment.End else Alignment.Start,
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                for (att in message.attachments) {
                    AttachmentCard(
                        att = att,
                        onImageClick = onImageClick,
                        onLongPress = onLongPress,
                    )
                }

                if (parsedText.body.isNotBlank()) {
                    val shape = if (message.isFromMe) {
                        RoundedCornerShape(
                            topStart = 20.dp,
                            topEnd = if (groupedWithPrev) 6.dp else 20.dp,
                            bottomStart = 20.dp,
                            bottomEnd = 6.dp,
                        )
                    } else {
                        RoundedCornerShape(
                            topStart = if (groupedWithPrev) 6.dp else 20.dp,
                            topEnd = 20.dp,
                            bottomStart = 6.dp,
                            bottomEnd = 20.dp,
                        )
                    }

                    val bubbleColor = when {
                        !message.isFromMe -> colors.incomingBubble
                        isSms -> colors.smsBubble
                        else -> colors.imessageBubble
                    }
                    val textColor = if (message.isFromMe) Color.White else colors.incomingText

                    Box(
                        modifier = Modifier
                            .widthIn(max = 300.dp)
                            .clip(shape)
                            .background(bubbleColor)
                            .combinedClickable(
                                onClick = {},
                                onLongClick = onLongPress,
                            )
                            .padding(horizontal = 14.dp, vertical = 9.5.dp)
                    ) {
                        Text(
                            text = parsedText.body,
                            color = textColor,
                            fontSize = 15.sp,
                            lineHeight = 21.sp,
                        )
                    }
                }
            }

            if (message.reactions.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .align(if (message.isFromMe) Alignment.TopStart else Alignment.TopEnd)
                        .offset(
                            x = if (message.isFromMe) (-6).dp else 6.dp,
                            y = (-12).dp,
                        ),
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    message.reactions.forEach { reaction ->
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = colors.surface,
                            shadowElevation = 2.dp,
                            modifier = Modifier.border(1.dp, colors.hairline, RoundedCornerShape(999.dp)),
                        ) {
                            Text(
                                text = reaction.emoji,
                                fontSize = 12.sp,
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                        }
                    }
                }
            }
        }

        if (showReceipt) {
            val receiptText = when {
                message.isOptimistic -> "Sending via Mac…"
                message.errorCode != 0 -> "Not Delivered"
                message.dateRead != null -> "Read ${formatShortTime(message.dateRead)}"
                message.isDelivered -> "Delivered"
                message.isSent -> "Sent"
                else -> ""
            }
            if (receiptText.isNotEmpty()) {
                Text(
                    text = receiptText,
                    fontSize = 11.sp,
                    color = colors.textMuted,
                    modifier = Modifier.padding(top = 4.dp, end = 4.dp),
                )
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AttachmentCard(
    att: AttachmentInfo,
    onImageClick: (String) -> Unit,
    onLongPress: () -> Unit,
) {
    val colors = LocalRelayColors.current
    val fullUrl = RelayApp.instance.apiClient.buildFullUrl(att.url)

    if (att.isImage) {
        AsyncImage(
            model = fullUrl,
            imageLoader = RelayApp.instance.imageLoader,
            contentDescription = att.transferName,
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .widthIn(min = 140.dp, max = 260.dp)
                .heightIn(min = 100.dp, max = 280.dp)
                .clip(RoundedCornerShape(18.dp))
                .background(colors.surfaceSubtle)
                .combinedClickable(
                    onClick = { onImageClick(fullUrl) },
                    onLongClick = onLongPress,
                ),
        )
    } else {
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = colors.surface,
            shadowElevation = 1.dp,
            modifier = Modifier
                .border(1.dp, colors.hairline, RoundedCornerShape(14.dp))
                .combinedClickable(
                    onClick = {},
                    onLongClick = onLongPress,
                ),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.AttachFile,
                    contentDescription = null,
                    tint = colors.imessageTint,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = att.transferName,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.Medium,
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}
