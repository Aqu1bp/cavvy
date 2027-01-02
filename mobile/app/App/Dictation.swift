import AVFoundation
import LocalSpeech
import SwiftUI
import UniformTypeIdentifiers

private func languageName(_ code: String) -> String {
    if code == "auto" { return "Automatic" }
    return Locale.current.localizedString(forLanguageCode: code) ?? code.uppercased()
}

struct Dictation: View {
    let insert: (String) async -> Bool
    @Environment(\.p) private var p
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var draft = SpeechDraft()
    private struct Transfer: Identifiable {
        let id = UUID()
        let mac: SpeechMac
        let file: URL?
    }
    @State private var macs = [SpeechMac]()
    @State private var transfer: Transfer?
    @State private var pickingModel = false
    @State private var pickingAudio = false
    @State private var words = false
    @State private var choosingLanguage = false
    @State private var inserting = false
    @State private var copied = false
    @FocusState private var editing: Bool

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                if draft.installed || draft.destination != nil || !draft.text.isEmpty {
                    options
                    editor
                } else {
                    setup
                    if !macs.isEmpty { destinations }
                }
                if !draft.warning.isEmpty {
                    HStack {
                        Text(draft.warning).font(.ui(14)).foregroundStyle(p.warn)
                        if draft.denied, let url = URL(string: UIApplication.openSettingsURLString) {
                            SwiftUI.Link("Settings", destination: url).font(.ui(14, .medium))
                        }
                        Spacer(minLength: 0)
                    }
                }
                if draft.busy { progress }
                else if draft.installed || draft.destination != nil { sources }
                else { modelButton }
            }
            .padding(.horizontal, 20).padding(.bottom, 14).padding(.top, 8)
            .background(p.ground).foregroundStyle(p.fg)
            .navigationTitle("Dictation").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { draft.finish(); dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Insert") {
                        inserting = true
                        Task {
                            if await insert(draft.text) { dismiss() }
                            else { draft.warning = "The message changed. Copy your transcript first." }
                            inserting = false
                        }
                    }
                    .disabled(inserting || draft.busy || draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button("Done") { editing = false }
                }
            }
        }
        .tint(p.accentText)
        .interactiveDismissDisabled(draft.busy || !draft.text.isEmpty)
        .task(id: Store.shared.machines) {
            let updated = await SpeechMac.available()
            guard !Task.isCancelled else { return }
            macs = updated
            if let selected = draft.destination, !draft.busy, !updated.contains(selected) {
                transfer = nil
                draft.destination = nil
                draft.warning = "Check the paired Mac and select it again."
            }
        }
        .alert(item: $transfer) { request in
            Alert(title: Text("Use \(request.mac.name) for this recording?"),
                  message: Text("Audio will go directly to this paired Mac."),
                  primaryButton: .default(Text(request.file == nil ? "Record and send audio" : "Send audio")) {
                      draft.read(request.file, on: request.mac)
                  },
                  secondaryButton: .cancel { draft.destination = nil })
        }
        .fileImporter(isPresented: $pickingModel, allowedContentTypes: [.data]) { result in
            switch result {
            case .success(let url): draft.install(url)
            case .failure: draft.warning = "Couldn’t open that model."
            }
        }
        .fileImporter(isPresented: $pickingAudio, allowedContentTypes: [.audio, .movie]) { result in
            switch result {
            case .success(let url): read(url)
            case .failure: draft.warning = "Couldn’t open that recording."
            }
        }
        .onChange(of: draft.text) { copied = false }
        .sheet(isPresented: $words) { VocabularySheet(rules: $draft.rules, suggestion: draft.suggestion) }
        .sheet(isPresented: $choosingLanguage) { SpeechLanguages(current: $draft.language, onMac: draft.destination != nil) }
        .onDisappear { transfer = nil; draft.finish() }
        .onChange(of: scenePhase) { _, phase in if phase == .background { transfer = nil; draft.background() } }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { _ in draft.interrupt() }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)) { note in
            if note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
                draft.interrupt()
            }
        }
    }

    private var setup: some View {
        VStack(spacing: 14) {
            Image(systemName: "waveform").font(.system(size: 40, weight: .medium)).foregroundStyle(p.accentText)
            Text("Dictate offline").font(.ui(23, .semibold))
            Text("Choose Compact.cavvyspeech in Files to transcribe on this device.")
                .font(.ui(16)).foregroundStyle(p.fg2).multilineTextAlignment(.center).frame(maxWidth: 300)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var modelButton: some View {
        Button { pickingModel = true } label: {
            Label("Import Compact", systemImage: "folder").frame(maxWidth: .infinity, minHeight: 36)
        }.buttonStyle(.borderedProminent).tint(p.ink).foregroundStyle(p.inkFg)
    }

    private func read(_ url: URL? = nil) {
        if let mac = draft.destination { transfer = Transfer(mac: mac, file: url) }
        else { draft.read(url) }
    }

    private var destinations: some View {
        Menu {
            Button(draft.installed ? "On device" : "Import Compact", systemImage: "checkmark.shield") {
                draft.destination = nil
                if !draft.installed { pickingModel = true }
            }
            Section("Accuracy on a paired Mac") {
                if macs.contains(where: \.ambiguous) {
                    Label("Give Macs distinct names in Settings", systemImage: "exclamationmark.triangle")
                }
                ForEach(macs.filter { !$0.ambiguous }) { mac in
                    Button(mac.online ? mac.name : "\(mac.name) · Offline", systemImage: "desktopcomputer") {
                        draft.warning = ""
                        draft.destination = mac
                    }.disabled(!mac.online)
                }
            }
        } label: {
            HStack(spacing: 5) {
                Label(draft.destination?.name ?? (draft.installed ? "On device" : "Use a paired Mac"),
                      systemImage: draft.destination == nil && draft.installed ? "checkmark.shield" : "desktopcomputer")
                    .lineLimit(1)
                Image(systemName: "chevron.down").font(.caption)
            }.frame(minHeight: 36)
        }
        .accessibilityLabel("Transcribe on \(draft.destination?.name ?? (draft.installed ? "this device" : "a paired Mac"))")
        .disabled(draft.busy || inserting)
    }

    private var options: some View {
        HStack {
            if macs.isEmpty && draft.destination == nil {
                Label(draft.installed ? "On device" : "Offline", systemImage: "checkmark.shield").foregroundStyle(p.fg2)
            } else { destinations }
            Spacer()
            Button { choosingLanguage = true } label: {
                HStack(spacing: 5) {
                    Text(languageName(draft.language)).lineLimit(1)
                    Image(systemName: "chevron.down").font(.caption)
                }.frame(minHeight: 36)
            }.accessibilityLabel("Language, \(languageName(draft.language))")
            Menu {
                Toggle("Quiet speech", systemImage: "waveform.low", isOn: $draft.quiet)
                Button("Vocabulary", systemImage: "text.book.closed") { words = true }
                Button("Copy transcript", systemImage: "doc.on.doc") {
                    copyNote(draft.text)
                    copied = true
                }.disabled(draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button(draft.installed ? "Replace Compact" : "Import Compact", systemImage: "folder") {
                    draft.destination = nil
                    pickingModel = true
                }
            } label: {
                Image(systemName: "ellipsis.circle").font(.system(size: 20)).frame(width: 38, height: 38)
            }.accessibilityLabel("Dictation options")
        }.font(.ui(14, .medium)).disabled(draft.busy || inserting)
    }

    private var placeholder: String? {
        if case .recording = draft.phase { return "Listening for speech…" }
        return draft.busy ? nil : "Record or choose an audio file."
    }

    private var editor: some View {
        VStack(spacing: 4) {
            TextEditor(text: Binding(get: { draft.text }, set: { draft.edit($0) }))
                .scrollContentBackground(.hidden).focused($editing)
                .font(.ui(18)).lineSpacing(3).accessibilityLabel("Transcript").disabled(inserting)
                .overlay(alignment: .topLeading) {
                    if draft.text.isEmpty, let placeholder {
                        Text(placeholder)
                            .font(.ui(17)).foregroundStyle(p.fg3).padding(.top, 8).padding(.leading, 5)
                            .allowsHitTesting(false)
                    }
                }
            HStack {
                if copied { Label("Copied", systemImage: "checkmark") }
                else if draft.quiet { Label("Quiet speech", systemImage: "waveform.low") }
                Spacer()
                if !draft.lastLanguage.isEmpty { Text(languageName(draft.lastLanguage)) }
            }.font(.ui(13)).foregroundStyle(p.fg2)
        }
        .padding(12).background(p.card, in: RoundedRectangle(cornerRadius: 18))
    }

    private var sources: some View {
        HStack(spacing: 10) {
            Button { editing = false; read() } label: {
                Label("Record", systemImage: "mic.fill").frame(maxWidth: .infinity, minHeight: 36)
            }.buttonStyle(.borderedProminent).tint(p.ink).foregroundStyle(p.inkFg)
            Button { editing = false; pickingAudio = true } label: {
                Label("Audio file", systemImage: "folder").frame(maxWidth: .infinity, minHeight: 36)
            }.buttonStyle(.bordered).tint(p.fg)
        }.font(.ui(16, .medium)).disabled(inserting)
    }

    private var canKeep: Bool {
        !draft.text.isEmpty && (draft.phase == .reading || draft.phase == .finishing)
    }

    private var progress: some View {
        HStack(spacing: 10) {
            if case let .recording(date) = draft.phase {
                Image(systemName: "record.circle").foregroundStyle(p.danger)
                Text("Recording")
                Text(date, style: .timer).monospacedDigit()
            } else {
                ProgressView()
                switch draft.phase {
                case .installing: Text("Checking model…")
                case .connecting: Text("Connecting to the Mac…")
                case .starting: Text("Starting microphone…")
                case .reading: Text("Transcribing…")
                default: Text("Finishing…")
                }
            }
            Spacer()
            Button { draft.stop() } label: {
                Label(canKeep ? "Keep text" : "Stop", systemImage: canKeep ? "checkmark" : "stop.fill").frame(minHeight: 36)
            }.buttonStyle(.bordered).tint(canKeep ? p.fg : p.danger)
        }.font(.ui(15, .medium))
    }
}

private struct SpeechLanguages: View {
    @Binding var current: String
    @Environment(\.dismiss) private var dismiss
    let onMac: Bool
    @State private var search = ""
    @State private var codes = SpeechLanguages.ordered(Transcriber.languages)

    private static func ordered(_ languages: [String]) -> [String] {
        ["auto"] + languages.sorted {
            languageName($0).localizedStandardCompare(languageName($1)) == .orderedAscending
        }
    }

    var body: some View {
        NavigationStack {
            List(codes.filter { search.isEmpty || languageName($0).localizedStandardContains(search) || $0 == search }, id: \.self) { code in
                Button { current = code; dismiss() } label: {
                    HStack {
                        Text(languageName(code)).foregroundStyle(.primary)
                        Spacer()
                        if code == current { Image(systemName: "checkmark") }
                    }
                }
            }.navigationTitle("Spoken language").navigationBarTitleDisplayMode(.inline)
                .searchable(text: $search).toolbar { Button("Done") { dismiss() } }
                .task {
                    guard onMac else { return }
                    let result = await Store.shared.run("speechMacLanguages")
                    if !result.strings.isEmpty { codes = Self.ordered(result.strings) }
                }
        }
    }
}

@MainActor func copyNote(_ text: String) {
    UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: text]], options: [.localOnly: true])
}

