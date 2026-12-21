import SwiftUI

struct NoseSnortIndicator: View {
    private static let oxSize: CGFloat = 16
    private static let pitch = oxSize / NoseSnortGeometry.oxWidth
    private static let bleed = pitch * 2.2
    private static let canvasSize = CGSize(width: oxSize + bleed * 2, height: oxSize * 3)

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if reduceMotion {
                canvas(.resting)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / 60)) { timeline in
                    canvas(NoseSnortImproviser.shared.frame(at: timeline.date.timeIntervalSinceReferenceDate))
                }
            }
        }
        .frame(width: Self.canvasSize.width, height: Self.canvasSize.height)
        .padding(.leading, -Self.bleed)
        .frame(height: Self.oxSize)
        .allowsHitTesting(false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading")
    }

    private func canvas(_ frame: NoseSnortFrame) -> some View {
        let ox = Theme.Colors.primary.dynamic
        let pitch = Self.pitch
        let origin = CGPoint(x: Self.bleed, y: (Self.canvasSize.height - Self.oxSize) / 2)
        return Canvas { context, _ in
            context.translateBy(x: origin.x, y: origin.y)
            context.scaleBy(x: pitch, y: pitch)

            for cell in frame.steam {
                var layer = context
                layer.opacity = cell.opacity
                layer.fill(Self.path(center: cell.center, size: cell.size), with: .color(cell.tone.color))
            }

            let pose = frame.pose
            let width = NoseSnortGeometry.oxWidth
            context.translateBy(x: width / 2 + pose.x, y: width + pose.y)
            context.rotate(by: .radians(pose.tilt))
            context.scaleBy(x: 1 + pose.squash * 0.5, y: 1 - pose.squash)
            context.translateBy(x: -width / 2, y: -width)
            for center in NoseSnortGeometry.oxCells {
                context.fill(Self.path(center: center, size: NoseSnortGeometry.cell), with: .color(ox))
            }
        }
    }

    private static func path(center: CGPoint, size: CGFloat) -> Path {
        Path(
            roundedRect: CGRect(x: center.x - size / 2, y: center.y - size / 2, width: size, height: size),
            cornerRadius: size * 0.28
        )
    }
}

private enum NoseSnortGeometry {
    static let cell: CGFloat = 0.79
    static let oxWidth: CGFloat = 3 + cell
    static let nostrilInset: CGFloat = 1
    static let nostrilY: CGFloat = 3 + cell / 2
    static let columns = 3
    static let rows = -1...2
    static let oxCells: [CGPoint] = ["1001", "1111", "0110", "0110"].enumerated().flatMap { row, line in
        line.enumerated().filter { $0.element == "1" }.map { column, _ in
            CGPoint(x: CGFloat(column) + cell / 2, y: CGFloat(row) + cell / 2)
        }
    }
}

private struct NoseSnortFrame {
    enum Tone {
        case bright, middle, shade

        init(density: Double) {
            self = density > 0.6 ? .bright : density > 0.35 ? .middle : .shade
        }

        private static let brightColor = DynamicColor(light: 0xC9A284, dark: 0xFFF0D2)
        private static let middleColor = DynamicColor(light: 0xB39590, dark: 0xD3BFB8)
        private static let shadeColor = DynamicColor(light: 0x9488A6, dark: 0x8F86AD)

        var color: Color {
            switch self {
            case .bright: Self.brightColor.dynamic
            case .middle: Self.middleColor.dynamic
            case .shade: Self.shadeColor.dynamic
            }
        }
    }

    struct SteamCell {
        let center: CGPoint
        let size: CGFloat
        let opacity: Double
        let tone: Tone
    }

    struct Pose {
        var x = 0.0
        var y = 0.0
        var tilt = 0.0
        var squash = 0.0
    }

    static let resting = NoseSnortFrame(steam: [], pose: Pose())

    let steam: [SteamCell]
    let pose: Pose
}

private enum Nostril: Double, CaseIterable {
    case left = -1
    case right = 1

    var opposite: Nostril { self == .left ? .right : .left }
}

private struct NoseSnortPuff {
    struct Grit {
        let delay = Double.random(in: 0...1)
        let linger = Double.random(in: 0...1)
        let brightness = Double.random(in: 0...1)
    }

