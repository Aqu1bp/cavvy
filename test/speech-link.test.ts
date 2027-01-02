import { expect, test } from "bun:test";
import { loadIroh, type BiStream } from "../src/link/native";
import { directSpeech, speechAddress, speechFrame, SPEECH_ALPN } from "../src/link/speech";

test("paired audio only advertises a direct private interface, loopback only in isolated tests", () => {
    for (const addr of ["10.0.2.3:1", "172.16.1.3:100", "172.31.9.8:65535", "192.168.1.9:456", "169.254.1.2:1200"]) {
        expect(speechAddress(addr)).toBe(true);
        expect(speechAddress(addr, true)).toBe(false);
    }
    for (const addr of ["192.0.2.22:1111", "127.0.0.1:321", "192.168.1.1:0", "192.168.2.1:2:3", "192.168.1.4:99999",
        "172.32.1.2:90", "172.15.1.2:90", "10.0.0.256:12", "10.0.0.1", "example.net:9000", "http://10.0.0.1:8"]) {
        expect(speechAddress(addr)).toBe(false);
    }
    expect(speechAddress("127.0.0.1:321", true)).toBe(true);
});

test("the audio reader does not trust a length or assume a read contains a complete frame", async () => {
    const read = (input: number[]) => {
        const data = Buffer.from(input);
        let at = 0;
        return { recv: { read: async () => data.subarray(at, ++at) } } as unknown as BiStream;
    };
    const split = read([3, 0, 0, 0, 4, 5, 6, 0, 0, 0, 0]);
    expect(await speechFrame(split, 3)).toEqual(Buffer.from([4, 5, 6]));
    expect(await speechFrame(split, 3)).toHaveLength(0);
    await expect(speechFrame(read([0, 0, 0, 128]), 800000)).rejects.toThrow("Oversized");
    await expect(speechFrame(read([4, 0, 0, 0, 1, 2]), 4)).rejects.toThrow("Incomplete");
});

for (const [path, description] of [
    ["paired", "a paired offer accepts exactly its ephemeral peer without a relay"],
    ["wrongPeer", "a different endpoint cannot start the recognizer"],
    ["revoked", "revoking permission closes an established speech stream while the reader is waiting"],
    ["missing", "the Mac reports a missing model before accepting any audio"],
] as const) {
    test(description, async () => {
        const authorized = path !== "wrongPeer";
        const iroh = loadIroh();
        const b = iroh.Endpoint.builder();
        iroh.presetMinimal(b);
        b.relayMode(iroh.RelayMode.disabled());
        b.bindAddr("127.0.0.1:0");
        const phone = await b.bind();
        const stop = new AbortController();
        let called = false, received = "", reading = false;
        const { promise: dial, resolve } = Promise.withResolvers<{ id: string; addresses: string[] }>();
        const exchange = directSpeech({
            iroh, stop, peer: authorized ? phone.id().toString() : "0".repeat(64), folder: "fixture", local: true,
            offer: async (value) => {
                if (!value.ok) throw new Error(value.why);
                resolve(value);
            },
            decode: path === "missing" ? undefined : async (s, folder) => {
                called = true;
                expect(folder).toBe("fixture");
                const echo = await speechFrame(s, 4);
                if (path === "revoked") {
                    const more = s.recv.read(1);
                    reading = true;
                    await Promise.all([more, s.send.writeAll(echo)]);
                } else {
                    await s.send.writeAll(echo);
                    await s.send.finish();
                    await s.recv.read(1);
                }
            },
        });
        try {
            const offer = await dial;
            expect(offer.addresses.every((a) => speechAddress(a, true))).toBe(true);
            expect(offer.id).not.toBe(phone.id().toString());
            const addr = new iroh.EndpointAddr(iroh.EndpointId.fromString(offer.id), null, offer.addresses);
            const c = await phone.connect(addr, Buffer.from(SPEECH_ALPN));
            try {
                const s = await c.openBi();
                const input = path === "missing"
                    ? JSON.stringify({ language: "auto", compact: false, quiet: false })
                    : "AB";
                const data = Buffer.from(input);
                const header = Buffer.alloc(4);
                header.writeUInt32LE(data.length);
                await s.send.writeAll(Buffer.concat([header, data]));
                while (received.length < 100) {
                    const part = await s.recv.read(100);
                    if (!part.length) break;
                    received += Buffer.from(part).toString();
                    if (path === "revoked" && received === "AB") {
                        stop.abort();
                        break;
                    }
                }
                if (path === "revoked") await c.closed();
                else await s.send.finish();
            } catch (error) {
                if (authorized) throw error;
            }
            await exchange;
            expect(called).toBe(path === "paired" || path === "revoked");
            if (path === "revoked") expect(reading).toBe(true);
            if (path === "missing") expect(JSON.parse(received)).toEqual({ ready: false });
            else expect(received).toBe(authorized ? "AB" : "");
        } finally {
            stop.abort();
            await phone.close();
        }
    });
}
