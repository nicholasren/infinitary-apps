import ImageIO
import InfinitaryKit
import SwiftUI

extension EnvironmentValues {
    /// The computer the sent pictures are read from; nil before one is connected, where each picture waits unread.
    @Entry var phoneSentSession: ReadOnlySession? = nil
}

/// What the captain sent beside their words, as the Mac draws it (docs/composer.md, "Pictures you sent" and
/// "Files you sent"): each picture small and opened large on a press, each text file by its name and size.
struct PhoneSentRows: View {
    let sent: PhoneSentPictures?
    let files: [PhoneSentFile]

    var body: some View {
        if let sent { PhoneSentPictureRow(sent: sent) }
        if !files.isEmpty { PhoneSentFileRow(files: files) }
    }
}

struct PhoneSentPictureRow: View {
    let sent: PhoneSentPictures
    @Environment(\.phoneSentSession) private var session
    /// Each picture read so far, drawn small: the row keeps no full picture, which only its open viewer reads.
    @State private var shown: [Int: UIImage] = [:]
    @State private var gone: Set<Int> = []
    /// The picture open in the viewer, by its place in the order sent.
    @State private var open: Int?

    private static let height: CGFloat = 60

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: PhoneTheme.space2) {
                ForEach(Array(sent.pictures.enumerated()), id: \.offset) { index, picture in
                    tile(index, name: Self.name(picture.name))
                }
            }
        }
        .accessibilityIdentifier("sent-pictures")
        // Read once the row is drawn, which a lazy list does only as it comes into view, and again each time the
        // computer comes back in reach, for a picture whose read failed while it was away.
        .task(id: Reading(sent: sent, inReach: session?.contact == "in-reach")) { await read() }
        .sheet(isPresented: Binding(get: { open != nil }, set: { if !$0 { open = nil } })) {
            if let open, let session {
                PhoneSentPictureViewer(sent: sent, session: session, small: shown, showing: open,
                                       onShowing: { self.open = $0 },
                                       onGone: { gone.formUnion($0); for index in $0 { shown[index] = nil } })
            }
        }
    }

    @ViewBuilder private func tile(_ index: Int, name: String) -> some View {
        if gone.contains(index) {
            VStack(alignment: .leading, spacing: 0) {
                Text(name).font(PhoneFont.micro).foregroundStyle(PhoneTheme.secondary).lineLimit(1)
                Text(PhoneMessages.sentPictureGone()).font(PhoneFont.micro).foregroundStyle(PhoneTheme.muted).lineLimit(2)
            }
            .padding(.horizontal, PhoneTheme.space2)
            .frame(width: Self.height * 2, height: Self.height, alignment: .leading)
            .overlay(RoundedRectangle(cornerRadius: PhoneTheme.controlRadius)
                .strokeBorder(PhoneTheme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(name). \(PhoneMessages.sentPictureGone())")
            .accessibilityIdentifier("sent-picture-gone")
        } else {
            Button { open = index } label: {
                Group {
                    if let image = shown[index] {
                        Image(uiImage: image).resizable().scaledToFit()
                    } else {
                        PhoneTheme.surface.frame(width: Self.height)
                    }
                }
                .frame(height: Self.height)
                .clipShape(RoundedRectangle(cornerRadius: PhoneTheme.controlRadius))
                .overlay(RoundedRectangle(cornerRadius: PhoneTheme.controlRadius).strokeBorder(PhoneTheme.line))
            }
            .buttonStyle(.plain)
            .disabled(shown[index] == nil)
            .accessibilityLabel(name)
            .accessibilityIdentifier("sent-picture-\(index + 1)")
        }
    }

    private func read() async {
        for index in sent.pictures.indices where shown[index] == nil && !gone.contains(index) {
            let read = await session?.sentPicture(sent, number: index + 1)
            if Task.isCancelled { return }
            // Only the computer's word that a copy is gone or changed draws it gone; a read that failed stays unread,
            // read again the next time the row appears or the computer comes back in reach.
            guard let read else { continue }
            // A picture that cannot be drawn small draws gone too: the row never keeps the picture sent.
            if let data = read.image, let image = Self.small(data) { shown[index] = image } else { gone.insert(index) }
        }
    }

    /// The widest a tile draws, in points: a wide picture fits within it and the tile's height.
    private static let widest: CGFloat = height * 4

    /// A picture fitted within the tile on this screen, decoded straight to that size, so the row holds a few
    /// hundred kilobytes at most, never the picture sent; nil when it cannot be read as a picture.
    static func small(_ data: Data) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let wide = properties[kCGImagePropertyPixelWidth] as? CGFloat,
              let tall = properties[kCGImagePropertyPixelHeight] as? CGFloat, wide > 0, tall > 0 else { return nil }
        let scale = max(UITraitCollection.current.displayScale, 1)
        let fit = min(1, widest * scale / wide, height * scale / tall)
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: max(1, (max(wide, tall) * fit).rounded(.up)),
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image, scale: scale, orientation: .up)
    }

    private struct Reading: Equatable { let sent: PhoneSentPictures; let inReach: Bool }

    static func name(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? PhoneMessages.sentPictureUnnamed() : trimmed
    }
}