    let nostril: Nostril
    let time: TimeInterval
    let power: Double
    let reach: Double
    let radius: Double
    let rise = Double.random(in: 0.2...2.4)
    let lift = Double.random(in: -0.35...0.5)
    let hold = Double.random(in: 0.5...1.7)
    let jet = Double.random(in: 0.3...1.1)
    let speed = Double.random(in: 0.6...1.6)
    let grit = (0..<NoseSnortGeometry.columns * NoseSnortGeometry.rows.count).map { _ in Grit() }

    init(nostril: Nostril, time: TimeInterval, power: Double) {
        self.nostril = nostril
        self.time = time
        self.power = power
        reach = Double.random(in: 0.8...2.2) * power.squareRoot()
        radius = Double.random(in: 0.65...1.35) * pow(power, 0.6)
    }

    func density(column: Int, row: Int, at now: TimeInterval) -> Double {
        let grit = grit[column * NoseSnortGeometry.rows.count + row - NoseSnortGeometry.rows.lowerBound]
        let distance = Double(column)
        let height = Double(row)
        let travel = (distance * 0.045 + abs(height) * 0.03) / speed
        let age = now - time - travel - grit.delay * 0.07
        guard age > 0 else { return 0 }

        let drop = 0.75 * sin(min(age * 4, .pi))
        let centerHeight = lift - drop + rise * 1.3 * age * age
        let offset = pow(distance - reach, 2) + pow(height - centerHeight, 2)
        let cloud = exp(-offset / (radius * radius)) * 1.25
        let stream = row == 0 && distance <= reach ? jet * (1 - age) : 0
        let pop = min(1.12, 1 - exp(-16 * age) * cos(8 * .pi * age))
        let life = hold * power * (0.1 + 0.13 * distance) + grit.linger * 0.25
        let fade = 1 - ((age - life) / 0.28).clamped(to: 0...1)
        return max(cloud, stream) * (0.5 + 0.7 * grit.brightness) * pop * fade
    }
}

private struct NoseSnortBeat {
    let start: TimeInterval
    let fire: TimeInterval
    let puffs: [NoseSnortPuff]
    let inhale: Double
    let roll: Double
    let dip: Double
    let shake = Double.random(in: 60...130)
    let snap = Double.random(in: 3.4...6)
    let hang = Double.random(in: 0.18...0.32)

    func add(to pose: inout NoseSnortFrame.Pose, at now: TimeInterval) {
        let age = now - fire
        guard age >= 0 else {
            let progress = pow(((now - start) / (fire - start)).clamped(to: 0...1), 1.6)
            pose.squash -= inhale * progress
            let tremble = inhale * progress * sin((now - start) * shake)
            pose.x -= tremble * 0.9
            pose.tilt += tremble * 0.35
            return
        }
        pose.squash -= inhale * exp(-6.5 * age) * cos(2 * .pi * snap * age)
        let ring = exp(-7 * age) * sin(age * snap * 6)
        pose.tilt -= 0.55 * roll * ring
        pose.x -= 0.65 * roll * ring
        if age < hang { pose.y += dip * sin(.pi * age / hang) }
    }
}

private final class NoseSnortImproviser {
    static let shared = NoseSnortImproviser()

    private static let memory: TimeInterval = 3
    private var beats: [NoseSnortBeat] = []
    private var energy = 0.6
    private var lean = 0.5

    func frame(at now: TimeInterval) -> NoseSnortFrame {
        advance(to: now)
        var pose = NoseSnortFrame.Pose()
        for beat in beats { beat.add(to: &pose, at: now) }
        pose.squash = pose.squash.clamped(to: -0.34...0.44)
        pose.tilt = pose.tilt.clamped(to: -0.45...0.45)
        pose.x = pose.x.clamped(to: -0.75...0.75)
        return NoseSnortFrame(steam: steam(at: now), pose: pose)
    }

