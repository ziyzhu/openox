import AVFAudio
import Accelerate
import Foundation
import Speech
import Synchronization
import UIKit

@MainActor
final class OnDeviceSpeechRecording {
    private enum Transcriber {
        case speech(Locale)
        case dictation(Locale)
    }

    private static var transcribers: [String: Task<Transcriber?, Never>] = [:]

    static func warmUp(locale: Locale) {
        AppAudioSession.prewarmOnce()
        _ = transcriber(for: locale)
    }

    private static func transcriber(for locale: Locale) -> Task<Transcriber?, Never> {
        if let resolved = transcribers[locale.identifier] { return resolved }
        let resolving = Task {
            let started = ContinuousClock.now
            let transcriber = await resolveTranscriber(for: locale)
            let resolved = switch transcriber {
            case .speech(let supported): "speech/\(supported.identifier)"
            case .dictation(let supported): "dictation/\(supported.identifier)"
            case nil: "unsupported"
            }
            Log.ui.info("SpeechInput.locale resolved locale=\(locale.identifier) transcriber=\(resolved) duration=\(started.duration(to: .now))")
            return transcriber
        }
        transcribers[locale.identifier] = resolving
        return resolving
    }

    private static func resolveTranscriber(for locale: Locale) async -> Transcriber? {
        if SpeechTranscriber.isAvailable, let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
            return .speech(supported)
        }
        if let supported = await DictationTranscriber.supportedLocale(equivalentTo: locale) {
            return .dictation(supported)
        }
        return nil
    }

    private let id = UUID()
    private var analyzer: SpeechAnalyzer?
    private var module: (any SpeechModule)?
    private var audioInput: SpeechAudioInput?
    private var resultsTask: Task<String, Error>?

    func prepare(
        locale: Locale,
        onDownload: @escaping (Int) -> Void,
        onTranscript: @escaping (String) -> Void
    ) async throws -> Bool {
        var promptedForPermission = false
        switch AVAudioApplication.shared.recordPermission {
        case .undetermined:
            promptedForPermission = true
            guard await AVAudioApplication.requestRecordPermission() else {
                throw SpeechInputError.microphonePermission
            }
        case .denied:
            throw SpeechInputError.microphonePermission
        case .granted:
            break
        @unknown default:
            throw SpeechInputError.microphonePermission
        }
        try Task.checkCancellation()
        switch await Self.transcriber(for: locale).value {
        case .speech(let supported):
            let transcriber = SpeechTranscriber(locale: supported, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
            module = transcriber
            resultsTask = transcriptionTask(transcriber.results, onTranscript: onTranscript) { $0.text }
        case .dictation(let supported):
            let transcriber = DictationTranscriber(locale: supported, preset: .progressiveLongDictation)
            module = transcriber
            resultsTask = transcriptionTask(transcriber.results, onTranscript: onTranscript) { $0.text }
        case nil:
            throw SpeechInputError.unsupportedLanguage
        }
        guard let module else { throw SpeechInputError.unavailable }
        let assetStatus = await AssetInventory.status(forModules: [module])
        Log.ui.info("SpeechInput.assets module=\(String(describing: type(of: module))) status=\(String(describing: assetStatus)) locale=\(locale.identifier)")
        if assetStatus != .installed,
           let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
            let installStarted = ContinuousClock.now
            let progress = request.progress
            let reporting = Task {
                while !Task.isCancelled {
                    onDownload(Int(progress.fractionCompleted * 100))
                    try? await Task.sleep(for: .milliseconds(200))
                }
            }
            defer { reporting.cancel() }
            try await request.downloadAndInstall()
            let installedStatus = await AssetInventory.status(forModules: [module])
            let reserved = await AssetInventory.reservedLocales.map(\.identifier)
            Log.ui.info("SpeechInput.assets prepared status=\(String(describing: installedStatus)) duration=\(installStarted.duration(to: .now)) reserved=\(reserved) maxReserved=\(AssetInventory.maximumReservedLocales)")
        }
        try Task.checkCancellation()
        analyzer = SpeechAnalyzer(modules: [module], options: .init(priority: .userInitiated, modelRetention: .lingering))
        return promptedForPermission
    }

    func start(onLevel: @escaping (Float) -> Void, onFailure: @escaping (Error) -> Void) async throws {
        var phase = ContinuousClock.now
        var phases: [String] = []
        var step = "format"
        func mark(_ next: String) {
            phases.append("\(step)=\(phase.duration(to: .now).formatted(.units(allowed: [.milliseconds])))")
            phase = .now
            step = next
        }
        do {
            guard let module, let analyzer,
                  let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else {
                throw SpeechInputError.unavailable
            }
            mark("microphone")
            async let prepared: Void = analyzer.prepareToAnalyze(in: format)
            let microphone = try await SpeechMicrophone.shared.open(owner: id) { inputFormat in
                let input = try SpeechAudioInput(format: inputFormat, outputFormat: format) { level in
                    Task { @MainActor in onLevel(level) }
                }
                audioInput = input
                return input.append
            }
            mark("prepareToAnalyze")
            try await prepared
            mark("analyzerStart")
            try Task.checkCancellation()
            guard let audioInput else { throw SpeechInputError.unavailable }
            try await analyzer.start(inputSequence: audioInput.stream)
            mark("started")
            Log.ui.info("SpeechInput.capture started microphone=\(microphone) \(phases.joined(separator: " "))")
        } catch where !(error is CancellationError) {
            let nsError = error as NSError
            Log.ui.error("SpeechInput.start failed step=\(step) domain=\(nsError.domain) code=\(nsError.code) \(phases.joined(separator: " "))", error: error)
            guard !(error is SpeechInputError), step == "microphone" else { throw error }
            throw SpeechInputError.microphoneUnavailable
        }
        if let resultsTask {
            Task {
                do { _ = try await resultsTask.value }
                catch where !(error is CancellationError) { onFailure(error) }
                catch {}
            }
        }
    }

    func stopCapture() {
        SpeechMicrophone.shared.close(owner: id)
        audioInput?.finish()
        audioInput = nil
    }

    func finish() async throws -> String {
        stopCapture()
        guard let analyzer, let resultsTask else { throw SpeechInputError.unavailable }
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        let text = try await resultsTask.value.trimmingCharacters(in: .whitespacesAndNewlines)
        try Task.checkCancellation()
        return text
    }

    func cancel() {
        stopCapture()
        resultsTask?.cancel()
        resultsTask = nil
        if let analyzer {
            self.analyzer = nil
            Task { await analyzer.cancelAndFinishNow() }
        }
        module = nil
    }

    private func transcriptionTask<Results: AsyncSequence & Sendable>(
        _ results: Results,
        onTranscript: @escaping (String) -> Void,
        text: @escaping (Results.Element) -> AttributedString
    ) -> Task<String, Error> where Results.Element: SpeechModuleResult {
        Task {
            var transcript = ""
            for try await result in results {
                try Task.checkCancellation()
                let segment = String(text(result).characters)
                if result.isFinal { transcript += segment }
                onTranscript(result.isFinal ? transcript : transcript + segment)
            }
            return transcript
        }
    }
}

