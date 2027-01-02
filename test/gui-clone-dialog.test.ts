// Clone a repository (docs/starting-sessions.md, "From a Git URL"), as its dialog has it: gui/src/components/CloneDialog.tsx
// with its own state (gui/src/state/clone.ts, gui/src/lib/clone-form.ts) and a fake Cavvy. What Home does with the new
// folder, with the window's real store, is fixtures/gui-clone.ts.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { createSignal } from "../gui/node_modules/solid-js/dist/server.js";
import { createCloneForm } from "../gui/src/lib/clone-form";
import { RpcError } from "../gui/src/lib/rpc";
import { componentCode, elements } from "./gui-component-harness";
import type { ServerEvent } from "../src/server/protocol";

const node = (tag: any, props: Record<string, any> | null, ...children: any[]): any => (typeof tag === "function" ? tag({ ...(props ?? {}), children: children.length === 1 ? children[0] : children }) : { tag, props: props ?? {}, children });
const text = (t: any): string => (Array.isArray(t) ? t.map(text).join("") : t && typeof t === "object" ? text(t.children) : t == null || typeof t === "boolean" ? "" : String(t));
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
/** Past the moment typing has to stop for. */
const typed = () => Bun.sleep(300);
const project = (path: string) => ({ path, name: path.split("/").at(-1)!, exists: true });

function stateCode(dependencies: Record<string, unknown>) {
    const source = readFileSync(new URL("../gui/src/state/clone.ts", import.meta.url), "utf8").replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
    return new Function(...Object.keys(dependencies), `${js}\nreturn { cloneRequest, askClone, createClone };`)(...Object.values(dependencies));
}

type Answer = (params: any) => unknown;
function dialog(o: { on?: string; machine?: string; answers?: Record<string, Answer>; activeId?: string; open?: (path: string) => unknown } = {}) {
    const calls: { method: string; params: any }[] = [], did: unknown[][] = [], listeners = new Set<(e: ServerEvent) => void>();
    const app = { activeId: o.activeId as string | undefined, hello: { homeDir: "/home/me" } };
    const at = { on: o.on, picked: undefined as string | undefined };
    const answers: Record<string, Answer> = {
        "projects.cloneTarget": ({ url, parent = "/home/me/code" }) => {
            if (!url.includes("/")) throw new RpcError("That isn't a Git URL.", "bad_url");
            const name = url.split("/").at(-1)!.replace(/\.git$/, "");
            return { name, parent, path: `${parent}/${name}` };
        },
        "fs.dirs": ({ path }) => ({ path, dirs: [] }),
        "projects.cloneCancel": () => null,
        ...o.answers,
    };
    const link = {
        state: "open",
        call: async (method: string, params: any) => { calls.push({ method, params }); return answers[method]!(params); },
        onEvent: (fn: (e: ServerEvent) => void) => (listeners.add(fn), () => listeners.delete(fn)),
    };
    const state = stateCode({
        createSignal, createCloneForm, machine: o.machine, app, homeOn: () => at.on, rpcFor: () => link,
        refreshProjects: async () => void did.push(["projects"]), machineProjectsAgain: (on: string) => did.push(["projects", on]),
        toast: (...a: unknown[]) => did.push(["toast", ...a]),
        newSession: (...a: unknown[]) => did.push(["newSession", ...a]), openProject: (...a: unknown[]) => did.push(["openProject", ...a]),
        setFolderPickerOpen: ({ then, ...asked }: any) => { did.push(["picker", asked]); then(at.picked); },
    });
    state.askClone(o.open);
    const made = state.createClone(state.cloneRequest());
    const render = componentCode("CloneDialog", {
        node, React: { Fragment: "Fragment" }, app, askClone: state.askClone, cloneRequest: state.cloneRequest, createClone: () => made,
        createEffect() {}, on() {}, render() {}, tildify: (p: string, home: string) => p.replace(home, "~"),
        Show: (p: any) => (p.when ? (typeof p.children === "function" ? p.children(() => p.when) : p.children) : p.fallback),
        Dialog: (p: any) => ({ tag: "Dialog", props: p, children: [p.children] }), Spinner: "Spinner",
    });
    /** What's on screen now. */
    const see = () => {
        const shown = render({ request: {} });
        const tree = [shown, shown.props.footer];
        const button = (label: string) => elements(tree, "button").find((b) => text(b) === label);
        const field = elements(tree, "input")[0]!.props;
        const bar = elements(tree, "div").find((d) => d.props.role === "progressbar");
        return {
            title: shown.props.title, field, button, buttons: elements(shown.props.footer, "button").map(text), leave: shown.props.onClose,
            alert: elements(tree, "span").filter((s) => s.props.role === "alert").map(text)[0],
            where: elements(tree, "bdi").map(text)[0], there: elements(tree, "span").filter((s) => s.props.role === "status").map(text)[0], bar: bar && { now: bar.props["aria-valuenow"], says: text(bar), busy: elements(bar, "Spinner").length },
            submit: () => elements(tree, "form")[0]!.props.onSubmit({ preventDefault() {} }),
            type: (value: string) => field.onInput({ currentTarget: { value } }),
        };
    };
    return { see, calls, did, app, at, link, answers, asked: (m: string) => calls.filter((c) => c.method === m), open: () => Boolean(state.cloneRequest()), hear: (e: object) => listeners.forEach((fn) => fn(e as ServerEvent)), listeners };
}
/** A clone that goes on until it's told how it ended. */
const held = () => {
    const end = Promise.withResolvers<unknown>();
    return { ...end, answers: { "projects.clone": () => end.promise } };
};
const refused = (message: string, code: string, folder?: string) => () => { throw new RpcError(message, code, folder); };

