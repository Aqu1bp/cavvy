import { expect, test } from "bun:test";
import { commandItems, completionEdit, completionToken, createCompletions, mentionItems, narrowMentions, type CompletionSource, type MenuItem, type MenuStatus } from "../gui/src/lib/completions";

const skill = { name: "pdf", description: "Read a PDF", skill: true };
const tasks = [{ title: "Fix menu" }];
const resources = [{ server: "docs", uri: "guide", name: "Guide", mention: "docs:guide" }];

test("files, tasks and resources share the twelve rows", () => {
    const paths = Array.from({ length: 12 }, (_, i) => "src/main" + i);
    const rows = mentionItems("ma", paths, tasks, resources);
    expect(rows).toHaveLength(12);
    expect(rows[4]).toEqual({ kind: "task", task: tasks[0]! });
    expect(rows.at(-1)).toEqual({ kind: "resource", res: resources[0]! });
    expect(mentionItems("docs:g", paths, tasks, resources)[0]?.kind).toBe("resource");
    expect(mentionItems("menu", paths, tasks, resources)[0]?.kind).toBe("task");
    expect(narrowMentions(completionToken("@main3", 6)!, rows).map((r) => r.kind)).toEqual(["file", "task", "resource"]);
    expect(narrowMentions(completionToken("@Fix m", 6)!, rows).map((r) => r.kind)).toEqual(["task"]);
});

test("insertion preserves the suffix and caret, including quoted folders and UTF-16 offsets", () => {
    function put(before: string, item: MenuItem) {
        const cursor = before.indexOf("|"), text = before.replace("|", "");
        const t = completionToken(text, cursor)!;
        const { insert, at } = completionEdit(item, t, text);
        const next = text.slice(0, t.start) + insert + text.slice(t.end);
        return next.slice(0, at) + "|" + next.slice(at);
    }
    expect(put("📎 @so| next", { kind: "file", path: "some file" })).toBe('📎 @"some file" |next');
    expect(put("see @fo| please", { kind: "file", path: "foo.ts" })).toBe("see @foo.ts |please");
    expect(put("see @fo|\nplease", { kind: "file", path: "foo.ts" })).toBe("see @foo.ts |\nplease");
    expect(put("@ma|", { kind: "file", path: "main.ts" })).toBe("@main.ts |");
    expect(put("@d|", { kind: "file", path: "docs/" })).toBe("@docs/|");
    expect(put("@d|", { kind: "file", path: "my docs/" })).toBe('@"my docs/|"');
    expect(put('@"my docs/in|"', { kind: "file", path: "my docs/index.ts" })).toBe('@"my docs/index.ts" |');
    expect(put("@file|", { kind: "file", path: "a\tb" })).toBe('@"a\tb" |');
    expect(put("See @do|", { kind: "resource", res: resources[0]! })).toBe("See @docs:guide |");
    expect(put("Start @Fix m|", { kind: "task", task: tasks[0]! })).toBe('Start @"Fix menu" |');
    expect(put("🧰 $pd|now", { kind: "command", cmd: skill, mention: true })).toBe("🧰 $pdf |now");
    expect(put("/p|df", { kind: "command", cmd: skill })).toBe("/pdf |");
    for (const text of ["email@example", "dir @src/a/b ", "$HOME", "a $pdf ", "a /help"]) expect(completionToken(text, text.length)).toBeUndefined();
    for (const text of ["/pdf", "a $pdf"]) expect(commandItems(completionToken(text, text.length)!, [skill])).toEqual([]);
});

function fixture() {
    const replies: { items: MenuItem[]; status?: MenuStatus }[] = [];
    const source: CompletionSource = { key: "a", remote: true, files: async () => [], tasks: async () => [] };
    const menu = createCompletions({ mode: "pace", show: (r) => replies.push(r) });
    const ask = (text: string) => menu.update(completionToken(text, text.length));
    return { replies, source, menu, ask, latest: () => replies.at(-1)! };
}

test("changing machines with the same path and text retires every old answer", async () => {
    const { menu, source, latest } = fixture();
    const old = Promise.withResolvers<string[]>();
    const token = completionToken("@src", 4)!;
    menu.connect({ ...source, files: () => old.promise });
    menu.update(token);
    menu.connect({ ...source, key: "b", files: async () => ["new.ts"] });
    menu.update(token);
    await Bun.sleep(0);
    expect(latest().items).toEqual([{ kind: "file", path: "new.ts" }]);
    old.resolve(["old.ts"]);
    await Bun.sleep(0);
    expect(latest().items).toEqual([{ kind: "file", path: "new.ts" }]);
    menu.dispose();
});

test("one command lookup during a burst and no callback after closing", async () => {
    const { menu, source, replies, latest, ask } = fixture();
    let calls = 0;
    const list = Promise.withResolvers<(typeof skill)[]>();
    menu.connect({ ...source, commands: () => (calls++, list.promise) });
    for (const text of ["$", "$p", "$pd"]) ask(text);
    expect(calls).toBe(1);
    list.resolve([skill]);
    await Bun.sleep(0);
    expect(latest().items).toEqual([{ kind: "command", cmd: skill, mention: true }]);
    const pending = Promise.withResolvers<string[]>();
    menu.connect({ ...source, key: "b", files: () => pending.promise });
    ask("@p");
    const n = replies.length;
    menu.dispose();
    pending.resolve(["late.ts"]);
    await Bun.sleep(0);
    expect(replies).toHaveLength(n);
});

test("a failed file search can recover, and old servers without tasks still offer files", async () => {
    const { menu, source, latest, ask } = fixture();
    menu.connect({ ...source, files: async (q) => q === "x" ? Promise.reject(Error()) : ["yes"], tasks: async () => { throw Error("unsupported"); } });
    ask("@x");
    await Bun.sleep(0);
    expect(latest().status).toBe("error");
    ask("@y");
    await Bun.sleep(0);
    expect(latest().items).toEqual([{ kind: "file", path: "yes" }]);
    menu.dispose();
});

test("a burst keeps the latest query moving even when the first answer is held", async () => {
    const { menu, source, ask, latest } = fixture();
    const held = Promise.withResolvers<string[]>(), last = Promise.withResolvers<void>();
    const requests: string[] = [];
    menu.connect({ ...source, files: async (query) => {
        requests.push(query);
        if (!query) return held.promise;
        if (query === "auth") last.resolve();
        return [query];
    } });
    try {
        for (const text of ["@", "@a", "@au", "@aut", "@auth"]) ask(text);
        expect(requests).toEqual([""]);
        await last.promise;
        expect(requests).toEqual(["", "auth"]);
        held.resolve(["late"]);
        await Bun.sleep(0);
        expect(latest().items).toEqual([{ kind: "file", path: "auth" }]);
    } finally { held.resolve([]); menu.dispose(); }
});

test("an expired command list is refreshed, even after the previous menu closed", async () => {
    const cache = new Map([["a", { list: [skill], at: Date.now() - 60_000 }]]);
    const items: MenuItem[][] = [];
    const { source } = fixture();
    const menu = createCompletions({ mode: "pace", cache, show: (r) => items.push(r.items) });
    const fresh = { ...skill, name: "read" };
    menu.connect({ ...source, commands: async () => [fresh] });
    menu.update(completionToken("$", 1));
    expect(items.at(-1)).toEqual([]);
    await Bun.sleep(0);
    expect(items.at(-1)).toEqual([{ kind: "command", cmd: fresh, mention: true }]);
    menu.dispose();
});