@MainActor
final class SpeechMicrophone {
    enum Readiness: String {
        case cold
        case warm
    }

    private enum State {
        case off
        case capturing(AVAudioEngine, owner: UUID)
        case warm(AVAudioEngine, cooldown: Task<Void, Never>)
    }

    static let shared = SpeechMicrophone()
    private static let warmDuration = Duration.seconds(15)

    private let sessionOwner = UUID()
    private var state = State.off

    private init() {
        let center = NotificationCenter.default
        center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] notification in
            guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
            MainActor.assumeIsolated { self?.shutdown(reason: "audioInterruption") }
        }
        center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.shutdown(reason: "mediaServicesReset") }
        }
        center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] notification in
            guard let raw = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
                  reason == .newDeviceAvailable || reason == .oldDeviceUnavailable else { return }
            MainActor.assumeIsolated { self?.shutdown(reason: "routeChange") }
        }
        center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.shutdown(reason: "engineConfigurationChange") }
        }
        center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.shutdown(reason: "resignActive") }
        }
    }

    func open(owner: UUID, sink makeSink: (AVAudioFormat) throws -> @Sendable (AVAudioPCMBuffer) -> Void) async throws -> Readiness {
        let readiness: Readiness = if case .warm = state { .warm } else { .cold }
        do {
            try await start(owner: owner, makeSink: makeSink)
            return readiness
        } catch where readiness == .warm && !(error is CancellationError) {
            Log.ui.error("SpeechMicrophone.warmStart failed, retrying cold", error: error)
            try await start(owner: owner, makeSink: makeSink)
            return .cold
        }
    }

    private func start(owner: UUID, makeSink: (AVAudioFormat) throws -> @Sendable (AVAudioPCMBuffer) -> Void) async throws {
        let started = ContinuousClock.now
        let engine: AVAudioEngine
        let cold: Bool
        switch state {
        case .capturing:
            throw SpeechInputError.microphoneUnavailable
        case .warm(let warmEngine, let cooldown):
            cooldown.cancel()
            engine = warmEngine
            cold = false
        case .off:
            engine = AVAudioEngine()
            cold = true
        }
        state = .capturing(engine, owner: owner)
        do {
            if cold {
                try await AppAudioSession.activateRecording(owner: sessionOwner)
                guard case .capturing(let current, owner) = state, current === engine else {
                    try Task.checkCancellation()
                    throw SpeechInputError.microphoneUnavailable
                }
            }
            let activated = ContinuousClock.now
            let format = engine.inputNode.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else { throw SpeechInputError.microphoneUnavailable }
            let sink = try makeSink(format)
            engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in sink(buffer) }
            if cold { engine.prepare() }
            try engine.start()
            Log.ui.info("SpeechMicrophone.opened cold=\(cold) sampleRate=\(format.sampleRate) channels=\(format.channelCount) session=\(started.duration(to: activated)) engine=\(activated.duration(to: .now))")
        } catch {
            if case .capturing(let current, owner) = state, current === engine { shutdown(reason: "startFailed") }
            throw error
        }
    }

    func close(owner: UUID) {
        guard case .capturing(let engine, let current) = state, current == owner else { return }
        engine.inputNode.removeTap(onBus: 0)
        engine.pause()
        state = .warm(engine, cooldown: Task { [weak self] in
            do { try await Task.sleep(for: Self.warmDuration) } catch { return }
            self?.shutdown(reason: "idle")
        })
    }

    func shutdown(reason: String) {
        switch state {
        case .off:
            return
        case .capturing(let engine, _):
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        case .warm(let engine, let cooldown):
            cooldown.cancel()
            engine.stop()
        }
        state = .off
        Log.ui.info("SpeechMicrophone.shutdown reason=\(reason)")
        AppAudioSession.deactivate(owner: sessionOwner, reason: reason)
    }
}

