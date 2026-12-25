/** A host only this machine, or its own network, can reach. */
export function localHost(host: string): boolean {
    const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    // An address written out in IPv6: loopback, the private and link-local ranges, and any IPv4 address in IPv6
    // clothes (`::ffff:…`), which could be a local one. (A name can start with these letters too, so only here.)
    if (h.includes(":")) return h === "::" || h === "::1" || /^f[cde]/.test(h) || h.startsWith("::ffff:");
    if (/\.(local|localhost|localdomain|internal|lan|home\.arpa)$/.test(h) || h === "localhost" || !h.includes(".")) return true;
    // Loopback, private, link-local, and the range private networks between machines use (100.64/10).
    return /^(0\.|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h);
}
