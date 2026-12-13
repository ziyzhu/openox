package ai.openox.ox.runtime.profile

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.conversations.*
import ai.openox.ox.runtime.durable.DurableMessageCodec
import ai.openox.ox.runtime.files.*
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

@Serializable
data class ConversationPackageHeader(
    val packageVersion: Int,
    val transcriptSchemaVersion: Int,
    val title: String,
    val createdAt: Double,
    val lastActivity: Double? = null,
    val exportedAt: Double,
    val turnCount: Int,
    val artifactCount: Int,
    val hasContext: Boolean,
    val hasCompactedContext: Boolean,
    val serviceDomains: List<String>,
    val files: List<FileRecord>,
) {
    @Serializable
    data class FileRecord(val path: String, val bytes: Long, val sha256: String)
}

class PackageScratch(parent: File) : AutoCloseable {
    val directory = FileStaging.createDirectory(parent, "conversation-package-files")
    override fun close() = FileStaging.cleanup(directory, "conversation-package-files")
}

data class ConversationPackageFiles(val files: Map<String, ZipArchiveSource>, val names: Map<String, String>, val scratch: PackageScratch)
data class ConversationPackagePayload(val header: ConversationPackageHeader, val turns: ByteArray, val context: ByteArray?, val files: Map<String, ZipArchiveSource>, val scratch: PackageScratch)
data class ConversationImportProposal(val sourceName: String, val payload: ConversationPackagePayload) {
    val id: String = UUID.randomUUID().toString()
    val header: ConversationPackageHeader get() = payload.header
}
data class PreparedConversationPackage(val header: ConversationPackageHeader, val turns: List<JsonObject>, val context: JsonObject?, val contextBoundary: Int?, val files: Map<String, ZipArchiveSource>, val scratch: PackageScratch)
data class MaterializedConversationPackage(val turns: List<JsonObject>, val context: JsonObject?, val files: Map<String, ByteArray>)

class ConversationPackageError(val reason: Reason, name: String = "") : Exception(when (reason) {
    Reason.TooLarge -> "This conversation package is too large."
    Reason.InvalidArchive -> "This isn't a valid conversation package."
    Reason.Encrypted -> "Encrypted conversation packages aren't supported."
    Reason.UnsupportedCompression -> "This conversation package uses unsupported compression."
    Reason.UnsafePath -> "This conversation package contains an unsafe path."
    Reason.ChecksumMismatch -> "This conversation package appears to be damaged."
    Reason.UnsupportedVersion -> "This conversation package was made by an unsupported Ox version."
    Reason.InvalidHeader -> "This conversation package has an invalid header."
    Reason.InvalidTranscript -> "This conversation package has an invalid transcript."
    Reason.InvalidContext -> "This conversation package has invalid compacted context."
    Reason.MissingFile -> "This conversation package is missing $name."
    Reason.IncompleteCompaction -> "This compacted conversation is missing its continuation context."
}) {
    enum class Reason { TooLarge, InvalidArchive, Encrypted, UnsupportedCompression, UnsafePath, ChecksumMismatch, UnsupportedVersion, InvalidHeader, InvalidTranscript, InvalidContext, MissingFile, IncompleteCompaction }
}

