package ai.openox.ox.client.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.clearAndSetSemantics
import kotlin.time.Duration
import kotlinx.coroutines.delay

/** Fades content in once [after] has passed for the current [id], as iOS View.revealed(after:id:). */
@Composable
fun Modifier.revealed(after: Duration, id: Any = 0): Modifier {
    var revealedId by remember { mutableStateOf<Any?>(null) }
    val revealed = revealedId == id
    LaunchedEffect(id) {
        delay(after)
        revealedId = id
    }
    val alpha by animateFloatAsState(if (revealed) 1f else 0f, tween(200), label = "reveal")
    return alpha(alpha).then(if (revealed) Modifier else Modifier.clearAndSetSemantics {})
}
