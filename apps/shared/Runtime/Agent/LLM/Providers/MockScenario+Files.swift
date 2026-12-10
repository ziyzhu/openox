import Foundation

extension Scenario {
    static let progressReport = Scenario(name: "progress-report") { ctx in
        if ctx.turn == 0 {
            return [
                .think("Planning the first pass."),
                execute("""
                await ox.user.progress({ message: "I found the first result. I’m checking the remaining details now.", purpose: "Share progress" });
                console.log(await ox.fs.ls({ path: "artifacts", purpose: "List files" }));
                """),
            ]
        }
        return [
            .wait(.seconds(2)),
            .think("Checking the final details after the progress update."),
            .say("The progress update stayed in order."),
            .stop(.stop),
        ]
    }

    static let embeds = Scenario(name: "embeds") { ctx in
        if ctx.turn == 0 {
            return [execute("""
            await ox.fs.write({ path: "weekend-guide.md", content: "# Ocean Beach\\n\\nA windy, open shoreline on San Francisco's west side.", purpose: "Create weekend guide" });
            await ox.fs.write({ path: "trail-times.csv", content: "Trail,Miles,Hours\\nLands End,3.4,1.5\\nMount Sutro,1.2,0.5", purpose: "Create trail times" });
            await ox.fs.write({ path: "dunes.svg", content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 160"><rect width="240" height="160" fill="#F6D7A7"/><path d="M0 120 Q60 80 120 120 T240 110 V160 H0Z" fill="#D9A55B"/></svg>', purpose: "Create dunes drawing" });
            await ox.fs.write({ path: "tide.svg", content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 240"><rect width="160" height="240" fill="#BFE3F2"/><path d="M0 170 Q40 150 80 170 T160 170 V240 H0Z" fill="#3B6EA5"/></svg>', purpose: "Create tide drawing" });
            """)]
        }
        return [.say("Two quiet places, ready to browse.\n\n![Weekend guide](weekend-guide.md)\n\n![Trail times](trail-times.csv)\n\n![Valley lake](https://images.unsplash.com/photo-1470770841072-f978cf4d019e?w=960&h=640&fit=crop)\n\n![Dunes](dunes.svg)\n\n![Tide](tide.svg)"), .stop(.stop)]
    }

    static let diagrams = Scenario(name: "diagrams") { ctx in
        if ctx.turn == 0 {
            return [execute("""
            await ox.fs.write({ path: "sunrise.svg", content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><rect width="240" height="120" fill="#FFE8C2"/><circle cx="120" cy="96" r="40" fill="#FFA500"/><rect y="96" width="240" height="24" fill="#3B6EA5"/><script>document.body.innerHTML = "script ran"</script></svg>', purpose: "Create sunrise drawing" });
            """)]
        }
        return [.say("""
        Here is how a request flows, plus the drawing.

        ```mermaid
        flowchart LR
          A[Composer] --> B{Profile}
          B -->|tools| C[VM]
          B -->|reply| D[Transcript]
          C --> B
        ```

        ```mermaid
        flowchart TB
          U[You] <--> O["Ox<br/>Conversation and coordination"]
          O <--> S["Ox services<br/>APIs, device actions"]
          O <-->|Delegate and check| M
          subgraph R[Remote machine or server]
            M[MCP bridge] <--> P["Pi Durable<br/>Agent execution"]
            P --> L[Model provider]
            P <--> F["Remote tools<br/>Files, shell"]
          end
        ```

        ![Sunrise](sunrise.svg)
        """), .stop(.stop)]
    }

    static let video = Scenario(name: "video", steps: [
        .say("The video is ready to play.\n\n![Video](widget-video.mp4)"), .stop(.stop),
    ])

    static let login = Scenario(name: "login") { ctx in
        if let result = ctx.toolResults.last(where: { $0.toolName == "execute" }) {
            guard !result.isError else { return [.stop(.stop)] }
            return [
                .say("Use the sign-in page, then choose Done or Cancel. I’ll check your session in the next turn."),
                .stop(.stop),
            ]
        }
        let domain = "github.com"
        return [
            .say("You'll need to log in first — use the login card in this conversation.\n"),
            execute("console.log(await ox.service.login({ domain: \"\(domain)\", purpose: \"Log in to service\" }));"),
        ]
    }

    static let botControl = Scenario(name: "bot-control") { ctx in
        if let result = ctx.toolResults.last(where: { $0.toolName == "execute" }) {
            guard !result.isError else { return [.stop(.stop)] }
            return [.say("The live verification page is above. Choose Done or Cancel to continue in the next turn."), .stop(.stop)]
        }
        return [
            .say("Complete human verification on the existing capture page.\n"),
            execute("""
            const { pageId } = await ox.web.browser.newPage({ url: "https://example.com/", purpose: "Open verification page" });
            console.log(await ox.web.browser.showPage({ pageId, purpose: "Complete verification" }));
            const { frames } = await ox.web.browser.frames({ pageId, purpose: "Find verification page" });
            console.log((await ox.web.browser.snapshot({ frameId: frames[0].id, purpose: "Check verification page" })).title);
            """),
        ]
    }

