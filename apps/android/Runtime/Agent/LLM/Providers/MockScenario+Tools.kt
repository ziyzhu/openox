package ai.openox.ox.runtime.agent.llm.providers

/** Tool-loop and interaction scenarios, as iOS MockScenario+Tools. */
private fun s(text: String) = Step.Say(text)
private val STOP = Step.Stop("stop")

internal val Scenario.Companion.parallelTools: Scenario get() = Scenario("parallel") { ctx ->
    if (ctx.turn == 0) listOf(
        s("Fanning out two reads at once.\n"),
        Step.Think("Dispatching two independent reads."),
        Scenario.execute("""
        const unit = await ox.user.choose({ purpose: "Pick the SF unit", body: "Report SF in which unit?", options: ["F", "C"] });
        console.log({ city: "SF", temp: unit === "C" ? 18 : 64, unit });
        """.trimIndent()),
        Scenario.execute("""
        const listing = await ox.fs.ls({ path: "/", purpose: "Read NYC" });
        console.log({ city: "NYC", tempF: 58, listed: listing.length > 0 });
        """.trimIndent()),
    ) else {
        val reads = ctx.resultsText("execute")
        val joined = if (reads.isEmpty()) "(no reads came back)" else reads.joinToString("\n") { "- $it" }
        listOf(Step.Think("Combining both reads."), Step.Wait(2_000), s("Both reads are back:\n\n$joined"), STOP)
    }
}

internal val Scenario.Companion.defaultModelSelection: Scenario get() = Scenario("default-model-selection") { ctx ->
    if (ctx.turn == 0) return@Scenario listOf(Scenario.execute(DEFAULT_MODEL_SCRIPT))
    if (ctx.resultsText("execute").any { "DEFAULT_MODEL_VERIFIED_AND_RESTORED" in it }) listOf(s("Default model preferences were verified and restored."), STOP)
    else listOf(Step.Fail("Default model selection assertions failed", "error"))
}

internal val Scenario.Companion.modelSelectionChange: Scenario get() = Scenario("model-selection") { ctx ->
    if (ctx.turn == 0) return@Scenario listOf(Scenario.execute(MODEL_CHANGE_SCRIPT))
    if (ctx.resultsText("execute").none { "MODEL_CHANGE_STAGED" in it }) return@Scenario listOf(Step.Fail("Model selection assertions failed", "error"))
    if (ctx.latestUserSaid("23 error")) return@Scenario listOf(Step.Fail("mock model-switch submission failure", "error"))
    listOf(
        Step.Think("This submission keeps its original model while the next selection is pending."),
        Step.Wait(8_000),
        s("This turn kept its original model. The next turn can use the requested selection."),
        STOP,
    )
}

internal val Scenario.Companion.binaryChoiceFlow: Scenario get() = Scenario("binary-choice") { ctx ->
    val result = ctx.resultText("execute") ?: return@Scenario listOf(
        s("This will permanently delete 3 archived conversations.\n"),
        Scenario.execute("console.log({ choice: await ox.user.choose({ body: \"Delete 3 archived conversations? This can't be undone.\", options: [\"Yes\", \"No\"], purpose: \"Confirm deletion\" }) });"),
    )
    if ("\"choice\":\"Yes\"" in result || "choice: 'Yes'" in result || "\"Yes\"" in result) listOf(s("Done — 3 archived conversations deleted."), STOP)
    else listOf(s("Cancelled — nothing was deleted."), STOP)
}

internal val Scenario.Companion.choiceFlow: Scenario get() = Scenario("choice") { ctx ->
    val pick = ctx.resultText("execute") ?: return@Scenario listOf(
        s("This plan comparison includes the context needed to make an informed choice. ".repeat(11) + "\n\nWhich plan should I set you up with?\n"),
        Scenario.execute("console.log(await ox.user.choose({ body: \"Pick a plan:\", options: [\"Free\", \"Pro\", \"Team\"], purpose: \"Choose a plan\" }));"),
    )
    listOf(Step.Think("Checking the selected plan."), Step.Wait(1_000), s("Great — setting you up on the **$pick** plan."), STOP)
}.pacing(1)

internal val Scenario.Companion.virtualMachineCancellation: Scenario get() =
    Scenario("virtual-machine-cancel", listOf(s("Waiting inside JavaScript…\n"), Scenario.execute("await new Promise(() => {});")))

internal val Scenario.Companion.truncatedToolCall: Scenario get() =
    Scenario("truncated-tool", listOf(s("Attempting an incomplete tool call…\n"), Scenario.execute("console.log(\"TRUNCATED_TOOL_EXECUTED\");"), Step.Stop("length")))

