// Suggestions count once, even when the tool retries or a start is interrupted.
import { expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

isolate();
const { SessionSuggestions } = await import("../src/server/session-suggestions");
const { Session } = await import("../src/agent/session");

function fixture() {
    const session = Session.create(tempDir(), { persist: false });
    const heard: string[] = [];
    const events: string[] = [];
    const suggestions = new SessionSuggestions({
        session, guest: () => false, enabled: () => true, offered: () => true, turnId: () => "turn",
        agent: () => ({ addReminder: (note) => { heard.push(note); } }),
        suggestedIn: () => [{ project: "repo", session: "other", id: "task", title: "Fix the clock", state: "pending", at: 1 }],
        setState: () => events.push("view"), suggestionsKept: () => events.push("repository"), sessionChanged: () => events.push("row"),
    });
    return { suggestions, session, events, heard };
}

test("retries don't add another card and a stale, abandoned claim becomes available again", () => {
    const { suggestions, session, events } = fixture();
    const task = { title: "Fix the editor", prompt: "Fix the editor", why: "It loses changes" };
    expect(suggestions.suggest(task, "a")).toEqual({ ok: true });
    expect(suggestions.suggest(task, "a")).toEqual({ ok: true });
    expect(suggestions.suggest(task, "b")).toHaveProperty("error");
    expect(events).toEqual(["view", "repository", "row"]);
    expect(suggestions.pendingThisTurn()).toBe(1);
    suggestions.act("a", { action: "claim" });
    expect(() => suggestions.act("a", { action: "claim" })).toThrow("already being started");
    session.setSuggestion({ ...session.suggestions.get("a")!, claimedAt: 1 });
    suggestions.settleStarting(() => undefined);
    expect(session.suggestions.get("a")?.state).toBe("pending");
    suggestions.startTurn();
    expect(suggestions.pendingThisTurn()).toBe(0);
    expect(suggestions.count).toBe(1);
});

test("a reminder is sent again only after compaction", () => {
    const { suggestions, heard } = fixture();
    suggestions.tell();
    suggestions.tell();
    expect(heard).toHaveLength(1);
    expect(heard[0]).toContain("Fix the clock");
    suggestions.compacted();
    suggestions.tell();
    expect(heard).toEqual([heard[0]!, heard[0]!]);
});
