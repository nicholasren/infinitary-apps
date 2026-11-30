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
                PhoneSentPictureViewer(sent: sent, session: session, ready: readyIndices, showing: open,
                                       onShowing: { self.open = $0 })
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
            if let data = read.image, let image = UIImage(data: data) { shown[index] = Self.small(image) } else { gone.insert(index) }
        }
    }

    /// A picture at the tile's height on this screen, so the row holds a few kilobytes, never the picture sent.
    private static func small(_ image: UIImage) -> UIImage {
        let scale = UITraitCollection.current.displayScale
        let tall = height * max(scale, 1)
        guard image.size.height > tall, image.size.height > 0 else { return image }
        let size = CGSize(width: image.size.width * tall / image.size.height, height: tall)
        return image.preparingThumbnail(of: size) ?? image
    }

    private struct Reading: Equatable { let sent: PhoneSentPictures; let inReach: Bool }

    private var readyIndices: [Int] { sent.pictures.indices.filter { shown[$0] != nil } }

    static func name(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? PhoneMessages.sentPictureUnnamed() : trimmed
    }
}

/// The viewer a press on a sent picture opens: it reads the full pictures the row drew, holds them only while open,
/// and pages them in the order sent.
private struct PhoneSentPictureViewer: View {
    let sent: PhoneSentPictures
    let session: ReadOnlySession
    let ready: [Int]
    let showing: Int
    let onShowing: (Int) -> Void
    @State private var full: [Int: Data] = [:]
    @State private var read = false

    var body: some View {
        Group {
            if read, !pages.isEmpty {
                CardMediaView(presentation: presentation, session: session,
                              title: PhoneMessages.sentPicturesViewerTitle(),
                              onIndex: { at in if pages.indices.contains(at) { onShowing(pages[at]) } })
                    .id(pages)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: ready) {
            for index in ready where full[index] == nil {
                guard let data = await session.sentPicture(sent, number: index + 1)?.image else { continue }
                if Task.isCancelled { return }
                full[index] = data
            }
            read = true
        }
    }

    /// The pictures read in full, in the order sent; one whose full read failed is left out of the pages.
    private var pages: [Int] { ready.filter { full[$0] != nil } }

    private var presentation: PhoneJSON {
        let pictures: [PhoneJSON] = pages.map { index in
            let picture = sent.pictures[index]
            return .object([
                "src": .string("data:\(picture.mimeType);base64,\(full[index]!.base64EncodedString())"),
                "alt": .string(PhoneSentPictureRow.name(picture.name)),
            ])
        }
        return .object(["type": .string("pictures"), "pictures": .array(pictures),
                        "index": .number(Double(pages.firstIndex(of: showing) ?? 0))])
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
