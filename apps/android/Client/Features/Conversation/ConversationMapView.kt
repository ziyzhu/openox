package ai.openox.ox.client.features.conversation

import ai.openox.ox.R
import ai.openox.ox.client.ui.GlassCircleButton
import ai.openox.ox.client.ui.LocalOxColors
import ai.openox.ox.client.ui.OxSpacing
import ai.openox.ox.client.ui.pressable
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.DirectionsBike
import androidx.compose.material.icons.automirrored.filled.DirectionsWalk
import androidx.compose.material.icons.filled.DirectionsCar
import androidx.compose.material.icons.filled.Map
import androidx.compose.material.icons.filled.OpenInFull
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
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
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** An inline card for a ```map fence with its places plotted, expanding to [ConversationMapScreen], as iOS ConversationMapView. */
@Composable
fun ConversationMapView(source: String, accessibilityIdentifier: String, fallback: @Composable () -> Unit) {
    val map = remember(source) { ConversationMap.decode(source) }
    if (map == null) {
        LaunchedEffect(source) { OxLog.error("ConversationMap.invalid", "bytes" to source.toByteArray().size) }
        fallback()
        return
    }
    var expanded by remember { mutableStateOf(false) }
    val outcomes = remember(map) { ConversationMapDirections.outcomes(map) }
    val expand = {
        expanded = true
        OxLog.info("ConversationMap.expand", "markers" to map.markers.size, "routes" to map.legs.size)
    }
    val shape = RoundedCornerShape(18.dp)
    Column(Modifier.fillMaxWidth().clip(shape).background(MaterialTheme.colorScheme.surface, shape).border(1.dp, LocalOxColors.current.outline, shape)) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = OxSpacing.touch).padding(start = OxSpacing.md, end = OxSpacing.sm, top = OxSpacing.sm, bottom = OxSpacing.sm),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(OxSpacing.md),
        ) {
            ConversationMapIcon(if (map.legs.size == 1) map.legs[0].mode.icon else Icons.Filled.Map)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(map.summary, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(caption(map, outcomes), style = MaterialTheme.typography.labelMedium, color = LocalOxColors.current.muted, maxLines = 1,
                    overflow = TextOverflow.Ellipsis, modifier = Modifier.testTag("$accessibilityIdentifier.map.caption"))
            }
            ConversationMapGlassButton(Icons.Filled.OpenInFull, stringResource(R.string.map_open), 44.dp, "$accessibilityIdentifier.map.expand", expand)
        }
        HorizontalDivider(color = LocalOxColors.current.outline)
        val label = stringResource(R.string.map_open_named, map.summary)
        ConversationMapCanvas(map, selected = null, Modifier.fillMaxWidth().height(220.dp).pressable(expand, enabled = true)
            .semantics { contentDescription = label }.testTag("$accessibilityIdentifier.map"))
    }
    if (expanded) ConversationMapScreen(map) { expanded = false }
}

@Composable
private fun caption(map: ConversationMap, outcomes: Map<Int, ConversationMapDirections.Outcome>): String = when {
    map.legs.isEmpty() -> map.caption
    outcomes.size != map.legs.size -> stringResource(R.string.map_finding_route)
    else -> stringResource(if (map.legs.size == 1) R.string.map_route_unavailable else R.string.map_routes_unavailable)
}

/** Places drawn on a Web Mercator plane with straight lines for route legs, standing in for MapKit's map. */
@Composable
internal fun ConversationMapCanvas(map: ConversationMap, selected: Int?, modifier: Modifier) {
    val primary = MaterialTheme.colorScheme.primary
    val muted = LocalOxColors.current.muted
    val grid = LocalOxColors.current.outline
    Canvas(modifier.background(LocalOxColors.current.chip)) {
        val points = map.markers.map { ConversationMap.project(it.latitude, it.longitude) }
        val minX = points.minOf { it.first }
        val maxX = points.maxOf { it.first }
        val minY = points.minOf { it.second }
        val maxY = points.maxOf { it.second }
        val spanX = maxOf(maxX - minX, 1e-5)
        val spanY = maxOf(maxY - minY, 1e-5)
        val inset = 32.dp.toPx()
        val scale = minOf((size.width - inset * 2) / spanX, (size.height - inset * 2) / spanY)
        val originX = (size.width - spanX * scale) / 2
        val originY = (size.height - spanY * scale) / 2
        fun offset(point: Pair<Double, Double>) = Offset((originX + (point.first - minX) * scale).toFloat(), (originY + (point.second - minY) * scale).toFloat())
        val step = 24.dp.toPx()
        var x = 0f
        while (x < size.width) { drawLine(grid, Offset(x, 0f), Offset(x, size.height), 1f); x += step }
        var y = 0f
        while (y < size.height) { drawLine(grid, Offset(0f, y), Offset(size.width, y), 1f); y += step }
        map.legs.forEach { leg ->
            drawLine(muted, offset(points[leg.from]), offset(points[leg.to]), 4.dp.toPx(), StrokeCap.Round,
                pathEffect = PathEffect.dashPathEffect(floatArrayOf(8.dp.toPx(), 6.dp.toPx())))
        }
        points.forEachIndexed { index, point ->
            val center = offset(point)
            val radius = if (index == selected) 10.dp.toPx() else 7.dp.toPx()
            drawCircle(Color.White, radius + 2.dp.toPx(), center)
            drawCircle(primary, radius, center)
        }
    }
}

/** The tinted square glyph beside a map title, as iOS ConversationMapIcon. */
@Composable
fun ConversationMapIcon(icon: ImageVector = Icons.Filled.Map) {
    val primary = MaterialTheme.colorScheme.primary
    Box(Modifier.size(34.dp).background(primary.copy(alpha = 0.12f), RoundedCornerShape(8.dp)), contentAlignment = Alignment.Center) {
        Icon(icon, null, tint = primary, modifier = Modifier.size(18.dp))
    }
}

/** A glass circle button over the map, as iOS ConversationMapGlassButton. */
@Composable
fun ConversationMapGlassButton(icon: ImageVector, label: String, size: Dp, accessibilityIdentifier: String, action: () -> Unit) {
    GlassCircleButton(icon, label, accessibilityIdentifier, Modifier.size(size), onClick = action)
}

internal val ConversationMap.Route.Transport.icon: ImageVector
    get() = when (this) {
        ConversationMap.Route.Transport.Automobile -> Icons.Filled.DirectionsCar
        ConversationMap.Route.Transport.Walking -> Icons.AutoMirrored.Filled.DirectionsWalk
        ConversationMap.Route.Transport.Cycling -> Icons.AutoMirrored.Filled.DirectionsBike
    }
