import Foundation
import WebKit

final class LoginCapture: NSObject, WKScriptMessageHandler {
    static let channelName = "oxLoginCapture"
    static let flowChannelName = "oxLoginFlow"

    struct Value {
        let text: String
        let host: String
    }

    private var username: Value?
    private var email: Value?
    private var password: Value?
    private weak var page: BrowserSession?
    private weak var owner: Service?
    private(set) var steps: [JSONValue] = []
    private(set) var truncated = false
    private(set) var passwordHost: String?
    private var flowBytes = 0

    func install(on page: BrowserSession, owner: Service, credentials: Bool) async {
        self.page = page
        self.owner = owner
        let controller = page.userContentController
        controller.add(self, contentWorld: .defaultClient, name: Self.flowChannelName)
        let flow = WKUserScript(source: Self.flowScript, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: .defaultClient)
        page.additionalUserScripts.append(flow)
        controller.addUserScript(flow)
        let frames = (try? await page.discoverFrames()) ?? []
        for frame in frames {
            _ = try? await page.page.callJavaScript(Self.flowScript, arguments: [:], in: frame.info, contentWorld: .defaultClient)
        }
        if credentials {
            controller.removeScriptMessageHandler(forName: Self.channelName)
            controller.add(self, name: Self.channelName)
            let script = WKUserScript(source: Self.script, injectionTime: .atDocumentStart, forMainFrameOnly: false)
            page.additionalUserScripts.append(script)
            controller.addUserScript(script)
            for frame in frames {
                _ = try? await owner.evalOnce(page, frame.guarded(Self.script), timeout: 2, frame: frame.info)
            }
        }
        Log.service.info("LoginCapture.install page=\(page.logLabel)")
    }

    func remove() async {
        guard let page else { return }
        let controller = page.userContentController
        controller.removeScriptMessageHandler(forName: Self.channelName)
        controller.removeScriptMessageHandler(forName: Self.flowChannelName, contentWorld: .defaultClient)
        let sources = [Self.script, Self.flowScript]
        page.additionalUserScripts.removeAll { sources.contains($0.source) }
        let scripts = controller.userScripts.filter { !sources.contains($0.source) }
        controller.removeAllUserScripts()
        scripts.forEach(controller.addUserScript)
        let frames = if owner != nil { (try? await page.discoverFrames()) ?? [] } else { Array(page.frameTargets.values) }
        for frame in frames {
            _ = try? await page.page.callJavaScript("window.__oxLoginFlow?.stop()", arguments: [:], in: frame.info, contentWorld: .defaultClient)
            _ = try? await page.page.callJavaScript("window.__oxLoginCapture?.stop()", arguments: [:], in: frame.info, contentWorld: .page)
        }
        self.page = nil
        self.owner = nil
    }

    func discard() async {
        await remove()
        username = nil
        email = nil
        password = nil
        passwordHost = nil
        steps = []
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == Self.flowChannelName {
            recordStep(message)
            return
        }
        guard let body = message.body as? [String: Any],
              let kind = body["kind"] as? String,
              let text = body["value"] as? String, !text.isEmpty, text.count <= 1024 else { return }
        let value = Value(text: text, host: message.frameInfo.securityOrigin.host.lowercased())
        switch kind {
        case "username": username = value
        case "email": email = value
        case "password":
            if let submittedUsername = body["username"] as? String {
                guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.protocol == "https",
                      !submittedUsername.isEmpty, submittedUsername.count <= 1024 else { return }
                username = Value(text: submittedUsername, host: value.host)
            }
            password = value
        default: return
        }
    }

    private func recordStep(_ message: WKScriptMessage) {
        guard page != nil, message.frameInfo.securityOrigin.protocol == "https",
              let body = message.body as? [String: Any],
              let event = body["event"] as? String,
              ["page", "focus", "click", "submit"].contains(event),
              let route = body["route"] as? String, route.count <= 256,
              let controls = body["controls"] as? [[String: Any]], controls.count <= 16 else { return }
        let origin = message.frameInfo.securityOrigin
        if passwordHost == nil, controls.contains(where: { $0["kind"] as? String == "password" }) {
            passwordHost = origin.host.lowercased()
        }
        guard steps.count < 64 else { truncated = true; return }
        var fields: [String: JSONValue] = [
            "event": .string(event),
            "origin": .string("https://\(origin.host)\(origin.port == 0 || origin.port == 443 ? "" : ":\(origin.port)")"),
            "mainFrame": .bool(message.frameInfo.isMainFrame),
            "route": .string(route),
            "controls": .array(controls.compactMap { Self.flowControl($0) })
        ]
        if let target = body["target"] as? [String: Any], let control = Self.flowControl(target) {
            fields["target"] = control
        }
        let step = JSONValue.object(fields)
        guard steps.last != step else { return }
        let bytes = step.jsonString().utf8.count
        guard flowBytes + bytes <= 48_000 else { truncated = true; return }
        flowBytes += bytes
        steps.append(step)
    }

