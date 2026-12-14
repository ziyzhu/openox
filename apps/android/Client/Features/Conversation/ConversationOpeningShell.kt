package ai.openox.ox.client.features.conversation

import ai.openox.ox.client.ui.LocalOxColors
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/**
 * The transcript area while a conversation opens: empty at first, then a loader if opening takes longer than 250 ms,
 * under the page's header and composer, as iOS ConversationOpeningShell.
 */
@Composable
fun ConversationOpeningShell(showsLoader: Boolean) {
    var loaderDelayElapsed by remember { mutableStateOf(false) }
    LaunchedEffect(showsLoader) {
        loaderDelayElapsed = false
        if (!showsLoader) return@LaunchedEffect
        delay(250)
        loaderDelayElapsed = true
    }
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        AnimatedVisibility(
            visible = showsLoader && loaderDelayElapsed,
            enter = fadeIn(spring(stiffness = Spring.StiffnessMedium)),
            exit = fadeOut(spring(stiffness = Spring.StiffnessMedium)),
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size(24.dp).testTag("conversation.openingLoader"),
                strokeWidth = 2.dp,
                color = LocalOxColors.current.muted,
            )
        }
    }
}
