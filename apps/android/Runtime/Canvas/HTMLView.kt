package ai.openox.ox.runtime.canvas

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.durable.AgentRuntimeException
import ai.openox.ox.runtime.files.FileStore
import ai.openox.ox.runtime.services.ActionApproval
import ai.openox.ox.runtime.services.ActionPolicy
import ai.openox.ox.runtime.services.Service
import ai.openox.ox.runtime.services.ServiceControl
import ai.openox.ox.runtime.services.ServiceDefinition
import ai.openox.ox.runtime.services.invokeAction
import ai.openox.ox.runtime.services.string
import ai.openox.ox.runtime.services.web.BrowserPages
import ai.openox.ox.runtime.services.web.present
import ai.openox.ox.runtime.services.web.WebSessionContract
import ai.openox.ox.runtime.vm.OxFunctionError
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import ai.openox.ox.runtime.services.mcp.RemoteMCPFile
import ai.openox.ox.runtime.vm.ExecutionBudget
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.cancellation.CancellationException
import kotlin.coroutines.coroutineContext
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

class HTMLView(val title: String, private val host: LocalHost) {
    enum class State { Running, Closed }

    sealed interface Interaction {
        val id: UUID

        class Approval(val request: ActionApproval.Request, override val id: UUID = UUID.randomUUID()) : Interaction
        class Control(override val id: UUID, val control: ServiceControl, val service: Service) : Interaction
        class Choice(override val id: UUID, val prompt: String, val options: List<String>) : Interaction
    }

    val id: UUID = UUID.randomUUID()
    val number: Int = numbers.decrementAndGet()
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var state = State.Running
    private val interactionState = MutableStateFlow<Interaction?>(null)
    val interaction: StateFlow<Interaction?> = interactionState.asStateFlow()
    private var answer: CompletableDeferred<String?>? = null
    private val pending = AtomicInteger(0)
    private val requestTimes = ArrayDeque<Long>()
    private val serial = Mutex()
    private val servicePages = HashMap<String, String>()
    private var outputs = 0
    private var outputBytes = 0

    val outputDirectory: File get() = File(host.application.cacheDir, "ox-canvas-${id.toString().uppercase()}")

    init {
        live[number] = this
    }

    suspend fun script(): String = CanvasServiceCatalog.of(host.catalog.await()).script(id, host.asset("canvas-sdk.js"))

    suspend fun call(function: String, arguments: JsonElement): JsonElement? {
        requireRunning()
        val catalog = CanvasServiceCatalog.of(host.catalog.await())
        catalog.validate(function, arguments)
        if (arguments.toString().toByteArray().size > MAX_REQUEST_BYTES) throw AgentRuntimeException("HTML request exceeds 1 MiB")
        val now = System.currentTimeMillis()
        synchronized(requestTimes) {
            while (requestTimes.isNotEmpty() && now - requestTimes.first() > 60_000) requestTimes.removeFirst()
            if (pending.get() >= 16 || requestTimes.size >= 120) throw AgentRuntimeException("HTML service call limit reached; wait before retrying")
            requestTimes.addLast(now)
        }
        pending.incrementAndGet()
        try {
            return serial.withLock {
                requireRunning()
                val result = withTimeout(function) { operations(function, arguments as JsonObject) }
                requireRunning()
                if ((result?.toString()?.toByteArray()?.size ?: 0) > MAX_RESPONSE_BYTES) throw AgentRuntimeException("HTML response exceeds 8 MiB")
                result
            }
        } finally {
            pending.decrementAndGet()
        }
    }

    private suspend fun <T> withTimeout(function: String, block: suspend () -> T): T = coroutineScope {
        var expired = false
        val work = async { block() }
        val watchdog = launch {
            var activeSeconds = 0
            while (true) {
                delay(1_000)
                if (interactionState.value == null) activeSeconds += 1
                if (activeSeconds >= 60) {
                    expired = true
                    OxLog.error("Canvas.timeout", "caller" to id, "function" to function)
                    work.cancel()
                    return@launch
                }
            }
        }
        try {
            work.await()
        } catch (error: CancellationException) {
            if (expired) throw AgentRuntimeException("$function timed out") else throw error
        } finally {
            watchdog.cancel()
        }
    }

