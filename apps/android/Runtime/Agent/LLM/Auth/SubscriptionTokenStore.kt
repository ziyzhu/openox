package ai.openox.ox.runtime.agent.llm.auth

import ai.openox.ox.runtime.credentials.ProviderKeys
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json

/**
 * A subscription account's tokens in the Keystore-backed credential store, cached in memory, with a generation that
 * a sign-in bumps so stale refreshes cannot overwrite it, as iOS SubscriptionTokenStore.
 */
class SubscriptionTokenStore<Tokens : Any>(private val keys: ProviderKeys, private val key: String, private val serializer: KSerializer<Tokens>) {
    private val json = Json { ignoreUnknownKeys = true }
    private var cached: Tokens? = null
    private var loaded = false
    private var generation = 0L

    @Synchronized
    fun current(): Tokens? {
        if (!loaded) {
            cached = keys.read(key)?.let { runCatching { json.decodeFromString(serializer, it) }.getOrNull() }
            loaded = true
        }
        return cached
    }

    /** Stores or clears the tokens; false when a newer sign-in started after [expectedGeneration]. */
    @Synchronized
    fun persist(tokens: Tokens?, expectedGeneration: Long? = null): Boolean {
        if (expectedGeneration != null && expectedGeneration != generation) return false
        generation += 1
        cached = tokens
        loaded = true
        if (tokens == null) keys.remove(key) else keys.write(key, json.encodeToString(serializer, tokens))
        return true
    }

    @Synchronized
    fun beginLogin(): Long = ++generation

    @Synchronized
    fun cancelLogin(expectedGeneration: Long) {
        if (generation == expectedGeneration) generation += 1
    }

    @Synchronized
    fun currentGeneration(): Long = generation
}
