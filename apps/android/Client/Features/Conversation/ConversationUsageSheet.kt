package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.android.remote.ConversationUsageResult
import ai.openox.ox.android.remote.ContextFill
import ai.openox.ox.android.remote.ContextLayoutEntry
import ai.openox.ox.android.remote.HostClient
import ai.openox.ox.android.remote.UsageTally
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSheet
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.RowDivider
import ai.openox.ox.client.ui.SettingsGroup
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.outlined.BarChart
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Layers
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.text.NumberFormat
import java.util.Currency
import java.util.Locale
import kotlin.coroutines.cancellation.CancellationException

private sealed interface UsageLoad {
    data object Loading : UsageLoad
    data class Loaded(val usage: ConversationUsageResult) : UsageLoad
    data class Failed(val message: String) : UsageLoad
}

@Composable
fun ConversationUsageSheet(client: HostClient, conversationId: String, revision: Int, onDismiss: () -> Unit) {
    var load by remember { mutableStateOf<UsageLoad>(UsageLoad.Loading) }
    LaunchedEffect(conversationId, revision) {
        load = try {
            val usage = client.conversationUsage(conversationId)
            OxLog.info(
                "ConversationUsageSheet.load", "conversation" to conversationId, "complete" to usage.complete,
                "calls" to usage.total.calls, "unreported" to usage.total.unreported, "models" to usage.models.size, "layout" to (usage.layout != null),
            )
            UsageLoad.Loaded(usage)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.warning("ConversationUsageSheet.failed", "conversation" to conversationId, "message" to error.message?.take(200))
            UsageLoad.Failed(error.message ?: "")
        }
    }
    OxSheet(onDismiss, stringResource(R.string.usage), "conversation.usage.sheet") {
        Column(
            Modifier.verticalScroll(rememberScrollState()).navigationBarsPadding().padding(horizontal = 20.dp).padding(bottom = OxSpacing.xl),
            verticalArrangement = Arrangement.spacedBy(OxSpacing.xxl),
        ) {
            when (val current = load) {
                UsageLoad.Loading -> Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) }
                is UsageLoad.Failed -> Notice(current.message, Icons.Outlined.ErrorOutline)
                is UsageLoad.Loaded -> UsageContent(current.usage)
            }
        }
    }
}

@Composable
private fun UsageContent(usage: ConversationUsageResult) {
    if (!usage.complete) Notice(stringResource(R.string.usage_incomplete), Icons.Outlined.ErrorOutline)
    when {
        usage.total.calls == 0 -> Notice(stringResource(R.string.usage_no_calls), Icons.Outlined.BarChart)
        usage.total.reported == 0 -> Notice(stringResource(R.string.usage_unreported, usage.agentName), Icons.Outlined.BarChart)
        else -> {
            usage.contextFill?.let { ContextSection(it) }
            LayoutSection(usage.layout, usage.contextFill)
            SettingsGroup(stringResource(R.string.usage_this_conversation)) {
                Column(Modifier.testTag("conversation.usage.totals")) { TallyRows(usage.total, usage.compactions) }
            }
            if (usage.models.size > 1) {
                SettingsGroup(stringResource(R.string.usage_by_model)) {
                    usage.models.forEachIndexed { index, entry ->
                        if (index > 0) RowDivider()
                        UsageRow(entry.model, summary(entry.tally))
                    }
                }
            }
        }
    }
}

@Composable
private fun Notice(message: String, icon: ImageVector) {
    Row(horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm), verticalAlignment = Alignment.Top) {
        Icon(icon, null, tint = LocalOxColors.current.secondary, modifier = Modifier.size(20.dp))
        Text(message, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.secondary)
    }
}

