// The phone's links to its machines (see ../index.ts):
// - SSH to a server, with the phone's own ed25519 key (kept in the Keychain,
//   never leaving the phone), the server's identity checked against the keys
//   the Mac gave, an exec for the sign-in code, and a port on the phone's
//   loopback forwarded to Cavvy's port there (direct-tcpip).
// - TLS to the Mac over the Wi-Fi, taking only the certificate it was paired
//   with (its SHA-256), offered as a port on the phone's loopback.

import CryptoKit
import ExpoModulesCore
import Foundation
import Network
import NIOCore
import NIOPosix
import NIOSSH

func linkError(_ code: String, _ message: String) -> Exception {
    Exception(name: "LinkError", description: message, code: code)
}

// MARK: - The phone's key

enum PhoneKey {
    private static let service = "app.cavvy.link"
    private static let account = "ssh-ed25519"

    static func load() throws -> Curve25519.Signing.PrivateKey {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account, kSecReturnData as String: true]
        var out: CFTypeRef?
        if SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data, let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: data) {
            return key
        }
        let key = Curve25519.Signing.PrivateKey()
        let add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account,
            kSecValueData as String: key.rawRepresentation,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        SecItemDelete(add as CFDictionary)
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else { throw linkError("key", "Couldn't keep this phone's key (\(status)).") }
        return key
    }

    static func publicLine() throws -> String {
        let key = NIOSSHPrivateKey(ed25519Key: try load())
        return "\(String(openSSHPublicKey: key.publicKey)) cavvy-phone"
    }
}

// MARK: - SSH

final class KeyAuth: NIOSSHClientUserAuthenticationDelegate {
    let user: String
    let key: NIOSSHPrivateKey
    var offered = false
    var refused = false
    init(user: String, key: NIOSSHPrivateKey) {
        self.user = user
        self.key = key
    }

    func nextAuthenticationType(availableMethods: NIOSSHAvailableUserAuthenticationMethods, nextChallengePromise: EventLoopPromise<NIOSSHUserAuthenticationOffer?>) {
        guard !offered, availableMethods.contains(.publicKey) else {
            refused = true
            nextChallengePromise.succeed(nil)
            return
        }
        offered = true
        nextChallengePromise.succeed(NIOSSHUserAuthenticationOffer(username: user, serviceName: "", offer: .privateKey(.init(privateKey: key))))
    }
}

final class HostCheck: NIOSSHClientServerAuthenticationDelegate {
    let allowed: [NIOSSHPublicKey]
    var mismatch = false
    init(lines: [String]) {
        allowed = lines.compactMap { line in
            let parts = line.split(separator: " ")
            guard parts.count >= 2 else { return nil }
            return try? NIOSSHPublicKey(openSSHPublicKey: "\(parts[0]) \(parts[1])")
        }
    }

    func validateHostKey(hostKey: NIOSSHPublicKey, validationCompletePromise: EventLoopPromise<Void>) {
        if allowed.contains(hostKey) {
            validationCompletePromise.succeed(())
        } else {
            mismatch = true
            validationCompletePromise.fail(linkError("host-key-changed", "The server's identity isn't the one this phone was given."))
        }
    }
}

/// Settles when the server has taken the phone's key (or the connection ends first).
final class AuthWatch: ChannelInboundHandler {
    typealias InboundIn = Any
    let done: EventLoopPromise<Void>
    init(done: EventLoopPromise<Void>) { self.done = done }
    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if event is UserAuthSuccessEvent { done.succeed(()) }
        context.fireUserInboundEventTriggered(event)
    }
    func channelInactive(context: ChannelHandlerContext) {
        done.fail(linkError("closed", "The connection closed."))
        context.fireChannelInactive()
    }
    func errorCaught(context: ChannelHandlerContext, error: Error) {
        done.fail(error)
        context.close(promise: nil)
    }
}

final class ExecHandler: ChannelDuplexHandler {
    typealias InboundIn = SSHChannelData
    typealias OutboundIn = Never
    typealias OutboundOut = SSHChannelData
    let command: String
    let result: EventLoopPromise<[String: Any]>
    var stdout = Data()
    var stderr = Data()
    var code: Int = -1
    init(command: String, result: EventLoopPromise<[String: Any]>) {
        self.command = command
        self.result = result
    }

