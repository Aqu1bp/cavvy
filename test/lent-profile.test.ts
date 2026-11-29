// The profile a server's sessions use in this Mac's browser is that server entry's own: a server removed and another
// added under its name starts with no cookies; one put back with Undo keeps them.
import { expect, test } from "bun:test";
import { lentProfile } from "../src/server/runtime";
import { draftServer, removeServer, saveServer } from "../src/servers/store";

test("a lent browser's profile follows the server entry, not its name", async () => {
    expect(lentProfile("pf")).toBe("server:pf");
    saveServer(draftServer({ name: "pf", destination: "me@old.example.com" }));
    const first = lentProfile("pf");
    expect(first).toStartWith("server:pf:");
    // Removed, then put back (Undo): the same entry, the same profile.
    saveServer(removeServer("pf"));
    expect(lentProfile("pf")).toBe(first);
    // Removed for good, and another server added under the name: a profile of its own.
    removeServer("pf");
    await Bun.sleep(5);
    saveServer(draftServer({ name: "pf", destination: "me@new.example.com" }));
    expect(lentProfile("pf")).toStartWith("server:pf:");
    expect(lentProfile("pf")).not.toBe(first);
    removeServer("pf");
});
