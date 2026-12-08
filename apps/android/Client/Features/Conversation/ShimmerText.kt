package ai.openox.ox.client.features.conversation

import ai.openox.ox.client.ui.LocalOxColors
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow

private const val PERIOD_MS = 1_200
private const val BAND = 0.35f

/** Muted text with a highlight sweeping across it while work is in progress, as iOS ShimmerText. */
@Composable
fun ShimmerText(text: String, modifier: Modifier = Modifier, lineLimit: Int = 3) {
    val base = LocalOxColors.current.muted
    val center by rememberInfiniteTransition(label = "shimmer").animateFloat(
        initialValue = -BAND,
        targetValue = 1 + BAND,
        animationSpec = infiniteRepeatable(tween(PERIOD_MS, easing = LinearEasing), RepeatMode.Restart),
        label = "center",
    )
    Text(
        text,
        style = MaterialTheme.typography.bodyLarge.copy(brush = gradient(center, base)),
        maxLines = lineLimit,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier,
    )
}

private fun gradient(center: Float, base: Color): Brush {
    val highlight = base.copy(alpha = base.alpha * 0.3f)
    fun clamp(x: Float) = x.coerceIn(0f, 1f)
    return Brush.horizontalGradient(
        0f to base,
        clamp(center - BAND) to base,
        clamp(center) to highlight,
        clamp(center + BAND) to base,
        1f to base,
    )
}