    func handlerAdded(context: ChannelHandlerContext) {
        context.channel.setOption(ChannelOptions.allowRemoteHalfClosure, value: true).whenFailure { [weak self] e in self?.result.fail(e) }
    }

    func channelActive(context: ChannelHandlerContext) {
        context.triggerUserOutboundEvent(SSHChannelRequestEvent.ExecRequest(command: command, wantReply: true), promise: nil)
        context.fireChannelActive()
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let d = unwrapInboundIn(data)
        guard case .byteBuffer(var buf) = d.data, let bytes = buf.readBytes(length: buf.readableBytes) else { return }
        if case .stdErr = d.type { stderr.append(contentsOf: bytes) } else { stdout.append(contentsOf: bytes) }
    }

    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if let exit = event as? SSHChannelRequestEvent.ExitStatus { code = exit.exitStatus }
        else if event is ChannelFailureEvent { result.fail(linkError("closed", "The server refused the command.")) }
        context.fireUserInboundEventTriggered(event)
    }

    func channelInactive(context: ChannelHandlerContext) {
        result.succeed(["code": code, "stdout": String(decoding: stdout, as: UTF8.self), "stderr": String(decoding: stderr, as: UTF8.self)])
        context.fireChannelInactive()
    }

    func errorCaught(context: ChannelHandlerContext, error: Error) {
        result.fail(error)
        context.close(promise: nil)
    }
}

/// SSH channel data in, bytes out (and back): what a forward glues to a local socket.
final class SSHWrapper: ChannelDuplexHandler {
    typealias InboundIn = SSHChannelData
    typealias InboundOut = ByteBuffer
    typealias OutboundIn = ByteBuffer
    typealias OutboundOut = SSHChannelData
    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let d = unwrapInboundIn(data)
        guard case .channel = d.type, case .byteBuffer(let buf) = d.data else { return }
        context.fireChannelRead(wrapInboundOut(buf))
    }
    func write(context: ChannelHandlerContext, data: NIOAny, promise: EventLoopPromise<Void>?) {
        context.write(wrapOutboundOut(SSHChannelData(type: .channel, data: .byteBuffer(unwrapOutboundIn(data)))), promise: promise)
    }
}

/// Two channels joined: what one reads, the other writes (SwiftNIO's own example, NIOConnectProxy).
final class Glue: ChannelDuplexHandler {
    typealias InboundIn = NIOAny
    typealias OutboundIn = NIOAny
    typealias OutboundOut = NIOAny
    private var partner: Glue?
    private var context: ChannelHandlerContext?
    private var pendingRead = false

    static func pair() -> (Glue, Glue) {
        let a = Glue(), b = Glue()
        a.partner = b
        b.partner = a
        return (a, b)
    }

    private func partnerWrite(_ data: NIOAny) { context?.write(data, promise: nil) }
    private func partnerFlush() { context?.flush() }
    private func partnerWriteEOF() { context?.close(mode: .output, promise: nil) }
    private func partnerClose() { context?.close(promise: nil) }
    private func partnerBecameWritable() {
        if pendingRead {
            pendingRead = false
            context?.read()
        }
    }
    private var partnerWritable: Bool { context?.channel.isWritable ?? false }

    func handlerAdded(context: ChannelHandlerContext) {
        self.context = context
        // The other end may have been asked to read before this one existed (a forward's SSH channel is
        // ready before the local socket's handler is added): with nowhere to write then, it waited. It can read now.
        if context.channel.isWritable { partner?.partnerBecameWritable() }
    }
    func handlerRemoved(context: ChannelHandlerContext) {
        self.context = nil
        partner = nil
    }
    func channelRead(context: ChannelHandlerContext, data: NIOAny) { partner?.partnerWrite(data) }
    func channelReadComplete(context: ChannelHandlerContext) { partner?.partnerFlush() }
    func channelInactive(context: ChannelHandlerContext) { partner?.partnerClose() }
    func userInboundEventTriggered(context: ChannelHandlerContext, event: Any) {
        if let e = event as? ChannelEvent, case .inputClosed = e { partner?.partnerWriteEOF() }
    }
    func errorCaught(context: ChannelHandlerContext, error: Error) { partner?.partnerClose() }
    func channelWritabilityChanged(context: ChannelHandlerContext) {
        if context.channel.isWritable { partner?.partnerBecameWritable() }
    }
    func read(context: ChannelHandlerContext) {
        if let p = partner, p.partnerWritable { context.read() } else { pendingRead = true }
    }
}