    private suspend fun operations(function: String, arguments: JsonObject): JsonElement? {
        val invocation = UUID.randomUUID()
        val purpose = (arguments["purpose"] as? kotlinx.serialization.json.JsonPrimitive)?.content
        OxLog.info("Canvas.invoke", "caller" to id, "request" to invocation, "function" to function, "purpose" to purpose)
        return try {
            val result = withContext(Dispatchers.Default) { invoke(function, arguments) }
            OxLog.info("Canvas.result", "caller" to id, "request" to invocation, "outcome" to "succeeded")
            result
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            OxLog.info("Canvas.result", "caller" to id, "request" to invocation, "outcome" to "failed", "error" to error.message)
            throw error
        }
    }

    private suspend fun serviceFrame(service: ServiceDefinition, url: String? = null): String = withContext(Dispatchers.Main.immediate) {
        val pages = BrowserPages.get(host.application)
        val existing = servicePages[service.domain]?.let { pageID ->
            pages.store.sessions.firstOrNull { it.id == pageID && it.isOpen && it.scopeID == number }
        }
        if (existing != null && url == null) {
            pages.frames(number, existing.id).firstOrNull { service.owns(it.host) }?.let { return@withContext it.id }
        }
        val opened = pages.open(number, url ?: service.manifest.string("baseUrl") ?: "https://${service.domain}/")
        val pageID = opened.string("pageId") ?: throw AgentRuntimeException("Page unavailable")
        servicePages.put(service.domain, pageID)?.takeIf { it != pageID }?.let { pages.close(number, it) }
        opened.string("mainFrameId") ?: throw AgentRuntimeException("Page unavailable")
    }

    private suspend fun invoke(function: String, arguments: JsonObject): JsonElement? {
        val name = arguments.string("name")
        if (function != "ox.service.invoke" || name?.startsWith("web:") != true) {
            return host.services.call(number, function, JsonObject(arguments - "pageUrl"), ExecutionBudget(60.seconds))
        }
        val domain = name.split(':').getOrNull(1) ?: throw AgentRuntimeException("Invalid service action")
        val definition = host.services.resolveExisting(domain)
        if (name.substringAfterLast(':') == ServiceDefinition.LOGIN) {
            val service = Service.web(definition)
            val control = ServiceControl.Login(service.domain, service.title)
            if (waitForInteraction(Interaction.Control(UUID.randomUUID(), control, service)) == null) {
                throw OxFunctionError("handoff_incomplete", "Login did not finish")
            }
            return buildJsonObject { put("state", loginState(definition)) }
        }
        val frame = serviceFrame(definition, arguments.string("pageUrl"))
        val input = JsonObject(arguments - "pageUrl" + ("frameId" to JsonPrimitive(frame)))
        return try {
            host.services.invokeAction(number, input)
        } catch (error: OxFunctionError) {
            if (error.code != "authentication_required") throw error
            val service = Service.web(definition)
            val control = ServiceControl.Login(service.domain, service.title)
            if (waitForInteraction(Interaction.Control(UUID.randomUUID(), control, service)) == null) throw error
            val freshFrame = serviceFrame(definition)
            host.services.invokeAction(number, JsonObject(input + ("frameId" to JsonPrimitive(freshFrame))))
        }
    }

    private suspend fun loginState(definition: ServiceDefinition): String {
        val pages = BrowserPages.get(host.application)
        val result = host.services.invokeAction(number, definition, pages.frame(number, serviceFrame(definition)), ServiceDefinition.LIST_SESSIONS, JsonObject(emptyMap()))
        WebSessionContract.validateSessions(result, definition.domain)
        val sessions = result as? JsonArray
        return if (sessions.isNullOrEmpty()) Service.LoginState.SignedOut.raw else Service.LoginState.SignedIn.raw
    }

