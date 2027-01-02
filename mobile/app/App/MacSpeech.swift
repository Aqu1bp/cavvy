import Foundation
import IrohLib
import LocalSpeech
import Network

struct SpeechMac: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let online: Bool
    let ambiguous: Bool

    @MainActor static func available() async -> [SpeechMac] {
        let list = await Store.shared.run("speechMacs")
        return list.list.map { SpeechMac(id: $0.id.str, name: $0.name.str, online: $0.online.bool, ambiguous: $0.ambiguous.bool) }
    }
}

/// For one confirmed recording. The main paired link may use a relay, so only
/// exchange a single-use address over it. Use fresh keys and direct transport
/// for the recording, its language hint and all returned text.
final class MacSpeech: Sendable {
    private let endpoint: Endpoint
    private let connection: Connection
    private let send: SendStream
    private let receive: RecvStream

    private init(_ endpoint: Endpoint, _ connection: Connection, _ stream: BiStream) {
        self.endpoint = endpoint
        self.connection = connection
        send = stream.send()
        receive = stream.recv()
    }

    private static func local(_ address: String) -> Bool {
        let pair = address.split(separator: ":", omittingEmptySubsequences: false)
        guard pair.count == 2, let port = UInt16(pair[1]), port != 0,
              let ip = IPv4Address(String(pair[0])) else { return false }
        let octets = [UInt8](ip.rawValue)
        #if targetEnvironment(simulator)
        if octets == [127, 0, 0, 1] { return true }
        #endif
        return octets[0] == 10 || (octets[0] == 192 && octets[1] == 168)
            || (octets[0] == 172 && (16...31).contains(octets[1]))
            || (octets[0] == 169 && octets[1] == 254)
    }

    static func open(_ mac: SpeechMac, language: String, quiet: Bool, live: Bool) async throws -> MacSpeech {
        guard mac.online, !mac.ambiguous, await SpeechMac.available().contains(mac) else {
            throw LinkError(message: "Check the paired Mac and select it again.")
        }
        let ep = try await Endpoint.bind(options: EndpointOptions(preset: presetMinimal(), relayMode: RelayMode.disabled()))
        do {
            return try await withTaskCancellationHandler {
                try Task.checkCancellation()
                let (key, addresses) = try await Store.link.speechOffer(mac.id, peer: ep.id().description)
                let direct = LinkError(message: "Couldn’t reach the Mac directly. Check the local network.")
                guard (1...16).contains(addresses.count), addresses.allSatisfy(local),
                      let remote = try? EndpointId.fromString(s: key) else { throw direct }
                let address = EndpointAddr(id: remote, relayUrl: nil, addresses: addresses)
                let request = try JSONSerialization.data(withJSONObject: ["language": language, "quiet": quiet, "compact": false, "live": live])
                let channel: MacSpeech
                do {
                    channel = try await within(14) {
                        let connection = try await ep.connect(addr: address, alpn: Data("cavvy/speech/1".utf8))
                        guard connection.remoteId() == remote else { throw direct }
                        let channel = MacSpeech(ep, connection, try await connection.openBi())
                        try await channel.write(request)
                        return channel
                    }
                } catch { throw direct }
                let ready = try await within(60) {
                    var data = Data()
                    while !data.contains(10) && data.count < 512 {
                        let bytes = try await channel.receive.read(sizeLimit: 512)
                        guard !bytes.isEmpty else { return false }
                        data.append(bytes)
                    }
                    return try JSONDecoder().decode(Reply.self, from: data).ready == true
                }
                guard ready else { throw LinkError(message: "Check the LocalSpeech folder on the Mac.") }
                try Task.checkCancellation()
                return channel
            } onCancel: {
                Task { try? await ep.close() }
            }
        } catch {
            try? await ep.close()
            throw error
        }
    }

    func close() {
        try? connection.close(errorCode: 0, reason: Data())
        Task { [endpoint] in try? await endpoint.close() }
    }

    private struct Reply: Decodable {
        let ready: Bool?
        let done: Bool?
        let omitted: Bool?
        let text: String?
        let language: String?
        let replaces: Int?
    }

    private func write(_ data: Data) async throws {
        try Task.checkCancellation()
        var length = UInt32(data.count).littleEndian
        var frame = withUnsafeBytes(of: &length) { Data($0) }
        frame.append(data)
        try await send.writeAll(buf: frame)
    }

    private func samples(_ window: [Float]) async throws {
        guard (1...25 * Transcriber.sampleRate).contains(window.count) else { throw SpeechFailure.decode }
        let pcm = window.map { sample -> Int16 in
            guard sample.isFinite else { return 0 }
            return Int16(clamping: Int((max(-1, min(1, sample)) * 32768).rounded())).littleEndian
        }
        try await write(pcm.withUnsafeBytes { Data($0) })
    }

    private func read(update: @Sendable (SpeechPart) async -> Void) async throws -> Bool {
        var pending = Data()
        while true {
            try Task.checkCancellation()
            let data = try await receive.read(sizeLimit: 65536)
            guard !data.isEmpty, pending.count + data.count < 2 << 20 else { throw SpeechFailure.decode }
            pending.append(data)
            while let end = pending.firstIndex(of: 10) {
                let part = try JSONDecoder().decode(Reply.self, from: pending[..<end])
                pending.removeSubrange(...end)
                if part.done == true { return part.omitted == true }
                guard let text = part.text, let language = part.language else { throw SpeechFailure.decode }
                if let n = part.replaces, !(1...32).contains(n) { throw SpeechFailure.decode }
                await update(SpeechPart(text: text, language: language, replaces: part.replaces))
            }
        }
    }

    enum Source: Sendable {
        case file(URL)
        case microphone(AsyncThrowingStream<[Float], Error>)
    }

    /// A slow receiver applies back pressure to the audio reader. On failure
    /// either side closes the connection so a pending read or write unblocks.
    func transcribe(_ source: Source, reader: Transcriber, update: @escaping @Sendable (SpeechPart) async -> Void) async throws -> Bool {
        try await withTaskCancellationHandler {
            try await withThrowingTaskGroup(of: Bool.self) { tasks in
                tasks.addTask {
                    switch source {
                    case .file(let url):
                        try await reader.windows(file: url) { try await self.samples($0) }
                    case .microphone(let stream):
                        try await reader.windows(live: stream) { try await self.samples($0) }
                    }
                    try await self.write(Data())
                    return false
                }
                tasks.addTask { try await self.read(update: update) }
                do {
                    var omitted = false
                    for try await result in tasks where result { omitted = true }
                    try await send.finish()
                    return omitted
                } catch {
                    tasks.cancelAll()
                    close()
                    throw error
                }
            }
        } onCancel: {
            self.close()
        }
    }
}