object ConversationPackageCodec {
    const val maximumPackageBytes = 0xFFFF_FFFFL
    const val maximumEntryBytes = Int.MAX_VALUE
    const val maximumEntries = 256
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true; explicitNulls = false }

    fun decode(data: ByteArray, sourceName: String, temporary: File): ConversationImportProposal = decode(sourceName, temporary) { scratch ->
        ZipArchiveCodec.decodeSources(data, Int.MAX_VALUE, maximumEntryBytes, maximumEntries, maximumPackageBytes, FileLimits.FILE_BYTES, scratch.directory)
    }

    fun decode(file: File, sourceName: String, temporary: File): ConversationImportProposal = decode(sourceName, temporary) { scratch ->
        ZipArchiveCodec.decodeSources(file, maximumPackageBytes, maximumEntryBytes.toLong(), maximumEntries, FileLimits.FILE_BYTES, scratch.directory)
    }

    private fun decode(sourceName: String, temporary: File, sources: (PackageScratch) -> List<Pair<String, ZipArchiveSource>>): ConversationImportProposal {
        val scratch = PackageScratch(temporary)
        try {
            val files = zip { sources(scratch) }.toMap()
            val headerKey = if ("conversation.json" in files) "conversation.json" else "chat.json"
            val headerData = (files[headerKey] as? ZipArchiveSource.Bytes)?.data ?: fail(ConversationPackageError.Reason.InvalidHeader)
            if (headerData.size > 1024 * 1024) fail(ConversationPackageError.Reason.InvalidHeader)
            val header = runCatching { json.decodeFromString(ConversationPackageHeader.serializer(), decodeText(headerData)) }.getOrElse { fail(ConversationPackageError.Reason.InvalidHeader) }
            if (header.packageVersion != 1 || header.transcriptSchemaVersion != ConversationFormat.CURRENT_SCHEMA_VERSION) fail(ConversationPackageError.Reason.UnsupportedVersion)
            val paths = files.keys - headerKey
            if (header.title.isBlank() || header.turnCount <= 0 || header.artifactCount < 0 || header.files.size > maximumEntries - 1 ||
                paths != header.files.map { it.path }.toSet() || header.files.distinctBy { it.path }.size != header.files.size
            ) fail(ConversationPackageError.Reason.InvalidHeader)
            for (record in header.files) {
                val source = files[record.path] ?: fail(ConversationPackageError.Reason.InvalidHeader)
                if (digest(source) != (record.bytes to record.sha256)) fail(ConversationPackageError.Reason.ChecksumMismatch)
            }
            val turns = (files["turns.jsonl"] as? ZipArchiveSource.Bytes)?.data ?: fail(ConversationPackageError.Reason.InvalidHeader)
            if (header.hasContext != ("context.json" in files)) fail(ConversationPackageError.Reason.InvalidHeader)
            val context = files["context.json"]?.let { (it as? ZipArchiveSource.Bytes)?.data ?: fail(ConversationPackageError.Reason.InvalidContext) }
            val artifacts = linkedMapOf<String, ZipArchiveSource>()
            for ((path, source) in files.filterKeys { it.startsWith("artifacts/") }) {
                val name = path.removePrefix("artifacts/")
                if (name.isEmpty() || '/' in name || runCatching { FileStore.validatedFilename(name) }.getOrNull() != name || artifacts.keys.any { it.equals(name, true) }) fail(ConversationPackageError.Reason.InvalidHeader)
                artifacts[name] = source
            }
            if (artifacts.size != header.artifactCount || paths.any { it != "turns.jsonl" && it != "context.json" && !it.startsWith("artifacts/") }) fail(ConversationPackageError.Reason.InvalidHeader)
            val payload = ConversationPackagePayload(header, turns, context, artifacts, scratch)
            prepare(payload)
            return ConversationImportProposal(sourceName, payload)
        } catch (error: Exception) {
            scratch.close()
            throw error
        }
    }

    fun prepare(payload: ConversationPackagePayload): PreparedConversationPackage {
        val turns = runCatching { decodeText(payload.turns).lineSequence().filter { it.isNotBlank() }.map { Json.parseToJsonElement(it) as JsonObject }.toList() }
            .getOrElse { fail(ConversationPackageError.Reason.InvalidTranscript) }
        val typed = runCatching { turns.map(ConversationCodec::turn) }.getOrElse { fail(ConversationPackageError.Reason.InvalidTranscript) }
        if (typed.isEmpty() || ConversationFormat.normalize(typed) != typed || ConversationDocument.restoring(typed).turns != typed) fail(ConversationPackageError.Reason.InvalidTranscript)
        val compacted = typed.latestContextCompaction != null
        val context = if (compacted) {
            val data = payload.context ?: fail(ConversationPackageError.Reason.IncompleteCompaction)
            runCatching { Json.parseToJsonElement(decodeText(data)) as JsonObject }.getOrElse { fail(ConversationPackageError.Reason.InvalidContext) }
        } else null
        val boundary = context?.let { checkpointBoundary(it, turns) ?: fail(ConversationPackageError.Reason.InvalidContext) }
        if (turns.size != payload.header.turnCount || compacted != payload.header.hasCompactedContext) fail(ConversationPackageError.Reason.InvalidHeader)
        val packaged = payload.files.keys.map { it.lowercase() }.toSet()
        for (name in referencedFiles(turns, context)) if (name.lowercase() !in packaged) throw ConversationPackageError(ConversationPackageError.Reason.MissingFile, name)
        return PreparedConversationPackage(payload.header, turns, context, boundary, payload.files, payload.scratch)
    }

    fun encode(header: ConversationPackageHeader, turns: List<JsonObject>, context: JsonObject?, files: Map<String, ZipArchiveSource>, to: File) {
        if (turns.isEmpty()) fail(ConversationPackageError.Reason.InvalidTranscript)
        val body = linkedMapOf<String, ZipArchiveSource>("turns.jsonl" to ZipArchiveSource.Bytes((turns.joinToString("\n") + "\n").toByteArray()))
        context?.let { body["context.json"] = ZipArchiveSource.Bytes(it.toString().toByteArray()) }
        files.toSortedMap(String.CASE_INSENSITIVE_ORDER).forEach { (name, source) -> body["artifacts/$name"] = source }
        if (body.size >= maximumEntries) fail(ConversationPackageError.Reason.TooLarge)
        val finalHeader = header.copy(files = body.map { (path, source) -> val (size, hash) = digest(source); ConversationPackageHeader.FileRecord(path, size, hash) })
        zip {
            val writer = ZipArchiveWriter(to, maximumPackageBytes)
            body.forEach { (path, source) -> writer.append(path, source) }
            writer.append("conversation.json", ZipArchiveSource.Bytes(json.encodeToString(ConversationPackageHeader.serializer(), finalHeader).toByteArray()))
            writer.finish()
        }
    }

    fun referencedFiles(turns: List<JsonObject>, context: JsonObject?): List<String> {
        val names = linkedSetOf<String>()
        fun add(value: JsonElement?) { (value as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.let(names::add) }
        fun content(value: JsonElement?) {
            (value as? JsonArray).orEmpty().filterIsInstance<JsonObject>().filter { it["type"] == JsonPrimitive("attachment") }.forEach { add(it["attachment"]) }
        }
        for (turn in turns) {
            val user = turn["user"] as? JsonObject
            (user?.get("attachments") as? JsonArray).orEmpty().forEach(::add)
            val agent = turn["agent"] as? JsonObject ?: continue
            (agent["generations"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>().forEach { content((it["assistantMessage"] as? JsonObject)?.get("content")) }
            for (step in (agent["steps"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()) {
                content((step["toolResult"] as? JsonObject)?.get("content"))
                val execution = ((step["action"] as? JsonObject)?.get("execute") as? JsonObject) ?: continue
                for (effect in (execution["effects"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()) {
                    when ((effect["type"] as? JsonPrimitive)?.content) {
                        "artifact" -> add(effect["artifact"])
                        "media" -> add(effect["media"])
                        "shoveler" -> ((effect["shoveler"] as? JsonObject)?.get("cards") as? JsonArray).orEmpty().filterIsInstance<JsonObject>().forEach { add(it["artifact"]) }
                        "image", "video" -> {
                            val value = effect[(effect["type"] as JsonPrimitive).content] as? JsonObject
                            add((value?.get("source") as? JsonObject)?.get("artifact"))
                        }
                    }
                }
            }
        }
        for (message in (context?.get("messages") as? JsonArray).orEmpty().filterIsInstance<JsonObject>()) {
            val type = (message["type"] as? JsonPrimitive)?.content ?: continue
            content((message[type] as? JsonObject)?.get("content"))
        }
        return names.distinctBy { it.lowercase() }
    }

    internal fun checkpointBoundary(context: JsonObject, turns: List<JsonObject>): Int? {
        val index = turns.indexOfFirst { it["id"] == context["throughTurnID"] }
        if (context["schemaVersion"] != JsonPrimitive(1) || index < 0 || context["messages"] !is JsonArray) return null
        if (context["transcriptPrefixDigest"] != JsonPrimitive(hash(canonical(JsonArray(turns.take(index + 1))).toByteArray())) ||
            context["messagesDigest"] != JsonPrimitive(hash(canonical(context.getValue("messages")).toByteArray()))) return null
        return index
    }

    internal fun canonical(value: JsonElement): String = when (value) {
        is JsonObject -> value.toSortedMap().entries.joinToString(",", "{", "}") { JsonPrimitive(it.key).toString() + ":" + canonical(it.value) }
        is JsonArray -> value.joinToString(",", "[", "]") { canonical(it) }
        is JsonPrimitive -> if (value.isString) value.toString().replace("/", "\\/") else {
            value.content.toBigDecimalOrNull()?.stripTrailingZeros()?.toPlainString() ?: value.toString()
        }
    }
    internal fun hash(data: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }
    private fun digest(source: ZipArchiveSource): Pair<Long, String> {
        val hash = MessageDigest.getInstance("SHA-256")
        var bytes = 0L
        when (source) {
            is ZipArchiveSource.Bytes -> { hash.update(source.data); bytes = source.data.size.toLong() }
            is ZipArchiveSource.OnDisk -> source.file.inputStream().use { input ->
                val buffer = ByteArray(1024 * 1024)
                while (true) { val count = input.read(buffer); if (count < 0) break; hash.update(buffer, 0, count); bytes += count }
            }
        }
        return bytes to hash.digest().joinToString("") { "%02x".format(it) }
    }
    private fun decodeText(data: ByteArray) = Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(data)).toString()
    private fun fail(reason: ConversationPackageError.Reason): Nothing = throw ConversationPackageError(reason)
    private fun <T> zip(body: () -> T): T = try { body() } catch (error: ZipArchiveError) {
        fail(when (error.kind) {
            ZipArchiveError.Kind.TooLarge -> ConversationPackageError.Reason.TooLarge
            ZipArchiveError.Kind.InvalidArchive -> ConversationPackageError.Reason.InvalidArchive
            ZipArchiveError.Kind.Encrypted -> ConversationPackageError.Reason.Encrypted
            ZipArchiveError.Kind.UnsupportedCompression -> ConversationPackageError.Reason.UnsupportedCompression
            ZipArchiveError.Kind.UnsafePath -> ConversationPackageError.Reason.UnsafePath
            ZipArchiveError.Kind.ChecksumMismatch -> ConversationPackageError.Reason.ChecksumMismatch
        })
    }
}

internal fun PreparedConversationPackage.materialized(fileNames: Map<String, String>, dependencyNames: Map<String, String> = fileNames): MaterializedConversationPackage {
    fun replace(value: JsonElement, key: String = ""): JsonElement = when (value) {
        is JsonObject -> JsonObject(value.mapValues { (name, child) -> if (name in setOf("arguments", "args", "invocation", "diagnostics")) child else replace(child, name) })
        is JsonArray -> JsonArray(value.map { replace(it, key) })
        is JsonPrimitive -> if (value.isString && key in setOf("attachments", "attachment", "artifact", "media")) fileNames[value.content.lowercase()]?.let(::JsonPrimitive) ?: value else value
    }
    val updatedTurns = turns.map { replace(it) as JsonObject }
    val updatedContext = context?.let { original ->
        val boundary = contextBoundary ?: throw ConversationPackageError(ConversationPackageError.Reason.InvalidContext)
        val messages = replace(original.getValue("messages"))
        JsonObject(original + mapOf("messages" to messages,
            "messagesDigest" to JsonPrimitive(ConversationPackageCodec.hash(ConversationPackageCodec.canonical(messages).toByteArray())),
            "transcriptPrefixDigest" to JsonPrimitive(ConversationPackageCodec.hash(ConversationPackageCodec.canonical(JsonArray(updatedTurns.take(boundary + 1))).toByteArray()))))
    }
    val updatedFiles = files.mapNotNull { (name, source) ->
        val data = when (source) { is ZipArchiveSource.Bytes -> source.data; is ZipArchiveSource.OnDisk -> return@mapNotNull null }
        val text = runCatching { Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(data)).toString() }.getOrNull()
        val rewritten = text?.let { initial -> dependencyNames.entries.fold(initial) { current, (original, destination) ->
            val actual = files.keys.firstOrNull { it.equals(original, true) } ?: original
            current.replace(actual, destination).replace(android.net.Uri.encode(actual), android.net.Uri.encode(destination))
        } }?.toByteArray() ?: data
        (fileNames[name.lowercase()] ?: name) to rewritten
    }.toMap()
    return MaterializedConversationPackage(updatedTurns, updatedContext, updatedFiles)
}

internal suspend fun LocalHost.importConversationPackage(payload: ConversationPackagePayload): String = withContext(serial) {
    profile.await()
    val prepared = ConversationPackageCodec.prepare(payload)
    val created = runtime.command(buildJsonObject {
        put("action", "conversationCreate"); put("title", payload.header.title.take(60))
        putJsonObject("metadata") { put("createdAt", payload.header.createdAt); put("attachedServiceDomains", JsonArray(emptyList())) }
    }) as JsonObject
    val reference = created["reference"] as? JsonObject ?: error("Imported conversation identity missing")
    val number = (reference["conversationID"] as JsonPrimitive).int
    try {
        val names = mutableMapOf<String, String>()
        val dependencies = mutableMapOf<String, String>()
        for ((name, source) in prepared.files) {
            coroutineContext.ensureActive()
            val file = importPackageFile(source, name, number)
            names[name.lowercase()] = file.fileName
            dependencies[name.lowercase()] = file.displayName
        }
        val materialized = prepared.materialized(names, dependencies)
        for ((name, data) in materialized.files) writeFile(data, name)
        val entries = materialized.turns.map { turn -> buildJsonObject {
            put("kind", "ox.native.turn"); putJsonObject("data") { put("turn", turn) }
            put("model", JsonArray(ConversationProjection.wire(listOf(ConversationCodec.turn(turn))).map { DurableMessageCodec.message(it, "ox-native:${UUID.randomUUID()}", profileId) }))
        } }
        runtime.command(buildJsonObject { put("action", "conversationPopulate"); put("reference", reference); put("entries", JsonArray(entries)) })
        sessions[number] = LocalHost.Session(number)
        active = number
        OxLog.info("ConversationImport.saved", "conversation" to number, "title" to payload.header.title)
        identifier(number)
    } catch (error: Exception) {
        try { withContext(NonCancellable) { runtime.command(buildJsonObject { put("action", "applicationDelete"); put("reference", reference) }) } }
        catch (cleanup: Exception) { OxLog.error("ProfileRepository.import", cleanup, "conversation" to number, "operation" to "cleanup") }
        throw error
    }
}

class ConversationPackageExport {
    private val mutex = Mutex()
    private var cached: File? = null
    suspend fun url(make: suspend () -> File): File = mutex.withLock {
        cached?.takeIf { it.isFile }?.let { OxLog.info("ConversationPackage.export", "reused" to true); return@withLock it }
        make().also { cached = it }
    }
}

internal class ConversationPackageDocument(private val host: LocalHost, private val conversation: Int, val fileName: String) {
    private val export = ConversationPackageExport()
    suspend fun write(): File = export.url { host.exportConversationPackage(conversation, fileName) }
}

internal suspend fun LocalHost.exportConversationPackage(number: Int, fileName: String): File = withContext(serial) {
    profile.await()
    val session = sessions.getOrPut(number) { LocalHost.Session(number) }
    load(session)
    check(!session.running) { "Wait for the conversation to finish." }
    val turns = document(session).turns.map(::packageTurn)
    val compacted = document(session).turns.latestContextCompaction
    val context = if (compacted == null) null else {
        val value = runtime.command(buildJsonObject { put("action", "conversationContext"); put("reference", reference(number)) }) as JsonObject
        val messages = JsonArray((value["messages"] as? JsonArray).orEmpty().map { packageMessage(DurableMessageCodec.decode(it)) })
        buildJsonObject {
            put("schemaVersion", 1); put("throughTurnID", turns.last().getValue("id"))
            put("transcriptPrefixDigest", ConversationPackageCodec.hash(ConversationPackageCodec.canonical(JsonArray(turns)).toByteArray()))
            put("messagesDigest", ConversationPackageCodec.hash(ConversationPackageCodec.canonical(messages).toByteArray()))
            put("messages", messages); put("tokensBefore", compacted.tokensBefore); put("createdAt", System.currentTimeMillis() / 1000.0 - 978307200.0)
        }
    }
    val inventory = profileFiles("").mapNotNull { file -> file.reference?.let { it to file } }
    val scratch = PackageScratch(application.cacheDir)
    try {
        val names = mutableMapOf<String, String>()
        val pending = ArrayDeque<Pair<String, DurableProfileFile>>()
        for (name in ConversationPackageCodec.referencedFiles(turns, context)) {
            val (reference, file) = inventory.firstOrNull { (reference, file) -> reference == name || file.aliases?.contains(name) == true } ?: throw ConversationPackageError(ConversationPackageError.Reason.MissingFile, name)
            names[name.lowercase()] = reference.substringBeforeLast('.', reference) + file.path.substringAfterLast('.', "").let { if (it.isEmpty()) "" else ".$it" }
            if (pending.none { it.second.path == file.path }) pending.add(reference to file)
        }
        val files = linkedMapOf<String, ZipArchiveSource>()
        while (pending.isNotEmpty()) {
            coroutineContext.ensureActive()
            val (reference, file) = pending.removeFirst()
            val name = names[reference.lowercase()] ?: reference
            if (name in files) continue
            if (files.size >= ConversationPackageCodec.maximumEntries - 3) throw ConversationPackageError(ConversationPackageError.Reason.TooLarge)
            if (file.size > FileLimits.FILE_BYTES) {
                val copy = File(scratch.directory, UUID.randomUUID().toString())
                copyFile(file, copy)
                files[name] = ZipArchiveSource.OnDisk(copy)
                continue
            }
            val bytes = readFileData(reference)
            val text = if (bytes.size <= FileLimits.TEXT_BYTES) runCatching { Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(bytes)).toString() }.getOrNull() else null
            val rewritten = text?.let { original ->
                inventory.filter { it.second.path != file.path }.fold(original) { current, (destination, candidate) ->
                    val relative = java.nio.file.Paths.get(file.path).parent.relativize(java.nio.file.Paths.get(candidate.path)).toString()
                    val encoded = android.net.Uri.encode(relative, "/")
                    if (!current.contains(relative) && !current.contains(encoded)) return@fold current
                    names[destination.lowercase()] = destination
                    if (destination !in files && pending.none { it.second.path == candidate.path }) pending.add(destination to candidate)
                    current.replace(encoded, destination).replace(relative, destination)
                }
            }
            files[name] = ZipArchiveSource.Bytes(rewritten?.toByteArray() ?: bytes)
        }
        OxLog.info("ConversationPackage.files", "profile" to profileId, "files" to files.size)
        val header = ConversationPackageHeader(1, ConversationFormat.CURRENT_SCHEMA_VERSION, fileName.trim().ifEmpty { "Conversation" }.take(120),
            turns.firstOrNull()?.let { ((it["user"] ?: it["agent"]) as? JsonObject)?.get("at") as? JsonPrimitive }?.doubleOrNull ?: 0.0,
            exportedAt = System.currentTimeMillis() / 1000.0 - 978307200.0, turnCount = turns.size, artifactCount = files.size,
            hasContext = context != null, hasCompactedContext = compacted != null,
            serviceDomains = services.attached(number).sorted(), files = emptyList())
        val prepared = PreparedConversationPackage(header, turns, context, if (context == null) null else turns.lastIndex, files, scratch).materialized(names)
        FileStaging.cleanupStale(File(application.cacheDir, "shared"), "conversation-export", 600_000)
        val directory = FileStaging.createDirectory(File(application.cacheDir, "shared").apply { mkdirs() }, "conversation-export")
        val output = File(directory, FileStore.sanitizedFilename(fileName) + ".conversation")
        withContext(Dispatchers.IO) { ConversationPackageCodec.encode(header, prepared.turns, prepared.context, prepared.files.mapValues { ZipArchiveSource.Bytes(it.value) } + files.filterValues { it is ZipArchiveSource.OnDisk }, output) }
        OxLog.info("ConversationPackage.export", "conversation" to number, "turns" to turns.size, "bytes" to output.length())
        output
    } finally { scratch.close() }
}

private fun packageTurn(turn: Turn): JsonObject = buildJsonObject {
    put("id", turn.id.rawValue)
    when (turn) {
        is Turn.User -> {
            put("type", "user")
            putJsonObject("user") {
                put("intent", turn.turn.intent); put("at", ConversationDates.encode(turn.at))
                put("attachments", JsonArray(turn.turn.attachments.map { JsonPrimitive(it.fileName) }))
                turn.turn.submissionID?.let { put("submissionID", it.rawValue) }
                turn.turn.skillInvocation?.let { skill -> putJsonObject("skillInvocation") { put("skill", skill.skill); put("argument", skill.argument) } }
            }
        }
        is Turn.Agent -> {
            put("type", "agent")
            putJsonObject("agent") {
                put("at", ConversationDates.encode(turn.at)); put("outcome", packageOutcome(turn.turn.outcome))
                put("generations", JsonArray(turn.turn.generations.map { generation -> buildJsonObject {
                    put("id", generation.id.rawValue); put("at", ConversationDates.encode(generation.at)); put("model", generation.model)
                    put("outcome", packageOutcome(generation.outcome))
                    generation.assistantMessage?.let { put("assistantMessage", packageAssistant(it)) }
                } }))
                put("steps", JsonArray(turn.turn.steps.map(::packageStep)))
            }
        }
    }
}

private fun packageOutcome(outcome: TurnOutcome) = buildJsonObject {
    put("type", when (outcome) { TurnOutcome.Running -> "running"; is TurnOutcome.Completed -> "completed"; is TurnOutcome.Failed -> "failed"; is TurnOutcome.Cancelled -> "cancelled" })
    outcome.completedAt?.let { put("at", ConversationDates.encode(it)) }
    if (outcome is TurnOutcome.Failed) put("message", outcome.message)
}

private fun packageBlocks(blocks: List<ai.openox.ox.runtime.agent.ContentBlock>): JsonArray = JsonArray(blocks.map { block -> buildJsonObject {
    when (block) {
        is ai.openox.ox.runtime.agent.ContentBlock.Text -> { put("type", "text"); putJsonObject("text") { put("text", block.value.text); block.value.textSignature?.let { put("textSignature", it) }; block.value.thoughtSignature?.let { put("thoughtSignature", it) } } }
        is ai.openox.ox.runtime.agent.ContentBlock.Thinking -> { put("type", "thinking"); putJsonObject("thinking") { put("thinking", block.value.thinking); block.value.thinkingSignature?.let { put("thinkingSignature", it) }; block.value.thoughtSignature?.let { put("thoughtSignature", it) } } }
        is ai.openox.ox.runtime.agent.ContentBlock.Call -> { put("type", "toolCall"); put("toolCall", packageCall(block.call)) }
        is ai.openox.ox.runtime.agent.ContentBlock.Attachment -> { put("type", "attachment"); put("attachment", block.file.fileName) }
    }
} })

private fun packageCall(call: ai.openox.ox.runtime.agent.ToolCall) = buildJsonObject {
    put("id", call.id); put("name", call.name); put("arguments", call.arguments)
    call.thoughtSignature?.let { put("thoughtSignature", it) }; call.providerItemID?.let { put("providerItemID", it) }; call.providerCallID?.let { put("providerCallID", it) }
}

private fun packageAssistant(message: ai.openox.ox.runtime.agent.AssistantMessage) = buildJsonObject {
    put("model", message.model); put("content", packageBlocks(message.content)); put("stopReason", message.stopReason.raw)
    put("timestamp", ConversationDates.encode(message.timestamp / 1000.0))
    message.errorMessage?.let { put("errorMessage", it) }; message.failureKind?.let { put("failureKind", it) }; message.responseID?.let { put("responseID", it) }; message.rawStopReason?.let { put("rawStopReason", it) }
    putJsonObject("usage") {
        put("input", message.usage.input); put("output", message.usage.output); put("cachedInput", message.usage.cachedInput)
        message.usage.cacheWriteInput?.let { put("cacheWriteInput", it) }; put("totalTokens", message.usage.totalTokens)
    }
}

private fun packageStep(step: Step) = buildJsonObject {
    put("id", step.id.rawValue); put("generation", step.generation.rawValue)
    step.toolCall?.let { put("toolCall", packageCall(it)) }
    step.toolResult?.let { result -> putJsonObject("toolResult") {
        put("toolCallId", result.toolCallId); put("toolName", result.toolName); put("content", packageBlocks(result.content))
        put("isError", result.isError); put("timestamp", ConversationDates.encode(result.timestamp / 1000.0)); result.providerCallID?.let { put("providerCallID", it) }
    } }
    when (val kind = step.kind) {
        is Step.Kind.Text -> { put("type", "text"); put("text", kind.text) }
        is Step.Kind.Reasoning -> { put("type", "reasoning"); put("reasoning", kind.text) }
        is Step.Kind.Compaction -> { put("type", "contextCompaction"); putJsonObject("contextCompaction") { put("at", ConversationDates.encode(kind.value.at)); put("tokensBefore", kind.value.tokensBefore) } }
        Step.Kind.Wire -> put("type", "wire")
        else -> {
            put("type", "action")
            putJsonObject("action") {
                when (kind) {
                    is Step.Kind.Execute -> {
                        put("type", "execute")
                        putJsonObject("execute") {
                            put("source", kind.execution.source)
                            put("effects", JsonArray(kind.execution.effects.map(::packageEffect)))
                            putJsonObject("outcome") {
                                put("type", when (kind.execution.outcome) { ExecutionOutcome.Running -> "running"; is ExecutionOutcome.Succeeded -> "succeeded"; is ExecutionOutcome.Failed -> "failed" })
                                if (kind.execution.outcome != ExecutionOutcome.Running) put("output", kind.execution.output)
                            }
                        }
                    }
                    is Step.Kind.Confirm -> { put("type", "confirm"); put("confirm", packagePrompt(kind.prompt)) }
                    is Step.Kind.Choice -> { put("type", "choice"); put("choice", packagePrompt(kind.prompt)) }
                }
            }
        }
    }
}

private fun packageEffect(effect: ExecutionEffect) = buildJsonObject {
    val (type, value) = when (effect) {
        is ExecutionEffect.Artifact -> "artifact" to JsonPrimitive(effect.file.fileName)
        is ExecutionEffect.Media -> "media" to JsonPrimitive(effect.file.fileName)
        is ExecutionEffect.Progress -> "progress" to JsonPrimitive(effect.message)
        is ExecutionEffect.ServiceControl -> "serviceControl" to effect.value
        is ExecutionEffect.ServiceInspector -> "serviceInspector" to effect.value
        is ExecutionEffect.Shoveler -> "shoveler" to effect.value
        is ExecutionEffect.Image -> "image" to effect.value
        is ExecutionEffect.Video -> "video" to effect.value
        is ExecutionEffect.Skill -> "skill" to effect.skill
        is ExecutionEffect.Invocation -> "invocation" to buildJsonObject {
            val invocation = effect.invocation
            put("id", invocation.id); put("name", invocation.name); put("purpose", invocation.purpose); put("args", invocation.args)
            putJsonObject("outcome") {
                when (val outcome = invocation.outcome) {
                    Invocation.Outcome.Running -> put("running", JsonObject(emptyMap()))
                    is Invocation.Outcome.Succeeded -> putJsonObject("succeeded") { put("_0", outcome.value ?: JsonNull) }
                    is Invocation.Outcome.Failed -> putJsonObject("failed") { put("_0", outcome.message) }
                }
            }
        }
    }
    put("type", type); put(type, value)
}

private fun packagePrompt(prompt: AgentPrompt) = buildJsonObject {
    put("prompt", prompt.prompt); put("options", JsonArray(prompt.options.map(::JsonPrimitive)))
    prompt.permission?.let { put("permission", it) }
    putJsonObject("outcome") {
        put("type", when (prompt.outcome) { PromptOutcome.Pending -> "pending"; is PromptOutcome.Answered -> "answered"; is PromptOutcome.Cancelled -> "cancelled" })
        prompt.answer?.let { put("answer", it) }; prompt.resolution?.let { put("resolution", it) }
    }
}

private fun packageMessage(message: ai.openox.ox.runtime.agent.Message): JsonObject = buildJsonObject {
    when (message) {
        is ai.openox.ox.runtime.agent.Message.System -> {
            put("type", "system"); putJsonObject("system") { put("text", message.text); put("timestamp", ConversationDates.encode(message.timestamp / 1000.0)) }
        }
        is ai.openox.ox.runtime.agent.Message.User -> {
            put("type", "user"); putJsonObject("user") { put("content", packageBlocks(message.message.content)); put("timestamp", ConversationDates.encode(message.message.timestamp / 1000.0)) }
        }
        is ai.openox.ox.runtime.agent.Message.Assistant -> { put("type", "assistant"); put("assistant", packageAssistant(message.message)) }
        is ai.openox.ox.runtime.agent.Message.ToolResult -> {
            put("type", "toolResult"); putJsonObject("toolResult") {
                val result = message.message
                put("toolCallId", result.toolCallId); put("toolName", result.toolName); put("content", packageBlocks(result.content)); put("isError", result.isError)
                put("timestamp", ConversationDates.encode(result.timestamp / 1000.0)); result.providerCallID?.let { put("providerCallID", it) }
            }
        }
    }
}

private suspend fun LocalHost.importPackageFile(source: ZipArchiveSource, name: String, number: Int): FileItem {
    if (source is ZipArchiveSource.Bytes) return importFile(source.data, name, number)
    val file = (source as ZipArchiveSource.OnDisk).file
    val path = availablePath("conversations/$number", name)
    val token = (fileStore.perform(buildJsonObject { put("op", "filesStage"); put("size", file.length()) }) as JsonPrimitive).content
    try {
        file.inputStream().use { input ->
            val buffer = ByteArray(128 * 1024)
            var offset = 0L
            while (true) {
                coroutineContext.ensureActive()
                val count = input.read(buffer)
                if (count < 0) break
                fileStore.perform(buildJsonObject {
                    put("op", "write"); put("token", token); put("offset", offset)
                    put("bytes", JsonArray((0 until count).map { JsonPrimitive(buffer[it].toInt() and 0xFF) }))
                })
                offset += count
            }
        }
        val staged = fileStore.perform(buildJsonObject { put("op", "publish"); put("token", token) })
        runtime.command(buildJsonObject { put("action", "fileWriteStaged"); put("path", path); put("file", staged) })
        return profileFileItem(path)
    } finally { fileStore.perform(buildJsonObject { put("op", "release"); put("token", token) }) }
}

/** Opens, reviews and imports .conversation packages, as iOS ConversationImportCoordinator. */
internal class ConversationImportCoordinator(private val host: () -> LocalHost, private val scope: CoroutineScope) {
    sealed interface State {
        data object Idle : State
        class Loading(val job: Job) : State
        data class Reviewing(val proposal: ConversationImportProposal) : State
        data class Saving(val proposal: ConversationImportProposal) : State
        data class Imported(val conversationID: String) : State
    }

    var state by mutableStateOf<State>(State.Idle)
        private set
    var errorMessage by mutableStateOf<String?>(null)
        private set
    val proposal: ConversationImportProposal? get() = when (val current = state) {
        is State.Reviewing -> current.proposal
        is State.Saving -> current.proposal
        else -> null
    }
    val isSaving: Boolean get() = state is State.Saving
    val importedConversationID: String? get() = (state as? State.Imported)?.conversationID

    fun receive(uri: Uri, sourceName: String) {
        if (isSaving) {
            errorMessage = "Wait for the current conversation import to finish."
            OxLog.info("ConversationImport.rejected", "reason" to "saving", "source" to sourceName)
            return
        }
        (state as? State.Loading)?.job?.cancel()
        proposal?.payload?.scratch?.close()
        val request = UUID.randomUUID().toString()
        errorMessage = null
        state = State.Loading(scope.launch {
            try {
                val proposal = withContext(Dispatchers.IO) {
                    if (sourceName.substringAfterLast('.').lowercase() !in setOf("conversation", "chat")) throw ConversationPackageError(ConversationPackageError.Reason.InvalidArchive)
                    val file = File.createTempFile("conversation-import-", ".zip", host().application.cacheDir)
                    try {
                        host().application.copyPackage(uri, ConversationPackageCodec.maximumPackageBytes, file) {
                            ConversationPackageError(if (it == PackageReadFailure.TooLarge) ConversationPackageError.Reason.TooLarge else ConversationPackageError.Reason.InvalidArchive)
                        }
                        ConversationPackageCodec.decode(file, sourceName, host().application.cacheDir)
                    } finally { file.delete() }
                }
                state = State.Reviewing(proposal)
                OxLog.info("ConversationImport.ready", "request" to request, "title" to proposal.header.title, "source" to sourceName)
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                state = State.Idle
                errorMessage = error.message
                OxLog.error("ConversationImport.open", error, "request" to request, "source" to sourceName)
            }
        })
    }

    fun install() {
        val proposal = (state as? State.Reviewing)?.proposal ?: return
        state = State.Saving(proposal)
        scope.launch {
            try {
                val id = host().importConversationPackage(proposal.payload)
                proposal.payload.scratch.close()
                state = State.Imported(id)
                OxLog.info("ConversationImport.saved", "conversation" to id, "title" to proposal.header.title)
            } catch (error: CancellationException) { throw error }
            catch (error: Exception) {
                state = State.Reviewing(proposal)
                errorMessage = error.message
                OxLog.error("ConversationImport.save", error, "title" to proposal.header.title)
            }
        }
    }

    fun dismissProposal() {
        val proposal = (state as? State.Reviewing)?.proposal ?: return
        proposal.payload.scratch.close()
        state = State.Idle
    }

    fun dismissError() { errorMessage = null }
    fun consumeImportedConversation() { if (state is State.Imported) state = State.Idle }
}
