package ai.openox.ox.client.automation

import ai.openox.ox.android.SharedContent
import ai.openox.ox.android.remote.HostError
import ai.openox.ox.client.features.conversation.ConversationComposerModel
import android.content.Context
import java.lang.ref.WeakReference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

object ClientAutomation {
    val methods = setOf(
        "debug.composer.formatting", "debug.composer.setDraft", "debug.composer.setMarkedText", "debug.pasteboard.setImage",
        "debug.pasteboard.setRichText", "debug.share.stageNote", "debug.conversation.setEditDraft",
    )

    private var composerReference = WeakReference<ConversationComposerModel>(null)
    var composer: ConversationComposerModel?
        get() = composerReference.get()
        set(value) { composerReference = WeakReference(value) }
    var setEditDraft: ((String) -> Unit)? = null
    var stageShare: ((SharedContent) -> Unit)? = null

    suspend fun perform(context: Context, method: String, params: JsonObject): JsonElement = withContext(Dispatchers.Main) {
        fun empty() {
            if (params.isNotEmpty()) throw HostError.Rpc(INVALID_PARAMS, "This method takes no parameters")
        }
        fun prompt(): String = (params["prompt"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            ?: throw HostError.Rpc(INVALID_PARAMS, "provide a prompt")
        when (method) {
            "debug.composer.formatting" -> empty().let { handleGetComposerFormatting() }
            "debug.composer.setDraft" -> handleSetComposerDraft(prompt())
            "debug.composer.setMarkedText" -> prompt().let { handleSetComposerMarkedText() }
            "debug.pasteboard.setImage" -> empty().let { handleSetPasteboardImage(context) }
            "debug.pasteboard.setRichText" -> handleSetPasteboardRichText(context, prompt())
            "debug.share.stageNote" -> handleStageSharedNote(context, prompt())
            "debug.conversation.setEditDraft" -> handleSetEditDraft(prompt())
            else -> throw HostError.Rpc(METHOD_NOT_FOUND, "Method not found")
        }
    }

    internal fun failure(message: String): Nothing = throw HostError.Rpc(INTERNAL_ERROR, message)

    private const val METHOD_NOT_FOUND = -32601
    private const val INVALID_PARAMS = -32602
    private const val INTERNAL_ERROR = -32603
}
