package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.android.remote.GitRepositoryRow
import ai.openox.ox.android.remote.GitStatusResult
import ai.openox.ox.android.remote.HostClient
import ai.openox.ox.android.remote.HostError
import ai.openox.ox.client.automation.automation
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSheet
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.client.ui.SettingsRow
import ai.openox.ox.client.ui.pressable
import ai.openox.ox.diagnostics.LogPrivacy
import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.DiffDocument
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.CallSplit
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.WifiOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import java.net.URI
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Live status of a repository a remote agent works in: path, link, branch, local commits and pending changes, as iOS GitRepositorySheet. */
@Composable
fun GitRepositorySheet(client: HostClient, conversationID: String, repository: GitRepositoryRow, isBusy: Boolean, onDismiss: () -> Unit) {
    var load by remember { mutableStateOf<GitRepositorySheet.Load>(GitRepositorySheet.Load.Waiting) }
    var switching by remember { mutableStateOf<String?>(null) }
    var switchError by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val status = load.status
    val root = repository.root
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val methodMissing = stringResource(R.string.git_update_ox)
    val unreachable = stringResource(R.string.git_unreachable)
    LaunchedEffect(client, conversationID, root) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            OxLog.info("GitRepositorySheet.poll", "phase" to "start")
            try {
                while (true) {
                    try {
                        val next = client.repositoryStatus(conversationID, root)
                        if (switching == null) load = GitRepositorySheet.Load.Live(next)
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        OxLog.info("GitRepositorySheet.poll", "phase" to "failed", "error" to LogPrivacy.text(error.message.orEmpty(), 200))
                        val message = if ((error as? HostError)?.message?.contains("Method not found") == true) methodMissing else unreachable
                        load = GitRepositorySheet.Load.Stale(load.status, message)
                    }
                    delay(GitRepositorySheet.refreshInterval)
                }
            } finally {
                OxLog.info("GitRepositorySheet.poll", "phase" to "stop")
            }
        }
    }
    fun switchBranch(branch: String) {
        if (switching != null || branch == status?.branch) return
        switching = branch
        scope.launch {
            try {
                load = GitRepositorySheet.Load.Live(client.switchRepositoryBranch(conversationID, root, branch))
                OxLog.info("GitRepositorySheet.switch", "result" to "ok")
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                OxLog.info("GitRepositorySheet.switch", "result" to "failed", "error" to LogPrivacy.text(error.message.orEmpty(), 200))
                switchError = error.message
            } finally {
                switching = null
            }
        }
    }
    OxSheet(onDismiss, repository.name, "conversation.gitRepository.sheet") {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(horizontal = OxSpacing.lg).padding(bottom = OxSpacing.xl),
            verticalArrangement = Arrangement.spacedBy(OxSpacing.xl),
        ) {
            (load as? GitRepositorySheet.Load.Stale)?.let { stale ->
                Row(Modifier.testTag("conversation.gitRepository.error"), horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm), verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Outlined.WifiOff, null, tint = LocalOxColors.current.muted, modifier = Modifier.size(18.dp))
                    Text(stale.message, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted)
                }
            }
            RepositorySection(repository, status, switching, isBusy, ::switchBranch)
            CommitsSection(load)
            ChangesSection(client, conversationID, root, status)
        }
    }
    switchError?.let { message ->
        ai.openox.ox.client.ui.ConfirmDialog(stringResource(R.string.git_switch_failed), message, stringResource(R.string.dismiss), "conversation.gitRepository.switchError",
            destructive = false, onConfirm = {}, onDismiss = { switchError = null })
    }
}

object GitRepositorySheet {
    val refreshInterval = 3.seconds

    sealed interface Load {
        data object Waiting : Load
        data class Live(val value: GitStatusResult) : Load
        data class Stale(val last: GitStatusResult?, val message: String) : Load

        val status: GitStatusResult?
            get() = when (this) {
                Waiting -> null
                is Live -> value
                is Stale -> last
            }
    }

    fun displayPath(path: String): String {
        val parts = path.split('/')
        if (parts.size <= 3 || (parts[1] != "Users" && parts[1] != "home")) return path
        return (listOf("~") + parts.drop(3)).joinToString("/")
    }

    fun shortRemote(url: String): String {
        val uri = runCatching { URI(url) }.getOrNull() ?: return url
        val path = uri.path.orEmpty().trim('/')
        return path.ifEmpty { uri.host ?: url }
    }
}