    static let payment = Scenario(name: "payment") { ctx in
        if let result = ctx.toolResults.last(where: { $0.toolName == "execute" }) {
            guard !result.isError else { return [.stop(.stop)] }
            return [.say("The live checkout page is above. Choose Done or Cancel; I’ll check the order in the next turn."), .stop(.stop)]
        }
        let domain = "www.doordash.com"
        return [
            .say("Review the prepared checkout page and complete payment yourself.\n"),
            execute("await ox.service.invoke({ name: \"web:\(domain):prepareCheckout\", input: {}, purpose: \"Prepare checkout\" }); console.log(await ox.service.showPage({ name: \"web:\(domain):prepareCheckout\", input: {}, purpose: \"Review checkout\" }));"),
        ]
    }

    static let recover = Scenario(name: "recover") { ctx in
        if ctx.turn == 0 {
            return [
                .say("Trying the primary feed…\n"),
                execute("throw new Error(\"primary feed unavailable\");"),
            ]
        }
        if ctx.turn == 1, ctx.toolResults.last(where: { $0.toolName == "execute" })?.isError == true {
            return [
                .say("Primary feed failed — falling back to the cached mirror.\n"),
                execute("console.log({ source: \"cache\", items: 7 });"),
            ]
        }
        if ctx.turn == 1 {
            return [.say("The failed tool result was not marked as an error."), .stop(.stop)]
        }
        let recovered = ctx.resultText("execute") ?? "n/a"
        return [
            .say("Recovered via the cached mirror: \(recovered)."),
            .stop(.stop),
        ]
    }

    static let fileWorkflow = Scenario(name: "files") { ctx in
        if ctx.turn > 0, ctx.toolResults.last?.isError != false {
            return [.say("The file workflow failed."), .stop(.stop)]
        }
        switch ctx.turn {
        case 0:
            return [.tool(name: "write", args: .object([
                "path": .string("artifacts/agent-note.md"), "purpose": .string("Create agent note"),
                "content": .string(#"<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><text x="8" y="26">Hello</text></svg>"#),
            ]))]
        case 1:
            return [.tool(name: "edit", args: .object([
                "path": .string("artifacts/agent-note.md"), "purpose": .string("Edit agent note"),
                "edits": .array([.object(["oldText": .string("Hello"), "newText": .string("Hello, Ox!")])]),
            ]))]
        case 2:
            return [execute(#"await ox.fs.move({ from: "artifacts/agent-note.md", to: "artifacts/agent-image.svg", purpose: "Rename agent note" });"#)]
        case 3:
            return [.tool(name: "read", args: .object(["path": .string("artifacts/agent-image.svg"), "purpose": .string("Read agent image")]))]
        default:
            guard let text = ctx.resultText("read"), text.contains("Hello, Ox!") else {
                return [.say("The file workflow failed."), .stop(.stop)]
            }
            return [.say("The finished file contains **Hello, Ox!** in agent-image.svg."), .stop(.stop)]
        }
    }

    private static let revenueDocument = #"""
        <meta name="viewport" content="width=device-width, initial-scale=1"><style>#revenue{padding:8px 0}#revenue .note{color:light-dark(#5b6470,#a3acb8)}#revenue .stage{padding:16px;background:light-dark(#eef3f8,#16202b);border-radius:18px}#revenue .bars{display:flex;align-items:end;gap:12px;height:200px}#revenue .bar{flex:1;min-width:0;background:light-dark(#9fb6cc,#3f5872);border-radius:12px 12px 4px 4px;height:calc(var(--value)*8px)}#revenue .bar.emphasis{background:light-dark(#2f6fb0,#6aa6e6)}#revenue .labels{display:flex;gap:12px;margin-top:8px}#revenue .labels span{flex:1;text-align:center;font-weight:600}#revenue button{margin-top:12px;min-height:44px;padding:8px 16px;border:0;border-radius:999px;background:light-dark(#dfe8f1,#24323f);color:inherit;font-weight:600}</style><div id="revenue"><h1>Quarterly Revenue</h1><p class="note">Revenue in millions of dollars, with Q4 highlighted.</p><div class="stage"><div class="bars" role="img" aria-label="Q1 10, Q2 15, Q3 12, Q4 20"><div class="bar" style="--value:10"></div><div class="bar" style="--value:15"></div><div class="bar" style="--value:12"></div><div class="bar emphasis" id="q4" data-value="20" style="--value:20"></div></div><div class="labels"><span>Q1</span><span>Q2</span><span>Q3</span><span>Q4</span></div></div><button id="toggle" aria-pressed="false">Try a projection</button></div><script>const toggle=document.querySelector('#revenue #toggle');const q4=document.querySelector('#revenue #q4');toggle.onclick=()=>{const value=q4.dataset.value==='20'?'24':'20';q4.dataset.value=value;q4.style.setProperty('--value',value);toggle.setAttribute('aria-pressed',String(value==='24'));toggle.textContent=value==='24'?'Use actuals':'Try a projection'}</script>
    """#

    static let htmlChart = Scenario(name: "html-chart") { context in
        if context.turn == 0 {
            return [
                .say("Here's the chart you asked for:\n\n"),
                .wait(.seconds(3)),
                execute(htmlFile("revenue", revenueDocument)),
            ]
        }
        return [.say("![Quarterly Revenue](artifacts/mock-revenue.html)"), .stop(.stop)]
    }

    private static func htmlFile(_ id: String, _ document: String) -> String {
        let literal = String(decoding: try! JSONEncoder().encode(document), as: UTF8.self)
        return """
        await ox.fs.write({ path: "artifacts/mock-\(id).html", content: \(literal), purpose: "Create interactive HTML file" });
        """
    }
}