test("the field, then where it goes once it reads as a URL; asked once typing stops", async () => {
    const d = dialog();
    expect([d.see().title, d.see().field.placeholder, d.see().buttons, d.see().button("Clone")!.props.disabled]).toEqual(["Clone a repository", "https://github.com/owner/repo", ["Cancel", "Clone"], true]);
    for (const url of ["o", "ow/r", "ow/repo"]) d.see().type(url);
    expect([d.calls, d.see().where]).toEqual([[], undefined]);
    await typed();
    expect(d.calls.map((c) => c.params.url)).toEqual(["ow/repo"]);
    expect([d.see().where, Boolean(d.see().button("Change…")), d.see().button("Clone")!.props.disabled]).toEqual(["~/code/repo", true, false]);
    // Half-typed it isn't a URL: nothing's said of it yet.
    d.see().type("x");
    await typed();
    expect([d.see().where, d.see().alert]).toEqual([undefined, undefined]);
});

test("an answer for a URL that has changed since says nothing", async () => {
    const first = Promise.withResolvers<unknown>();
    const d = dialog({ answers: { "projects.cloneTarget": ({ url }) => (url === "o/first" ? first.promise : { name: "second", parent: "/p", path: "/p/second" }) } });
    d.see().type("o/first");
    await typed();
    d.see().type("o/second");
    await typed();
    expect(d.see().where).toBe("/p/second");
    first.resolve({ name: "first", parent: "/p", path: "/p/first" });
    await tick();
    expect(d.see().where).toBe("/p/second");
    // And none comes after the field is emptied.
    d.see().type("");
    await typed();
    expect([d.see().where, d.asked("projects.cloneTarget").length]).toEqual([undefined, 2]);
});

test("Change… asks for a folder on the same machine and comes back with the URL kept", async () => {
    const d = dialog();
    d.see().type("o/repo");
    await typed();
    d.at.picked = "/work";
    d.see().button("Change…")!.props.onClick();
    await tick();
    expect(d.did).toEqual([["picker", { link: d.link, title: "Clone into", action: "Choose this folder", start: "/home/me/code" }]]);
    expect([d.see().field.value, d.see().where]).toEqual(["o/repo", "/work/repo"]);
    // Cancelled there: as it was. And a folder that isn't there yet isn't where the picker starts.
    d.at.picked = undefined;
    d.answers["fs.dirs"] = refused("no", "not_found");
    d.see().button("Change…")!.props.onClick();
    await tick();
    expect([(d.did[1]![1] as any).start, d.see().where]).toEqual(["~", "/work/repo"]);
    d.answers["projects.clone"] = () => project("/work/repo");
    d.see().submit();
    await tick();
    expect(d.asked("projects.clone")[0]!.params).toMatchObject({ url: "o/repo", parent: "/work" });
});

