package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.platform.Haptics
import ai.openox.ox.platform.rememberHaptics
import ai.openox.ox.client.ConversationListState
import ai.openox.ox.client.HostState
import ai.openox.ox.client.automation.automation
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.Outlined
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.glass
import ai.openox.ox.runtime.services.string
import ai.openox.ox.android.remote.ConversationRow
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.Crossfade
import ai.openox.ox.client.ui.CellularAutomatonLoader
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.EditNote
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.DriveFileRenameOutline
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
fun CompletionBanner(row: ConversationRow?, onOpen: (ConversationRow) -> Unit, modifier: Modifier = Modifier) {
    AnimatedVisibility(
        visible = row != null,
        enter = fadeIn() + slideInVertically { -it },
        exit = fadeOut() + slideOutVertically { -it },
        modifier = modifier,
    ) {
        val current = row ?: return@AnimatedVisibility
        Column(
            modifier = Modifier
                .statusBarsPadding()
                .padding(horizontal = OxSpacing.lg, vertical = OxSpacing.sm)
                .fillMaxWidth()
                .glass(RoundedCornerShape(24.dp))
                .clip(RoundedCornerShape(24.dp))
                .clickable { onOpen(current) }
                .padding(horizontal = OxSpacing.lg, vertical = OxSpacing.md)
                .testTag("conversation.completionBanner"),
        ) {
            Text(stringResource(R.string.reply_ready), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
            Text(current.title, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

data class ConversationActions(
    val pin: ((ConversationRow) -> Unit)?,
    val rename: ((ConversationRow) -> Unit)?,
    val delete: ((ConversationRow) -> Unit)?,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SidebarScreen(
    host: HostState,
    list: ConversationListState,
    currentId: String?,
    actions: ConversationActions,
    onRefresh: () -> Unit,
    onOpen: (ConversationRow) -> Unit,
    onNew: () -> Unit,
    onSettings: () -> Unit,
) {
    val search = rememberTextFieldState()
    val query = search.text.toString()
    Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface)) {
        Column(Modifier.fillMaxSize().statusBarsPadding()) {
            Text(
                stringResource(R.string.sidebar_title),
                style = MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold),
                modifier = Modifier.padding(start = OxSpacing.lg + OxSpacing.xs, top = OxSpacing.lg, bottom = OxSpacing.xs).testTag("sidebar.title"),
            )
            when {
                host is HostState.Failed -> Message(host.message)
                list is ConversationListState.Loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                list is ConversationListState.Failed -> Message(list.message)
                list is ConversationListState.Loaded -> {
                    val rows = remember(list.rows, query) {
                        val needle = query.trim().lowercase()
                        val matching = if (needle.isEmpty()) list.rows else list.rows.filter { it.title.lowercase().contains(needle) }
                        sidebarOrder(matching)
                    }
                    PullToRefreshBox(isRefreshing = false, onRefresh = onRefresh, modifier = Modifier.fillMaxSize().testTag("sidebar.list")) {
                        if (rows.isEmpty()) {
                            Message(stringResource(if (query.isBlank()) R.string.conversations_empty else R.string.search_empty))
                        } else {
                            val listState = rememberLazyListState()
                            LaunchedEffect(rows.firstOrNull()?.id) {
                                if (listState.firstVisibleItemIndex <= 1) listState.scrollToItem(0)
                            }
                            LazyColumn(state = listState, contentPadding = PaddingValues(top = OxSpacing.sm, bottom = 120.dp)) {
                                items(rows, key = { it.id }) { row ->
                                    Box(Modifier.animateItem()) {
                                        SidebarRow(row, selected = row.id == currentId, actions = actions, onClick = { onOpen(row) })
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        SidebarBar(
            search = search,
            onSettings = onSettings,
            onNew = onNew,
            modifier = Modifier.align(Alignment.BottomCenter),
        )
    }
}

@Composable
private fun Message(text: String) {
    Box(Modifier.fillMaxSize().padding(OxSpacing.xl), contentAlignment = Alignment.Center) {
        Text(text, style = MaterialTheme.typography.bodyLarge, color = LocalOxColors.current.muted)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SidebarRow(row: ConversationRow, selected: Boolean, actions: ConversationActions, onClick: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val haptics = rememberHaptics()
    val hasMenu = actions.pin != null || actions.rename != null || actions.delete != null
    val status = rowStatus(row)
    Box {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = OxSpacing.md, vertical = 2.dp)
                .clip(RoundedCornerShape(OxSpacing.md))
                .background(if (selected) MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f) else MaterialTheme.colorScheme.surface)
                .combinedClickable(
                    onClick = onClick,
                    onLongClick = if (hasMenu) {
                        {
                            haptics.impact(Haptics.Event.MenuOpened)
                            menu = true
                        }
                    } else null,
                )
                .semantics { stateDescription = status }
                .padding(horizontal = OxSpacing.sm, vertical = 9.dp)
                .testTag("sidebar.row.${row.id}"),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            SidebarStatusDot(row)
            Spacer(Modifier.width(OxSpacing.lg))
            Text(
                row.title.trim().ifBlank { stringResource(R.string.conversation_untitled) },
                style = MaterialTheme.typography.bodyLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = MaterialTheme.shapes.large, modifier = Modifier.automation()) {
            actions.pin?.let { pin ->
                DropdownMenuItem(
                    text = { Text(stringResource(if (row.pinned) R.string.unpin else R.string.pin)) },
                    leadingIcon = { Icon(Icons.Outlined.PushPin, contentDescription = null) },
                    onClick = { menu = false; pin(row) },
                    modifier = Modifier.testTag("sidebar.favoriteRow.${row.id}"),
                )
            }
            actions.rename?.let { rename ->
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.rename)) },
                    leadingIcon = { Icon(Icons.Outlined.DriveFileRenameOutline, contentDescription = null) },
                    onClick = { menu = false; rename(row) },
                    modifier = Modifier.testTag("sidebar.renameRow.${row.id}"),
                )
            }
            actions.delete?.let { delete ->
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.delete), color = MaterialTheme.colorScheme.error) },
                    leadingIcon = { Icon(Icons.Outlined.Delete, contentDescription = null, tint = MaterialTheme.colorScheme.error) },
                    onClick = { menu = false; delete(row) },
                    modifier = Modifier.testTag("sidebar.deleteRow.${row.id}"),
                )
            }
        }
    }
}

@Composable
private fun SidebarBar(search: TextFieldState, onSettings: () -> Unit, onNew: () -> Unit, modifier: Modifier) {
    val surface = MaterialTheme.colorScheme.surface
    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(Brush.verticalGradient(0f to surface.copy(alpha = 0f), 0.4f to surface.copy(alpha = 0.92f), 1f to surface))
            .navigationBarsPadding()
            .padding(horizontal = OxSpacing.lg, vertical = OxSpacing.sm),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.md),
    ) {
        Row(
            modifier = Modifier.weight(1f).height(OxSpacing.touch + 4.dp).glass(CircleShape).padding(horizontal = OxSpacing.md),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Filled.Search, contentDescription = null, tint = LocalOxColors.current.muted, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(OxSpacing.sm))
            Box(Modifier.weight(1f)) {
                if (search.text.isEmpty()) Text(stringResource(R.string.search_conversations), color = LocalOxColors.current.muted, style = MaterialTheme.typography.bodyLarge, maxLines = 1)
                BasicTextField(
                    state = search,
                    lineLimits = TextFieldLineLimits.SingleLine,
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
                    cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                    modifier = Modifier.fillMaxWidth().testTag("sidebar.search"),
                )
            }
            if (search.text.isNotEmpty()) {
                IconButton(onClick = { search.clearText() }, modifier = Modifier.size(28.dp)) {
                    Icon(Icons.Filled.Close, contentDescription = stringResource(R.string.clear), tint = LocalOxColors.current.muted, modifier = Modifier.size(18.dp))
                }
            }
        }
        GlassCircleButton(Icons.Filled.Settings, stringResource(R.string.settings), "sidebar.settings", Modifier.size(OxSpacing.touch + 4.dp), onClick = onSettings)
        GlassCircleButton(Icons.Filled.EditNote, stringResource(R.string.conversations_new), "sidebar.newConversation", Modifier.size(OxSpacing.touch + 4.dp), onClick = onNew)
    }
}