    private static func flowControl(_ body: [String: Any]) -> JSONValue? {
        guard let selector = body["selector"] as? String, selector.count <= 1024,
              selector.range(of: #"^[a-z0-9*:()> \-]+$"#, options: .regularExpression) != nil,
              let kind = body["kind"] as? String,
              ["username", "password", "code", "text", "button", "link", "form", "select"].contains(kind) else { return nil }
        var result: [String: JSONValue] = ["selector": .string(selector), "kind": .string(kind)]
        if let intent = body["intent"] as? String, Self.flowIntents.contains(intent) {
            result["intent"] = .string(intent)
        }
        return .object(result)
    }

    struct Captured {
        let service: Service
        let host: String?
        let values: [String: String]
    }

    func captured(service: Service) -> Captured {
        let host = password?.host ?? passwordHost
        let name = [username, email].compactMap { $0 }.first { value in host.map { Self.sameSite(value.host, $0) } ?? true }
        var values: [String: String] = [:]
        if let name, !name.text.isEmpty { values["username"] = name.text }
        if let password { values["password"] = password.text }
        return Captured(service: service, host: host, values: values)
    }

    private static func sameSite(_ lhs: String, _ rhs: String) -> Bool {
        lhs == rhs || lhs.hasSuffix(".\(rhs)") || rhs.hasSuffix(".\(lhs)")
    }

    static let script = #"""
    (() => {
      if (window.__oxLoginCapture) return;
      const kind = element => {
        if (!(element instanceof HTMLInputElement)) return null;
        const tokens = (element.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
        if (tokens.includes("current-password")) return "password";
        if (tokens.includes("username")) return "username";
        if (tokens.includes("email")) return "email";
        return null;
      };
      const post = element => {
        const type = kind(element);
        if (!type || !element.value) return;
        try { window.webkit.messageHandlers.oxLoginCapture.postMessage({ kind: type, value: element.value }); } catch { stop(); }
      };
      const submitted = event => {
        const form = event.target;
        if (!event.isTrusted || window !== top || !(form instanceof HTMLFormElement)) return;
        const submitter = event.submitter;
        const label = (submitter instanceof HTMLInputElement ? submitter.value : submitter?.textContent ?? "")
          .trim().toLowerCase().replace(/\s+/g, " ");
        if (!["sign in", "log in", "login"].includes(label)) return;
        const shown = element => !element.matches(":disabled") && element.getClientRects().length && element.value;
        const inputs = Array.from(form.elements).filter(element => element instanceof HTMLInputElement && shown(element));
        const passwords = inputs.filter(element => element.type === "password");
        const tagged = inputs.filter(element => ["username", "email"].includes(kind(element)));
        const usernames = tagged.length ? tagged : inputs.filter(element => ["text", "email", "tel"].includes(element.type));
        if (passwords.length !== 1 || usernames.length !== 1) return;
        const [password] = passwords;
        const [username] = usernames;
        if ((password.getAttribute("autocomplete") || "").toLowerCase().includes("new-password")) return;
        try {
          window.webkit.messageHandlers.oxLoginCapture.postMessage({ kind: "password", value: password.value, username: username.value });
        } catch { stop(); }
      };
      const events = ["input", "change", "blur"];
      const changed = event => post(event.composedPath?.()[0] ?? event.target);
      const leaving = () => document.querySelectorAll("input[autocomplete]").forEach(post);
      const stop = () => {
        events.forEach(type => document.removeEventListener(type, changed, true));
        document.removeEventListener("submit", submitted, true);
        window.removeEventListener("pagehide", leaving, true);
        delete window.__oxLoginCapture;
      };
      events.forEach(type => document.addEventListener(type, changed, true));
      document.addEventListener("submit", submitted, true);
      window.addEventListener("pagehide", leaving, true);
      window.__oxLoginCapture = { stop };
    })();
    """#
}