test("cloning: how far it is, with nothing to change meanwhile", async () => {
    const clone = held();
    const d = dialog(clone);
    d.see().type(" o/repo ");
    d.see().submit();
    await tick();
    const { id, url } = d.asked("projects.clone")[0]!.params;
    // Pressed before it was asked where it goes: that's asked now.
    expect([url, d.see().where]).toEqual(["o/repo", "~/code/repo"]);
    // Nothing heard of it yet: it looks busy all the same.
    expect([d.see().bar, d.see().buttons, d.see().field.disabled, d.see().button("Change…")!.props.disabled]).toEqual([{ now: undefined, says: "Cloning…", busy: 1 }, ["Cancel"], true, true]);
    d.hear({ type: "projects.cloning", id, step: "Connecting" });
    expect(d.see().bar).toMatchObject({ now: undefined, says: "Connecting…" });
    d.hear({ type: "projects.cloning", id, step: "Receiving", percent: 42 });
    d.hear({ type: "projects.cloning", id: "another", step: "Receiving", percent: 99 });
    expect(d.see().bar).toMatchObject({ now: 42, says: "Receiving…42%" });
    // Enter again starts no second one.
    d.see().submit();
    expect(d.asked("projects.clone")).toHaveLength(1);
    clone.resolve(project("/home/me/code/repo"));
    await tick();
    expect([d.open(), d.did, d.listeners.size]).toEqual([false, [["openProject", "/home/me/code/repo", true]], 0]);
});

test("Cancel, Escape and a click outside stop the clone, and the form is back with the URL", async () => {
    const clone = held(), stopped = Promise.withResolvers<null>();
    const d = dialog({ answers: { ...clone.answers, "projects.cloneCancel": () => stopped.promise } });
    d.see().type("o/repo");
    d.see().submit();
    await tick();
    d.see().leave();
    d.see().leave();
    expect(d.asked("projects.cloneCancel").map((c) => c.params)).toEqual([{ id: d.asked("projects.clone")[0]!.params.id }]);
    // Still there until nothing of it is left.
    expect([d.open(), d.see().bar!.says, d.see().button("Cancel")!.props.disabled]).toEqual([true, "Cancelling…", true]);
    clone.reject(new RpcError("Cancelled.", "cancelled"));
    stopped.resolve(null);
    await tick();
    expect([d.open(), d.see().bar, d.see().alert, d.see().field.value, d.see().field.disabled, d.see().buttons]).toEqual([true, undefined, undefined, "o/repo", false, ["Cancel", "Clone"]]);
    // Now it closes, and opens nothing.
    d.see().leave();
    expect([d.open(), d.did]).toEqual([false, []]);
});

test("cancelled too late: it stays in the form, and can be opened", async () => {
    const clone = held();
    const d = dialog(clone);
    d.see().type("o/repo");
    d.see().submit();
    await tick();
    d.see().button("Cancel")!.props.onClick();
    clone.resolve(project("/home/me/code/repo"));
    await tick();
    expect([d.did, d.see().there, d.see().buttons]).toEqual([[], "It finished before it could be cancelled.", ["Cancel", "Open it"]]);
});

test("why it couldn't, in the server's words, until the URL changes", async () => {
    for (const [message, code] of [
        ["That isn't a Git URL.", "bad_url"], ["~/code/repo already exists. Choose another place.", "exists"],
        ["Couldn't get that repository. Check the URL, and that you have access.", "no_access"],
        ["Couldn't get that repository. If it's private, run `gh auth login` in a terminal.", "sign_in"],
        ["github.com didn't accept an SSH key from here. The https URL may work.", "ssh"], ["Couldn't reach github.com.", "clone_failed"],
    ] as const) {
        const d = dialog({ answers: { "projects.clone": refused(message, code) } });
        d.see().type("https://me:secret-token@example.com/o/repo");
        d.see().submit();
        await tick();
        expect([d.see().alert, d.see().buttons, d.see().field["aria-invalid"], d.open(), d.did]).toEqual([message, ["Cancel", "Clone"], true, true, []]);
        d.see().type("o/other");
        expect(d.see().alert).toBeUndefined();
    }
});