@Composable
private fun RepositorySection(repository: GitRepositoryRow, status: GitStatusResult?, switching: String?, isBusy: Boolean, onSwitch: (String) -> Unit) {
    val uri = LocalUriHandler.current
    var choosing by remember { mutableStateOf(false) }
    val branches = status?.branches.orEmpty()
    val branch = switching ?: status?.branch ?: repository.summary?.branch
        ?: if (status == null && repository.summary == null) "—" else stringResource(R.string.git_detached)
    SettingsGroup(null) {
        SettingsRow(Icons.Outlined.Folder, stringResource(R.string.git_path), value = GitRepositorySheet.displayPath(repository.root), tag = "conversation.gitRepository.path",
            chevron = false, onClick = null)
        repository.remote?.let { remote ->
            RowDivider()
            SettingsRow(Icons.Outlined.Link, stringResource(R.string.git_link), value = GitRepositorySheet.shortRemote(remote), tag = "conversation.gitRepository.remote",
                tint = MaterialTheme.colorScheme.primary, chevron = false) { uri.openUri(remote) }
        }
        RowDivider()
        Box {
            val enabled = switching == null && branches.size >= 2 && !isBusy
            SettingsRow(Icons.AutoMirrored.Outlined.CallSplit, stringResource(R.string.git_branch), value = branch, tag = "conversation.gitRepository.branch",
                trailing = if (switching != null) ({ CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp) }) else null,
                onClick = if (enabled) ({ choosing = true }) else null)
            DropdownMenu(expanded = choosing, onDismissRequest = { choosing = false }, shape = MaterialTheme.shapes.extraLarge, modifier = Modifier.automation()) {
                branches.forEach { name ->
                    DropdownMenuItem(text = { Text(name) }, onClick = { choosing = false; onSwitch(name) })
                }
            }
        }
    }
}

@Composable
private fun CommitsSection(load: GitRepositorySheet.Load) {
    val status = load.status
    if (status == null) {
        if (load == GitRepositorySheet.Load.Waiting) {
            Box(Modifier.fillMaxWidth().padding(vertical = OxSpacing.lg), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = LocalOxColors.current.muted)
            }
        }
        return
    }
    SectionWithCount(stringResource(R.string.git_local_commits), status.ahead) {
        if (status.commits.isEmpty()) {
            EmptyText(stringResource(if (status.upstream == null) R.string.git_no_upstream else R.string.git_everything_pushed))
        } else {
            status.commits.forEachIndexed { index, commit ->
                if (index > 0) RowDivider()
                Row(Modifier.fillMaxWidth().padding(horizontal = OxSpacing.lg, vertical = OxSpacing.md), horizontalArrangement = Arrangement.spacedBy(OxSpacing.md)) {
                    Text(commit.subject, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    Text(commit.sha, style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace), color = LocalOxColors.current.muted)
                }
            }
        }
    }
}

@Composable
private fun ChangesSection(client: HostClient, conversationID: String, root: String, status: GitStatusResult?) {
    status ?: return
    SectionWithCount(stringResource(R.string.git_pending_changes), status.changes) {
        if (status.files.isEmpty()) {
            EmptyText(stringResource(R.string.git_no_changes))
        } else {
            val rows = remember(status.files) { GitChangeTree(status.files).rows }
            rows.forEachIndexed { index, row ->
                if (index > 0) RowDivider()
                when (row) {
                    is GitChangeTree.Row.Folder -> GitFolderRow(row.path)
                    is GitChangeTree.Row.File -> GitChangeRow(client, conversationID, root, row.change, row.depth)
                }
            }
            if (status.truncated) {
                RowDivider()
                EmptyText(pluralStringResource(R.plurals.git_more_not_shown, status.changes - status.files.size, status.changes - status.files.size))
            }
        }
    }
}

@Composable
private fun SectionWithCount(title: String, count: Int, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        Row(Modifier.padding(horizontal = 20.dp)) {
            Text(title, style = MaterialTheme.typography.labelLarge, color = LocalOxColors.current.muted)
            Spacer(Modifier.weight(1f))
            if (count > 0) Text(count.toString(), style = MaterialTheme.typography.labelLarge.copy(fontFeatureSettings = "tnum"), color = LocalOxColors.current.muted)
        }
        SettingsGroup(null) { content() }
    }
}

@Composable
private fun EmptyText(text: String) {
    Text(text, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted, modifier = Modifier.fillMaxWidth().padding(horizontal = OxSpacing.lg, vertical = OxSpacing.md))
}

/** Changed paths grouped under their folders, as iOS GitChangeTree. */
class GitChangeTree(changes: List<GitStatusResult.Change>) {
    sealed interface Row {
        data class Folder(val path: String) : Row
        data class File(val change: GitStatusResult.Change, val depth: Int) : Row
    }

    val rows: List<Row> = changes.groupBy { it.path.split('/').dropLast(1).joinToString("/") }.toSortedMap(String.CASE_INSENSITIVE_ORDER).flatMap { (folder, files) ->
        val sorted = files.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.path }).map { Row.File(it, if (folder.isEmpty()) 0 else 1) }
        if (folder.isEmpty()) sorted else listOf(Row.Folder(folder)) + sorted
    }
}