@Composable
private fun ContextSection(fill: ContextFill) {
    SettingsGroup(stringResource(R.string.usage_context)) {
        Column(Modifier.padding(horizontal = 20.dp, vertical = 14.dp).testTag("conversation.usage.context"), verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
            LinearProgressIndicator(
                progress = { fill.fraction.toFloat() },
                color = if (fill.fraction > 0.8) MaterialTheme.colorScheme.primary else LocalOxColors.current.muted,
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                "${tokens(fill.used)} / ${tokens(fill.limit)} · ${percent(fill.fraction)}",
                style = MaterialTheme.typography.bodyMedium,
                color = LocalOxColors.current.secondary,
            )
        }
    }
}

@Composable
private fun LayoutSection(layout: List<ContextLayoutEntry>?, fill: ContextFill?) {
    if (layout.isNullOrEmpty()) {
        Box(Modifier.testTag("conversation.usage.layoutUnavailable")) { Notice(stringResource(R.string.usage_layout_unavailable), Icons.Outlined.Layers) }
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
        SettingsGroup(stringResource(R.string.usage_whats_in_context)) {
            LayoutBar(layout, maxOf(layout.sumOf { it.tokens }, fill?.limit ?: 0))
            var expanded by remember { mutableStateOf(emptySet<String>()) }
            layout.forEach { entry ->
                RowDivider()
                LayoutRow(entry, entry.id in expanded) {
                    expanded = if (entry.id in expanded) expanded - entry.id else expanded + entry.id
                }
            }
        }
        Text(
            stringResource(R.string.usage_estimated),
            style = MaterialTheme.typography.bodySmall,
            color = LocalOxColors.current.secondary,
            modifier = Modifier.padding(start = 20.dp),
        )
    }
}

@Composable
private fun LayoutBar(layout: List<ContextLayoutEntry>, limit: Int) {
    val description = stringResource(R.string.usage_breakdown)
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp).testTag("conversation.usage.layout")) {
        val width = maxWidth
        Row(
            Modifier.fillMaxWidth().height(10.dp).clip(CircleShape).background(LocalOxColors.current.chip)
                .semantics { contentDescription = description },
            horizontalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            layout.forEach { entry ->
                Box(Modifier.width(maxOf(2.dp, width * (entry.tokens.toFloat() / maxOf(1, limit)))).height(10.dp).background(color(entry.id)))
            }
        }
    }
}

@Composable
private fun LayoutRow(entry: ContextLayoutEntry, expanded: Boolean, onToggle: () -> Unit) {
    val parts = entry.parts.orEmpty()
    Column(Modifier.animateContentSize()) {
        Row(
            Modifier.fillMaxWidth().clickable(enabled = parts.isNotEmpty(), onClick = onToggle)
                .padding(horizontal = 20.dp, vertical = 14.dp).testTag("conversation.usage.layout.${entry.id}"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm),
        ) {
            Box(Modifier.size(8.dp).clip(CircleShape).background(color(entry.id)))
            Text(title(entry.id), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface)
            Spacer(Modifier.weight(1f))
            Text(tokens(entry.tokens), style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.secondary)
            if (parts.isNotEmpty()) {
                Icon(
                    Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = LocalOxColors.current.muted,
                    modifier = Modifier.size(18.dp).rotate(if (expanded) 90f else 0f),
                )
            }
        }
        if (expanded) {
            parts.forEach { part ->
                Row(Modifier.fillMaxWidth().padding(start = 20.dp + OxSpacing.lg, end = 20.dp, top = 6.dp, bottom = 6.dp), horizontalArrangement = Arrangement.spacedBy(OxSpacing.md)) {
                    Text(
                        part.label, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.secondary,
                        maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.weight(1f),
                    )
                    Text(tokens(part.tokens), style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.secondary)
                }
            }
        }
    }
}