/// The viewer a press on a sent picture opens: it pages the pictures the row drew, in the order sent, opened at the
/// one pressed, and reads each in full only while open, the pressed one first. A picture whose full read fails stays
/// on its page drawn from its thumbnail, and one the computer says is gone or changed says so there; the row draws
/// it gone once the viewer closes, so the pages never move under the one shown.
private struct PhoneSentPictureViewer: View {
    let sent: PhoneSentPictures
    let session: ReadOnlySession
    let small: [Int: UIImage]
    let showing: Int
    let onShowing: (Int) -> Void
    let onGone: (Set<Int>) -> Void
    /// The pages, fixed when the viewer opens.
    private let pages: [Int]
    @State private var full: [Int: Data] = [:]
    @State private var gone: Set<Int> = []

    init(sent: PhoneSentPictures, session: ReadOnlySession, small: [Int: UIImage], showing: Int,
         onShowing: @escaping (Int) -> Void, onGone: @escaping (Set<Int>) -> Void) {
        self.sent = sent
        self.session = session
        self.small = small
        self.showing = showing
        self.onShowing = onShowing
        self.onGone = onGone
        pages = small.keys.sorted()
    }

    var body: some View {
        // The pages draw at once from the thumbnails, each taking its full picture as it is read.
        CardMediaView(presentation: presentation, session: session,
                      title: PhoneMessages.sentPicturesViewerTitle(),
                      onIndex: { at in let shown = drawn; if shown.indices.contains(at) { onShowing(shown[at].index) } })
            .id(pages)
            .task(id: pages) {
                for index in [showing] + pages.filter({ $0 != showing }) where full[index] == nil && !gone.contains(index) {
                    guard let answer = await session.sentPicture(sent, number: index + 1) else { continue }
                    if Task.isCancelled { return }
                    if let data = answer.image { full[index] = data } else { gone.insert(index) }
                }
            }
            .onDisappear { if !gone.isEmpty { onGone(gone) } }
    }

    /// Each page's picture: the full one once read, else the thumbnail the row drew.
    private var drawn: [(index: Int, src: String)] {
        pages.compactMap { index in
            let picture = sent.pictures[index]
            if let data = full[index] { return (index, "data:\(picture.mimeType);base64,\(data.base64EncodedString())") }
            guard let png = small[index]?.pngData() else { return nil }
            return (index, "data:image/png;base64,\(png.base64EncodedString())")
        }
    }

    private var presentation: PhoneJSON {
        let shown = drawn
        let pictures: [PhoneJSON] = shown.map { page in
            let name = PhoneSentPictureRow.name(sent.pictures[page.index].name)
            return .object([
                "src": .string(page.src),
                "alt": .string(gone.contains(page.index) ? "\(name). \(PhoneMessages.sentPictureGone())" : name),
            ])
        }
        return .object(["type": .string("pictures"), "pictures": .array(pictures),
                        "index": .number(Double(shown.firstIndex { $0.index == showing } ?? 0))])
    }
}

struct PhoneSentFileRow: View {
    let files: [PhoneSentFile]

    var body: some View {
        VStack(alignment: .leading, spacing: PhoneTheme.space2) {
            ForEach(Array(files.enumerated()), id: \.offset) { index, file in
                HStack(spacing: PhoneTheme.space2) {
                    Image(systemName: "doc.text").foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(file.shownName).font(PhoneFont.caption).foregroundStyle(PhoneTheme.text).lineLimit(1)
                        Text(PhoneLogSize.words(file.bytes)).font(PhoneFont.micro).foregroundStyle(PhoneTheme.muted)
                    }
                }
                .padding(PhoneTheme.space2)
                .background(PhoneTheme.surface, in: RoundedRectangle(cornerRadius: PhoneTheme.controlRadius))
                .overlay(RoundedRectangle(cornerRadius: PhoneTheme.controlRadius).strokeBorder(PhoneTheme.line))
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("sent-file-\(index + 1)")
            }
        }
    }
}
