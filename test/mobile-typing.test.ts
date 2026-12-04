import { describe, expect, test } from "bun:test";
import { heldBefore, plainText, typedSince } from "../mobile/src/panes/typing";

describe("the phone's hidden keyboard input, after it was told to empty", () => {
    test("it emptied: what it holds now is all new", () => {
        expect(heldBefore("ls -la && echo done", "x", "x")).toBe("");
    });
    test("it didn't (a clear that came mid-key is dropped): only what's past what it held is new", () => {
        expect(heldBefore("ls -la && echo done", "ls -la && echo donex", "x")).toBe("ls -la && echo done");
    });
    test("it didn't, and Backspace was pressed: the key already said so, nothing more is deleted", () => {
        expect(heldBefore("ls -la", "ls -l", "Backspace")).toBe("ls -l");
    });
    test("it emptied, and the first key is the start of what it held: still new", () => {
        expect(heldBefore("ls -la", "l", "l")).toBe("");
    });
});

describe("smart punctuation", () => {
    test("dashes and curly quotes go back to what was typed", () => {
        expect(plainText("git log —oneline; echo “ok’s”")).toBe(`git log --oneline; echo "ok's"`);
    });
});

describe("what a change to the hidden input typed", () => {
    test("typed at the end of a long text: only the new part", () => {
        const long = "k".repeat(5000);
        expect(typedSince(long, long + "4.")).toEqual({ deleted: 0, typed: "4." });
    });
    test("deleted from the end, by characters: an emoji is one", () => {
        expect(typedSince("ls 👍", "ls ")).toEqual({ deleted: 1, typed: "" });
    });
    test("replaced (an edit inside it): what went and what came", () => {
        expect(typedSince("abc", "abX")).toEqual({ deleted: 1, typed: "X" });
    });
});
