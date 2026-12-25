// What a permission prompt offers (src/permissions/choices.ts), the same in both apps.
import { afterAll, expect, test } from "bun:test";
import { isolate } from "./helpers/isolate";
import type { Decision } from "../src/permissions/checker";

const { cleanup } = isolate();
afterAll(cleanup);
const { permissionAnswer, permissionChoices } = await import("../src/permissions/choices");
const ask = (d: Partial<Decision> = {}): Decision => ({ behavior: "ask", ...d }) as Decision;
const offered = (name: string, category: string, d: Partial<Decision>) => permissionChoices({ name, category }, ask(d));

test("each kind of call names what its rule would cover, and how long it's kept", () => {
    expect(offered("Bash", "execute", { suggestions: ["Bash(git log:*)", "Bash(ls)"] }).always).toMatchObject({ covers: "commands", name: "git log, ls", scope: "local" });
    expect(offered("Edit", "edit", { suggestions: ["Edit(//tmp/a/**)"] }).always).toMatchObject({ covers: "edits", name: "/tmp/a", scope: "session" });
    expect(offered("Read", "read", { suggestions: ["Read(//tmp/a/**)"] }).always).toMatchObject({ covers: "reads", name: "/tmp/a", scope: "session" });
    expect(offered("WebFetch", "network", { suggestions: ["WebFetch(domain:example.com)"] }).always).toMatchObject({ covers: "site", name: "example.com" });
    expect(offered("GitPush", "execute", { suggestions: ["GitPush"] }).always).toMatchObject({ covers: "tool", name: "GitPush" });
    expect(offered("ComputerAct", "execute", { suggestions: ["ComputerAct"] }).always).toBeUndefined();
    expect(offered("ComputerAct", "execute", { suggestions: ["ComputerAct"], grant: { label: "Notes" } }).always).toMatchObject({ covers: "app", name: "Notes" });
});

test("no rule is offered for what has to be asked about each time", () => {
    for (const d of [{ dangerous: true }, { sensitive: ".env" }, { listedHosts: ["example.com"] }, { everyTime: true }]) expect(offered("Bash", "execute", { suggestions: ["Bash(cat:*)"], ...d }).always).toBeUndefined();
    expect(offered("Workflow", "other", { suggestions: ["Workflow"] }).always).toBeUndefined();
});

test("a choice allows what it said, and one that wasn't offered allows nothing", () => {
    const edits = offered("Edit", "edit", { offerAcceptEdits: true, suggestions: ["Edit(//tmp/a/**)"] });
    expect(edits).toMatchObject({ acceptEdits: true, always: undefined });
    expect(permissionAnswer("session-edits", edits)).toEqual({ allow: true, setMode: "acceptEdits" });
    expect(permissionAnswer("always", edits)).toEqual({ allow: false });
    const bash = offered("Bash", "execute", { suggestions: ["Bash(ls)"], grant: { label: "ls" } });
    expect(permissionAnswer("always", bash)).toEqual({ allow: true, rules: ["Bash(ls)"], scope: "local" });
    expect(permissionAnswer("session", bash)).toEqual({ allow: true, grant: true });
    expect(permissionAnswer(undefined, bash)).toEqual({ allow: false });
    expect(permissionAnswer("session", edits)).toEqual({ allow: false });
    expect(permissionAnswer("session-edits", bash)).toEqual({ allow: false });
});
