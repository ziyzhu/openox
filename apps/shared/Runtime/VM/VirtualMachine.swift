import Foundation
@preconcurrency import JavaScriptCore
import Synchronization

nonisolated final class VirtualMachineThread: Thread, @unchecked Sendable {
    private(set) var runLoop: CFRunLoop?
    private let ready = DispatchSemaphore(value: 0)

    static func started(name: String) -> VirtualMachineThread {
        let t = VirtualMachineThread()
        t.name = name
        t.qualityOfService = .userInitiated
        t.start()
        t.ready.wait()
        return t
    }

    override func main() {
        runLoop = CFRunLoopGetCurrent()
        var srcCtx = CFRunLoopSourceContext()
        let source = CFRunLoopSourceCreate(nil, 0, &srcCtx)
        CFRunLoopAddSource(runLoop, source, .defaultMode)
        ready.signal()
        while !isCancelled {
            let r = CFRunLoopRunInMode(.defaultMode, 1e9, false)
            if r == .stopped { break }
        }
    }

    func perform(_ block: @escaping @Sendable () -> Void) {
        guard let runLoop else { return }
        CFRunLoopPerformBlock(runLoop, CFRunLoopMode.defaultMode.rawValue, block)
        CFRunLoopWakeUp(runLoop)
    }

    func stop() {
        cancel()
        perform { CFRunLoopStop(CFRunLoopGetCurrent()) }
    }
}

nonisolated public struct VirtualMachineLog: Sendable, Equatable {
    public let level: String
    public let message: String
}

nonisolated public struct VirtualMachineOutput: Sendable {
    public let value: JSONValue?
    public let logs: [VirtualMachineLog]
}

public actor VirtualMachine {
    nonisolated private static let apiRequestTimeout: TimeInterval = 60
    nonisolated public let fileSystem = VirtualFileSystem()

    private let runtime: VirtualMachineRuntime

    public init() {
        runtime = VirtualMachineRuntime()
    }

    func runAPI(source: String, request: @escaping APIRequest) async throws -> VirtualMachineOutput {
        try await runtime.run(source: source, bridge: nil, request: request, timeout: Self.apiRequestTimeout)
    }

    public enum Error: LocalizedError {
        case noContext
        case js(String, logs: [VirtualMachineLog] = [], failure: JSONValue? = nil)
        case timeout(TimeInterval, logs: [VirtualMachineLog] = [])
        public var errorDescription: String? {
            switch self {
            case .noContext: return "snippet runtime: failed to create JSContext"
            case .js(let s, _, _): return s
            case .timeout(let t, _): return "snippet timed out after \(Int(t))s"
            }
        }
        public var logs: [VirtualMachineLog] {
            switch self {
            case .noContext: return []
            case .js(_, let l, _), .timeout(_, let l): return l
            }
        }
    }

    public func run(
        source: String,
        bridge: any OxFunctionBridge,
        timeout: TimeInterval? = nil,
        imageOutput: (@MainActor @Sendable (TransientAttachment) throws -> Void)? = nil
    ) async throws -> VirtualMachineOutput {
        try await runtime.run(source: source, bridge: bridge, timeout: timeout, imageOutput: imageOutput)
    }
}

