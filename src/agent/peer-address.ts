// A sender is named from the receiving chat's machine, regardless of where the reader opened it.

/** Even an incomplete remote address must never be tried as a local session id. */
export const farId = (id: string) => id.includes("/");

export function remotePeer(id: string): { on: string; id: string } | undefined {
    const at = id.indexOf("/");
    if (at <= 0 || at === id.length - 1) return undefined;
    return { on: id.slice(0, at), id: id.slice(at + 1) };
}

export const peerHome = (mac: boolean) => mac ? "mac" : "desktop";

/** A computer names its servers. Only a server uses the home name to address that computer. */
export function peerServer(name: string, fromServer: boolean, mac: boolean): string {
    return fromServer && name === peerHome(mac) ? "" : name;
}
