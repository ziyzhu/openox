package ai.openox.ox.client.ui

import android.provider.Settings
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.floor

/** The Rule 75 cellular automaton loading indicator, as iOS CellularAutomatonLoader. */
@Composable
fun CellularAutomatonLoader(modifier: Modifier = Modifier, size: Dp = 28.dp, tint: Color? = null) {
    val context = LocalContext.current
    val reduceMotion = remember(context) { Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
    val duration = (CellularAutomaton.generations.size * CellularAutomaton.GENERATION_MS).toInt()
    val progress by rememberInfiniteTransition(label = "cellularAutomaton").animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(duration, easing = LinearEasing), RepeatMode.Restart),
        label = "generation",
    )
    Canvas(modifier.size(size).semantics { contentDescription = "Loading" }) {
        val length = this.size.minDimension
        val gap = maxOf(0.75.dp.toPx(), length * 0.055f)
        val cell = (length - gap * (CellularAutomaton.SIDE - 1)) / CellularAutomaton.SIDE
        val origin = Offset((this.size.width - length) / 2, (this.size.height - length) / 2)
        val brush = Brush.radialGradient(
            colors = tint?.let { listOf(it, it) } ?: CellularAutomaton.ICON_COLORS,
            center = origin + Offset(length / 2, length / 2),
            radius = length * CellularAutomaton.ICON_RADIUS,
        )
        for (index in 0 until CellularAutomaton.CELLS) {
            val opacity = if (reduceMotion) {
                if (CellularAutomaton.contains(CellularAutomaton.ICON, index)) 1f else 0f
            } else {
                CellularAutomaton.opacity(index, progress)
            }
            val scale = 0.72f + opacity * 0.28f
            val side = cell * scale
            val row = index / CellularAutomaton.SIDE
            val column = index % CellularAutomaton.SIDE
            val center = Offset(origin.x + column * (cell + gap) + cell / 2, origin.y + row * (cell + gap) + cell / 2)
            drawRoundRect(
                brush = brush,
                alpha = opacity,
                topLeft = Offset(center.x - side / 2, center.y - side / 2),
                size = Size(side, side),
                cornerRadius = CornerRadius(side * 0.28f),
            )
        }
    }
}

private object CellularAutomaton {
    const val SIDE = 4
    const val CELLS = SIDE * SIDE
    const val RULE = 75
    const val GENERATION_MS = 150L
    const val ICON = 0b0110_0110_1111_1001
    const val ICON_RADIUS = 560f / 801f
    val ICON_COLORS = listOf(Color(0xFFEE9500), Color(0xFFFFDB66))

    val generations: List<Int> = buildList {
        var generation = ICON
        do {
            add(generation)
            generation = next(generation)
        } while (generation != ICON)
    }

    fun opacity(index: Int, progress: Float): Float {
        val values = (generations + ICON).map { if (contains(it, index)) 1f else if (it == ICON) 0f else 0.08f }
        val position = progress * generations.size
        val segment = floor(position).toInt().coerceIn(0, generations.size - 1)
        val fraction = position - segment
        val eased = fraction * fraction * (3 - 2 * fraction)
        return values[segment] + (values[segment + 1] - values[segment]) * eased
    }

    fun contains(generation: Int, index: Int) = generation and (1 shl index) != 0

    private fun next(generation: Int): Int {
        var next = 0
        for (index in 0 until CELLS) {
            val left = (index - 1 + CELLS) % CELLS
            val right = (index + 1) % CELLS
            val neighborhood = (if (contains(generation, left)) 4 else 0) or (if (contains(generation, index)) 2 else 0) or (if (contains(generation, right)) 1 else 0)
            if (RULE and (1 shl neighborhood) != 0) next = next or (1 shl index)
        }
        return next
    }
}
