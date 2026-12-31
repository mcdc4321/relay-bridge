package com.relay.bridge.ui.screens

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.MarkChatRead
import androidx.compose.material.icons.rounded.MarkChatUnread
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.relay.bridge.data.ChatSummary
import com.relay.bridge.data.SearchHit
import com.relay.bridge.ui.RelayUiState
import com.relay.bridge.ui.theme.LocalRelayColors
import com.relay.bridge.ui.theme.avatarColorFor
import com.relay.bridge.ui.theme.formatShortTime
import com.relay.bridge.ui.theme.initialsFor

private val FilterOptions = listOf(
    "all" to "All",
    "known" to "Known",
    "unread" to "Unread",
    "iMessage" to "iMessage",
    "SMS" to "SMS",
    "filtered" to "Filtered",
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun InboxScreen(
    state: RelayUiState,
    isLiveConnected: Boolean,
    effectiveUnread: (ChatSummary) -> Int,
    onSelectChat: (String) -> Unit,
    onToggleReadState: (chatGuid: String, markRead: Boolean) -> Unit,
    onSelectFilter: (String) -> Unit,
    onSearchChange: (String) -> Unit,
    onRefresh: () -> Unit,
    onInstallUpdate: () -> Unit,
    onOpenChangeBridgeUrl: () -> Unit,
    onOpenNewMessage: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val colors = LocalRelayColors.current
    val haptic = LocalHapticFeedback.current
    var searchExpanded by remember { mutableStateOf(false) }
    var actionMenuChat by remember { mutableStateOf<ChatSummary?>(null) }

    val visibleChats = remember(state.chats, state.activeFilter, state.readMarkers, state.localForceUnread) {
        state.chats.filter { chat ->
            when (state.activeFilter) {
                "known" -> chat.isKnownContact
                "unread" -> effectiveUnread(chat) > 0
                "iMessage" -> chat.service == "iMessage"
                "SMS" -> chat.service == "SMS" || chat.service == "RCS"
                else -> true
            }
        }
    }

    Scaffold(
        containerColor = colors.surface,
        topBar = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.surface)
                    .statusBarsPadding()
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "Messages",
                            fontSize = 24.sp,
                            fontWeight = FontWeight.Bold,
                            color = colors.textPrimary,
                        )
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = colors.surfaceSubtle,
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(if (isLiveConnected) colors.liveGreen else colors.offlineAmber)
                                )
                                Text(
                                    text = if (isLiveConnected) "Live" else "Syncing",
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.textSecondary,
                                )
                            }
                        }
                    }

                    Row(verticalAlignment = Alignment.CenterVertically) {
                        IconButton(onClick = {
                            if (searchExpanded) {
                                searchExpanded = false
                                onSearchChange("")
                            } else {
                                searchExpanded = true
                            }
                        }) {
                            Icon(
                                imageVector = if (searchExpanded) Icons.Rounded.Close else Icons.Rounded.Search,
                                contentDescription = "Search",
                                tint = colors.textSecondary,
                            )
                        }
                        IconButton(onClick = onRefresh) {
                            Icon(
                                imageVector = Icons.Rounded.Refresh,
                                contentDescription = "Refresh",
                                tint = colors.textSecondary,
                            )
                        }
                        IconButton(onClick = onOpenSettings) {
                            Icon(
                                imageVector = Icons.Rounded.Settings,
                                contentDescription = "Settings",
                                tint = colors.textSecondary,
                            )
                        }
                    }
                }

                if (searchExpanded) {
                    OutlinedTextField(
                        value = state.searchQuery,
                        onValueChange = onSearchChange,
                        placeholder = { Text("Search people or messages") },
                        singleLine = true,
                        shape = RoundedCornerShape(999.dp),
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedContainerColor = colors.surfaceSubtle,
                            unfocusedContainerColor = colors.surfaceSubtle,
                            focusedBorderColor = colors.imessageTint,
                            unfocusedBorderColor = Color.Transparent,
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 4.dp),
                    )
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterOptions.forEach { (key, label) ->
                        val selected = state.activeFilter == key
                        FilterChip(
                            selected = selected,
                            onClick = { onSelectFilter(key) },
                            label = {
                                Text(
                                    text = label,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            },
                            shape = RoundedCornerShape(999.dp),
                            colors = FilterChipDefaults.filterChipColors(
                                selectedContainerColor = colors.textPrimary,
                                selectedLabelColor = colors.surface,
                                containerColor = Color.Transparent,
                                labelColor = colors.textSecondary,
                            ),
                        )
                    }
                }

                HorizontalDivider(color = colors.hairline)
            }
        },
        floatingActionButton = {
            FloatingActionButton(
                onClick = onOpenNewMessage,
                containerColor = colors.imessageBubble,
                contentColor = Color.White,
                shape = RoundedCornerShape(18.dp),
            ) {
                Icon(Icons.Rounded.Edit, contentDescription = "New message")
            }
        },
    ) { paddingValues ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(paddingValues)
        ) {
            val updateInfo = state.updateInfo
            if (state.hasApkUpdate && updateInfo != null) {
                Surface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 8.dp),
                    shape = RoundedCornerShape(14.dp),
                    color = colors.imessageSoft,
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.SystemUpdate,
                                contentDescription = "Update available",
                                tint = colors.imessageTint,
                                modifier = Modifier.size(22.dp),
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = "Update available · v${updateInfo.apkVersionName}",
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = colors.textPrimary,
                                )
                                if (updateInfo.releaseNotes.isNotBlank()) {
                                    Text(
                                        text = updateInfo.releaseNotes,
                                        fontSize = 12.sp,
                                        color = colors.textSecondary,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                            Button(
                                onClick = onInstallUpdate,
                                enabled = !state.isDownloadingUpdate,
                                shape = RoundedCornerShape(999.dp),
                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.imessageBubble,
                                    contentColor = Color.White,
                                ),
                            ) {
                                Text(
                                    text = if (state.isDownloadingUpdate) "${(state.updateDownloadProgress * 100).toInt()}%" else "Update",
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                        if (state.isDownloadingUpdate) {
                            LinearProgressIndicator(
                                progress = { state.updateDownloadProgress.coerceIn(0f, 1f) },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(999.dp)),
                                color = colors.imessageBubble,
                            )
                        }
                    }
                }
            }

            if (!state.chatsError.isNullOrBlank()) {
                Surface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 8.dp),
                    shape = RoundedCornerShape(14.dp),
                    color = colors.danger.copy(alpha = 0.12f),
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = state.chatsError,
                            color = colors.danger,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(
                                onClick = onOpenChangeBridgeUrl,
                                shape = RoundedCornerShape(999.dp),
                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.imessageBubble,
                                    contentColor = Color.White,
                                ),
                            ) {
                                Text(
                                    text = "Change Bridge URL",
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                            OutlinedButton(
                                onClick = onRefresh,
                                shape = RoundedCornerShape(999.dp),
                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                            ) {
                                Text(
                                    text = "Retry",
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }
                }
            }

            if (state.searchQuery.isNotBlank()) {
                SearchResultsList(
                    query = state.searchQuery,
                    isSearching = state.isSearching,
                    results = state.searchResults,
                    onSelectChat = { guid ->
                        searchExpanded = false
                        onSelectChat(guid)
                    },
                )
            } else {
                PullToRefreshBox(
                    isRefreshing = state.isLoadingChats,
                    onRefresh = onRefresh,
                    modifier = Modifier.fillMaxSize(),
                ) {
                    if (visibleChats.isEmpty() && !state.isLoadingChats) {
                        Box(
                            modifier = Modifier.fillMaxSize(),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = when (state.activeFilter) {
                                    "unread" -> "You're all caught up."
                                    "filtered" -> "No filtered spam or junk threads."
                                    "known" -> "No known contact threads found."
                                    else -> "No conversations found."
                                },
                                color = colors.textMuted,
                                fontSize = 15.sp,
                            )
                        }
                    } else {
                        LazyColumn(
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(top = 4.dp, bottom = 88.dp),
                        ) {
                            items(visibleChats, key = { it.guid }) { chat ->
                                ChatRowItem(
                                    chat = chat,
                                    unreadCount = effectiveUnread(chat),
                                    onClick = { onSelectChat(chat.guid) },
                                    onLongPress = {
                                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                        actionMenuChat = chat
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    val targetChat = actionMenuChat
    if (targetChat != null) {
        val currentlyUnread = effectiveUnread(targetChat) > 0
        Dialog(
            onDismissRequest = { actionMenuChat = null },
            properties = DialogProperties(usePlatformDefaultWidth = false),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.42f))
                    .clickable { actionMenuChat = null }
                    .padding(horizontal = 28.dp),
                contentAlignment = Alignment.Center,
            ) {
                Surface(
                    shape = RoundedCornerShape(20.dp),
                    color = colors.surface,
                    shadowElevation = 10.dp,
                    modifier = Modifier
                        .widthIn(min = 240.dp, max = 320.dp)
                        .clickable(enabled = false) {},
                ) {
                    Column {
                        Text(
                            text = targetChat.displayName,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Bold,
                            color = colors.textPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(horizontal = 18.dp, vertical = 14.dp),
                        )
                        HorizontalDivider(color = colors.hairline)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    actionMenuChat = null
                                    onToggleReadState(targetChat.guid, currentlyUnread)
                                }
                                .padding(horizontal = 18.dp, vertical = 15.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = if (currentlyUnread) "Mark as Read" else "Mark as Unread",
                                fontSize = 15.5.sp,
                                fontWeight = FontWeight.Medium,
                                color = colors.textPrimary,
                            )
                            Icon(
                                imageVector = if (currentlyUnread) Icons.Rounded.MarkChatRead else Icons.Rounded.MarkChatUnread,
                                contentDescription = if (currentlyUnread) "Mark as read" else "Mark as unread",
                                tint = colors.imessageTint,
                                modifier = Modifier.size(21.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatRowItem(
    chat: ChatSummary,
    unreadCount: Int,
    onClick: () -> Unit,
    onLongPress: () -> Unit,
) {
    val colors = LocalRelayColors.current
    val isUnread = unreadCount > 0
    val isSms = chat.service == "SMS" || chat.service == "RCS"

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .combinedClickable(
                onClick = onClick,
                onLongClick = onLongPress,
            )
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(48.dp)
                .clip(CircleShape)
                .background(avatarColorFor(chat.displayName)),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = initialsFor(chat.displayName),
                color = Color.White,
                fontWeight = FontWeight.Bold,
                fontSize = 16.sp,
            )
        }

        Spacer(modifier = Modifier.width(13.dp))

        Column(modifier = Modifier.weight(1f)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = chat.displayName,
                    fontSize = 15.5.sp,
                    fontWeight = if (isUnread) FontWeight.Bold else FontWeight.SemiBold,
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Spacer(modifier = Modifier.width(8.dp))
                Text(
                    text = formatShortTime(chat.lastMessageDate),
                    fontSize = 12.sp,
                    fontWeight = if (isUnread) FontWeight.SemiBold else FontWeight.Normal,
                    color = if (isUnread) colors.imessageTint else colors.textMuted,
                )
            }

            Spacer(modifier = Modifier.height(3.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val prefix = if (chat.lastMessageFromMe) "You: " else ""
                val preview = "$prefix${chat.lastMessageText.ifBlank { "Attachment" }}"
                Text(
                    text = preview,
                    fontSize = 14.sp,
                    fontWeight = if (isUnread) FontWeight.Medium else FontWeight.Normal,
                    color = if (isUnread) colors.textPrimary else colors.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )

                Spacer(modifier = Modifier.width(8.dp))

                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(if (isSms) colors.smsTint else colors.imessageTint)
                )

                if (isUnread) {
                    Spacer(modifier = Modifier.width(6.dp))
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(colors.imessageBubble)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = if (unreadCount > 99) "99+" else unreadCount.toString(),
                            color = Color.White,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SearchResultsList(
    query: String,
    isSearching: Boolean,
    results: List<SearchHit>,
    onSelectChat: (String) -> Unit,
) {
    val colors = LocalRelayColors.current
    if (isSearching) {
        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(color = colors.imessageBubble)
        }
        return
    }
    if (results.isEmpty()) {
        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(
                text = "No messages matching \"$query\"",
                color = colors.textMuted,
                fontSize = 14.5.sp,
            )
        }
        return
    }
    LazyColumn(modifier = Modifier.fillMaxSize()) {
        items(results, key = { "${it.chatGuid}-${it.messageRowId}" }) { hit ->
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { onSelectChat(hit.chatGuid) }
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .background(avatarColorFor(hit.chatDisplayName)),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = initialsFor(hit.chatDisplayName),
                        color = Color.White,
                        fontWeight = FontWeight.Bold,
                        fontSize = 14.sp,
                    )
                }
                Spacer(modifier = Modifier.width(12.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = hit.chatDisplayName,
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 15.sp,
                            color = colors.textPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            text = formatShortTime(hit.date),
                            fontSize = 12.sp,
                            color = colors.textMuted,
                        )
                    }
                    Spacer(modifier = Modifier.height(2.dp))
                    Text(
                        text = "${if (hit.isFromMe) "You: " else ""}${hit.text}",
                        fontSize = 13.5.sp,
                        color = colors.textSecondary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}
