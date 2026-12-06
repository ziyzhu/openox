package ai.openox.ox.runtime.agent.llm

/** Model failure kinds stored on assistant messages as oxFailureKind, as iOS LLMFailureKind. */
enum class LLMFailureKind(val raw: String) { Network("network"), RateLimited("rateLimited"), Authentication("authentication"), UnsupportedInput("unsupportedInput"), ContextOverflow("contextOverflow"), Provider("provider") }

/** Classifies a failure by HTTP status and message, as iOS llmFailureKind. */
fun llmFailureKind(statusCode: Int? = null, message: String): LLMFailureKind {
    if (statusCode == 401 || statusCode == 403) return LLMFailureKind.Authentication
    if (statusCode == 429) return LLMFailureKind.RateLimited
    val value = message.lowercase()
    if (AUTHENTICATION.any(value::contains)) return LLMFailureKind.Authentication
    if (RATE_LIMITED.any(value::contains)) return LLMFailureKind.RateLimited
    if (CONTEXT_OVERFLOW.any(value::contains)) return LLMFailureKind.ContextOverflow
    if (NETWORK.any(value::contains)) return LLMFailureKind.Network
    return LLMFailureKind.Provider
}

/** Whether a failure is a permanent usage or billing limit rather than a transient rate limit, as iOS isProviderUsageLimit. */
fun isProviderUsageLimit(message: String): Boolean = message.lowercase().let { value -> USAGE_LIMITS.any(value::contains) }

/** Whether a failed model call is worth retrying, as iOS isRetryableLLMFailure. */
fun isRetryableLLMFailure(message: String, kind: LLMFailureKind? = llmFailureKind(message = message)): Boolean {
    if (isProviderUsageLimit(message)) return false
    return when (kind) {
        LLMFailureKind.Network, LLMFailureKind.RateLimited -> true
        LLMFailureKind.Authentication, LLMFailureKind.UnsupportedInput, LLMFailureKind.ContextOverflow -> false
        LLMFailureKind.Provider, null -> message.lowercase().let { value -> TRANSIENT.any(value::contains) }
    }
}

/** Retry backoff, as iOS LLMRetryPolicy; pi-durable's harness performs the retries. */
data class LLMRetryPolicy(val maxRetries: Int, val baseDelayMs: Long) {
    fun delayMs(retry: Int): Long = baseDelayMs * (1L shl maxOf(0, retry - 1))

    companion object {
        val compaction = LLMRetryPolicy(2, 250)
    }
}

private val AUTHENTICATION = listOf("missing api key", "not logged in", "authorization", "authentication", "unauthorized", "forbidden", "sign in to", "add an api key")
private val RATE_LIMITED = listOf("resource_exhausted", "rate limit", "too many requests", "exceeded your current quota", "quota is exhausted")
private val CONTEXT_OVERFLOW = listOf(
    "prompt is too long", "request_too_large", "input is too long for requested model", "exceeds the context window", "maximum context length", "maximum prompt length",
    "reduce the length of the messages", "maximum allowed input length", "exceeds the available context size", "greater than the context length",
    "context window exceeds limit", "exceeded model token limit", "configured context size", "model_context_window_exceeded", "prompt too long",
    "range of input length should be", "context_length_exceeded", "context length exceeded", "too many tokens", "token limit exceeded",
)
private val NETWORK = listOf("offline", "network connection", "not connected to the internet", "timed out", "cannot find host", "cannot connect to host", "could not reach", "unable to resolve host")
private val USAGE_LIMITS = listOf(
    "insufficient_quota", "subscription_sharing_usage_limit_exceeded", "usage limit", "out of budget", "quota exceeded", "quota is exhausted",
    "exceeded your current quota", "billing", "available balance", "gousagelimiterror", "freeusagelimiterror",
)
private val TRANSIENT = listOf(
    "overloaded", "rate limit", "rate-limit", "rate_limit", "too many requests", "429", "500", "502", "503", "504", "524", "service unavailable", "server error",
    "internal error", "provider returned error", "network error", "connection error", "connection refused", "connection lost", "other side closed", "fetch failed",
    "getaddrinfo", "enotfound", "eai_again", "upstream connect", "reset before headers", "socket hang up", "socket connection was closed", "timed out", "timeout",
    "terminated", "websocket closed", "websocket error", "ended without", "http2 request did not get a response", "retry delay", "you can retry your request",
    "try your request again", "please retry your request", "resourceexhausted",
)
