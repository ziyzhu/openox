package ai.openox.ox.runtime.agent.llm.providers

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull

/** Context, diagnostics and failure scenarios, as iOS MockScenario+Context. */
private fun s(text: String) = Step.Say(text)
private val STOP = Step.Stop("stop")

private fun parsed(text: String?): JsonObject? = text?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }

internal val Scenario.Companion.rateLimited: Scenario get() = Scenario("rate-limited", listOf(Step.Fail("RESOURCE_EXHAUSTED: exceeded your current quota", "error")))

internal val Scenario.Companion.skillCatalog: Scenario get() = Scenario("skill-catalog") { ctx ->
    val expectsService = ctx.latestUserSaid("attached")
    val expectsUserSkill = ctx.latestUserSaid("user")
    val verifiesStablePrefix = ctx.latestUserSaid("cache")
    val skills = ctx.section("ox_skills") ?: ctx.section("skills") ?: ""
    val hasAttachedServices = (ctx.section("ox_attached_services") ?: ctx.section("attached_services"))?.contains("<services>") == true
    if (skills.contains("<name>grocery-planner</name>") != expectsUserSkill || !skills.contains("skills/visualize/SKILL.md") ||
        "<turn-state>" in ctx.serializedUserText || (verifiesStablePrefix && !ctx.hasSystemUpdates) || hasAttachedServices != expectsService
    ) return@Scenario listOf(s("Skill catalog context was incorrect."), STOP)
    if (ctx.latestUserSaid("bundled")) {
        val output = ctx.resultText("execute") ?: return@Scenario listOf(Scenario.execute("""
            const files = await ox.fs.find({ path: "skills", pattern: "**/SKILL.md", purpose: "Find bundled skills" });
            const guide = await ox.fs.read({ path: "skills/evolve/SKILL.md", purpose: "Activate a bundled System skill" });
            console.log(JSON.stringify({ count: String(files).split('\n').length, guide: guide.length > 0 }));
        """.trimIndent()))
        val values = parsed(output)
        return@Scenario if (ctx.lastResultFailed() == false && ((values?.get("count") as? JsonPrimitive)?.intOrNull ?: 0) >= 5 && (values?.get("guide") as? JsonPrimitive)?.booleanOrNull == true)
            listOf(s("Bundled System skill loaded and activated."), STOP)
        else listOf(s("Bundled skill context was incorrect."), STOP)
    }
    listOf(s(if (verifiesStablePrefix) "Stable prompt prefix ready." else if (expectsService) "Attached skill catalog ready." else "Ox skill catalog ready."), STOP)
}

internal val Scenario.Companion.memoryOnDemand: Scenario get() = Scenario("memory-on-demand") { ctx ->
    if (ctx.latestUserSaid("current")) {
        if ("current-memory-must-be-injected" in ctx.systemPrompt) return@Scenario listOf(s("Current memory replaced the frozen system-prompt snapshot."), STOP)
        val output = ctx.resultText("execute") ?: return@Scenario listOf(Scenario.execute("console.log(await ox.fs.read({ path: \"MEMORY.md\", purpose: \"Read current memory\" }));"))
        return@Scenario if ("current-memory-must-be-injected" in output) listOf(s("Memory stayed frozen in the system prompt and current memory remained available on demand."), STOP)
        else listOf(s("Current memory could not be read on demand."), STOP)
    }
    val output = ctx.resultText("execute") ?: return@Scenario listOf(Scenario.execute("console.log(await ox.fs.read({ path: \"MEMORY.md\", purpose: \"Read memory\" }));"))
    if ("transient-memory-must-not-be-injected" in output) listOf(s("Memory stayed on disk and loaded on demand."), STOP)
    else listOf(s("Memory could not be read on demand."), STOP)
}

internal val Scenario.Companion.appInformation: Scenario get() = Scenario("app-information") { ctx ->
    val output = ctx.resultText("execute") ?: return@Scenario listOf(Scenario.execute("""
        const info = JSON.parse(await ox.fs.read({ path: "app/status.json", purpose: "Read app identity" })).app;
        const model = await ox.conversation.model({ purpose: "Read current model" });
        console.log(JSON.stringify({ info, model }));
    """.trimIndent()))
    val result = parsed(output)
    val name = ((result?.get("info") as? JsonObject)?.get("name") as? JsonPrimitive)?.content
    val model = (((result?.get("model") as? JsonObject)?.get("model") as? JsonObject)?.get("name") as? JsonPrimitive)?.content
    if (ctx.lastResultFailed() == false && name == "Ox" && !model.isNullOrEmpty()) listOf(s("App information ready: $output"), STOP)
    else listOf(s("App information could not be read."), STOP)
}

internal val Scenario.Companion.appLogs: Scenario get() = Scenario("app-logs") { ctx ->
    val output = ctx.resultText("execute") ?: return@Scenario listOf(Scenario.execute("""
        try {
          const result = await ox.fs.grep({ path: "app/logs.jsonl", pattern: '"level":"info"', literal: true, limit: 3, purpose: "Read diagnostic logs" });
          const matches = String(result).split('\n').filter(line => /^app\/logs\.jsonl:\d+: /.test(line));
          console.log(JSON.stringify({ valid: matches.length > 0 && matches.length <= 3, count: matches.length }));
        } catch (error) {
          console.log(JSON.stringify({ error: String(error) }));
        }
    """.trimIndent()))
    val result = parsed(output) ?: return@Scenario listOf(s("App logs returned an invalid result."), STOP)
    when {
        (result["error"] as? JsonPrimitive)?.content?.let { "declined" in it || "denied" in it || "did not allow" in it } == true -> listOf(s("Log access was denied. No logs were returned."), STOP)
        (result["valid"] as? JsonPrimitive)?.booleanOrNull != true -> listOf(s("App log approval or filtering failed."), STOP)
        else -> listOf(s("Approved log access returned bounded, filtered diagnostics."), STOP)
    }
}

internal val Scenario.Companion.deferredCompaction: Scenario get() =
    Scenario("deferred-compaction", listOf(s("The final response settled without starting another compaction."), Step.Usage(900_000, 12), STOP))

internal val Scenario.Companion.overflowRecovery: Scenario get() = Scenario("overflow-recovery") { ctx ->
    if (ctx.messages.size <= 3) listOf(s("Recovered after one context-overflow compaction."), STOP)
    else listOf(s("This reply ran out of context and was cut off mid"), Step.Usage(995_000, 4_000), Step.Stop("length"))
}

internal val Scenario.Companion.overflowFailure: Scenario get() = Scenario("overflow-failure", listOf(Step.Fail("maximum context length exceeded after retry", "error")))
