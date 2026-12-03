import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { libImports } from "./helpers/gui-imports";
// What CommitDialog.tsx imports from gui/src/lib, by the names it uses; the platform's are the fixture's.
const libs = await libImports(new URL("../gui/src/components/CommitDialog.tsx", import.meta.url), ["../lib/platform", "../lib/model-name"]);

// Exercise the dialog's event handlers without a browser DOM. Signals and JSX
// are reduced to values and nodes; the component and commit callback are real.
const source = readFileSync(new URL("../gui/src/components/CommitDialog.tsx", import.meta.url), "utf8");
const compiled = new Bun.Transpiler({
    loader: "tsx",
    tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "node" } },
}).transformSync(source).replace(/^import\b.*\n/gm, "").replace("export function CommitDialog", "function CommitDialog");

type Node = { tag: unknown; props: Record<string, any>; children: unknown[] };
function node(tag: unknown, props: Record<string, any> | null, ...children: unknown[]): Node {
    return { tag, props: props ?? {}, children };
}
function find(tree: unknown, match: (node: Node) => boolean): Node | undefined {
    if (!tree || typeof tree !== "object" || !("tag" in tree)) return;
    const current = tree as Node;
    if (match(current)) return current;
    // The dialog's buttons are its footer, a prop.
    for (const child of [...current.children.flat(Infinity), current.props.footer]) {
        const found = find(child, match);
        if (found) return found;
    }
}