    private func steam(at now: TimeInterval) -> [NoseSnortFrame.SteamCell] {
        let puffs = beats.flatMap(\.puffs)
        return Nostril.allCases.flatMap { nostril in
            let active = puffs.filter { $0.nostril == nostril }
            let edge = nostril == .left
                ? NoseSnortGeometry.nostrilInset
                : NoseSnortGeometry.oxWidth - NoseSnortGeometry.nostrilInset
            return (0..<NoseSnortGeometry.columns).flatMap { column in
                NoseSnortGeometry.rows.compactMap { row -> NoseSnortFrame.SteamCell? in
                    let density = min(1.1, active.map { $0.density(column: column, row: row, at: now) }.max() ?? 0)
                    guard density >= 0.1 else { return nil }
                    return NoseSnortFrame.SteamCell(
                        center: CGPoint(
                            x: edge + nostril.rawValue * (Double(column) + 1 - NoseSnortGeometry.cell / 2),
                            y: NoseSnortGeometry.nostrilY - Double(row)
                        ),
                        size: NoseSnortGeometry.cell * (0.5 + 0.5 * density),
                        opacity: min(1, density * 1.5),
                        tone: NoseSnortFrame.Tone(density: density)
                    )
                }
            }
        }
    }

    private func advance(to now: TimeInterval) {
        if let last = beats.last, abs(now - last.fire) > Self.memory { beats.removeAll() }
        if beats.isEmpty { beats.append(openingBeat(at: now)) }
        while let last = beats.last, last.fire <= now { beats.append(nextBeat(after: last)) }
        beats.removeAll { $0.fire < now - Self.memory }
    }

    private func openingBeat(at now: TimeInterval) -> NoseSnortBeat {
        let fire = now + 0.4
        return NoseSnortBeat(
            start: now,
            fire: fire,
            puffs: [
                NoseSnortPuff(nostril: .left, time: fire, power: 1.1),
                NoseSnortPuff(nostril: .right, time: fire + 0.03, power: 1)
            ],
            inhale: 0.3,
            roll: 0,
            dip: 0.4
        )
    }

    private func nextBeat(after previous: NoseSnortBeat) -> NoseSnortBeat {
        energy = (energy + bell() * 0.22 + (0.55 - energy) * 0.12).clamped(to: 0...1)
        lean = (lean + bell() * 0.3 + (0.5 - lean) * 0.2).clamped(to: 0...1)

        let wait = (0.8 - 0.5 * energy) * exp(bell() * 0.6)
        let gap = wait > 1.4 ? Double.random(in: 0.7...1.6) : max(wait, Double.random(in: 0.08...0.14))
        let fire = previous.fire + gap
        let power = (0.6 + 0.25 * energy + bell() * 0.28).clamped(to: 0.3...1.3)
        let first: Nostril = Double.random(in: 0...1) < lean ? .right : .left

        var puffs: [NoseSnortPuff] = []
        if Double.random(in: 0...1) > 0.06 {
            puffs.append(NoseSnortPuff(nostril: first, time: fire, power: power))
        }
        if Double.random(in: 0...1) < 0.84 {
            puffs.append(NoseSnortPuff(
                nostril: first.opposite,
                time: fire + pow(Double.random(in: 0...1), 2) * 0.06,
                power: (power * Double.random(in: 0.45...1.3)).clamped(to: 0.3...1.3)
            ))
        }

        let push = puffs.reduce(0) { $0 + $1.nostril.rawValue * $1.power }
        let dips = Double.random(in: 0...1) < power - 0.45
        return NoseSnortBeat(
            start: fire - min(gap, 0.7) * Double.random(in: 0.35...1),
            fire: fire,
            puffs: puffs,
            inhale: 0.29 * power * Double.random(in: 0.4...1.35),
            roll: 0.55 * (push * Double.random(in: 0.35...1.2) + Double.random(in: -0.12...0.12)),
            dip: dips ? 0.55 * power * Double.random(in: 0.2...0.85) : 0
        )
    }

    private func bell() -> Double {
        ((0..<4).reduce(0) { sum, _ in sum + Double.random(in: 0...1) } - 2) * 1.7
    }
}

private extension Double {
    func clamped(to range: ClosedRange<Double>) -> Double {
        min(max(self, range.lowerBound), range.upperBound)
    }
}

#Preview("Nose snort indicator") {
    VStack(alignment: .leading, spacing: Theme.Spacing.xl) {
        HStack(spacing: Theme.Spacing.sm) {
            NoseSnortIndicator()
            OxWorkingText()
        }
        NoseSnortIndicator()
            .scaleEffect(6)
            .frame(width: 200, height: 160)
    }
    .padding(Theme.Spacing.xxl)
    .background(Theme.Colors.surface)
}