private struct VocabularySheet: View {
    @Binding var rules: SpeechVocabulary.Rules
    let suggestion: () async -> [String: String]?
    @State private var hint: [String: String]?
    @State private var previous: SpeechVocabulary.Rules?
    @Environment(\.dismiss) private var dismiss
    @State private var heard = ""
    @State private var write = ""
    @State private var message = ""
    @State private var saving = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if let hint, heard.isEmpty, write.isEmpty, !rules.contains(hint),
                       let old = hint["heard"], let next = hint["write"] {
                        Button("Use “\(old)” → “\(next)”") { heard = old; write = next }
                    }
                    TextField("What you heard", text: $heard)
                    TextField("Write instead", text: $write)
                    Button("Save correction") { update(rules + [["heard": heard, "write": write]]) }
                        .disabled(heard.trimmingCharacters(in: .whitespaces).isEmpty || write.trimmingCharacters(in: .whitespaces).isEmpty || heard == write)
                } footer: {
                    Text("Corrections apply to future speech on this device.")
                }
                .autocorrectionDisabled().textInputAutocapitalization(.never)
                if !message.isEmpty { Text(message).foregroundStyle(.secondary) }
                if let previous {
                    Button("Undo last change", systemImage: "arrow.uturn.backward") {
                        update(previous, restoring: true)
                    }
                }
                if !rules.isEmpty {
                    Section {
                        ForEach(rules, id: \.self) { rule in
                            HStack {
                                Text(rule["heard"] ?? "").foregroundStyle(.secondary)
                                Image(systemName: "arrow.right").font(.caption)
                                Text(rule["write"] ?? "")
                            }
                        }.onDelete { offsets in
                            var keep = rules
                            keep.remove(atOffsets: offsets)
                            update(keep)
                        }
                    }
                }
            }.navigationTitle("Vocabulary").navigationBarTitleDisplayMode(.inline).disabled(saving)
                .task { hint = await suggestion() }
                .toolbar { Button("Done") { dismiss() } }
        }
    }

    private func update(_ next: SpeechVocabulary.Rules, restoring: Bool = false) {
        saving = true
        Task {
            defer { saving = false }
            let result = await Store.shared.run("speechRules", ["rules": next])
            guard let clean = result.v as? SpeechVocabulary.Rules else { message = "Couldn’t save this correction."; return }
            if next.count > rules.count, clean == rules {
                message = rules.count == 128 ? "Edit or remove a correction first." : "Use a new phrase of up to 100 characters."
                return
            }
            do {
                try SpeechVocabulary.save(clean)
                previous = restoring ? nil : rules
                rules = clean
                message = ""
                heard = ""
                write = ""
            } catch { message = "Couldn’t save this correction." }
        }
    }
}