async function mountDialog(branch: string | undefined, o: { paths?: string[]; every?: boolean; files?: { path: string; pathToken?: string; kind?: string }[]; generated?: string; defaultBase?: string; handle?: unknown } = {}) {
    const effects: (() => unknown)[] = [];
    const calls: unknown[][] = [];
    /** What a new branch's name was asked for from (session.gitBranchName's text). */
    const named: string[] = [];
    let drafts = 0;
    const sha = "1234567890abcdef1234567890abcdef12345678";
    const request: { id: string; paths?: string[] } = { id: "session", ...(o.every ? {} : { paths: o.paths ?? ["selected.txt"] }) };
    let activeRequest: typeof request | undefined = request;
    const dependencies = {
        ...libs,
        createSignal: (initial: unknown) => {
            let value = initial;
            return [() => value, (next: unknown) => {
                value = typeof next === "function" ? next(value) : next;
            }];
        },
        createEffect: (effect: () => unknown) => effects.push(effect),
        on: (read: () => unknown, effect: (value: unknown) => unknown) => () => effect(read()),
        For: "For",
        Show: "Show",
        app: { activeId: request.id },
        handleFor: () => o.handle ?? ({}),
        rpc: { call: async (method: string, params: { text?: string }) => method === "session.gitBranchName"
            ? (named.push(params.text!), { branch: `topic/${named.length}`, model: "small" })
            : ({ repo: true, head: { branch, sha }, ...(o.defaultBase ? { defaultBase: o.defaultBase } : {}), files: o.files ?? [{ path: "selected.txt" }] }) },
        gitCommit: async (...args: unknown[]) => {
            calls.push(args);
        },
        gitCommitMessage: async () => {
            if (o.generated === undefined) throw new Error("Generating was not clicked");
            return { message: `${o.generated} ${++drafts}`, model: "small" };
        },
        commitUnavailable: () => undefined,
        commitRequest: () => activeRequest,
        setCommitRequest: (value: typeof activeRequest) => {
            activeRequest = value;
        },
        Dialog: "Dialog",
        plural: (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`,
        draftedBy: (ref: string) => ref,
        os: "macos",
        mod: "⌘",
        Spinner: "Spinner",
        Kbd: "Kbd",
        React: { Fragment: "Fragment" },
        Counts: "Counts",
        CheckIcon: "CheckIcon",
        Sparkles: "Sparkles",
        TriangleAlert: "TriangleAlert",
        dirOf: (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : ""),
        nameOf: (p: string) => p.slice(p.lastIndexOf("/") + 1),
        node,
    };
    const render = new Function(...Object.keys(dependencies), `${compiled}\nreturn CommitDialog;`)(...Object.values(dependencies));
    const tree = render();
    for (const effect of effects) await effect();
    return {
        tree: () => tree,
        calls,
        named,
        request,
        sha,
        get activeRequest() { return activeRequest; },
    };
}

for (const branch of ["main", undefined]) {
    test(`commit dialog sends its displayed ${branch ?? "detached HEAD"} snapshot`, async () => {
        const d = await mountDialog(branch);
        const tree = d.tree();
        find(tree, (n) => n.tag === "textarea")!.props.onInput({ currentTarget: { value: "feat: selected file" } });
        find(tree, (n) => n.tag === "button" && n.props.class === "btn btn-primary")!.props.onClick();
        await Promise.resolve();
        expect(d.calls).toEqual([[d.request.id, d.request.paths, "feat: selected file", branch ? { branch, detached: false } : { sha: d.sha, detached: true }, []]]);
        expect(d.activeRequest).toBeUndefined();
    });
}

test("⌘↵ in the message commits, as the button's key cap says; a plain Enter is a new line", async () => {
    const d = await mountDialog("feature");
    const tree = d.tree();
    const textarea = find(tree, (n) => n.tag === "textarea")!;
    textarea.props.onInput({ currentTarget: { value: "fix: the thing" } });
    let prevented = 0;
    const key = (extra: Record<string, unknown>) => textarea.props.onKeyDown({ key: "Enter", isComposing: false, metaKey: false, ctrlKey: false, preventDefault: () => prevented++, ...extra });
    key({});
    key({ ctrlKey: true }); // Ctrl is not the commit key on macOS.
    key({ metaKey: true, isComposing: true });
    await Promise.resolve();
    expect(d.calls).toEqual([]);
    expect(prevented).toBe(0);
    key({ metaKey: true });
    await Promise.resolve();
    expect(prevented).toBe(1);
    expect(d.calls).toEqual([[d.request.id, d.request.paths, "fix: the thing", { branch: "feature", detached: false }, []]]);
});

test("Generate replaces what was typed, and Undo puts it back, after Generate again too", async () => {
    for (const [times, undo] of [[1, false], [1, true], [2, false], [2, true]] as const) {
        const d = await mountDialog("feature", { generated: "feat: drafted" });
        const tree = d.tree();
        find(tree, (n) => n.tag === "textarea")!.props.onInput({ currentTarget: { value: "wip: my own words" } });
        const generate = find(tree, (n) => n.tag === "button" && n.children.flat(Infinity).includes("Generate message"))!;
        for (let i = 0; i < times; i++) {
            generate.props.onClick();
            for (let j = 0; j < 8; j++) await Promise.resolve();
        }
        if (undo) find(tree, (n) => n.tag === "button" && n.children.includes("Undo"))!.props.onClick();
        find(tree, (n) => n.tag === "button" && n.props.class === "btn btn-primary")!.props.onClick();
        await Promise.resolve();
        expect(d.calls[0]?.[2]).toBe(undo ? "wip: my own words" : `feat: drafted ${times}`);
    }
});

test("a file shown redacted is checked, and left out, by its handle, as the Review pane asks for it", async () => {
    const redacted = { path: "[REDACTED X].txt", pathToken: "git:one" };
    const d = await mountDialog("feature", { paths: ["selected.txt", "git:one"], files: [{ path: "selected.txt" }, redacted] });
    const tree = d.tree();
    const row = find(tree, (n) => n.tag === "For")!.children.flat(Infinity)[0] as (f: unknown) => Node;
    const box = () => find(row(redacted), (n) => n.tag === "input")!;
    expect(box().props.checked).toBe(true);
    box().props.onChange({ currentTarget: { checked: false } });
    expect(box().props.checked).toBe(false);
    find(tree, (n) => n.tag === "textarea")!.props.onInput({ currentTarget: { value: "fix: plain only" } });
    find(tree, (n) => n.tag === "button" && n.props.class === "btn btn-primary")!.props.onClick();
    await Promise.resolve();
    // Unchecked, its handle no longer goes with the commit.
    expect(d.calls).toEqual([[d.request.id, ["selected.txt"], "fix: plain only", { branch: "feature", detached: false }, []]]);
});

test("opened without a list of files (Commit in This session), it offers the uncommitted files, folders left out", async () => {
    const d = await mountDialog("main", { every: true, files: [{ path: "a.txt" }, { path: "b.txt" }, { path: "vendor", kind: "folder" }] });
    const tree = d.tree();
    find(tree, (n) => n.tag === "textarea")!.props.onInput({ currentTarget: { value: "feat: both" } });
    find(tree, (n) => n.tag === "button" && n.props.class === "btn btn-primary")!.props.onClick();
    await Promise.resolve();
    expect(d.calls).toEqual([[d.request.id, ["a.txt", "b.txt"], "feat: both", { branch: "main", detached: false }, []]]);
});

// Pinned before the dialog's rules moved to gui/src/lib: which branches warn (and so offer a new branch), and what a
// new branch is named from.
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
test("pinned: the default branch or no branch warns and can commit to a new branch; another branch commits where it is", async () => {
    const cases: [string | undefined, string | undefined, boolean][] = [
        ["main", undefined, true], ["master", undefined, true], ["develop", undefined, false], ["feature", "origin/feature", true],
        ["feature", "origin/main", false], ["main", "origin/trunk", false], ["trunk", "trunk", true], [undefined, undefined, true], [undefined, "origin/main", true],
    ];
    const seen: unknown[] = [];
    for (const [branch, defaultBase] of cases) {
        const d = await mountDialog(branch, { defaultBase });
        const tree = d.tree();
        find(tree, (n) => n.tag === "textarea")!.props.onInput({ currentTarget: { value: "feat: the change\n\nwhy" } });
        find(tree, (n) => n.tag === "input" && n.props.type === "checkbox")!.props.onChange({ currentTarget: { checked: true } });
        await tick();
        find(tree, (n) => n.tag === "button" && n.props.class === "btn btn-primary")!.props.onClick();
        await tick();
        seen.push([branch ?? "-", defaultBase ?? "-", d.named, d.calls[0]?.[5]]);
    }
    expect(seen).toEqual(cases.map(([branch, base, warns]) => [branch ?? "-", base ?? "-", ["feat: the change"], warns ? "topic/1" : undefined]));
});

test("pinned: a new branch is named from the message's subject, else the session's title, else its first prompt", async () => {
    const asks = async (message: string, handle: unknown) => {
        const d = await mountDialog("main", { handle });
        const tree = d.tree();
        find(tree, (n) => n.tag === "textarea")!.props.onInput({ currentTarget: { value: message } });
        find(tree, (n) => n.tag === "button" && n.props.class === "btn btn-sm" && n.children.flat(Infinity).includes("Suggest"))!.props.onClick();
        await tick();
        return d.named;
    };
    const turns = [{ id: "t0" }, { id: "t1", prompt: { text: "port the home screen" } }, { id: "t2", prompt: { text: "later" } }];
    expect(await asks("  fix: subject  \nbody", { view: { state: { title: "Title" }, turns } })).toEqual(["fix: subject"]);
    expect(await asks("", { view: { state: { title: "Title" }, turns } })).toEqual(["Title"]);
    expect(await asks("   ", { view: { state: {}, turns } })).toEqual(["port the home screen"]);
    // Nothing to name it from: not asked ("Write a commit message first.").
    expect(await asks("", { view: { state: {}, turns: [] } })).toEqual([]);
});
