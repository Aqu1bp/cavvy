// A page belongs to the window, including when a turn had to be read from the store.
import { expect, test } from "bun:test";
import type { SessionState, Turn } from "../src/server/protocol";
import { isolate, tempDir } from "./helpers/isolate";

isolate();
const { Transcript } = await import("../src/server/transcript");
const { Session } = await import("../src/agent/session");

function fixture() {
    const cwd = tempDir();
    const session = Session.create(cwd, { persist: false });
    const transcript = new Transcript({
        session, cwd, epoch: "epoch", batch: () => 7, initialState: () => ({ id: "test", interactions: [] } as unknown as SessionState),
        closed: () => false, running: () => false, rewindShown: () => false, model: () => undefined,
        pendingPrompt: () => undefined, toolMeta: (c) => ({ title: c.name }), backendTurn: () => false, noteBackend() {}, op() {}, flush() {},
    }, false);
    transcript.open();
    return transcript;
}

test("a long conversation pages older text, including an edit made after the turn was stored", async () => {
    const t = fixture();
    try {
        for (let i = 0; i < 80; i++) {
            const turn: Turn = { id: String(i), status: "done", blocks: [{ t: "text", id: "b", text: String(i) }] };
            t.apply({ op: "turn", turn });
        }
        await t.openDone();
        t.apply({ op: "append", turnId: "0", blockId: "b", field: "text", text: " updated" });
        const page = t.turnsBefore("1", { count: 1 })!;
        expect(page.turns[0]!.blocks[0]).toMatchObject({ text: "0 updated" });
        page.turns[0]!.blocks.length = 0;
        expect(t.blockWhole("0", "b")).toMatchObject({ text: "0 updated" });
        expect(t.snapshot(1)).toMatchObject({ earlier: 79, seq: 7, epoch: "epoch" });
        expect(t.turnsBefore("missing", {})).toBeUndefined();
        expect(() => t.promptImages(0, -1)).toThrow("no longer in the conversation");
    } finally {
        t.dispose();
        t.ui.close();
        await t.save();
    }
});
