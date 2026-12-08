package ai.openox.ox.client.features.conversation

import androidx.compose.foundation.layout.heightIn
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp
import kotlin.math.abs

/** Composer height and the transcript's minimum content height, in pixels, as iOS ConversationViewportLayout. */
@Stable
class ConversationViewportLayout {
    var composerHeight by mutableFloatStateOf(0f)
        private set
    var contentFloorHeight by mutableFloatStateOf(0f)
        private set
    var anchorFloor by mutableFloatStateOf(0f)
        private set
    private var restingFloorHeight = 0f

    fun measureComposerHeight(height: Float): Boolean {
        if (abs(composerHeight - height) <= 0.5f) return false
        composerHeight = height
        return true
    }

    fun measureViewport(height: Float, bottomMargin: Float, focused: Boolean) {
        contentFloorHeight = maxOf(0f, height - bottomMargin)
        if (focused) return
        restingFloorHeight = contentFloorHeight
        anchorFloor = contentFloorHeight
    }

    fun holdAnchorFloor(height: Float) {
        anchorFloor = maxOf(anchorFloor, height)
    }

    fun releaseAnchorFloor(): Float? {
        val released = anchorFloor - restingFloorHeight
        if (released <= 0.5f) return null
        anchorFloor = restingFloorHeight
        return released
    }

    fun slack(anchorContentHeight: Float?): Float = anchorContentHeight?.let { maxOf(0f, anchorFloor - it) } ?: 0f

    companion object {
        val responseComposerSpacing = 36.dp
    }
}

/** Keeps content at least as tall as the viewport floor, as iOS ViewportFloorFrame. */
@Composable
fun Modifier.viewportFloorFrame(layout: ConversationViewportLayout, includesAnchorFloor: Boolean = false): Modifier {
    val floor = if (includesAnchorFloor) maxOf(layout.anchorFloor, layout.contentFloorHeight) else layout.contentFloorHeight
    return heightIn(min = with(LocalDensity.current) { floor.toDp() })
}
