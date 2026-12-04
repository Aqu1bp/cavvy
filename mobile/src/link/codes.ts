// What the phone reads before it connects: the pairing link a Mac shows, and the
// line a server's phone script prints. Pure, so tests run them without a phone.

/** A Mac's pairing link: `cavvy://pair?v=1&n=<name>&h=<hosts>&p=<port>&f=<certificate SHA-256>&c=<one-time code>`. */
export interface Code {
    name: string;
    hosts: string[];
    port: number;
    pin: string;
    code: string;
}

export function readCode(url: string): Code | undefined {
    const m = /^cavvy:\/\/pair\?(.+)$/.exec(url.trim());
    if (!m) return undefined;
    const q = new Map(m[1]!.split("&").map((kv) => {
        const i = kv.indexOf("=");
        return [decodeURIComponent(kv.slice(0, i)), decodeURIComponent(kv.slice(i + 1).replace(/\+/g, " "))] as const;
    }));
    const port = Number(q.get("p"));
    const hosts = (q.get("h") ?? "").split(",").filter((h) => /^[A-Za-z0-9.:-]{1,253}$/.test(h));
    const pin = q.get("f") ?? "";
    const code = q.get("c") ?? "";
    if (q.get("v") !== "1" || !hosts.length || !Number.isInteger(port) || port < 1 || port > 65535 || !/^[A-Za-z0-9_-]{40,46}$/.test(pin) || !/^[A-Za-z0-9_-]{16,64}$/.test(code)) return undefined;
    return { name: (q.get("n") || "Mac").slice(0, 60), hosts, port, pin, code };
}

/** The server's `pair={json}` line: a one-time code for Cavvy there, and the port it listens on. */
export interface Pairing {
    code: string;
    port: number;
    protocol?: number;
}

export function readPairing(stdout: string): Pairing | undefined {
    const line = stdout.split("\n").find((l) => l.startsWith("pair="));
    if (!line) return undefined;
    try {
        const p = JSON.parse(line.slice(5)) as Record<string, unknown>;
        if (typeof p.code !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(p.code)) return undefined;
        if (typeof p.port !== "number" || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535) return undefined;
        return { code: p.code, port: p.port, protocol: typeof p.protocol === "number" ? p.protocol : undefined };
    } catch {
        return undefined;
    }
}