final class SshLink {
    let channel: Channel
    let handler: NIOSSHHandler
    var forwards: [Channel] = []
    init(channel: Channel, handler: NIOSSHHandler) {
        self.channel = channel
        self.handler = handler
    }

    func close() {
        for f in forwards { f.close(promise: nil) }
        forwards = []
        channel.close(promise: nil)
    }
}

// MARK: - TLS to the Mac

func pinOf(_ trust: sec_trust_t) -> String? {
    let t = sec_trust_copy_ref(trust).takeRetainedValue()
    guard let chain = SecTrustCopyCertificateChain(t) as? [SecCertificate], let leaf = chain.first else { return nil }
    let der = SecCertificateCopyData(leaf) as Data
    return Data(SHA256.hash(data: der)).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

final class TlsForward {
    let queue = DispatchQueue(label: "app.cavvy.link.tls")
    let pin: String
    let port: UInt16
    var host: String = ""
    var listener: NWListener?
    var connections: [NWConnection] = []
    var wrongCert = false
    var localDenied = false

    init(pin: String, port: UInt16) {
        self.pin = pin
        self.port = port
    }

    func parameters() -> NWParameters {
        let tls = NWProtocolTLS.Options()
        let pin = self.pin
        sec_protocol_options_set_verify_block(tls.securityProtocolOptions, { [weak self] _, trust, complete in
            let ok = pinOf(trust) == pin
            if !ok { self?.wrongCert = true }
            complete(ok)
        }, queue)
        let tcp = NWProtocolTCP.Options()
        tcp.connectionTimeout = 8
        tcp.enableKeepalive = true
        return NWParameters(tls: tls, tcp: tcp)
    }

    /// The first of `hosts` that answers with the right certificate. All are tried at once: an address the Mac had
    /// on another network gets no answer until the timeout, and mustn't hold up the one it has now.
    func probe(_ hosts: [String], timeoutMs: Int) async throws -> String {
        let found: String? = await withCheckedContinuation { (k: CheckedContinuation<String?, Never>) in
            // Everything below runs on `queue`, the connections' callbacks too.
            queue.async {
                var settled = false
                var left = hosts.count
                var tries: [NWConnection] = []
                let settle = { (h: String?) in
                    if settled { return }
                    settled = true
                    tries.forEach { $0.cancel() }
                    k.resume(returning: h)
                }
                for h in hosts {
                    let c = NWConnection(host: NWEndpoint.Host(h), port: NWEndpoint.Port(rawValue: self.port)!, using: self.parameters())
                    tries.append(c)
                    var over = false
                    c.stateUpdateHandler = { state in
                        switch state {
                        case .ready: settle(h)
                        case .failed, .cancelled:
                            if over { return }
                            over = true
                            left -= 1
                            if left == 0 { settle(nil) }
                        case .waiting(let e):
                            // The phone hasn't been allowed onto the local network: it waits for the user's answer.
                            if case .dns(let code) = e, code == DNSServiceErrorType(kDNSServiceErr_PolicyDenied) { self.localDenied = true }
                        default: break
                        }
                    }
                    c.start(queue: self.queue)
                }
                if hosts.isEmpty { settle(nil) }
                self.queue.asyncAfter(deadline: .now() + .milliseconds(timeoutMs)) { settle(nil) }
            }
        }
        if let found { return found }
        if wrongCert { throw linkError("wrong-certificate", "Something else answered at the Mac's address.") }
        if localDenied { throw linkError("local-network", "Cavvy isn't allowed on the local network.") }
        throw linkError("unreachable", "Can't reach the Mac.")
    }

    func start(hosts: [String], timeoutMs: Int) async throws -> Int {
        host = try await probe(hosts, timeoutMs: timeoutMs)
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
        let l = try NWListener(using: params)
        listener = l
        l.newConnectionHandler = { [weak self] inbound in self?.accept(inbound) }
        return try await withCheckedThrowingContinuation { (k: CheckedContinuation<Int, Error>) in
            var settled = false
            l.stateUpdateHandler = { state in
                guard !settled else { return }
                switch state {
                case .ready:
                    settled = true
                    k.resume(returning: Int(l.port?.rawValue ?? 0))
                case .failed(let e):
                    settled = true
                    k.resume(throwing: linkError("unreachable", "Couldn't open a local port: \(e)"))
                default: break
                }
            }
            l.start(queue: queue)
        }
    }

    private func accept(_ inbound: NWConnection) {
        let outbound = NWConnection(host: NWEndpoint.Host(host), port: NWEndpoint.Port(rawValue: port)!, using: parameters())
        connections.append(contentsOf: [inbound, outbound])
        let closeBoth = { [weak self] in
            inbound.cancel()
            outbound.cancel()
            self?.connections.removeAll { $0 === inbound || $0 === outbound }
        }
        outbound.stateUpdateHandler = { state in
            switch state {
            case .ready:
                Self.pipe(inbound, outbound, closeBoth)
                Self.pipe(outbound, inbound, closeBoth)
            case .failed, .cancelled: closeBoth()
            default: break
            }
        }
        inbound.stateUpdateHandler = { state in
            if case .failed = state { closeBoth() }
        }
        inbound.start(queue: queue)
        outbound.start(queue: queue)
    }

    static func pipe(_ from: NWConnection, _ to: NWConnection, _ close: @escaping () -> Void) {
        from.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, complete, error in
            if let data, !data.isEmpty {
                to.send(content: data, completion: .contentProcessed { e in
                    if e != nil { return close() }
                    if complete { return close() }
                    pipe(from, to, close)
                })
                return
            }
            if complete || error != nil { return close() }
            pipe(from, to, close)
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil
        for c in connections { c.cancel() }
        connections = []
    }
}

// MARK: - The module

public class CavvyLinkModule: Module {
    private let group = MultiThreadedEventLoopGroup(numberOfThreads: 1)
    private var ssh: [String: SshLink] = [:]
    private var tls: [String: TlsForward] = [:]
    private let lock = NSLock()

    private func link(_ id: String) -> SshLink? {
        lock.lock()
        defer { lock.unlock() }
        return ssh[id]
    }

    public func definition() -> ModuleDefinition {
        Name("CavvyLink")
        Events("closed")

        AsyncFunction("publicKey") { () throws -> String in
            try PhoneKey.publicLine()
        }

        AsyncFunction("sshConnect") { (id: String, host: String, port: Int, user: String, hostKeys: [String], timeoutMs: Int) async throws in
            if let l = self.link(id), l.channel.isActive { return }
            let key = NIOSSHPrivateKey(ed25519Key: try PhoneKey.load())
            let auth = KeyAuth(user: user, key: key)
            let check = HostCheck(lines: hostKeys)
            let loop = self.group.next()
            let authed = loop.makePromise(of: Void.self)
            let bootstrap = ClientBootstrap(group: loop)
                .connectTimeout(.milliseconds(Int64(timeoutMs)))
                .channelOption(ChannelOptions.socket(SocketOptionLevel(IPPROTO_TCP), TCP_NODELAY), value: 1)
                .channelOption(ChannelOptions.socket(SocketOptionLevel(SOL_SOCKET), SO_KEEPALIVE), value: 1)
                .channelInitializer { channel in
                    channel.eventLoop.makeCompletedFuture {
                        try channel.pipeline.syncOperations.addHandlers([
                            NIOSSHHandler(role: .client(.init(userAuthDelegate: auth, serverAuthDelegate: check)), allocator: channel.allocator, inboundChildChannelInitializer: nil),
                            AuthWatch(done: authed),
                        ])
                    }
                }
            let channel: Channel
            do {
                channel = try await bootstrap.connect(host: host, port: port).get()
            } catch {
                throw linkError("unreachable", "Can't reach \(host): \(error)")
            }
            let timeout = loop.scheduleTask(in: .milliseconds(Int64(timeoutMs))) { authed.fail(linkError("timeout", "No answer in time.")) }
            do {
                try await authed.futureResult.get()
                timeout.cancel()
            } catch {
                timeout.cancel()
                channel.close(promise: nil)
                if check.mismatch { throw linkError("host-key-changed", "The server's identity changed.") }
                if auth.refused { throw linkError("refused-key", "The server didn't take this phone's key.") }
                if let e = error as? Exception { throw e }
                throw linkError("unreachable", "The connection closed: \(error)")
            }
            let handler = try await channel.pipeline.handler(type: NIOSSHHandler.self).get()
            let l = SshLink(channel: channel, handler: handler)
            self.lock.lock()
            self.ssh[id]?.close()
            self.ssh[id] = l
            self.lock.unlock()
            channel.closeFuture.whenComplete { [weak self] _ in
                guard let self else { return }
                self.lock.lock()
                let current = self.ssh[id] === l
                if current { self.ssh[id] = nil }
                self.lock.unlock()
                for f in l.forwards { f.close(promise: nil) }
                if current { self.sendEvent("closed", ["id": id, "reason": "closed"]) }
            }
        }

        AsyncFunction("sshExec") { (id: String, command: String, timeoutMs: Int) async throws -> [String: Any] in
            guard let l = self.link(id) else { throw linkError("closed", "Not connected.") }
            let loop = l.channel.eventLoop
            let result = loop.makePromise(of: [String: Any].self)
            let opened = loop.makePromise(of: Channel.self)
            loop.execute {
                l.handler.createChannel(opened, channelType: .session) { child, _ in
                    child.eventLoop.makeCompletedFuture {
                        try child.pipeline.syncOperations.addHandler(ExecHandler(command: command, result: result))
                    }
                }
            }
            opened.futureResult.whenFailure { result.fail($0) }
            let timer = loop.scheduleTask(in: .milliseconds(Int64(timeoutMs))) {
                result.fail(linkError("timeout", "The server didn't answer in time."))
            }
            defer { timer.cancel() }
            do {
                return try await result.futureResult.get()
            } catch let e as Exception {
                throw e
            } catch {
                throw linkError("closed", "\(error)")
            }
        }

        AsyncFunction("sshForward") { (id: String, host: String, port: Int) async throws -> Int in
            guard let l = self.link(id) else { throw linkError("closed", "Not connected.") }
            let loop = l.channel.eventLoop
            let server = try await ServerBootstrap(group: loop)
                .serverChannelOption(ChannelOptions.socket(SocketOptionLevel(SOL_SOCKET), SO_REUSEADDR), value: 1)
                .childChannelOption(ChannelOptions.autoRead, value: true)
                .childChannelInitializer { inbound in
                    let (ours, theirs) = Glue.pair()
                    let made = inbound.eventLoop.makePromise(of: Channel.self)
                    let origin = (try? SocketAddress(ipAddress: "127.0.0.1", port: 0))!
                    l.handler.createChannel(made, channelType: .directTCPIP(.init(targetHost: host, targetPort: port, originatorAddress: inbound.remoteAddress ?? origin))) { child, _ in
                        child.eventLoop.makeCompletedFuture {
                            try child.pipeline.syncOperations.addHandlers([SSHWrapper(), ours])
                        }
                    }
                    return made.futureResult.flatMap { _ in inbound.pipeline.addHandler(theirs) }
                }
                .bind(host: "127.0.0.1", port: 0)
                .get()
            l.channel.eventLoop.execute { l.forwards.append(server) }
            return server.localAddress?.port ?? 0
        }

        AsyncFunction("sshClose") { (id: String) in
            self.lock.lock()
            let l = self.ssh.removeValue(forKey: id)
            self.lock.unlock()
            l?.close()
        }

        AsyncFunction("tlsForward") { (id: String, hosts: [String], port: Int, pin: String, timeoutMs: Int) async throws -> Int in
            self.lock.lock()
            let old = self.tls.removeValue(forKey: id)
            self.lock.unlock()
            old?.stop()
            let f = TlsForward(pin: pin, port: UInt16(port))
            let local = try await f.start(hosts: hosts, timeoutMs: timeoutMs)
            self.lock.lock()
            self.tls[id] = f
            self.lock.unlock()
            return local
        }

        AsyncFunction("tlsClose") { (id: String) in
            self.lock.lock()
            let f = self.tls.removeValue(forKey: id)
            self.lock.unlock()
            f?.stop()
        }
    }
}
