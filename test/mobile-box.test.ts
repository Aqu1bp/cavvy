// What's typed while a message is on its way (mobile/core/src/composer.ts): only that stays, in the chat it went to.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { buildCore } from "../mobile/core/build";

const dir = mkdtempSync(join(tmpdir(), "cavvy-box-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let run: (js: string) => any;
beforeAll(async () => {
    const entry = join(dir, "entry.ts");
    const from = (p: string) => JSON.stringify(join(import.meta.dir, "..", p));
    writeFileSync(entry, `import ${from("mobile/core/src/shims.ts")};
import { boxFor, boxView, moveOn, stash, unstash } from ${from("mobile/core/src/composer.ts")};
Object.assign(globalThis, { boxFor, boxView, moveOn, stash, unstash, home: boxFor(undefined) });`);
    const script = readFileSync((await buildCore({ entry, outdir: dir, name: "box.js" })).path, "utf8");
    const native = new Proxy({} as Record<string, unknown>, { get: () => () => {} });
    const ctx = createContext({ native, boot: { storage: {}, name: "Phone", locale: "en-US" } });
    run = (js) => runInContext(js, ctx);
    run(script);
}, 30_000);

test("a new session's message, typed on: the rest goes to the chat it made", () => {
    run(`home.setText("say fig"); at = home.draft.capture(); home.setText("say fig and plum"); moveOn(home, at, "made")`);
    expect(run(`[home.draft.text(), boxFor("made").draft.text()].join("|")`)).toBe("| and plum");
});

test("that chat opened already, with something written in it: after that", () => {
    run(`there = boxFor("open"); there.setText("mine"); was = there.rev(); home.setText("say fig"); at = home.draft.capture(); home.setText("say fig then plum"); moveOn(home, at, "open")`);
    expect(run(`[home.draft.text(), there.draft.text(), there.rev() > was].join("|")`)).toBe("|mine\n then plum|true");
    // Nothing typed on: it's left as it is.
    run(`home.setText("say fig"); at = home.draft.capture(); moveOn(home, at, "open")`);
    expect(run(`there.draft.text()`)).toBe("mine\n then plum");
});

test("a stashed message doesn't take the place of one on its way", () => {
    run(`b = boxFor("busy"); b.setText("good morning"); stash("busy"); b.setText("go"); key = boxView("busy").stashes[0].key; b.setSending(true); unstash("busy", key)`);
    expect(run(`[b.draft.text(), b.draft.stashes().length].join("|")`)).toBe("go|1");
    run(`b.setSending(false); unstash("busy", key)`);
    expect(run(`b.draft.text()`)).toBe("good morning");
});
