import type { SessionHistoryMethods } from "../protocol";
import { num, str, optId, flag } from "./args";
import { newSessionId } from "../../agent/session";
import { forkTitle } from "../../agent/fork";
import { redact } from "../../util/redact";
import type { HandlersFor } from "./handler";

export const sessionHistory = {
    // The Rewind dialog opening, or a prompt picked in it: an idle compaction stops, so what it shows can still be rewound to.
    async "session.rewindTargets"(engine, client, p) {
        const rt = engine.runtime(p.id);
        if (rt.compactingWhileIdle) await rt.yieldIdleCompaction();
        await rt.transcript.allTurns();
        await rt.rewinds.settled();
        return rt.rewinds.targets();
    },
    async "session.rewindCanUndo"(engine, client, p) {
        return engine.runtime(p.id).rewinds.canUndo();
    },
    async "session.rewindPlan"(engine, client, p) {
        const rt = engine.runtime(p.id);
        if (rt.compactingWhileIdle) await rt.yieldIdleCompaction();
        await rt.transcript.allTurns();
        return rt.rewinds.plan(num(p.index, -1), engine.workingFolders(rt));
    },
    async "session.rewind"(engine, client, p) {
        const rt = engine.runtime(p.id);
        await rt.yieldIdleCompaction();
        await rt.transcript.allTurns();
        return rt.rewinds.rewind(num(p.index, -1), str(p.planId, "planId"), flag(p.code, "code"), flag(p.conversation, "conversation"), engine.workingFolders(rt));
    },
    async "session.rewindUndo"(engine, client, p) {
        return engine.runtime(p.id).rewinds.undo(optId(p.undo, "undo"));
    },
    async "session.fork"(engine, client, p) {
        const original = engine.runtime(p.id);
        const text = str(p.text, "text");
        const turn = str(p.turn, "turn");
        // As much as an open asks for: all of a long conversation's turns was 4,949 sent at once.
        const last = typeof p.last === "number" && Number.isInteger(p.last) && p.last >= 0 ? p.last : undefined;
        const budget = typeof p.budget === "number" && p.budget > 0 ? p.budget : undefined;
        // Shown at once (`soon`), from the turns the window was sent, while it's made: a 100,000-item session's
        // copy takes 1.5-3 s. Checked first, so what can't be forked is said now; the window opens it, which
        // waits until it's made (handle).
        if (p.soon === true && original.rewinds.hasTurn(turn)) {
            original.rewinds.canFork(p.index, text, turn, true);
            const id = newSessionId();
            const named = original.title ?? original.firstPrompt() ?? "";
            const createdAt = Date.now();
            const preview = original.transcript.forkPreview(turn, { id, title: forkTitle(named), named: redact(named).replace(/\s+/g, " ").trim().slice(0, 120) || "(untitled)", createdAt }, last, budget, p.fold === true);
            if (preview) {
                engine.forkSession(original, p.index, text, turn, id, createdAt).catch(() => undefined);
                return preview;
            }
        }
        const rt = await engine.forkSession(original, p.index, text, turn);
        engine.watch(client, rt.id);
        return await rt.transcript.snapshotSoon(last, budget, p.fold === true);
    },
} satisfies HandlersFor<keyof SessionHistoryMethods>;
