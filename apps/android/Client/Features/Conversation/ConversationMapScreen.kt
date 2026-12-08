package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.ChipButton
import ai.openox.ox.client.ui.ChipStyle
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.pressable
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CloseFullscreen
import androidx.compose.material.icons.filled.Map
import androidx.compose.material.icons.filled.Place
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties

/** The full-screen map with an overview, route and place details below it, as iOS ConversationMapScreen. */
@Composable
fun ConversationMapScreen(map: ConversationMap, onDismiss: () -> Unit) {
    val context = LocalContext.current
    var selection by remember { mutableStateOf<ConversationMapScreen.Selection?>(null) }
    val transports = remember { mutableStateMapOf<Int, ConversationMap.Route.Transport>().apply { putAll(map.defaultTransports) } }
    val outcomes = remember(map) { ConversationMapDirections.outcomes(map) }
    fun select(target: ConversationMapScreen.Selection?) {
        if (target == selection) return
        selection = target
        when (target) {
            is ConversationMapScreen.Selection.Place -> OxLog.info("ConversationMap.select", "place" to target.index,
                "detail" to (map.markers[target.index].detail != null), "placeID" to (map.markers[target.index].placeID != null))
            is ConversationMapScreen.Selection.Route -> OxLog.info("ConversationMap.select", "route" to target.index,
                "transport" to (transports[target.index] ?: map.legs[target.index].mode).name.lowercase())
            null -> OxLog.info("ConversationMap.select", "selection" to "none")
        }
    }
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface)) {
            Box(Modifier.weight(1f).fillMaxWidth()) {
                ConversationMapCanvas(map, selected = (selection as? ConversationMapScreen.Selection.Place)?.index, modifier = Modifier.fillMaxSize())
                Row(
                    Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = OxSpacing.lg, vertical = OxSpacing.sm),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    ConversationMapGlassButton(Icons.Filled.Close, stringResource(R.string.map_close), 44.dp, "conversation.map.close", onDismiss)
                    if (map.markers.size > 1) {
                        ConversationMapGlassButton(Icons.Filled.CloseFullscreen, stringResource(R.string.map_show_all), 44.dp, "conversation.map.showAll") {
                            select(null)
                            OxLog.info("ConversationMap.showAll", "markers" to map.markers.size)
                        }
                    }
                }
            }
            AnimatedContent(
                targetState = selection,
                transitionSpec = { fadeIn(spring(stiffness = Spring.StiffnessMediumLow)) togetherWith fadeOut(spring(stiffness = Spring.StiffnessMediumLow)) },
                label = "mapSheet",
                modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp).navigationBarsPadding(),
            ) { target ->
                when (target) {
                    is ConversationMapScreen.Selection.Place -> ConversationMapPlaceSheet(map.markers[target.index]) { select(null) }
                    is ConversationMapScreen.Selection.Route -> ConversationMapRouteSheet(
                        title = map.title(map.legs[target.index]),
                        transport = transports[target.index] ?: map.legs[target.index].mode,
                        onTransport = { transport ->
                            if (transports[target.index] != transport) {
                                transports[target.index] = transport
                                OxLog.info("ConversationMap.transport", "route" to target.index, "transport" to transport.name.lowercase())
                            }
                        },
                        outcome = outcomes[target.index],
                        onDirections = {
                            ConversationMapDirections.openInMaps(context, map.legs[target.index], transports[target.index] ?: map.legs[target.index].mode, map)
                        },
                        onClose = { select(null) },
                    )
                    null -> Overview(map, transports, outcomes, ::select)
                }
            }
        }
    }
}

object ConversationMapScreen {
    sealed interface Selection {
        data class Place(val index: Int) : Selection
        data class Route(val index: Int) : Selection
    }
}

@Composable
private fun Overview(
    map: ConversationMap,
    transports: Map<Int, ConversationMap.Route.Transport>,
    outcomes: Map<Int, ConversationMapDirections.Outcome>,
    select: (ConversationMapScreen.Selection?) -> Unit,
) {
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(top = OxSpacing.sm)) {
        ConversationMapSheetHeader(
            icon = if (map.legs.size == 1) (transports[0] ?: map.legs[0].mode).icon else Icons.Filled.Map,
            title = map.summary,
            subtitle = if (map.legs.size == 1) routeSummary(outcomes[0]) else map.caption,
            accessibilityIdentifier = "conversation.map.overview",
            onClose = null,
        )
        map.legs.forEachIndexed { index, leg ->
            HorizontalDivider(Modifier.padding(start = OxSpacing.lg), color = LocalOxColors.current.outline)
            MapRow((transports[index] ?: leg.mode).icon, map.title(leg), routeSummary(outcomes[index]), "conversation.map.route.$index") {
                select(ConversationMapScreen.Selection.Route(index))
            }
        }
        map.markers.forEachIndexed { index, marker ->
            HorizontalDivider(Modifier.padding(start = OxSpacing.lg), color = LocalOxColors.current.outline)
            MapRow(Icons.Filled.Place, marker.title, marker.detail?.address, "conversation.map.place.$index") {
                select(ConversationMapScreen.Selection.Place(index))
            }
        }
    }
}