nonisolated private final class SpeechAudioInput: @unchecked Sendable {
    let stream: AsyncThrowingStream<AnalyzerInput, Error>
    private let continuation: AsyncThrowingStream<AnalyzerInput, Error>.Continuation
    private let converter: AVAudioConverter
    private let onLevel: @Sendable (Float) -> Void
    private let lock = NSLock()
    private var finished = false

    init(format: AVAudioFormat, outputFormat: AVAudioFormat, onLevel: @escaping @Sendable (Float) -> Void) throws {
        guard let converter = AVAudioConverter(from: format, to: outputFormat) else {
            throw SpeechInputError.unavailable
        }
        self.converter = converter
        self.onLevel = onLevel
        (stream, continuation) = AsyncThrowingStream.makeStream()
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        guard !finished else { return }
        if let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 {
            let channel = UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength))
            onLevel(min(1, vDSP.rootMeanSquare(channel) * 8))
        }
        let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * converter.outputFormat.sampleRate / buffer.format.sampleRate)) + 32
        let supplied = Mutex(false)
        convert(capacity: capacity) { _, status in
            let hasSupplied = supplied.withLock { value in
                let previous = value
                value = true
                return previous
            }
            if hasSupplied {
                status.pointee = .noDataNow
                return nil
            }
            status.pointee = .haveData
            return buffer
        }
    }

    func finish() {
        lock.lock()
        defer { lock.unlock() }
        guard !finished else { return }
        convert(capacity: 4096) { _, status in
            status.pointee = .endOfStream
            return nil
        }
        finished = true
        continuation.finish()
    }

    private func convert(capacity: AVAudioFrameCount, input: @escaping AVAudioConverterInputBlock) {
        guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity) else {
            finished = true
            continuation.finish(throwing: SpeechInputError.unavailable)
            return
        }
        var error: NSError?
        let status = converter.convert(to: output, error: &error, withInputFrom: input)
        if let error {
            finished = true
            continuation.finish(throwing: error)
        } else if status == .error {
            finished = true
            continuation.finish(throwing: SpeechInputError.unavailable)
        } else if output.frameLength > 0 {
            continuation.yield(AnalyzerInput(buffer: output))
        }
    }
}

enum SpeechLanguage {
    static let storageKey = "speech.language"

    static var locale: Locale {
        guard let identifier = UserDefaults.standard.string(forKey: storageKey), !identifier.isEmpty else {
            return AppLocale.shared.locale
        }
        return Locale(identifier: identifier)
    }

    static func supported() async -> [Locale] {
        var seen = Set<String>()
        return (await SpeechTranscriber.supportedLocales + DictationTranscriber.supportedLocales)
            .filter { seen.insert($0.identifier(.bcp47)).inserted }
    }
}

nonisolated enum SpeechInputError: LocalizedError {
    case microphonePermission
    case unsupportedLanguage
    case microphoneUnavailable
    case unavailable

    var errorDescription: String? {
        switch self {
        case .microphonePermission:
            L10n.string("Allow microphone access to use voice input.", comment: "")
        case .unsupportedLanguage:
            L10n.string("On-device speech recognition is unavailable for this language.", comment: "")
        case .microphoneUnavailable:
            L10n.string("Couldn't start the microphone. Please try again.", comment: "Shown when the audio session or microphone fails to start for voice input.")
        case .unavailable:
            L10n.string("Speech recognition is unavailable. Please try again.", comment: "")
        }
    }
}