test("there already: Open it, with Enter too", async () => {
    const d = dialog({ answers: { "projects.clone": refused("Already cloned in ~/code/repo.", "cloned", "/home/me/code/repo") } });
    d.see().type("o/repo");
    d.see().submit();
    await tick();
    expect([d.see().there, d.see().alert, d.see().buttons, d.see().button("Open it")!.props.type]).toEqual(["Already cloned in ~/code/repo.", undefined, ["Cancel", "Open it"], "submit"]);
    d.see().submit();
    expect([d.open(), d.did, d.asked("projects.clone").length]).toEqual([false, [["openProject", "/home/me/code/repo", true]], 1]);
});

/** A machine that has the repository, and says so as it says where a clone would go. */
const has = ({ url, parent = "/home/me/code" }: any) => ({ name: "repo", parent, path: `${parent}/repo`, shown: `${parent.replace("/home/me", "~")}/repo`, ...(url === "o/repo" && parent === "/home/me/code" ? { copy: "repo-2" } : {}) });

test("there already, said as the URL is in: Open it, or another copy beside it", async () => {
    const clone = held();
    const d = dialog({ answers: { "projects.cloneTarget": has, ...clone.answers } });
    d.see().type("o/repo");
    await typed();
    expect([d.see().there, d.see().where, d.see().alert, d.see().buttons, d.asked("projects.clone")]).toEqual(["Already cloned in ~/code/repo.", undefined, undefined, ["Cancel", "Clone as repo-2", "Open it"], []]);
    // Another URL, or another folder: it isn't there.
    d.see().type("o/other");
    await typed();
    expect([d.see().there, d.see().buttons]).toEqual([undefined, ["Cancel", "Clone"]]);
    d.see().type("o/repo");
    await typed();
    d.see().button("Clone as repo-2")!.props.onClick();
    await tick();
    expect(d.asked("projects.clone")[0]!.params).toMatchObject({ url: "o/repo", name: "repo-2" });
    expect([d.see().there, d.see().where, d.see().buttons]).toEqual([undefined, "~/code/repo-2", ["Cancel"]]);
    clone.resolve(project("/home/me/code/repo-2"));
    await tick();
    expect([d.open(), d.did]).toEqual([false, [["openProject", "/home/me/code/repo-2", true]]]);
});

test("Enter right after another URL is put in clones that one: it never opens the one before", async () => {
    const clone = held();
    const d = dialog({ answers: { "projects.cloneTarget": has, ...clone.answers } });
    d.see().type("o/repo");
    await typed();
    expect(d.see().buttons).toContain("Open it");
    d.see().type("o/other");
    expect([d.see().there, d.see().buttons]).toEqual([undefined, ["Cancel", "Clone"]]);
    d.see().submit();
    await tick();
    expect([d.did, d.asked("projects.clone").map((c) => [c.params.url, c.params.name])]).toEqual([[], [["o/other", undefined]]]);
});

test("another copy that fails says why, with both choices still there", async () => {
    const d = dialog({ answers: { "projects.cloneTarget": has, "projects.clone": refused("Couldn't reach github.com.", "clone_failed") } });
    d.see().type("o/repo");
    await typed();
    d.see().button("Clone as repo-2")!.props.onClick();
    await tick();
    expect([d.see().alert, d.see().there, d.see().buttons]).toEqual(["Couldn't reach github.com.", "Already cloned in ~/code/repo.", ["Cancel", "Clone as repo-2", "Open it"]]);
    // Enter opens the one that's there, and never makes a copy.
    d.see().submit();
    expect([d.did, d.asked("projects.clone").length]).toEqual([[["openProject", "/home/me/code/repo", true]], 1]);
});