@Composable
private fun TallyRows(tally: UsageTally, compactions: Int) {
    UsageRow(stringResource(R.string.usage_input), tokens(tally.input))
    RowDivider()
    UsageRow(stringResource(R.string.usage_cached), tally.cacheHitRate?.let { "${tokens(tally.cachedInput)} · ${percent(it)}" } ?: "—")
    RowDivider()
    UsageRow(stringResource(R.string.usage_cache_writes), tally.cacheWriteInput?.let(::tokens) ?: "—")
    RowDivider()
    UsageRow(stringResource(R.string.usage_output), tokens(tally.output))
    RowDivider()
    UsageRow(stringResource(R.string.usage_cost), cost(tally))
    RowDivider()
    UsageRow(stringResource(R.string.usage_model_calls), calls(tally))
    if (compactions > 0) {
        RowDivider()
        UsageRow(stringResource(R.string.usage_summarized), NumberFormat.getIntegerInstance().format(compactions))
    }
}

@Composable
private fun UsageRow(title: String, value: String) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.md),
    ) {
        Text(title, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurface, maxLines = 1, modifier = Modifier.weight(1f, fill = false))
        Spacer(Modifier.weight(1f))
        Text(value, style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.secondary, maxLines = 1)
    }
}

@Composable
private fun summary(tally: UsageTally): String {
    val tokens = stringResource(R.string.usage_in_out, tokens(tally.input), tokens(tally.output))
    return if (tally.costedCalls == 0 || tally.cost == null) tokens else "$tokens · ${cost(tally)}"
}

@Composable
private fun calls(tally: UsageTally): String = listOfNotNull(
    NumberFormat.getIntegerInstance().format(tally.calls),
    if (tally.failed > 0) pluralStringResource(R.plurals.usage_failed, tally.failed, tally.failed) else null,
    if (tally.unreported > 0) pluralStringResource(R.plurals.usage_unreported_calls, tally.unreported, tally.unreported) else null,
).joinToString(" · ")

@Composable
private fun cost(tally: UsageTally): String {
    val source = tally.cost
    return when {
        tally.costedCalls == 0 || source == null -> "—"
        tally.costedCalls != tally.reported -> stringResource(R.string.usage_cost_partial, dollars(tally.costTotal))
        source == "billed" -> stringResource(R.string.usage_cost_billed, dollars(tally.costTotal))
        else -> "≈ ${dollars(tally.costTotal)}"
    }
}

@Composable
private fun title(category: String): String = stringResource(
    when (category) {
        "system" -> R.string.usage_category_system
        "tools" -> R.string.usage_category_tools
        "user" -> R.string.usage_category_user
        "assistant" -> R.string.usage_category_assistant
        "thinking" -> R.string.usage_category_thinking
        "toolResults" -> R.string.usage_category_tool_results
        "attachments" -> R.string.usage_category_attachments
        else -> R.string.usage_category_summary
    },
)

private fun color(category: String): Color = when (category) {
    "system" -> Color(0xFFFF9500)
    "tools" -> Color(0xFFFFCC00)
    "user" -> Color(0xFF007AFF)
    "assistant" -> Color(0xFF34C759)
    "thinking" -> Color(0xFF00C7BE)
    "toolResults" -> Color(0xFFAF52DE)
    "attachments" -> Color(0xFFFF2D55)
    else -> Color(0xFF8E8E93)
}

internal fun tokens(value: Int): String {
    val units = listOf(1_000_000_000.0 to "B", 1_000_000.0 to "M", 1_000.0 to "K")
    val (scale, suffix) = units.firstOrNull { value >= it.first } ?: return NumberFormat.getIntegerInstance().format(value)
    val scaled = value / scale
    val digits = when {
        scaled >= 100 -> 0
        scaled >= 10 -> 1
        else -> 2
    }
    val format = NumberFormat.getNumberInstance().apply { maximumFractionDigits = digits }
    return format.format(java.math.BigDecimal(scaled).round(java.math.MathContext(3)).toDouble()) + suffix
}

internal fun percent(fraction: Double): String = NumberFormat.getPercentInstance().apply { maximumFractionDigits = 0 }.format(fraction)

private fun dollars(value: Double): String = NumberFormat.getCurrencyInstance(Locale.getDefault()).apply {
    currency = Currency.getInstance("USD")
    maximumFractionDigits = if (value < 1) 3 else 2
    minimumFractionDigits = maximumFractionDigits
}.format(value)
