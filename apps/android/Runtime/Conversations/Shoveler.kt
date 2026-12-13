package ai.openox.ox.runtime.conversations

import ai.openox.ox.client.features.conversation.FileRef

data class ShovelerCard(val image: String?, val title: String?, val description: String?, val badge: String?, val artifact: FileRef?)
