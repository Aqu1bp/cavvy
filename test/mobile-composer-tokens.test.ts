// What the phone's message box reads at the caret for the list above it (mobile/src/composer/tokens.ts): a /command
// when the whole box is one, a $skill or an @mention where the caret is, as the desktop's composer reads them.

import { describe, expect, test } from "bun:test";
import { mentionText, sameToken, tokenAt } from "../mobile/src/composer/tokens";

describe("tokenAt", () => {
    test("a /command is the whole box, lowercased", () => {
        expect(tokenAt("/", 1)).toEqual({ kind: "command", query: "" });
        expect(tokenAt("/Rev", 4)).toEqual({ kind: "command", query: "rev" });
        // Past its name (arguments), or not at the start: no list.
        expect(tokenAt("/review ", 8)).toBeUndefined();
        expect(tokenAt("see /review", 11)).toBeUndefined();
    });

    test("an @mention runs from its @ to the caret", () => {
        expect(tokenAt("@", 1)).toEqual({ kind: "file", query: "", start: 0, end: 1 });
        expect(tokenAt("look at @src/au", 15)).toEqual({ kind: "file", query: "src/au", start: 8, end: 15 });
        // The caret back inside it: only what's before the caret.
        expect(tokenAt("look at @src/auth please", 12)).toEqual({ kind: "file", query: "src", start: 8, end: 12 });
        // An address isn't a mention, nor a finished one.
        expect(tokenAt("me@example.com", 14)).toBeUndefined();
        expect(tokenAt("@src/app.ts ", 12)).toBeUndefined();
        // A quoted one opens with its quote, which isn't searched for.
        expect(tokenAt('@"my', 4)).toEqual({ kind: "file", query: "my", start: 0, end: 4 });
    });

    test("a $skill is lowercase, at the caret", () => {
        expect(tokenAt("use $rev", 8)).toEqual({ kind: "skill", query: "rev", start: 4, end: 8 });
        expect(tokenAt("echo $HOME", 10)).toBeUndefined();
    });
});

test("sameToken compares what the list depends on", () => {
    expect(sameToken(tokenAt("/a", 2), tokenAt("/a", 2))).toBe(true);
    expect(sameToken(tokenAt("@a", 2), tokenAt("x @a", 4))).toBe(false);
    expect(sameToken(undefined, tokenAt("@a", 2))).toBe(false);
});

test("mentionText quotes a path with a space and leaves a folder open", () => {
    expect(mentionText({ kind: "file", path: "src/app.ts" })).toBe("@src/app.ts ");
    expect(mentionText({ kind: "file", path: "src/" })).toBe("@src/");
    expect(mentionText({ kind: "file", path: "my dir/a.ts" })).toBe('@"my dir/a.ts" ');
    expect(mentionText({ kind: "resource", res: { server: "docs", uri: "x://a", name: "a", mention: "docs:x://a" } })).toBe("@docs:x://a ");
});