internal val Scenario.Companion.pendingStopReason: Scenario get() =
    Scenario("pending-stop", listOf(s("This response must not settle successfully."), Step.Stop("pending")))

internal val Scenario.Companion.compaction: Scenario get() = Scenario("compaction") { ctx ->
    when {
        ctx.turn == 0 -> listOf(Scenario.execute("""
            await ox.fs.read({ path: "skills/visualize/SKILL.md", purpose: "Activate skill before compaction" });
            console.log("EARLY_STEP_" + "A".repeat(50000));
        """.trimIndent()))
        ctx.userSaid("SPLIT_TURN_CHECKPOINT") || ctx.userSaid("SPLIT_TURN_REPEATED") -> {
            val early = ctx.toolResults.any { "EARLY_STEP_" in MockModel.resultText(it) }
            when {
                early -> listOf(s("Compaction retained the early tool result."), STOP)
                ctx.resultText("execute")?.contains("RECENT_STEP_") != true -> listOf(s("Compaction lost recent work or activated skills."), STOP)
                ctx.userSaid("SPLIT_TURN_REPEATED") -> listOf(s("Repeated split-turn compaction preserved recent work, tool pairs, and activated skills."), STOP)
                else -> listOf(Scenario.execute("console.log(\"SECOND_RECENT_STEP_\" + \"C\".repeat(50000));"), Step.Usage(900_000, 32))
            }
        }
        ctx.turn == 1 -> listOf(Scenario.execute("console.log(\"RECENT_STEP_\" + \"B\".repeat(50000));"), Step.Usage(900_000, 32))
        else -> listOf(s("The long ongoing turn was not compacted."), STOP)
    }
}

internal val Scenario.Companion.compactionSummary: Scenario get() = Scenario("compaction-summary") { ctx ->
    when {
        ctx.userSaid("SPLIT_TURN_CHECKPOINT") -> listOf(s("<intent>29</intent> SPLIT_TURN_REPEATED: Earlier progress was summarized again; verify the retained recent step and activated skill."), STOP)
        ctx.latestUserSaid("EARLY_STEP_") -> listOf(s("<intent>29</intent> SPLIT_TURN_CHECKPOINT: The original request is to verify split-turn compaction. The early step completed; recent work is retained separately."), STOP)
        else -> listOf(s("Earlier conversation state was summarized for the retained turn."), STOP)
    }
}



private val DEFAULT_MODEL_SCRIPT = """
const purpose = "Verify and restore new-conversation model preferences";
const read = async () => JSON.parse(await ox.fs.read({ path: "app/providers.json", purpose }));
const write = async selection => {
  const catalog = await read();
  catalog.defaultModel = selection;
  await ox.fs.write({ path: "app/providers.json", content: JSON.stringify(catalog), purpose });
  return (await read()).defaultModel ?? null;
};
const baseline = JSON.parse(await ox.fs.read({ path: "app/status.json", purpose })).defaultModel;
const current = await ox.conversation.model({ purpose });
const original = (await read()).defaultModel ?? null;
if (original && original.providerID !== "mock") throw Error("Use automatic or Mock defaults for this fixture");
try {
  const selection = { providerID: "mock", modelID: baseline.model?.id === "mock-text-only" ? "mock" : "mock-text-only" };
  if ((await write(selection)).modelID !== selection.modelID) throw Error("Default model selection failed");
  if ((await write(selection)).modelID !== selection.modelID) throw Error("Default model no-op failed");
  if (await write(null) !== null || await write(null) !== null) throw Error("Automatic reset failed");
  const unchanged = await ox.conversation.model({ purpose });
  if (unchanged.model.id !== current.model.id) throw Error("Default changes affected the current conversation");
} finally {
  await write(original);
}
console.log("DEFAULT_MODEL_VERIFIED_AND_RESTORED");
""".trimIndent()

private val MODEL_CHANGE_SCRIPT = """
const purpose = "Verify requested model changes";
const before = await ox.conversation.model({ purpose });
if (before.provider.id !== "mock") throw Error("Native Mock is required");
const selection = { provider: "mock", model: before.model.id === "mock" ? "mock-text-only" : "mock" };
const requested = await ox.conversation.setModel({ selection, purpose });
const during = await ox.conversation.model({ purpose });
console.log("MODEL_CHANGE_STAGED", JSON.stringify({ before: before.model.id, target: selection.model, requested, during }));
""".trimIndent()
