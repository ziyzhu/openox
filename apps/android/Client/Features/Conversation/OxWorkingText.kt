package ai.openox.ox.client.features.conversation

import ai.openox.ox.platform.models.L10n
import androidx.compose.animation.Crossfade
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import kotlinx.coroutines.delay

object OxWorkingText {
    val accessibilityLabel: String get() = L10n.string("Plowing")

    const val INTERVAL_MS = 2_400L

    val words: List<String>
        get() = listOf("Plowing", "Ruminating", "Mulling", "Grazing", "Hauling", "Tilling", "Furrowing", "Chewing on it").map(L10n::string)

    fun next(queue: MutableList<String>, current: String): String {
        if (queue.isEmpty()) {
            queue += words.shuffled()
            if (queue.first() == current && queue.size > 1) queue[0] = queue.last().also { queue[queue.lastIndex] = queue[0] }
        }
        return queue.removeAt(0)
    }
}

@Composable
fun OxWorkingText(modifier: Modifier = Modifier) {
    val queue = remember { OxWorkingText.words.shuffled().toMutableList() }
    var word by remember { mutableStateOf(queue.removeAt(0)) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(OxWorkingText.INTERVAL_MS)
            word = OxWorkingText.next(queue, word)
        }
    }
    Crossfade(word, modifier, label = "oxWorkingText") { ShimmerText(it, lineLimit = 1) }
}
