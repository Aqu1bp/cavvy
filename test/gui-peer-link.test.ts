import { expect, test } from "bun:test";
import { farId, peerHome, peerServer, remotePeer } from "../src/agent/peer-address";
import { longPeerMessage } from "../gui/src/lib/format";

test("a server addresses the computer by its home name, a computer can have a server with that name", async () => {
    const { HOME_NAME } = await import("../src/server/far-peers");
    expect(HOME_NAME).toBe(peerHome(process.platform === "darwin"));
    for (const mac of [true, false]) {
        const home = mac ? "mac" : "desktop";
        expect(peerServer(home, true, mac)).toBe("");
        expect(peerServer(home, false, mac)).toBe(home);
        expect(peerServer("box", true, mac)).toBe("box");
    }
});

test("the sender is relative to the recipient, and a partial address is never local", () => {
    expect(remotePeer("box/chat")).toEqual({ on: "box", id: "chat" });
    expect(remotePeer("chat")).toBeUndefined();
    expect(farId("chat")).toBe(false);
    for (const bad of ["/chat", "box/", "/"]) {
        expect(remotePeer(bad)).toBeUndefined();
        expect(farId(bad)).toBe(true);
    }
});

test("both quoted message views fold after ten nonblank lines or 900 characters", () => {
    const lines = "x\n \n".repeat(10);
    expect(longPeerMessage(lines)).toBe(false);
    expect(longPeerMessage(lines + "y")).toBe(true);
    expect(longPeerMessage("x".repeat(900))).toBe(false);
    expect(longPeerMessage("x".repeat(901))).toBe(true);
});

test("the prompt and later quotes supply the receiving session to the sender link", async () => {
    const src = await Bun.file(new URL("../gui/src/components/TurnView.tsx", import.meta.url)).text();
    expect(src.split("<PeerQuote ").length).toBe(3);
    expect(src).toContain("<PeerQuote from={from} in={p.sessionId}");
    expect(src).toContain("<PeerQuote from={m().from} in={p.state.id}");
    expect(src).toContain("senderSession(p.from.id, here,");
    expect(src).toContain('aria-label={`Message from ${from()}`}');
});