nonisolated private final class VirtualMachineRuntime: @unchecked Sendable {
    private let startedThread = Mutex<VirtualMachineThread?>(nil)
    private var vm: JSVirtualMachine?

    private var thread: VirtualMachineThread {
        startedThread.withLock { current in
            if let current { return current }
            let started = VirtualMachineThread.started(name: "agent-javascript")
            current = started
            return started
        }
    }

    deinit {
        startedThread.withLock { $0 }?.stop()
    }

    func run(source: String, bridge: (any OxFunctionBridge)?, request: APIRequest? = nil, timeout: TimeInterval?,
             imageOutput: (@MainActor @Sendable (TransientAttachment) throws -> Void)? = nil) async throws -> VirtualMachineOutput {
        let handle = RunHandle()
        let environment = RunEnvironment(bridge: bridge, handle: handle, request: request, imageOutput: imageOutput, execution: Execution.currentID)
        let started = Date()
        let elapsedMs: @Sendable () -> Int = { Int(Date().timeIntervalSince(started) * 1000) }

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<VirtualMachineOutput, any Swift.Error>) in
                handle.continuation = cont
                guard !Task.isCancelled else {
                    handle.cancel()
                    return
                }

                if let timeout {
                    handle.timeoutTask = Task {
                        while !Task.isCancelled {
                            let remaining = handle.remainingTimeout(timeout, started: started)
                            guard remaining > 0 else {
                                Log.agent.error("snippet timed out after \(Int(timeout))s ms=\(elapsedMs()) bridgeLogs=\(handle.snapshotLogs().count)")
                                handle.settle(.failure(VirtualMachine.Error.timeout(timeout, logs: handle.snapshotLogs())))
                                return
                            }
                            try? await Task.sleep(for: .seconds(remaining))
                        }
                    }
                }

                thread.perform { [weak self] in
                    guard !handle.isSettled else { return }
                    guard let self else {
                        Log.agent.error("snippet: VirtualMachine deallocated before run")
                        handle.settle(.failure(VirtualMachine.Error.noContext))
                        return
                    }
                    let contextStarted = Date()
                    guard let ctx = self.makeContext(environment: environment) else {
                        Log.agent.error("snippet: failed to create JSContext")
                        handle.settle(.failure(VirtualMachine.Error.noContext))
                        return
                    }
                    let contextSetupMs = Int(Date().timeIntervalSince(contextStarted) * 1000)
                    Log.agent.info("snippet run start bytes=\(source.utf8.count) contextSetupMs=\(contextSetupMs)")

                    var pendingException: String?
                    ctx.exceptionHandler = { _, exception in
                        pendingException = exception.map(jsErrorString) ?? "unknown JS exception"
                    }

                    let resolve: @convention(block) (JSValue) -> Void = { value in
                        let returned = value.isUndefined ? nil : jsValueToJSON(value) ?? .null
                        guard handle.acceptsReturn(returned) else {
                            Log.agent.error("snippet return exceeds output safety limit ms=\(elapsedMs()) logs=\(handle.snapshotLogs().count)")
                            handle.settle(.failure(VirtualMachine.Error.js("JavaScript output, including the return value, exceeds the 32 MiB memory safety limit. Filter results before returning.", logs: handle.snapshotLogs())))
                            return
                        }
                        Log.agent.info("snippet run ok ms=\(elapsedMs()) logs=\(handle.snapshotLogs().count)")
                        handle.settle(.success(VirtualMachineOutput(value: returned, logs: handle.snapshotLogs())))
                    }
                    let reject: @convention(block) (JSValue) -> Void = { err in
                        let msg = jsErrorString(err)
                        Log.agent.error("snippet rejected ms=\(elapsedMs()): \(msg)")
                        handle.settle(.failure(VirtualMachine.Error.js(msg, logs: handle.snapshotLogs(), failure: jsFunctionError(err)?.value)))
                    }
                    ctx.setObject(resolve as AnyObject, forKeyedSubscript: "__nativeResolve" as NSString)
                    ctx.setObject(reject  as AnyObject, forKeyedSubscript: "__nativeReject"  as NSString)

                    let wrapped = "(async () => {\(source)\n})().then(__nativeResolve, __nativeReject);"
                    ctx.evaluateScript(wrapped, withSourceURL: URL(string: "ox://execute.js"))

                    if let exc = pendingException {
                        Log.agent.error("snippet sync exception: \(exc)")
                        handle.settle(.failure(VirtualMachine.Error.js(exc, logs: handle.snapshotLogs())))
                    }
                }
            }
        } onCancel: {
            Log.agent.info("snippet cancelled ms=\(elapsedMs()) bridgeLogs=\(handle.snapshotLogs().count)")
            handle.cancel()
        }
    }

    private func installOxBridge(into ctx: JSContext, environment: RunEnvironment) {
        let thread = self.thread

        let makePromise: (Bool, @escaping @MainActor (@escaping (JSONValue?) -> Void, @escaping (OxFunctionError) -> Void) async -> Void) -> JSValue = { [weak ctx] suspendingTimeout, body in
            guard let ctx, let handle = environment.handle, !handle.isSettled else {
                Log.agent.debug("virtual machine bridge promise requested with no active run — leaked async?")
                return JSValue(undefinedIn: nil)
            }
            let callbacks = JSPromiseCallbacks()
            let executor: @convention(block) (JSValue, JSValue) -> Void = { res, rej in
                callbacks.resolve = res
                callbacks.reject = rej
            }
            let promiseCtor = ctx.objectForKeyedSubscript("Promise")!
            let promise = promiseCtor.construct(withArguments: [unsafeBitCast(executor, to: AnyObject.self)])!

            if suspendingTimeout { handle.suspendTimeout() }
            let task = Task { @MainActor in
                defer {
                    if suspendingTimeout { handle.resumeTimeout() }
                }
                await Execution.$currentID.withValue(environment.execution) {
                    await body(
                        { value in
                            if handle.isSettled { return }
                            thread.perform { callbacks.resolve?.call(withArguments: [value?.toAny() ?? NSNull()]) }
                        },
                        { failure in
                            if handle.isSettled { return }
                            thread.perform {
                                guard let owningCtx = callbacks.reject?.context else { return }
                                let err = JSValue(newErrorFromMessage: failure.message, in: owningCtx)!
                                for (key, value) in failure.value.objectValue ?? [:] {
                                    err.setObject(value.toAny(), forKeyedSubscript: key as NSString)
                                }
                                callbacks.reject?.call(withArguments: [err])
                            }
                        }
                    )
                }
            }
            handle.trackBridgeTask(task)
            return promise
        }

        if let request = environment.request {
            let invoke: @convention(block) (JSValue) -> JSValue = { value in
                let args = jsValueToJSON(value) ?? .null
                return makePromise(false) { resolve, reject in
                    do { resolve(try await request(args)) }
                    catch { reject(.from(error)) }
                }
            }
            ctx.setObject(invoke as AnyObject, forKeyedSubscript: "__apiRequest" as NSString)
            return
        }
        let env = OxFunctionEnvironment(makePromise: makePromise, bridge: { environment.activeBridge })
        installTimers(into: ctx, makePromise: makePromise)
        if let imageOutput = environment.imageOutput {
            installImageOutput(into: ctx, env: env, output: imageOutput)
        }

        for tool in OxFunctionCatalog.all {
            tool.installNatives(ctx, env)
        }

        let helpCatalog = OxFunctionCatalog.build()
        let helpTextCatalog = OxFunctionCatalog.buildHelpText()
        let namespaceHelpTextCatalog = OxFunctionCatalog.buildNamespaceHelpText()
        ctx.setObject(helpCatalog.toAny(), forKeyedSubscript: "__oxHelpCatalog" as NSString)
        ctx.setObject(helpTextCatalog.toAny(), forKeyedSubscript: "__oxHelpTextCatalog" as NSString)
        ctx.setObject(namespaceHelpTextCatalog.toAny(), forKeyedSubscript: "__oxNamespaceHelpTextCatalog" as NSString)
        ctx.setObject(OxFunctionCatalog.searchIndex.toAny(), forKeyedSubscript: "__oxSearchIndex" as NSString)
        let helpTextCharacters = helpTextCatalog.objectValue?.values.reduce(0) { $0 + ($1.stringValue?.count ?? 0) } ?? 0
        Log.agent.debug("virtual machine help jsonChars=\(helpCatalog.jsonString().count) textChars=\(helpTextCharacters)")

        var rootFragments: [String] = []
        var byNamespace: [String: [String]] = [:]
        var namespaces: [String] = []
        for tool in OxFunctionCatalog.all {
            guard let namespace = tool.namespace else {
                rootFragments.append(tool.jsFragment)
                continue
            }
            byNamespace[namespace, default: []].append(tool.jsFragment)
            if !namespaces.contains(namespace) { namespaces.append(namespace) }
        }
        let nsBlocks = namespaces.compactMap { ns -> String? in
            guard let frags = byNamespace[ns], !frags.isEmpty else { return nil }
            return "  \(ns): {\n\(frags.joined(separator: ",\n"))\n  }"
        }
        let oxMembers = (rootFragments + nsBlocks).joined(separator: ",\n")
        ctx.evaluateScript("""
        const __oxHelpDetail = name => {
          const help = __oxHelpTextCatalog[name];
          return help == null ? '' : '\\n\\nFull help:\\n' + help;
        };
        const __oxValueType = value => {
          if (value === null) return 'null';
          if (Array.isArray(value)) return 'array';
          if (typeof value === 'number' && Number.isInteger(value)) return 'integer';
          return typeof value;
        };
        const __oxMatchesType = (value, type) => {
          if (type === 'null') return value === null;
          if (type === 'array') return Array.isArray(value);
          if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
          if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
          if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
          return typeof value === type;
        };
        const __oxValidationError = (value, schema, path) => {
          if (schema == null || typeof schema !== 'object') return null;
          for (const keyword of ['oneOf', 'anyOf', 'allOf']) {
            if (!Array.isArray(schema[keyword])) continue;
            const errors = schema[keyword].map(candidate => __oxValidationError(value, candidate, path));
            const matches = errors.filter(error => error == null).length;
            if (keyword === 'oneOf' && matches !== 1 || keyword === 'anyOf' && matches === 0 || keyword === 'allOf' && matches !== errors.length) {
              const selected = schema[keyword].findIndex(candidate => {
                const discriminators = Object.entries(candidate.properties ?? {}).filter(([, field]) => field.const !== undefined || Array.isArray(field.enum));
                return discriminators.length > 0 && discriminators.every(([key, field]) => __oxValidationError(value?.[key], field, key) == null);
              });
              return (selected < 0 ? errors.find(error => error != null) : errors[selected]) ?? `${path || 'value'} must match exactly one alternative.`;
            }
          }
          if (schema.not != null && __oxValidationError(value, schema.not, path) == null) return `${path || 'value'} contains a forbidden combination.`;
          if (Object.prototype.hasOwnProperty.call(schema, 'const') && !Object.is(schema.const, value)) return `${path || 'value'} must equal ${JSON.stringify(schema.const)}.`;
          const types = schema.type == null ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
          if (types.length && !types.some(type => __oxMatchesType(value, type))) {
            const expected = types.map(type => type === 'integer' ? 'an integer' : `a ${type}`).join(' or ');
            return `${path || 'value'} must be ${expected}; got ${__oxValueType(value)}.`;
          }
          if (Array.isArray(schema.enum) && !schema.enum.some(candidate => Object.is(candidate, value))) {
            return `${path || 'value'} must be one of ${schema.enum.map(candidate => JSON.stringify(candidate)).join(', ')}.`;
          }
          if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            const properties = schema.properties ?? {};
            for (const required of schema.required ?? []) {
              if (!Object.prototype.hasOwnProperty.call(value, required) || value[required] === undefined) {
                return `'${path ? `${path}.` : ''}${required}' is required.`;
              }
            }
            if (schema.additionalProperties === false) {
              const unknown = Object.keys(value).filter(key => !Object.prototype.hasOwnProperty.call(properties, key));
              if (unknown.length) return `unknown option '${unknown.sort().join(', ')}'.`;
            }
            for (const [key, item] of Object.entries(value)) {
              if (item === undefined || !Object.prototype.hasOwnProperty.call(properties, key)) continue;
              const error = __oxValidationError(item, properties[key], path ? `${path}.${key}` : key);
              if (error != null) return error;
            }
          }
          if (Array.isArray(value) && schema.items != null) {
            if (schema.minItems != null && value.length < schema.minItems || schema.maxItems != null && value.length > schema.maxItems) {
              const range = schema.minItems != null && schema.maxItems != null
                ? `${schema.minItems}–${schema.maxItems}`
                : schema.minItems != null ? `at least ${schema.minItems}` : `at most ${schema.maxItems}`;
              return `'${path}' must contain ${range} items.`;
            }
            if (schema.uniqueItems === true && new Set(value.map(item => JSON.stringify(item))).size !== value.length) {
              return `'${path}' must contain unique items.`;
            }
            for (let index = 0; index < value.length; index += 1) {
              const error = __oxValidationError(value[index], schema.items, `${path}[${index}]`);
              if (error != null) return error;
            }
          }
          if (typeof value === 'string') {
            if (schema.pattern != null && !new RegExp(schema.pattern).test(value)) return `'${path}' must match ${schema.pattern}.`;
            if (schema.minLength != null && value.length < schema.minLength || schema.maxLength != null && value.length > schema.maxLength) {
              const range = schema.minLength != null && schema.maxLength != null
                ? `${schema.minLength}–${schema.maxLength}`
                : schema.minLength != null ? `at least ${schema.minLength}` : `at most ${schema.maxLength}`;
              return `'${path}' must contain ${range} characters.`;
            }
          }
          if (typeof value === 'number') {
            if (schema.minimum != null && value < schema.minimum) return `'${path}' must be at least ${schema.minimum}.`;
            if (schema.maximum != null && value > schema.maximum) return `'${path}' must be at most ${schema.maximum}.`;
          }
          return null;
        };
        const __oxOptions = (value, name) => {
          if (value == null || typeof value !== 'object' || Array.isArray(value)) {
            throw Object.assign(new TypeError(name + ' expects one options object.' + __oxHelpDetail(name)), { code: 'invalid_argument', recovery: 'Use ' + name + '.help() and pass one options object matching its input schema.' });
          }
          const error = __oxValidationError(value, __oxHelpCatalog[name]?.inputSchema, '');
          if (error != null) throw Object.assign(new TypeError(name + ': ' + error + __oxHelpDetail(name)), { code: 'invalid_argument', recovery: 'Correct the reported fields using ' + name + '.help() before calling again.' });
          return value;
        };
        \(OxFileSystem.textPageJS)
        const ox = {
        \(oxMembers)
        };
        const __oxAttachHelp = (value, prefix = 'ox') => {
          Object.defineProperty(value, 'help', {
            value: () => __oxNamespaceHelpTextCatalog[prefix],
            enumerable: false,
            writable: false,
            configurable: false,
          });
          for (const [key, member] of Object.entries(value)) {
            const name = `${prefix}.${key}`;
            if (typeof member === 'function') {
              const normalizeError = error => {
                const failure = error instanceof Error ? error : new Error(String(error));
                Object.defineProperty(failure, 'message', { value: failure.message, enumerable: true, writable: true, configurable: true });
                if (typeof failure.code !== 'string') failure.code = 'operation_failed';
                if (typeof failure.recovery !== 'string') failure.recovery = 'Inspect the resource and ' + name + '.help(). Verify possible effects before retrying a write; do not repeat a cancelled or denied user interaction.';
                Object.defineProperty(failure, 'toJSON', { value: () => ({ code: failure.code, message: failure.message, recovery: failure.recovery }), configurable: true });
                return failure;
              };
              const wrapped = (...args) => {
                try {
                  const result = member(...args);
                  return result instanceof Promise ? result.catch(error => { throw normalizeError(error); }) : result;
                } catch (error) { throw normalizeError(error); }
              };
              value[key] = wrapped;
              const schema = __oxHelpCatalog[name];
              if (schema != null) {
                Object.defineProperty(wrapped, 'help', {
                  value: () => __oxHelpTextCatalog[name],
                  enumerable: false,
                  writable: false,
                  configurable: false,
                });
              }
            } else if (member != null && typeof member === 'object') {
              __oxAttachHelp(member, name);
            }
          }
        };
        __oxAttachHelp(ox);
        Object.defineProperty(globalThis, 'ox', { value: ox, writable: false, configurable: false });
        (() => {
          const index = __oxSearchIndex;
          delete globalThis.__oxSearchIndex;
          const stop = new Set(['a', 'an', 'and', 'by', 'for', 'from', 'in', 'of', 'on', 'or', 'ox', 'the', 'to', 'with']);
          const terms = text => (text.normalize('NFC')
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .toLowerCase().match(/[\\p{L}\\p{M}\\p{N}]+/gu) ?? [])
            .filter(word => !stop.has(word))
            .map(word => {
              if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
              if (word.length > 4 && /(ches|shes|sses|xes|zes)$/.test(word)) return word.slice(0, -2);
              return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
            });
          const indexDocument = ({ name, description, text, namespaceText }) => {
            const words = terms(text);
            const counts = new Map();
            for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
            const localName = name.split('.').at(-1);
            return { name, description, localName, localTerms: terms(localName), nameTerms: new Set(terms(name)),
              namespaceTerms: new Set(terms(namespaceText)), counts, length: words.length };
          };
          let documents;
          Object.defineProperty(globalThis, 'searchTools', {
            value: async (query, options = {}) => {
              if (typeof query !== 'string' || query.length > 512) throw new TypeError('searchTools() expects a query string of at most 512 characters');
              if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('searchTools() expects an options object');
              const { limit = 8, namespace } = options;
              if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('searchTools() limit must be a positive integer');
              if (namespace !== undefined && typeof namespace !== 'string') throw new TypeError('searchTools() namespace must be a string');
              const scope = namespace?.trim();
              const prefix = !scope || scope === 'ox' || scope.startsWith('ox.') ? scope : 'ox.' + scope;
              const exactName = query.trim().toLowerCase();
              const queryTerms = new Set(terms(query));
              if (!queryTerms.size) return [];
              documents ??= index.map(indexDocument);
              const candidates = prefix ? documents.filter(tool => tool.name.startsWith(prefix + '.')) : documents;
              if (!candidates.length) return [];
              const averageLength = candidates.reduce((sum, tool) => sum + tool.length, 0) / candidates.length || 1;
              const idf = [...queryTerms].map(term => {
                const frequency = candidates.filter(tool => tool.nameTerms.has(term) || tool.counts.has(term) || tool.namespaceTerms.has(term)).length;
                return [term, Math.log1p((candidates.length - frequency + 0.5) / (frequency + 0.5))];
              });
              const localNameBonus = idf.reduce((sum, [, weight]) => sum + weight, 0);
              const matches = [];
              for (const { name, description, localName, localTerms, nameTerms, namespaceTerms, counts, length } of candidates) {
                const normalization = 1.2 * (0.25 + 0.75 * length / averageLength);
                let covered = 0, score = 0;
                for (const [term, weight] of idf) {
                  const count = counts.get(term) ?? 0;
                  const relevance = (nameTerms.has(term) ? 3 : 0) + (namespaceTerms.has(term) ? 0.5 : 0)
                    + 2.2 * count / (count + normalization);
                  if (relevance) { covered++; score += weight * relevance; }
                }
                if (covered) {
                  if (localTerms.length && localTerms.every(term => queryTerms.has(term))) score += localNameBonus;
                  const exact = exactName === name.toLowerCase() || exactName === localName.toLowerCase();
                  matches.push({ name, description, covered, score, exact });
                }
              }
              return matches.sort((a, b) => b.exact - a.exact || b.covered - a.covered || b.score - a.score)
                .slice(0, limit).map(({ name, description }) => ({ name, description }));
            }, writable: false, configurable: false,
          });
        })();
        """)
        if let exception = ctx.exception?.toString() {
            Log.agent.error("virtual machine bridge install failed: \(exception)")
        }
    }

    private func installImageOutput(
        into ctx: JSContext,
        env: OxFunctionEnvironment,
        output: @escaping @MainActor @Sendable (TransientAttachment) throws -> Void
    ) {
        let maxEncodedBytes = ((WebFetchClient.maximumBytes + 2) / 3) * 4
        let emit: @convention(block) (String, String) -> JSValue = { mimeType, base64 in
            env.call { _ in
                let attachment = try await Task.detached(priority: .userInitiated) {
                    guard base64.utf8.count <= maxEncodedBytes else { throw WebAttachmentError.tooLarge }
                    guard mimeType.hasPrefix("image/"), let data = Data(base64Encoded: base64) else {
                        throw WebAttachmentError.invalidImage
                    }
                    return try WebAttachmentFactory.make(data: data, filename: "Image", mimeType: mimeType)
                }.value
                try Task.checkCancellation()
                try output(attachment)
                Log.agent.info("snippet image output mimeType=\(attachment.mimeType) bytes=\(attachment.data.count)")
                return nil
            }
        }
        ctx.setObject(emit as AnyObject, forKeyedSubscript: "__nativeImage" as NSString)
        ctx.evaluateScript("""
        (() => {
          const emit = __nativeImage;
          delete globalThis.__nativeImage;
          let queue = Promise.resolve();
          Object.defineProperty(globalThis, 'image', {
            value: async (value) => {
              if (value && typeof value === 'object' && typeof value.image_url === 'string') value = value.image_url;
              if (typeof value === 'string') {
                const prefix = /^data:(image\\/[a-z0-9.+-]+);base64,/i.exec(value);
                if (prefix) value = { type: 'image', mimeType: prefix[1], data: value.slice(prefix[0].length) };
              }
              const { type, mimeType, data } = value ?? {};
              if (type !== 'image' || typeof mimeType !== 'string' ||
                  !/^image\\/[a-z0-9.+-]+$/i.test(mimeType) || typeof data !== 'string') {
                throw new TypeError('image() expects an image block or a Base64 image data URL');
              }
              if (data.length > \(maxEncodedBytes)) throw new RangeError('image() exceeds the 10 MiB per-source limit');
              const emitted = queue.then(() => emit(mimeType.toLowerCase(), data));
              queue = emitted.catch(() => {});
              await emitted;
            }, writable: false, configurable: false,
          });
        })();
        """)
    }

    private func installTimers(into ctx: JSContext, makePromise: @escaping (Bool, @escaping @MainActor (@escaping (JSONValue?) -> Void, @escaping (OxFunctionError) -> Void) async -> Void) -> JSValue) {
        let sleep: @convention(block) (Double) -> JSValue = { milliseconds in
            let delay = Duration.milliseconds(Int64(min(max(milliseconds.isFinite ? milliseconds : 0, 0), 2_147_483_647)))
            return makePromise(false) { resolve, _ in
                try? await Task.sleep(for: delay)
                guard !Task.isCancelled else { return }
                resolve(nil)
            }
        }
        ctx.setObject(sleep as AnyObject, forKeyedSubscript: "__nativeSleep" as NSString)
        ctx.evaluateScript("""
        (() => {
          const active = new Set();
          let next = 0;
          const schedule = (callback, delay, args, repeat) => {
            if (typeof callback !== 'function') throw new TypeError('Timer callback must be a function.');
            const id = ++next;
            active.add(id);
            const tick = () => __nativeSleep(Number(delay) || 0).then(() => {
              if (!active.has(id)) return;
              if (!repeat) active.delete(id);
              callback(...args);
              if (repeat && active.has(id)) tick();
            });
            tick();
            return id;
          };
          const clear = id => { active.delete(id); };
          Object.assign(globalThis, {
            setTimeout: (callback, delay, ...args) => schedule(callback, delay, args, false),
            setInterval: (callback, delay, ...args) => schedule(callback, Math.max(Number(delay) || 0, 10), args, true),
            clearTimeout: clear,
            clearInterval: clear,
          });
        })();
        """)
    }

    private func makeContext(environment: RunEnvironment) -> JSContext? {
        let vm = vm ?? JSVirtualMachine()
        self.vm = vm
        guard let ctx = JSContext(virtualMachine: vm) else { return nil }
        installOxBridge(into: ctx, environment: environment)
        installConsole(into: ctx, environment: environment)
        return ctx
    }

    private func installConsole(into ctx: JSContext, environment: RunEnvironment) {
        let log: @convention(block) (String, JSValue) -> Void = { level, args in
            guard let handle = environment.handle, !handle.isSettled else {
                Log.agent.debug("virtual machine console.\(level) with no active run — leaked async?")
                return
            }
            guard args.isArray,
                  let length = args.objectForKeyedSubscript("length")?.toDouble(),
                  let count = Int(exactly: length), count >= 0, count <= FileLimits.fileBytes else {
                handle.settle(.failure(VirtualMachine.Error.js("Invalid JavaScript console arguments or argument count exceeds the output safety limit.", logs: handle.snapshotLogs())))
                return
            }
            let parts = (0..<count).map { i -> String in
                let v = args.atIndex(i) ?? JSValue(undefinedIn: args.context)!
                return jsValueToLogString(v)
            }
            handle.appendLog(level: level, message: parts.joined(separator: " "))
        }
        ctx.setObject(log as AnyObject, forKeyedSubscript: "__nativeLog" as NSString)
        ctx.evaluateScript("""
        const console = Object.freeze({
          log:   (...a) => __nativeLog('log',   a),
          info:  (...a) => __nativeLog('info',  a),
          warn:  (...a) => __nativeLog('warn',  a),
          error: (...a) => __nativeLog('error', a),
          debug: (...a) => __nativeLog('debug', a),
        });
        Object.defineProperty(globalThis, 'console', { value: console, writable: false, configurable: false });
        """)
    }
}

