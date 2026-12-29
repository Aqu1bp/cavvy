// The header's name for a session (state/session-row.ts sessionTitle), loaded with the app's rows and the window's
// turns mocked. An untitled long session was named after the first turn the window had, so the header and its sidebar
// row disagreed, and the header's name changed each time earlier turns were shown.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { component } from "./helpers/gui-render";

const source = readFileSync(new URL("../gui/src/state/session-row.ts", import.meta.url), "utf8").replace(/^import .*;\n/gm, "");

test("an untitled session's header shows its row's name, whichever of its turns the window has", () => {
    const app = { sessions: [{ id: "s1", title: "Turn 0: where it started" }], archived: [] as { id: string; title: string }[] };
    const rowOf = (id: string) => [...app.sessions, ...app.archived].find((r) => r.id === id);
    const sessionTitle = component(source, "sessionTitle", { rowOf, promptPreview: (s: string) => s });
    const handle = (first: string, title?: string) => ({ id: "s1", view: { state: { title }, turns: [{ prompt: { text: first } }] } });
    expect(sessionTitle(handle("Turn 96: the first of the latest"))).toBe("Turn 0: where it started");
    // More shown: the same name.
    expect(sessionTitle(handle("Turn 56: forty earlier"))).toBe("Turn 0: where it started");
    // Named: its name.
    expect(sessionTitle(handle("Turn 96", "A name"))).toBe("A name");
    // Its row not named yet (its first prompt only just sent): the prompt the window has.
    app.sessions[0]!.title = "New session";
    expect(sessionTitle(handle("Just sent"))).toBe("Just sent");
    // The phone can pass the row it already found. Archived sessions count too.
    expect(sessionTitle(handle("Newer turn"), { title: "Already listed" })).toBe("Already listed");
    app.archived.push({ id: "s1", title: "Archived" });
    app.sessions.length = 0;
    expect(sessionTitle(handle("Newer turn"))).toBe("Archived");
    // Not listed: likewise.
    expect(sessionTitle({ id: "s2", view: { state: {}, turns: [] } })).toBe("New session");
});