@Composable
private fun GitFolderRow(path: String) {
    Row(Modifier.fillMaxWidth().padding(horizontal = OxSpacing.lg, vertical = OxSpacing.md), horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
        verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Outlined.Folder, null, tint = LocalOxColors.current.muted, modifier = Modifier.size(16.dp))
        Text(path, style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace), color = LocalOxColors.current.muted,
            maxLines = 1, overflow = TextOverflow.StartEllipsis)
    }
}

private sealed interface GitDiff {
    data object Collapsed : GitDiff
    data object Loading : GitDiff
    data class Loaded(val text: String, val binary: Boolean, val truncated: Boolean) : GitDiff
    data class Failed(val message: String) : GitDiff
}

private val disclosureSpring = spring<Float>(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow)

@Composable
private fun GitChangeRow(client: HostClient, conversationID: String, root: String, change: GitStatusResult.Change, depth: Int) {
    var diff by remember(change.path) { mutableStateOf<GitDiff>(GitDiff.Collapsed) }
    val scope = rememberCoroutineScope()
    val rotation by animateFloatAsState(if (diff == GitDiff.Collapsed) 0f else 90f, disclosureSpring, label = "disclosure")
    val name = change.path.substringAfterLast('/')
    val expandedLabel = stringResource(if (diff == GitDiff.Collapsed) R.string.collapsed else R.string.expanded)
    Column {
        Row(
            Modifier.fillMaxWidth()
                .pressable({
                    diff = if (diff == GitDiff.Collapsed) GitDiff.Loading else GitDiff.Collapsed
                    OxLog.info("GitRepositorySheet.fileDisclosure", "expanded" to (diff != GitDiff.Collapsed))
                    if (diff == GitDiff.Loading) scope.launch {
                        val next = try {
                            val loaded = client.repositoryDiff(conversationID, root, change.path)
                            GitDiff.Loaded(loaded.diff, loaded.binary, loaded.truncated)
                        } catch (error: CancellationException) {
                            throw error
                        } catch (error: Exception) {
                            GitDiff.Failed(error.message.orEmpty())
                        }
                        if (diff == GitDiff.Loading) diff = next
                    }
                }, enabled = true)
                .padding(start = OxSpacing.lg + OxSpacing.lg * depth, end = OxSpacing.lg, top = OxSpacing.md, bottom = OxSpacing.md)
                .semantics { stateDescription = expandedLabel }
                .testTag("conversation.gitRepository.change.${change.path}"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
        ) {
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = LocalOxColors.current.muted, modifier = Modifier.size(14.dp).rotate(rotation))
            Text(name, style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace), maxLines = 1, overflow = TextOverflow.MiddleEllipsis,
                modifier = Modifier.weight(1f, fill = false))
            Text(stringResource(statusLabel(change.status)), style = MaterialTheme.typography.labelMedium, color = statusColor(change.status))
            Spacer(Modifier.weight(1f))
            if ((change.added ?: 0) + (change.deleted ?: 0) > 0) DiffChangeCounts(change.added ?: 0, change.deleted ?: 0)
        }
        AnimatedVisibility(diff != GitDiff.Collapsed, enter = fadeIn(), exit = fadeOut()) {
            Column(Modifier.padding(bottom = OxSpacing.md), verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
                when (val current = diff) {
                    GitDiff.Collapsed -> Unit
                    GitDiff.Loading -> Box(Modifier.fillMaxWidth().padding(vertical = OxSpacing.sm), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp, color = LocalOxColors.current.muted)
                    }
                    is GitDiff.Failed -> DiffNote(current.message)
                    is GitDiff.Loaded -> {
                        val lines = remember(current.text) { DiffDocument(current.text).files.firstOrNull()?.hunks?.flatMap { it.lines }.orEmpty() }
                        when {
                            current.binary -> DiffNote(stringResource(R.string.diff_binary_changed))
                            lines.isEmpty() -> DiffNote(stringResource(R.string.diff_no_text_changes))
                            else -> DiffHunkBody(lines)
                        }
                        if (current.truncated) DiffNote(stringResource(R.string.git_diff_truncated))
                    }
                }
            }
        }
    }
}

private fun statusLabel(status: String): Int = when (status) {
    "A" -> R.string.diff_added
    "D" -> R.string.diff_deleted
    "R" -> R.string.diff_renamed
    "U" -> R.string.git_conflict
    "?" -> R.string.git_new
    else -> R.string.diff_modified
}

@Composable
private fun statusColor(status: String): Color = when (status) {
    "A", "?" -> Color(0xFF34A853)
    "D", "U" -> MaterialTheme.colorScheme.error
    else -> LocalOxColors.current.muted
}
