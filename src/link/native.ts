// iroh, the library that connects a phone to this machine from anywhere (docs/mobile.md): QUIC between two keys, over
// a direct path where one opens, through a relay that can't read it where none does.
//
// One native file for each platform, picked where Cavvy is compiled (`bun build --target` settles process.platform and
// arch), so a build carries only its own. Loaded the first time a phone is paired or shown a code: a Cavvy with no
// phone never reads it.

export interface EndpointId {
    toString(): string;
}
export interface EndpointAddr {
    relayUrl(): string | null;
    directAddresses(): string[];
}
export interface SendStream {
    writeAll(buf: Uint8Array): Promise<void>;
    finish(): Promise<void>;
    reset(code: bigint): Promise<void>;
    /** Among this connection's streams: a higher one's bytes go first (0 when not said). */
    setPriority(priority: number): Promise<void>;
}
export interface RecvStream {
    /** At most this many bytes, as soon as there are any; none once the other end has finished. */
    read(max: number): Promise<Uint8Array>;
    stop(code: bigint): Promise<void>;
}
export interface BiStream {
    readonly send: SendStream;
    readonly recv: RecvStream;
}
export interface Connection {
    alpn(): Uint8Array;
    remoteId(): EndpointId;
    openBi(): Promise<BiStream>;
    acceptBi(): Promise<BiStream>;
    closed(): Promise<string>;
    close(code: bigint, reason: Uint8Array): void;
    setMaxConcurrentBiStreams(n: bigint): void;
}
export interface Incoming {
    accept(): Promise<{ connect(): Promise<Connection> }>;
    refuse(): Promise<void>;
}
export interface Endpoint {
    id(): EndpointId;
    addr(): EndpointAddr;
    online(): Promise<void>;
    networkChange(): Promise<void>;
    connect(addr: EndpointAddr, alpn: Uint8Array): Promise<Connection>;
    acceptNext(): Promise<Incoming | null>;
    close(): Promise<void>;
}
interface EndpointBuilder {
    secretKey(bytes: Uint8Array): void;
    alpns(alpns: Uint8Array[]): void;
    relayMode(mode: unknown): void;
    bindAddr(addr: string): void;
    bind(): Promise<Endpoint>;
}
export interface Iroh {
    Endpoint: { builder(): EndpointBuilder };
    EndpointId: { fromString(s: string): EndpointId };
    EndpointAddr: new (id: EndpointId, relay?: string | null, addresses?: string[] | null) => EndpointAddr;
    RelayMode: { customFromUrls(urls: string[]): unknown; disabled(): unknown };
    SecretKey: { fromBytes(b: Uint8Array): { public(): EndpointId } };
    presetMinimal(b: EndpointBuilder): void;
    presetN0(b: EndpointBuilder): void;
    presetN0DisableRelay(b: EndpointBuilder): void;
}

/** iroh for this machine, or why there's none: Cavvy still runs, without phones. */
export function loadIroh(): Iroh {
    try {
        if (process.platform === "darwin" && process.arch === "arm64") return require("@number0/iroh-darwin-arm64") as Iroh;
        if (process.platform === "darwin" && process.arch === "x64") return require("@number0/iroh-darwin-x64") as Iroh;
        if (process.platform === "linux" && process.arch === "x64") return require("@number0/iroh-linux-x64-gnu") as Iroh;
        if (process.platform === "linux" && process.arch === "arm64") return require("@number0/iroh-linux-arm64-gnu") as Iroh;
    } catch (e) {
        throw new Error(`Phones can't connect to this machine: ${(e as Error).message.split("\n")[0]}`);
    }
    throw new Error("Phones can't connect to this kind of machine yet.");
}
