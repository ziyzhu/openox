package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.android.remote.GitRepositoryRow
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.glass
import ai.openox.ox.client.ui.pressable
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.MenuBook
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import java.io.File

/** A glass chip above the composer naming a repository the agent works in, as iOS GitRepositoryChip. */
@Composable
fun GitRepositoryChip(repository: GitRepositoryRow, label: GitRepositoryLabel, onOpen: () -> Unit) {
    val description = stringResource(R.string.git_repository_named, label.accessibilityText)
    val muted = LocalOxColors.current.muted
    Row(
        modifier = Modifier
            .heightIn(min = OxSpacing.touch)
            .padding(vertical = 6.dp)
            .glass(CircleShape)
            .clip(CircleShape)
            .pressable({
                OxLog.info("GitRepositoryChip.open", "summary" to (repository.summary != null))
                onOpen()
            }, enabled = true)
            .height(32.dp)
            .padding(horizontal = OxSpacing.md)
            .clearAndSetSemantics { contentDescription = description }
            .testTag("conversation.gitRepository.${repository.root}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(Icons.AutoMirrored.Outlined.MenuBook, null, modifier = Modifier.size(16.dp))
        Text(
            buildAnnotatedString {
                label.parent?.let { withStyle(SpanStyle(color = muted)) { append("$it/") } }
                append(label.name)
            },
            style = MaterialTheme.typography.labelLarge,
            maxLines = 1,
        )
    }
}

/** A dashed chip under a turn's steps naming a repository that turn's git commands touched, as iOS GitRepositoryTurnChip. */
@Composable
fun GitRepositoryTurnChip(label: GitRepositoryLabel, accessibilityIdentifier: String, onOpen: () -> Unit) {
    val description = stringResource(R.string.git_repository_named, label.accessibilityText)
    val muted = LocalOxColors.current.muted
    Row(
        modifier = Modifier
            .heightIn(min = OxSpacing.touch)
            .pressable(onOpen, enabled = true)
            .clearAndSetSemantics { contentDescription = description }
            .testTag(accessibilityIdentifier),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier.dashedChipOutline(muted).padding(start = 8.dp, end = 10.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(Icons.AutoMirrored.Outlined.MenuBook, null, tint = muted, modifier = Modifier.size(16.dp))
            Text(label.accessibilityText, style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1,
                overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.widthIn(max = 240.dp))
        }
    }
}

/** The repositories a remote agent reported and how to open one, matched to a turn's git commands, as iOS ConversationRepositories. */
class ConversationRepositories(val repositories: List<GitRepositoryRow>, val workingDirectory: String?, val open: (String) -> Unit) {
    fun used(commands: List<String>): List<GitRepositoryRow> {
        if (repositories.isEmpty()) return emptyList()
        val directories = commands.flatMap { gitDirectories(it, workingDirectory.orEmpty()) }
        return repositories.filter { repository -> directories.any { directory(it, repository.root) } }
    }

    private companion object {
        val ASSIGNMENT = Regex("^[A-Za-z_][A-Za-z0-9_]*=")

        fun gitDirectories(command: String, workingDirectory: String): List<String> {
            var current = workingDirectory
            val directories = mutableListOf<String>()
            command.split(';', '|', '&', '\n').forEach { segment ->
                val words = segment.split(' ').filter { it.isNotEmpty() }.map { it.trim('"', '\'') }.dropWhile { ASSIGNMENT.containsMatchIn(it) }
                if (words.firstOrNull() == "cd" && words.size > 1) current = resolve(words[1], current)
                if (words.firstOrNull() != "git") return@forEach
                var directory = current
                var index = 1
                while (index < words.size - 1 && words[index].startsWith("-")) {
                    if (words[index] == "-C") {
                        index += 1
                        directory = resolve(words[index], directory)
                    }
                    index += 1
                }
                directories += directory
            }
            return directories
        }

        fun resolve(path: String, base: String): String {
            if (path.startsWith("~")) return path
            return File(if (path.startsWith("/")) path else "$base/$path").normalize().path
        }

        fun directory(directory: String, root: String): Boolean {
            if (!directory.startsWith("~")) return directory == root || directory.startsWith("$root/")
            val components = directory.drop(1).split('/').filter { it.isNotEmpty() }.toMutableList()
            while (components.isNotEmpty()) {
                if (root.endsWith("/" + components.joinToString("/"))) return true
                components.removeAt(components.lastIndex)
            }
            return false
        }
    }
}

val LocalConversationRepositories = compositionLocalOf<ConversationRepositories?> { null }

/** A repository's name, with its parent folder when two share a name, as iOS GitRepositoryLabel. */
data class GitRepositoryLabel(val name: String, val parent: String?) {
    val accessibilityText: String get() = parent?.let { "$it/$name" } ?: name

    companion object {
        fun labels(repositories: List<GitRepositoryRow>): Map<String, GitRepositoryLabel> {
            val counts = repositories.groupingBy { it.name }.eachCount()
            return repositories.associate { repository ->
                val parent = if ((counts[repository.name] ?: 0) > 1) repository.root.split('/').filter { it.isNotEmpty() }.dropLast(1).lastOrNull() else null
                repository.root to GitRepositoryLabel(repository.name, parent)
            }
        }
    }
}
