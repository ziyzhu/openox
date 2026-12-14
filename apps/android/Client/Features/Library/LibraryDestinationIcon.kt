package ai.openox.ox.client.features.library

import ai.openox.ox.R
import ai.openox.ox.client.app.iconKind
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.runtime.vm.Actions
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Chat
import androidx.compose.material.icons.automirrored.outlined.ManageSearch
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.Contacts
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.KeyboardCommandKey
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.GridView
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.MonitorHeart
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.ViewAgenda
import androidx.compose.material.icons.outlined.Widgets
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The Services, Files and Skills destinations, as iOS LibraryDestination. */
enum class LibraryDestination(val title: Int) {
    Services(R.string.services),
    Files(R.string.files),
    Skills(R.string.skills),
}

/** The icon family for an action name, as iOS OxActionIconKind. */
enum class OxActionIconKind(val systemImage: ImageVector) {
    Services(Icons.Outlined.GridView),
    FileLibrary(Icons.Outlined.ViewAgenda),
    Skills(Icons.Outlined.KeyboardCommandKey),
    Memory(Icons.Outlined.Psychology),
    Conversations(Icons.Outlined.Forum),
    Web(Icons.Outlined.Language),
    Files(Icons.Outlined.Folder),
    Help(Icons.AutoMirrored.Outlined.ManageSearch),
    Location(Icons.Outlined.LocationOn),
    Notifications(Icons.Outlined.Notifications),
    Calendar(Icons.Outlined.CalendarMonth),
    Reminders(Icons.Outlined.Checklist),
    Messages(Icons.AutoMirrored.Outlined.Chat),
    Contacts(Icons.Outlined.Contacts),
    Health(Icons.Outlined.MonitorHeart),
    Device(Icons.Outlined.PhoneAndroid),
    Code(Icons.Outlined.Code),
    Widgets(Icons.Outlined.Widgets);

    val libraryDestination: LibraryDestination?
        get() = when (this) {
            Services -> LibraryDestination.Services
            FileLibrary -> LibraryDestination.Files
            Skills -> LibraryDestination.Skills
            else -> null
        }

    companion object {
        fun of(actionName: String): OxActionIconKind {
            Actions.iconKind(actionName)?.let { return it }
            if (actionName.startsWith("ox.service.invoke(ios:")) {
                return when (actionName.removePrefix("ox.service.invoke(ios:").split(':', limit = 2).firstOrNull()) {
                    "location" -> Location
                    "notifications" -> Notifications
                    "calendar" -> Calendar
                    "reminders" -> Reminders
                    "messages" -> Messages
                    "contacts" -> Contacts
                    "health" -> Health
                    "files" -> Files
                    else -> Device
                }
            }
            val parts = actionName.split('.')
            val namespace = if (parts.size >= 2 && parts[0] == "ox") parts[1] else ""
            return when (namespace) {
                "app", "native" -> Device
                "service" -> Services
                "artifact" -> FileLibrary
                "skill" -> Skills
                "memory" -> Memory
                "conversation" -> Conversations
                "web" -> Web
                "fs" -> Files
                "help" -> Help
                "widget" -> Widgets
                else -> Code
            }
        }
    }
}

/** An action's icon, drawn as a library glyph for library destinations, as iOS OxActionIcon. */
@Composable
fun OxActionIcon(kind: OxActionIconKind, size: Dp = 22.dp, tint: Color = LocalContentColor.current) {
    val destination = kind.libraryDestination
    if (destination != null) LibraryDestinationIcon(destination, size, tint)
    else Icon(kind.systemImage, null, tint = tint, modifier = Modifier.size(size).clearAndSetSemantics {})
}

/** The stroked Services, Files and Skills glyphs, as iOS LibraryDestinationIcon. */
@Composable
fun LibraryDestinationIcon(destination: LibraryDestination, size: Dp = 22.dp, tint: Color = LocalContentColor.current) {
    Canvas(Modifier.size(size).clearAndSetSemantics {}) {
        val scale = this.size.minDimension / 22f
        fun p(x: Float, y: Float) = Offset(x * scale, y * scale)
        val stroke = Stroke(width = 1.5f * scale, cap = StrokeCap.Round, join = StrokeJoin.Round)
        fun tile(x: Float, y: Float, w: Float, h: Float, r: Float) =
            drawRoundRect(tint, p(x, y), Size(w * scale, h * scale), CornerRadius(r * scale), style = stroke)
        when (destination) {
            LibraryDestination.Services -> listOf(2f to 2f, 13f to 2f, 2f to 13f, 13f to 13f).forEach { (x, y) -> tile(x, y, 7f, 7f, 2f) }
            LibraryDestination.Files -> {
                val back = Path().apply {
                    moveTo(9 * scale, 2 * scale)
                    lineTo(17 * scale, 2 * scale)
                    cubicTo(18.7f * scale, 2 * scale, 20 * scale, 3.3f * scale, 20 * scale, 5 * scale)
                    lineTo(20 * scale, 13 * scale)
                    cubicTo(20 * scale, 14.7f * scale, 18.7f * scale, 16 * scale, 17 * scale, 16 * scale)
                }
                drawPath(back, tint, style = stroke)
                tile(2f, 6f, 14f, 14f, 3f)
            }
            LibraryDestination.Skills -> {
                tile(2f, 3f, 18f, 16f, 3f)
                drawLine(tint, p(13.5f, 7f), p(8.5f, 15f), stroke.width, StrokeCap.Round)
            }
        }
    }
}

/** An empty library notice with the destination's glyph, as iOS LibraryEmptyNote. */
@Composable
fun LibraryEmptyNote(destination: LibraryDestination, title: String, detail: String) {
    Row(
        modifier = Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface, RoundedCornerShape(24.dp)).padding(horizontal = OxSpacing.md, vertical = 14.dp),
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.md),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        LibraryDestinationIcon(destination, 32.dp, LocalOxColors.current.muted)
        Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            Text(detail, style = MaterialTheme.typography.bodySmall, color = LocalOxColors.current.muted)
        }
    }
}
