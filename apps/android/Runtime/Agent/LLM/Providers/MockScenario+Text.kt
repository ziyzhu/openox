package ai.openox.ox.runtime.agent.llm.providers

/** Text and streaming scenarios, as iOS MockScenario+Text. */
internal val Scenario.Companion.markdown: Scenario get() = Scenario("markdown", listOf(
    Step.Say(
        """
        # Mock markdown

        Paragraph with **bold**, *italic*, and `inline code`.

        - bullet one
        - bullet two with a [link](https://example.com)
        - bullet three

        - **nested group one**
          - nested item with enough text to wrap onto another line
          - nested item two
        - **nested group two**
          - nested item three

        1. ordered one
        2. ordered two
        3. ordered three
        4. ordered four
        5. ordered five
        6. ordered six
        7. ordered seven
        8. ordered eight
        9. ordered item with enough text to wrap onto another line
        10. ordered ten

        ```swift
        let answer = 42
        print(answer)
        ```

        > A blockquote, for good measure.

        | col a | col b |
        | ----- | ----- |
        | one   | two   |

        ```diff
        diff --git a/app.kt b/app.kt
        --- a/app.kt
        +++ b/app.kt
        @@ -1,3 +1,3 @@
         fun main() {
        -    println(1)
        +    println(2)
         }
        ```
        """.trimIndent(),
    ),
    Step.Stop("stop"),
))

internal val Scenario.Companion.interleaved: Scenario get() = Scenario("interleave", listOf(
    Step.Think("First, restate the question to make sure I understand it."),
    Step.Say("Let me work through this in a few passes.\n\n"),
    Step.Think("Pass two: weigh the options against each other."),
    Step.Say("The trade-off comes down to latency versus cost.\n\n"),
    Step.Think("Pass three: land on a recommendation."),
    Step.Say("I'd go with the cheaper option — the latency difference is imperceptible here."),
    Step.Stop("stop"),
))

internal val Scenario.Companion.cjk: Scenario get() = Scenario("cjk", listOf(
    Step.Say(
        """
        # 中文与表情符号 🍑

        这是一段**混合**的文字，用来测试 CJK 排版、换行，以及 emoji 🎉 的渲染。

        - 第一项：阳光 ☀️
        - 第二项：成熟的桃子 🍑
        - 第三项：`等宽代码`

        > 混合标点测试（故意保留半角标点）：Hello,世界!

        | 名称 | 描述 | 链接 | 状态 |
        | ---- | ---- | ---- | ---- |
        | 桃子 | 香甜、多汁、适合做甜点 | [官网](https://example.com/peach) | ✅ 成熟 |
        | 阳光 | 明亮，适合户外散步 | [天气](https://example.com/weather) | ☀️ 晴朗 |
        | 等宽代码 | `let fruit = "🍑"` | [文档](https://example.com/docs) | ⌘ 可复制 |
        | 世界 | 你好，世界！ | [地图](https://example.com/map) | 🌏 在线 |
        """.trimIndent(),
    ),
    Step.Stop("stop"),
))

