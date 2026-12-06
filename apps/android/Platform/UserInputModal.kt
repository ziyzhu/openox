package ai.openox.ox.platform

import ai.openox.ox.android.remote.PendingPrompt
import ai.openox.ox.android.remote.PromptField
import ai.openox.ox.android.remote.PromptLink
import ai.openox.ox.client.features.conversation.UserInputRequestCard
import ai.openox.ox.diagnostics.OxLog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** A form sheet over the current screen that suspends until submit or cancel, as iOS UserInputModal. */
object UserInputModal {
    private class Request(val prompt: PendingPrompt, val identifier: String, val result: CompletableDeferred<Map<String, String>?>)

    private val current = MutableStateFlow<Request?>(null)

    /** Shows the form and returns its values, or null when dismissed. */
    suspend fun present(body: String, fields: List<PromptField>, link: PromptLink? = null, accessibilityIdentifier: String): Map<String, String>? {
        val request = Request(PendingPrompt(UUID.randomUUID().toString(), body, emptyList(), false, true, fields, link), accessibilityIdentifier, CompletableDeferred())
        current.value?.result?.complete(null)
        current.value = request
        OxLog.info("userInputModal.present", "id" to accessibilityIdentifier, "fields" to fields.size, "link" to (link != null))
        return try {
            request.result.await()
        } finally {
            if (current.value === request) current.value = null
        }
    }

    private fun finish(request: Request, values: Map<String, String>?) {
        OxLog.info("userInputModal.complete", "id" to request.identifier, "outcome" to if (values != null) "submitted" else "cancelled")
        request.result.complete(values)
        if (current.value === request) current.value = null
    }

    /** Hosts presented forms; place once at the app root. */
    @OptIn(ExperimentalMaterial3Api::class)
    @Composable
    fun Host() {
        val request by current.collectAsState()
        val active = request ?: return
        ModalBottomSheet(
            onDismissRequest = { finish(active, null) },
            containerColor = MaterialTheme.colorScheme.surface,
            modifier = Modifier.testTag(active.identifier),
        ) {
            UserInputRequestCard(active.prompt, onAnswer = { answer ->
                val values = (runCatching { Json.parseToJsonElement(answer) }.getOrNull() as? JsonObject)
                    ?.mapValues { (it.value as? JsonPrimitive)?.contentOrNull.orEmpty() }
                finish(active, values)
            })
        }
    }
}
