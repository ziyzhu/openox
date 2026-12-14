package ai.openox.ox.runtime.conversations

import ai.openox.ox.client.features.conversation.FileRef

sealed interface WidgetMediaSource {
    data class Remote(val url: String) : WidgetMediaSource
    data class Artifact(val file: FileRef) : WidgetMediaSource
}
