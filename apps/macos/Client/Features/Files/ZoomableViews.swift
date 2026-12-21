import AppKit
import PDFKit
import SwiftUI

struct ZoomableImageView: NSViewRepresentable {
    let image: PlatformImage

    func makeNSView(context: Context) -> NSScrollView {
        let imageView = NSImageView(image: image)
        imageView.imageScaling = .scaleProportionallyUpOrDown
        imageView.frame = CGRect(origin: .zero, size: image.size)
        let scroll = NSScrollView()
        scroll.documentView = imageView
        scroll.allowsMagnification = true
        scroll.minMagnification = 0.1
        scroll.maxMagnification = 8
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.autohidesScrollers = true
        scroll.drawsBackground = false
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let imageView = scroll.documentView as? NSImageView else { return }
        if imageView.image !== image {
            imageView.image = image
            imageView.frame = CGRect(origin: .zero, size: image.size)
            context.coordinator.fitted = .zero
        }
        DispatchQueue.main.async {
            let bounds = scroll.contentView.bounds.size
            guard bounds.width > 0, bounds.height > 0, image.size.width > 0, image.size.height > 0,
                  context.coordinator.fitted != scroll.frame.size else { return }
            context.coordinator.fitted = scroll.frame.size
            scroll.magnification = min(scroll.frame.width / image.size.width, scroll.frame.height / image.size.height, 1)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator {
        var fitted = CGSize.zero
    }
}

struct ZoomablePDFView: NSViewRepresentable {
    let document: PDFDocument
    let accessibilityLabel: String

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.document = document
        view.setAccessibilityIdentifier("files.preview.ready")
        view.setAccessibilityLabel(accessibilityLabel)
        view.autoScales = true
        view.displayDirection = .vertical
        view.displayMode = .singlePageContinuous
        view.displaysPageBreaks = true
        view.pageShadowsEnabled = true
        view.backgroundColor = Theme.Colors.conversationSurface.platformColor
        return view
    }

    func updateNSView(_ view: PDFView, context: Context) {
        if view.document !== document { view.document = document }
        view.setAccessibilityLabel(accessibilityLabel)
    }
}
