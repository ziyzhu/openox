package ai.openox.ox.runtime.conversations

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.LocalHost
import ai.openox.ox.runtime.LocalHost.Session
import ai.openox.ox.runtime.durable.DurableConversationProjection
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal suspend fun LocalHost.loadOlderHistory(session: Session) = loadHistory(session, ConversationHistory.userTurnsPerPage)

internal suspend fun LocalHost.loadCompleteHistory(session: Session) {
    while (true) {
        val partial = session.history.partial ?: return
        loadHistory(session, null)
        check(session.history.partial != partial) { application.getString(ai.openox.ox.R.string.earlier_messages_unavailable) }
    }
}

internal suspend fun LocalHost.completeState(session: Session): ConversationDocument {
    load(session)
    loadCompleteHistory(session)
    return document(session)
}

internal suspend fun LocalHost.privateDataContinuation(session: Session): ConversationContinuation? = try {
    val document = completeState(session)
    document.lastUserTurn(document.turns.lastIndex)?.let { (index, user) ->
        ConversationContinuation(
            ConversationMeta(id = newID(), createdAt = ConversationDates.now(), attachedServiceDomains = services.attached(session.number).toList()),
            document.turns.take(index), user.intent, user.attachments, user.skillInvocation,
        )
    }
} catch (error: CancellationException) {
    throw error
} catch (error: Exception) {
    OxLog.error("Conversation.history unavailable", error, "id" to identifier(session.number))
    null
}

internal suspend fun LocalHost.restoreHistory(session: Session) {
    val loaded = historyPage(session, ConversationHistoryRequest.Latest)
    session.historyDocument = ConversationDocument.restoring(loaded.first)
    session.history = loaded.second?.let { ConversationHistory.Partial(PartialHistory(it)) } ?: ConversationHistory.Complete
}

private suspend fun LocalHost.loadHistory(session: Session, userTurns: Int?) {
    when (val history = session.history) {
        ConversationHistory.Complete -> return
        is ConversationHistory.Loading -> history.task.await()
        is ConversationHistory.Partial -> {
            val task = scope.async(start = CoroutineStart.LAZY) { fetchHistory(session, history.value, userTurns) }
            session.history = ConversationHistory.Loading(history.value, task)
            task.await()
        }
    }
}

private suspend fun LocalHost.fetchHistory(session: Session, partial: PartialHistory, userTurns: Int?) {
    val started = System.nanoTime()
    try {
        val current = session.historyDocument ?: error("Conversation history is unavailable")
        val (turns, older) = historyPage(session, ConversationHistoryRequest.Older(partial.older, userTurns), current.turns.map { it.id }.toSet())
        if (session.historyDocument !== current || session.history.partial != partial) return
        val prepared = ConversationDocument.restoring(turns, before = current.firstBlockOrdinal)
        if (!current.prependOlder(prepared)) {
            session.history = ConversationHistory.Partial(partial)
            OxLog.error("Conversation.history rejected", "id" to identifier(session.number), "blockOrdinals" to current.firstBlockOrdinal)
            return
        }
        session.history = older?.let { ConversationHistory.Partial(PartialHistory(it, partial.storedPreview)) } ?: ConversationHistory.Complete
        OxLog.info("Conversation.history loaded", "id" to identifier(session.number), "page" to (userTurns ?: "rest"), "turns" to turns.size, "blocks" to prepared.blockCount, "older" to session.history.hasOlder, "durationMs" to (System.nanoTime() - started) / 1_000_000)
    } catch (error: CancellationException) {
        session.history = ConversationHistory.Partial(partial)
        throw error
    } catch (error: Exception) {
        session.history = ConversationHistory.Partial(partial)
        OxLog.error("Conversation.history unavailable", error, "id" to identifier(session.number))
    }
}

private suspend fun LocalHost.historyPage(session: Session, history: ConversationHistoryRequest?, reserved: Set<TurnID> = emptySet()): Pair<List<Turn>, JsonElement?> {
    val loaded = runtime.command(buildJsonObject {
        put("action", "applicationLoad")
        put("reference", reference(session.number))
        history?.let { put("history", it.value) }
    }) as JsonObject
    val entries = loaded["entries"] as? JsonArray ?: error("Invalid Pi presentation entries")
    val turns = DurableConversationProjection.turns(entries, "pi:$profileId:${session.number}", reserved)
    return turns to loaded["older"]?.takeUnless { it is JsonNull }
}

internal suspend fun LocalHost.hasOlderHistory(id: String): Boolean = kotlinx.coroutines.withContext(serial) {
    number(id)?.let(sessions::get)?.history?.hasOlder == true
}

internal suspend fun LocalHost.loadOlderHistory(id: String) = kotlinx.coroutines.withContext(serial) {
    val session = number(id)?.let(sessions::get) ?: return@withContext
    loadOlderHistory(session)
}

internal suspend fun LocalHost.refreshCompleteHistory(session: Session) {
    val previous = session.historyDocument
    val (turns, _) = historyPage(session, null)
    val restored = ConversationDocument.restoring(turns)
    session.historyDocument = if (previous == null) restored else ConversationDocument.restoring(turns, before = previous.firstBlockOrdinal + restored.blockCount)
    session.history = ConversationHistory.Complete
}

internal suspend fun LocalHost.refreshHistoryAfterRun(session: Session) {
    try {
        refreshCompleteHistory(session)
    } catch (error: CancellationException) {
        throw error
    } catch (error: Exception) {
        session.historyDocument = null
        OxLog.error("Conversation.history unavailable", error, "id" to identifier(session.number))
    }
}