    suspend fun performControl(control: ServiceControl, service: Service): JsonElement? {
        requireRunning()
        if (control !is ServiceControl.Login) return null
        val definition = (service.implementation as? Service.Implementation.Web)?.definition ?: return null
        val frame = serviceFrame(definition)
        val pages = BrowserPages.get(host.application)
        host.services.invokeAction(number, definition, pages.frame(number, frame), ServiceDefinition.LOGIN, JsonObject(emptyMap()))
        val pageID = servicePages[service.domain] ?: return null
        if (BrowserPages.get(host.application).present(number, pageID) != "completed") return null
        val state = loginState(definition)
        return if (Service.LoginState.of(state).isAuthenticated) buildJsonObject { put("state", state) } else null
    }

    fun close() {
        if (state == State.Closed) return
        state = State.Closed
        cancelWork()
        outputDirectory.deleteRecursively()
        outputs = 0
        outputBytes = 0
        OxLog.info("Canvas.close", "caller" to id)
    }

    private fun cancelWork() {
        resolveInteraction(interactionState.value?.id, null)
        live.remove(number)
        host.scope.launch { host.services.forget(number) }
        scope.cancel()
    }

    private suspend fun requireRunning() {
        coroutineContext.ensureActive()
        if (state != State.Running) throw AgentRuntimeException("HTML page has closed")
    }

    suspend fun approves(action: String, prompt: String?, args: JsonElement?, defaultPolicy: ActionPolicy?): Boolean =
        host.approvals.request(action, defaultPolicy, args, prompt = prompt) { request -> waitForInteraction(Interaction.Approval(request)) } ==
            ActionApproval.Outcome.Approved

    suspend fun choose(prompt: String, options: List<String>): String? = waitForInteraction(Interaction.Choice(UUID.randomUUID(), prompt, options))

    private suspend fun waitForInteraction(value: Interaction): String? = withContext(Dispatchers.Main.immediate) {
        if (state != State.Running || interactionState.value != null) return@withContext null
        val deferred = CompletableDeferred<String?>()
        interactionState.value = value
        answer = deferred
        try {
            deferred.await()
        } finally {
            if (interactionState.value?.id == value.id) resolveInteraction(value.id, null)
        }
    }

    fun resolveInteraction(requestID: UUID?, value: String?) {
        if (requestID == null || interactionState.value?.id != requestID) return
        val continuation = answer
        answer = null
        interactionState.value = null
        continuation?.complete(value)
    }

    fun receiveFiles(files: List<RemoteMCPFile>): List<String> {
        if (state != State.Running) throw AgentRuntimeException("HTML page has closed")
        val added = files.sumOf { it.data.size }
        if (outputBytes + added > MAX_OUTPUT_BYTES || outputs + files.size > MAX_OUTPUTS) throw AgentRuntimeException("HTML output limit reached")
        outputDirectory.mkdirs()
        return files.map { output ->
            val name = runCatching { FileStore.validatedFilename(output.suggestedFilename) }.getOrDefault("output.dat")
            val filename = "${UUID.randomUUID().toString().uppercase().take(8)}-$name"
            File(outputDirectory, filename).writeBytes(output.data)
            outputBytes += output.data.size
            outputs += 1
            filename
        }
    }

    companion object {
        private const val MAX_REQUEST_BYTES = 1_048_576
        private const val MAX_RESPONSE_BYTES = 8 * 1_048_576
        private const val MAX_OUTPUT_BYTES = 20 * 1_048_576
        private const val MAX_OUTPUTS = 32
        private val numbers = AtomicInteger(0)
        val live = ConcurrentHashMap<Int, HTMLView>()
    }
}
