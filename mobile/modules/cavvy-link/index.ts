// The phone's own links to its machines, in native code: an SSH connection to
// a server (with the phone's own key, kept in the Keychain / Keystore), and a
// TLS connection to the Mac that takes only the certificate it was paired
// with. Each is offered to the app as a port on the phone's loopback, so the
// app's WebSocket and fetch reach the machine's Cavvy through it.

import { requireOptionalNativeModule, type EventSubscription } from "expo-modules-core";

export type LinkErrorCode =
    /** No answer, or the network is down. */
    | "unreachable"
    /** The server didn't take the phone's key. */
    | "refused-key"
    /** The server offered a host key the phone wasn't given. */
    | "host-key-changed"
    /** Something answered at the Mac's address with another certificate. */
    | "wrong-certificate"
    /** iOS: the phone hasn't let Cavvy onto the local network (Settings → Cavvy → Local Network). */
    | "local-network"
    | "timeout"
    | "closed";

export interface ExecResult {
    code: number;
    stdout: string;
    stderr: string;
}

interface CavvyLinkNative {
    /** The phone's SSH public key as an OpenSSH line (`ssh-ed25519 AAAA… cavvy-phone`), made the first time it's asked for. */
    publicKey(): Promise<string>;
    /** Opens (or reuses) the SSH connection `id`. `hostKeys`: OpenSSH key lines; the server's must be one of them. */
    sshConnect(id: string, host: string, port: number, user: string, hostKeys: string[], timeoutMs: number): Promise<void>;
    sshExec(id: string, command: string, timeoutMs: number): Promise<ExecResult>;
    /** A port on the phone's loopback that reaches `host:port` from the server, while the connection lasts. */
    sshForward(id: string, host: string, port: number): Promise<number>;
    sshClose(id: string): Promise<void>;
    /**
     * A port on the phone's loopback that reaches the Mac over TLS. Tries `hosts` in turn and keeps the first that
     * answers with the certificate whose SHA-256 (base64url) is `pin`.
     */
    tlsForward(id: string, hosts: string[], port: number, pin: string, timeoutMs: number): Promise<number>;
    tlsClose(id: string): Promise<void>;
    addListener(event: "closed", fn: (e: { id: string; reason: string }) => void): EventSubscription;
}

const native = requireOptionalNativeModule<CavvyLinkNative>("CavvyLink");

const missing = () => Promise.reject(Object.assign(new Error("This build has no CavvyLink"), { code: "unreachable" }));

/** The native module; a build without it (an old development client) fails each call as unreachable. */
export const Link: CavvyLinkNative =
    native ??
    ({
        publicKey: missing,
        sshConnect: missing,
        sshExec: missing,
        sshForward: missing,
        sshClose: missing,
        tlsForward: missing,
        tlsClose: missing,
        addListener: () => ({ remove() {} }),
    } as unknown as CavvyLinkNative);

export const errorCode = (e: unknown): LinkErrorCode | undefined => {
    const code = (e as { code?: string })?.code;
    return typeof code === "string" ? (code.replace(/^ERR_/, "").toLowerCase().replace(/_/g, "-") as LinkErrorCode) : undefined;
};
