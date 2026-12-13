package ai.openox.ox.runtime.modelproviders

import ai.openox.ox.diagnostics.OxLog
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred

class ProviderAuthenticationSession(val definition: ProviderDefinition) {
    enum class Outcome(val raw: String) {
        Authenticated("authenticated"),
        CredentialStored("credential-stored"),
        Cancelled("cancelled"),
        Failed("failed"),
    }

    private val result = CompletableDeferred<Outcome>()

    @Volatile
    var outcome: Outcome? = null
        private set

    suspend fun run(): Outcome = try {
        result.await()
    } catch (error: CancellationException) {
        complete(Outcome.Cancelled)
        throw error
    }

    fun complete(outcome: Outcome) {
        synchronized(result) {
            if (this.outcome != null) return
            this.outcome = outcome
        }
        result.complete(outcome)
        OxLog.info("ProviderAuthentication", "outcome" to outcome.raw, "provider" to definition.id)
    }
}