internal val Scenario.Companion.longOutput: Scenario get() = Scenario("long", listOf(
    Step.Say("Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(120)),
    Step.Stop("stop"),
))

internal val Scenario.Companion.thinkingOnly: Scenario get() = Scenario("thinking", listOf(
    Step.Think(
        """
        **Weighing the request**

        Long internal reasoning that should collapse in the UI by default. Step one, step two, step three.

        **Settling on an answer**

        The sections above mirror how reasoning summaries arrive: each part opens with a bold headline.
        """.trimIndent(),
    ),
    Step.Say("Done."),
    Step.Stop("stop"),
))

internal val Scenario.Companion.slowThinking: Scenario get() = Scenario("thinkslow", listOf(
    Step.Think("Reasoning slowly so the live thinking row stays on screen."),
    Step.Wait(4_000),
    Step.Think("Still working — the loader should sit centered on this line."),
    Step.Wait(4_000),
    Step.Say("Done."),
    Step.Stop("stop"),
))

private val STREAMING_MARKDOWN = """
    ## Streaming markdown demo

    Watch the leading edge: every word fades in softly, and **bold**, *italic*, and `inline code` style themselves from the opening marker instead of snapping when the closer arrives.

    - bullets render as bullets from their first word
    - the dot and indent never reflow
    - only the last item's tail fades

    1. ordered lists too
    2. numbers appear immediately

    ```swift
    let answer = 42
    print("code streams inside its container", answer)
    ```

    > A quote keeps its bar and muted color while streaming.

    | fruit | color | taste |
    | --- | --- | --- |
    | peach | pink | sweet |
    | lime | green | sharp |

    A closing paragraph after the blank line: the settled blocks above must not move by a single pixel while these words fade in at the tail.
""".trimIndent()

internal val Scenario.Companion.fastStream: Scenario get() = Scenario("faststream", listOf(Step.Say(STREAMING_MARKDOWN), Step.Stop("stop"))).pacing(0)

internal val Scenario.Companion.characterStream: Scenario get() =
    Scenario("characterstream", listOf(Step.Say("The opening phrase is almost full: extraordinaryphenomenon arrives next."), Step.Stop("stop"))).pacing(80).characterStreaming()

internal val Scenario.Companion.focusedStream: Scenario get() = Scenario("focusstream") {
    val prefix = (1..20).joinToString("\n") { "Focus setup line $it." }
    val continuation = (1..18).joinToString("\n") { "Focus continuation line $it." }
    listOf(Step.Say("$prefix\nFocus checkpoint."), Step.Wait(4_000), Step.Say("$continuation\nFocus continuation complete."), Step.Stop("stop"))
}.pacing(0)

internal val Scenario.Companion.selectableCodeStream: Scenario get() = Scenario("selectcode", listOf(
    Step.Say("```swift\nlet answer = 42"),
    Step.Wait(8_000),
    Step.Say("print(answer)\n```"),
    Step.Stop("stop"),
))

internal val Scenario.Companion.backgroundStream: Scenario get() = Scenario("background", listOf(
    Step.Wait(3_000),
    Step.Say("Background streaming must preserve the reader's position. ".repeat(15)),
    Step.Stop("stop"),
))

internal val Scenario.Companion.errorMidstream: Scenario get() = Scenario("error", listOf(
    Step.Say("Starting some work…"),
    Step.Fail("mock provider failure", "error"),
))

internal val Scenario.Companion.slowFirstToken: Scenario get() = Scenario("slow", listOf(Step.Wait(3_000), Step.Say("Sorry that took a moment."), Step.Stop("stop")))

internal val Scenario.Companion.truncated: Scenario get() = Scenario("truncated", listOf(
    Step.Say("This answer keeps going and going until the model hits its token ceiling ".repeat(12)),
    Step.Stop("length"),
))

internal val Scenario.Companion.longProse: Scenario get() = Scenario("longprose", listOf(Step.Say(longMarkdown(120, null)), Step.Stop("stop"))).pacing(2)

internal val Scenario.Companion.longMixed: Scenario get() = Scenario("longmixed", listOf(Step.Say(longMarkdown(120, 10)), Step.Stop("stop"))).pacing(2)

internal val Scenario.Companion.burstStream: Scenario get() = Scenario("burststream", listOf(Step.Say(longMarkdown(8, 4)), Step.Stop("stop"))).pacing(150).bursts(8)

private fun longMarkdown(sections: Int, codeEvery: Int?): String = (1..sections).joinToString("") { index ->
    val code = if (codeEvery != null && index % codeEvery == 0) "```swift\nlet section = $index\nprint(\"section \\(section) settled\")\n```\n\n" else ""
    """
    |## Section $index: streaming layout
    |
    |Section $index opens with **bold claims**, *quiet asides*, `inline code`, and a [reference link](https://example.com/$index) so every inline style appears. The paragraph runs long enough to wrap several times on a phone and keeps the text system busy measuring lines.
    |
    |- First point for section $index with **emphasis** and enough words to wrap onto a second line
    |- Second point that mentions `value$index` inline
    |  - Nested detail one under the second point
    |  - Nested detail two with *italic* text
    |- Third point closing the list
    |
    |1. Ordered step one for section $index
    |2. Ordered step two with a longer explanation that wraps across lines on narrow screens
    |3. Ordered step three
    |
    |${code}A closing paragraph for section $index ties the points together before the next heading.
    |
    |
    |""".trimMargin()
}

internal val Scenario.Companion.empty: Scenario get() = Scenario("empty", listOf(Step.Stop("stop")))