test("a machine that only looks on Clone offers the copy then", async () => {
    let looked = false;
    const d = dialog({ answers: {
        "projects.cloneTarget": (p) => ({ ...has(p), copy: looked ? "repo-2" : undefined }),
        "projects.clone": () => { looked = true; throw new RpcError("Already cloned in ~/code/repo.", "cloned", "/home/me/code/repo"); },
    } });
    d.see().type("o/repo");
    await typed();
    expect([d.see().where, d.see().buttons]).toEqual(["~/code/repo", ["Cancel", "Clone"]]);
    d.see().submit();
    await tick();
    expect([d.see().there, d.see().alert, d.see().buttons]).toEqual(["Already cloned in ~/code/repo.", undefined, ["Cancel", "Clone as repo-2", "Open it"]]);
});

test("where it goes is spelled as that machine spells it, like its error; an older server's is as before", async () => {
    const d = dialog({ on: "box", answers: {
        "projects.cloneTarget": ({ url }) => ({ name: "x", parent: "/home/dev/Projects", path: "/home/dev/Projects/x", ...(url === "o/x" ? { shown: "~/Projects/x" } : {}) }),
        "projects.clone": refused("Already cloned in ~/Projects/x.", "cloned", "/home/dev/Projects/x"),
    } });
    d.see().type("o/x");
    d.see().submit();
    await tick();
    expect([d.see().where, d.see().there]).toEqual([undefined, "Already cloned in ~/Projects/x."]);
    d.see().submit();
    expect(d.did).toEqual([["openProject", "/home/dev/Projects/x", true]]);
    const old = dialog({ on: "box", answers: { "projects.cloneTarget": d.answers["projects.cloneTarget"]! } });
    old.see().type("old/x");
    await typed();
    expect(old.see().where).toBe("/home/dev/Projects/x");
});

test("the connection drops: it may still be cloning; never sent, it isn't", async () => {
    const d = dialog({ answers: { "projects.clone": refused("Disconnected from Cavvy server", "disconnected") } });
    d.see().type("o/repo");
    d.see().submit();
    await tick();
    expect([d.see().alert, d.see().field.value]).toEqual(["Disconnected. It may still be cloning, and will be in the project menu when it's done.", "o/repo"]);
    d.link.state = "reconnecting";
    d.see().submit();
    await tick();
    expect(d.see().alert).toBe("Not connected. Try again in a moment.");
});

test("an older Cavvy is named, as the user knows it", async () => {
    const old = refused("Unknown method", "unknown_method");
    for (const [o, name] of [[{ on: "box" }, "box"], [{ machine: "box" }, "box"], [{ machine: "box", on: "" }, "this computer"], [{}, "this computer"]] as const) {
        const d = dialog({ ...o, answers: { "projects.cloneTarget": old, "projects.clone": old } });
        d.see().type("o/repo");
        await typed();
        expect(d.see().alert).toBe(`Update Cavvy on ${name} to clone there.`);
        d.see().submit();
        await tick();
        expect(d.see().alert).toBe(`Update Cavvy on ${name} to clone there.`);
    }
});

test("the user has opened a session meanwhile: they stay there, with a toast that opens it", async () => {
    const clone = held();
    const d = dialog({ ...clone, on: "box" });
    d.see().type("https://me:secret-token@example.com/o/repo");
    d.see().submit();
    await tick();
    d.app.activeId = "s1";
    d.at.on = undefined;
    clone.resolve(project("/srv/repo"));
    await tick();
    const [toast, listed] = d.did as [any[], unknown[]];
    expect([d.open(), toast.slice(0, 3), toast[3].label, listed]).toEqual([false, ["toast", "Cloned repo", "success"], "Open", ["projects", "box"]]);
    toast[3].run();
    expect(d.did[2]).toEqual(["newSession", "/srv/repo", { machine: "box" }]);
});

test("setting up, the new folder goes on as a chosen one does", async () => {
    const opened: string[] = [];
    const d = dialog({ open: (p) => opened.push(p), answers: { "projects.clone": () => project("/home/me/code/repo") } });
    d.see().type("o/repo");
    d.see().submit();
    await tick();
    expect([d.open(), opened, d.did]).toEqual([false, ["/home/me/code/repo"], []]);
});

test("Home goes to the new folder on the machine it was asked for, its draft kept", async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", fileURLToPath(new URL("./fixtures/gui-clone.ts", import.meta.url))], { stdout: "pipe", stderr: "pipe" });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ code, err: code ? err : "" }).toEqual({ code: 0, err: "" });
}, 20_000);