@Composable
private fun routeSummary(outcome: ConversationMapDirections.Outcome?): String = when (outcome) {
    ConversationMapDirections.Outcome.Unavailable -> stringResource(R.string.map_route_unavailable)
    null -> stringResource(R.string.map_finding_route)
}

@Composable
private fun MapRow(icon: ImageVector, title: String, subtitle: String?, accessibilityIdentifier: String, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = OxSpacing.touch).pressable(onClick, enabled = true)
            .padding(horizontal = OxSpacing.lg, vertical = OxSpacing.sm).testTag(accessibilityIdentifier),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.md),
    ) {
        ConversationMapIcon(icon)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            subtitle?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = LocalOxColors.current.muted, maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = LocalOxColors.current.muted, modifier = Modifier.size(18.dp))
    }
}

@Composable
private fun ConversationMapSheetHeader(icon: ImageVector, title: String, subtitle: String?, accessibilityIdentifier: String, onClose: (() -> Unit)?) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = OxSpacing.touch).padding(horizontal = OxSpacing.lg, vertical = OxSpacing.sm),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(OxSpacing.md),
    ) {
        ConversationMapIcon(icon)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.testTag("$accessibilityIdentifier.title"))
            subtitle?.let {
                Text(it, style = MaterialTheme.typography.labelMedium, color = LocalOxColors.current.muted, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("$accessibilityIdentifier.subtitle"))
            }
        }
        onClose?.let { ConversationMapGlassButton(Icons.Filled.Close, stringResource(R.string.map_close_details), 36.dp, "$accessibilityIdentifier.close", it) }
    }
}

@Composable
private fun ConversationMapRouteSheet(
    title: String,
    transport: ConversationMap.Route.Transport,
    onTransport: (ConversationMap.Route.Transport) -> Unit,
    outcome: ConversationMapDirections.Outcome?,
    onDirections: () -> Unit,
    onClose: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(top = OxSpacing.sm, bottom = OxSpacing.lg), verticalArrangement = Arrangement.spacedBy(OxSpacing.md)) {
        ConversationMapSheetHeader(transport.icon, title, routeSummary(outcome), "conversation.map.routeDetail", onClose)
        val modes = ConversationMap.Route.Transport.entries
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = OxSpacing.lg).testTag("conversation.map.routeDetail.mode")) {
            modes.forEachIndexed { index, mode ->
                val label = stringResource(mode.labelResource)
                SegmentedButton(
                    selected = mode == transport,
                    onClick = { onTransport(mode) },
                    shape = SegmentedButtonDefaults.itemShape(index, modes.size),
                    icon = {},
                    modifier = Modifier.semantics { contentDescription = label },
                ) { Icon(mode.icon, null, modifier = Modifier.size(18.dp)) }
            }
        }
        when (outcome) {
            ConversationMapDirections.Outcome.Unavailable -> Text(
                stringResource(R.string.map_no_route, stringResource(transport.labelResource).lowercase()),
                style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted,
                modifier = Modifier.padding(horizontal = OxSpacing.lg).testTag("conversation.map.routeDetail.unavailable"),
            )
            null -> Text(stringResource(R.string.map_finding_route), style = MaterialTheme.typography.bodyMedium, color = LocalOxColors.current.muted,
                modifier = Modifier.padding(horizontal = OxSpacing.lg))
        }
        if (outcome != null) {
            ChipButton(stringResource(R.string.map_directions), "conversation.map.routeDetail.directions", Modifier.padding(horizontal = OxSpacing.lg),
                style = ChipStyle.Primary, onClick = onDirections)
        }
    }
}

@Composable
private fun ConversationMapPlaceSheet(marker: ConversationMap.Marker, onClose: () -> Unit) {
    val context = LocalContext.current
    val uri = LocalUriHandler.current
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(top = OxSpacing.sm, bottom = OxSpacing.lg), verticalArrangement = Arrangement.spacedBy(OxSpacing.md)) {
        ConversationMapSheetHeader(Icons.Filled.Place, marker.title, marker.detail?.address, "conversation.map.detail", onClose)
        marker.detail?.description?.let {
            SelectionContainer {
                Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(horizontal = OxSpacing.lg).testTag("conversation.map.detail.description"))
            }
        }
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = OxSpacing.lg), horizontalArrangement = Arrangement.spacedBy(OxSpacing.sm)) {
            ChipButton(stringResource(R.string.map_open_in_maps), "conversation.map.detail.openInMaps", style = ChipStyle.Primary) {
                ConversationMapPlaces.openInMaps(context, marker)
            }
            marker.detail?.website?.let { website ->
                ChipButton(stringResource(R.string.map_website), "conversation.map.detail.website") { uri.openUri(website) }
            }
        }
    }
}

private val ConversationMap.Route.Transport.labelResource: Int
    get() = when (this) {
        ConversationMap.Route.Transport.Automobile -> R.string.map_drive
        ConversationMap.Route.Transport.Walking -> R.string.map_walk
        ConversationMap.Route.Transport.Cycling -> R.string.map_cycle
    }