private fun sidebarOrder(rows: List<ConversationRow>): List<ConversationRow> {
    val sorted = rows.sortedByDescending { it.activityDate }
    val (unread, others) = sorted.partition { it.unread }
    val (running, idle) = others.partition { it.running || it.awaiting != null }
    val (pinned, rest) = idle.partition { it.pinned }
    return unread + running + pinned + rest
}

@Composable
private fun SidebarStatusDot(row: ConversationRow, modifier: Modifier = Modifier) {
    val colors = LocalOxColors.current
    Crossfade(sidebarDot(row), modifier.size(16.dp).clearAndSetSemantics {}, label = "sidebarStatusDot") { dot ->
        Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
            when (dot) {
                SidebarDot.Running -> CellularAutomatonLoader(Modifier.testTag("sidebar.running.${row.id}"), size = 12.dp)
                SidebarDot.Awaiting -> Box(Modifier.size(8.dp).background(colors.attention, CircleShape).testTag("sidebar.awaiting.${row.id}"))
                SidebarDot.Unread -> Box(Modifier.size(8.dp).background(colors.indicator, CircleShape).testTag("sidebar.unread.${row.id}"))
                SidebarDot.Stopped -> Box(Modifier.size(8.dp).background(MaterialTheme.colorScheme.error, CircleShape).testTag("sidebar.stopped.${row.id}"))
                SidebarDot.Failed -> Box(Modifier.size(8.dp).background(MaterialTheme.colorScheme.error, CircleShape).testTag("sidebar.failed.${row.id}"))
                SidebarDot.Pinned -> Box(Modifier.size(8.dp).background(colors.secondary, CircleShape))
                SidebarDot.Read -> Box(Modifier.size(10.dp).border(1.dp, colors.secondary, CircleShape))
            }
        }
    }
}

private enum class SidebarDot { Read, Pinned, Running, Awaiting, Unread, Stopped, Failed }

private fun sidebarDot(row: ConversationRow): SidebarDot = when {
    row.running -> SidebarDot.Running
    row.awaiting != null -> SidebarDot.Awaiting
    row.unread -> SidebarDot.Unread
    row.stopped -> SidebarDot.Stopped
    row.failed -> SidebarDot.Failed
    row.pinned -> SidebarDot.Pinned
    else -> SidebarDot.Read
}

private fun awaitingStatus(action: String?): Int = when (action) {
    "approval" -> R.string.status_awaiting_approval
    "login" -> R.string.status_awaiting_login
    "verification" -> R.string.status_awaiting_verification
    "payment" -> R.string.status_awaiting_payment
    else -> R.string.status_awaiting_reply
}

@Composable
private fun rowStatus(row: ConversationRow): String = listOfNotNull(
    if (row.pinned) R.string.status_pinned else null,
    when {
        row.running -> R.string.status_plowing
        row.awaiting != null -> awaitingStatus(row.awaiting)
        row.stopped -> R.string.stopped
        row.unread -> R.string.status_unread
        row.failed -> R.string.status_failed
        else -> null
    },
).map { stringResource(it) }.joinToString(", ")