typealias APIRequest = @MainActor @Sendable (JSONValue) async throws -> JSONValue

nonisolated private final class RunEnvironment: @unchecked Sendable {
    weak var bridge: (any OxFunctionBridge)?
    weak var handle: RunHandle?

    let request: APIRequest?
    let imageOutput: (@MainActor @Sendable (TransientAttachment) throws -> Void)?
    let execution: StepID?

    init(bridge: (any OxFunctionBridge)?, handle: RunHandle, request: APIRequest?,
         imageOutput: (@MainActor @Sendable (TransientAttachment) throws -> Void)?, execution: StepID?) {
        self.bridge = bridge
        self.handle = handle
        self.request = request
        self.imageOutput = imageOutput
        self.execution = execution
    }

    var activeBridge: (any OxFunctionBridge)? {
        guard let handle, !handle.isSettled else { return nil }
        return bridge
    }
}

nonisolated private final class JSPromiseCallbacks: @unchecked Sendable {
    var resolve: JSValue?
    var reject: JSValue?
}

nonisolated private func jsFunctionError(_ value: JSValue) -> OxFunctionError? {
    guard value.isObject,
          let code = value.objectForKeyedSubscript("code"), code.isString,
          let message = value.objectForKeyedSubscript("message"), message.isString,
          let recovery = value.objectForKeyedSubscript("recovery"), recovery.isString else { return nil }
    return OxFunctionError(code: code.toString(), message: message.toString(), recovery: recovery.toString())
}

