package ai.openox.ox.runtime.conversations

import ai.openox.ox.runtime.agent.UsageCost
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlin.math.roundToInt

/** Token, cost and compaction totals over a conversation's turns, as iOS ConversationUsage. */
data class ConversationUsage(val total: Tally, val models: List<Pair<String, Tally>>, val compactions: Int) {
    data class Tally(
        val calls: Int = 0,
        val unreported: Int = 0,
        val failed: Int = 0,
        val input: Int = 0,
        val cachedInput: Int = 0,
        val cacheWriteInput: Int? = 0,
        val output: Int = 0,
        val cost: UsageCost.Source? = null,
        val costTotal: Double = 0.0,
        val costedCalls: Int = 0,
    ) {
        val reported: Int get() = calls - unreported
        val cacheHitRate: Double? get() = if (input > 0) cachedInput.toDouble() / input else null
        val costCoverage: CostCoverage get() {
            val source = cost
            if (costedCalls == 0 || source == null) return CostCoverage.Unknown
            return if (costedCalls == reported) CostCoverage.Complete(costTotal, source) else CostCoverage.Partial(costTotal, source)
        }

        fun adding(generation: ModelGeneration): Tally {
            val counted = copy(
                calls = calls + 1,
                failed = failed + if (generation.outcome is TurnOutcome.Failed || generation.outcome is TurnOutcome.Cancelled) 1 else 0,
            )
            val usage = generation.assistantMessage?.usage
            if (usage == null || (usage.input <= 0 && usage.output <= 0)) return counted.copy(unreported = unreported + 1)
            val value = usage.cost
            return counted.copy(
                input = input + usage.input,
                cachedInput = cachedInput + usage.cachedInput,
                cacheWriteInput = cacheWriteInput?.let { total -> usage.cacheWriteInput?.let { total + it } },
                output = output + usage.output,
                costTotal = costTotal + (value?.total ?: 0.0),
                costedCalls = costedCalls + if (value != null) 1 else 0,
                cost = when {
                    value == null -> cost
                    cost == UsageCost.Source.Estimated || value.source == UsageCost.Source.Estimated -> UsageCost.Source.Estimated
                    else -> UsageCost.Source.Billed
                },
            )
        }
    }

    sealed interface CostCoverage {
        data object Unknown : CostCoverage
        data class Partial(val total: Double, val source: UsageCost.Source) : CostCoverage
        data class Complete(val total: Double, val source: UsageCost.Source) : CostCoverage
    }

    data class ContextFill(val used: Int, val limit: Int) {
        val fraction: Double get() = minOf(1.0, used.toDouble() / maxOf(1, limit))
    }

    companion object {
        operator fun invoke(turns: List<Turn>): ConversationUsage {
            var total = Tally()
            val byModel = linkedMapOf<String, Tally>()
            var compactions = 0
            for (turn in turns.filterIsInstance<Turn.Agent>()) {
                for (generation in turn.turn.generations) {
                    total = total.adding(generation)
                    byModel[generation.model] = (byModel[generation.model] ?: Tally()).adding(generation)
                }
                compactions += turn.turn.steps.count { it.kind is Step.Kind.Compaction }
            }
            return ConversationUsage(total, byModel.toList(), compactions)
        }

        /** The last measured request input against [contextWindow], as iOS Conversation.latestContextFill. */
        fun latestContextFill(turns: List<Turn>, contextWindow: Int?): ContextFill? {
            for (turn in turns.asReversed().filterIsInstance<Turn.Agent>()) {
                for (generation in turn.turn.generations.asReversed()) {
                    val input = generation.assistantMessage?.usage?.input ?: continue
                    if (input <= 0) continue
                    val limit = contextWindow?.takeIf { it > 0 } ?: return null
                    return ContextFill(input, limit)
                }
            }
            return null
        }
    }
}

/** What the last request's context held, estimated per category and scaled to the measured input, as iOS ContextLayout. */
data class ContextLayout(val categories: List<Entry>) {
    enum class Category(val raw: String) {
        System("system"), Tools("tools"), User("user"), Assistant("assistant"), Thinking("thinking"),
        ToolResults("toolResults"), Attachments("attachments"), Summary("summary"),
    }

    data class Part(val label: String, val tokens: Int)

    data class Entry(val id: Category, val tokens: Int, val parts: List<Part>?)

    val estimatedTotal: Int get() = categories.sumOf { it.tokens }

    fun scaled(measured: Int?): ContextLayout {
        val estimate = estimatedTotal
        if (measured == null || measured <= 0 || estimate <= 0) return this
        val factor = measured.toDouble() / estimate
        fun scale(value: Int) = (value * factor).roundToInt()
        return ContextLayout(categories.map { entry ->
            entry.copy(tokens = scale(entry.tokens), parts = entry.parts?.map { Part(it.label, scale(it.tokens)) })
        })
    }

    companion object {
        fun decode(value: JsonElement): ContextLayout {
            val categories = ((value as? JsonObject)?.get("categories") as? JsonArray) ?: throw IllegalArgumentException("Invalid context layout")
            return ContextLayout(categories.mapNotNull { item ->
                val fields = item as? JsonObject ?: return@mapNotNull null
                val id = Category.entries.firstOrNull { it.raw == (fields["id"] as? JsonPrimitive)?.contentOrNull } ?: return@mapNotNull null
                val tokens = (fields["tokens"] as? JsonPrimitive)?.intOrNull ?: return@mapNotNull null
                val parts = (fields["parts"] as? JsonArray)?.mapNotNull { part ->
                    val partFields = part as? JsonObject ?: return@mapNotNull null
                    Part(
                        (partFields["label"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null,
                        (partFields["tokens"] as? JsonPrimitive)?.intOrNull ?: return@mapNotNull null,
                    )
                }
                Entry(id, tokens, parts)
            })
        }
    }
}