nonisolated private func jsErrorString(_ value: JSValue) -> String {
    let message = jsFunctionError(value)?.value.jsonString() ?? value.toString() ?? "unknown JavaScript error"
    guard value.isObject,
          let stack = value.objectForKeyedSubscript("stack"), stack.isString,
          let frames = stack.toString(), !frames.isEmpty else { return message }
    return frames.hasPrefix(message) ? frames : "\(message)\n\(frames)"
}

nonisolated private func jsValueToLogString(_ v: JSValue) -> String {
    if let context = v.context, let error = context.objectForKeyedSubscript("Error"), v.isInstance(of: error) {
        return jsErrorString(v)
    }
    if v.isUndefined { return "undefined" }
    if v.isNull { return "null" }
    if v.isString { return v.toString() ?? "" }
    if v.isBoolean || v.isNumber { return v.toString() ?? "" }
    if let ctx = v.context,
       let json = ctx.objectForKeyedSubscript("JSON"),
       let stringify = json.objectForKeyedSubscript("stringify"),
       let result = stringify.call(withArguments: [v]),
       result.isString {
        return result.toString() ?? (v.toString() ?? "")
    }
    return v.toString() ?? ""
}

nonisolated private final class RunHandle: @unchecked Sendable {
    private struct State {
        var settled = false
        var bridgeTasks: [Task<Void, Never>] = []
        var logs: [VirtualMachineLog] = []
        var logBytes = 0
        var continuation: CheckedContinuation<VirtualMachineOutput, any Swift.Error>?
        var timeoutTask: Task<Void, Never>?
        var timeoutSuspensions = 0
        var timeoutSuspendedAt: Date?
        var timeoutSuspendedDuration: TimeInterval = 0
    }
    private let state = Mutex(State())

    func appendLog(level: String, message: String) {
        let exceeded = state.withLock { state in
            guard !state.settled else { return false }
            let bytes = message.utf8.count + level.utf8.count + 4
            guard state.logBytes + bytes <= FileLimits.fileBytes else { return true }
            state.logBytes += bytes
            state.logs.append(VirtualMachineLog(level: level, message: message))
            return false
        }
        if exceeded {
            settle(.failure(VirtualMachine.Error.js("JavaScript console output exceeds the 32 MiB memory safety limit. Filter results before printing.", logs: snapshotLogs())))
        }
    }

    func acceptsReturn(_ value: JSONValue?) -> Bool {
        guard let value else { return true }
        let bytes = (value.stringValue ?? value.jsonString()).utf8.count
        return state.withLock { $0.logBytes + bytes <= FileLimits.fileBytes }
    }

    func snapshotLogs() -> [VirtualMachineLog] {
        state.withLock { $0.logs }
    }

    var continuation: CheckedContinuation<VirtualMachineOutput, any Swift.Error>? {
        get { state.withLock { $0.continuation } }
        set { state.withLock { $0.continuation = newValue } }
    }
    var timeoutTask: Task<Void, Never>? {
        get { state.withLock { $0.timeoutTask } }
        set { state.withLock { $0.timeoutTask = newValue } }
    }
    var isSettled: Bool {
        state.withLock { $0.settled }
    }

    func suspendTimeout() {
        state.withLock { state in
            guard !state.settled else { return }
            state.timeoutSuspensions += 1
            if state.timeoutSuspensions == 1 { state.timeoutSuspendedAt = Date() }
        }
    }

    func resumeTimeout() {
        state.withLock { state in
            guard !state.settled, state.timeoutSuspensions > 0 else { return }
            state.timeoutSuspensions -= 1
            guard state.timeoutSuspensions == 0, let suspendedAt = state.timeoutSuspendedAt else { return }
            state.timeoutSuspendedDuration += Date().timeIntervalSince(suspendedAt)
            state.timeoutSuspendedAt = nil
        }
    }

    func remainingTimeout(_ timeout: TimeInterval, started: Date) -> TimeInterval {
        state.withLock { state in
            let currentSuspension = state.timeoutSuspendedAt.map { Date().timeIntervalSince($0) } ?? 0
            let activeDuration = Date().timeIntervalSince(started) - state.timeoutSuspendedDuration - currentSuspension
            return timeout - activeDuration
        }
    }

    func settle(_ result: Result<VirtualMachineOutput, any Swift.Error>) {
        let pending = state.withLock { state -> (CheckedContinuation<VirtualMachineOutput, any Swift.Error>, Task<Void, Never>?, [Task<Void, Never>])? in
            guard !state.settled, let continuation = state.continuation else { return nil }
            state.settled = true
            let timeout = state.timeoutTask
            let bridgeTasks = state.bridgeTasks
            state.continuation = nil
            state.timeoutTask = nil
            state.bridgeTasks.removeAll()
            return (continuation, timeout, bridgeTasks)
        }
        guard let (continuation, timeout, bridgeTasks) = pending else { return }
        timeout?.cancel()
        for task in bridgeTasks { task.cancel() }
        continuation.resume(with: result)
    }

    func cancel() {
        settle(.failure(CancellationError()))
    }

    func trackBridgeTask(_ task: Task<Void, Never>) {
        let accepted = state.withLock { state in
            guard !state.settled else { return false }
            state.bridgeTasks.append(task)
            return true
        }
        if !accepted { task.cancel() }
    }

}

nonisolated func jsValueToJSON(_ v: JSValue) -> JSONValue? {
    if v.isUndefined || v.isNull { return nil }
    if v.isBoolean { return .bool(v.toBool()) }
    if v.isNumber, let number = v.toNumber() { return .from(number) }
    if v.isString, let string = v.toString() { return .string(string) }
    guard let object = v.toObject() else { return nil }
    return .from(object)
}
