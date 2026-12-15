// The diff reader shares the inspector handle exercised in fixtures/gui-resize-handles.ts.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CHANGE_WORD, dirOf, nameOf, neighborTab, tabName } from "../gui/src/lib/inspector";

test("a closed tab hands selection to the next tool or the one before it", () => {
    const tabs = ["tasks", "changes", "terminal"] as const;
    expect(neighborTab(tabs, "changes")).toBe("terminal");
    expect(neighborTab(tabs, "terminal")).toBe("changes");
    expect(neighborTab(["changes"], "changes")).toBeUndefined();
});

test("file names, folders and git's letters", () => {
    expect(nameOf("gui/src/lib/a.ts")).toBe("a.ts");
    expect(dirOf("gui/src/lib/a.ts")).toBe("gui/src/lib/");
    expect(nameOf("README.md")).toBe("README.md");
    expect(dirOf("README.md")).toBe("");
    expect(dirOf("../other/b.ts")).toBe("../other/");
    // A word only for what's unusual: a modified file, most of them, has none.
    expect(CHANGE_WORD).toEqual({ added: "new", untracked: "new", modified: undefined, deleted: "deleted", renamed: "renamed", typechange: "type changed" });
});

test("a tab's name says its count, which may be hidden or shown as an icon's badge", () => {
    expect(tabName("Changes")).toBe("Changes");
    expect(tabName("Changes", "12 files")).toBe("Changes, 12 files");
    expect(tabName("Agents", "4 running", "a sub-agent needs you")).toBe("Agents, 4 running, a sub-agent needs you");
    expect(tabName("Agents", undefined, "a sub-agent needs you")).toBe("Agents, a sub-agent needs you");
    expect(tabName("Commands", false, "")).toBe("Commands");
});

test("the reader controls and panel tabs", () => {
    // In a browser-conditions process, so Solid's renderer and signals are the same copy.
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "--conditions=browser", "test", new URL("./fixtures/gui-inspector.ts", import.meta.url).pathname], { timeout: 15000 });
    expect({ code: result.exitCode, output: result.stderr.toString() }).toMatchObject({ code: 0 });
});

// Before a session: a file's row opens its lines under it, and a panel that can only float isn't brought to the
// new-session screen, where it would cover the card and the composer.
test("the new-session screen's Changes rows open, and a floating panel stays off it", () => {
    const read = (f: string) => readFileSync(new URL(`../gui/src/${f}`, import.meta.url), "utf8");
    const changes = read("components/ProjectChanges.tsx");
    // That file's lines, asked for when its row opens and again when the folder is read again; rows are kept by path.
    expect(changes).toContain('rpcFor(undefined).call("git.changes", { cwd: p.cwd, path: f.path })');
    expect(changes).toContain("() => open() && p.file,");
    expect(changes).toContain("<For each={c().files.map((f) => f.path)}>");
    expect(changes).toContain('<button type="button" class="pc-row" aria-expanded={open()}');
    // Arriving there closes a floating panel; opened there, it ends above the composer, as over a conversation.
    expect(read("App.tsx")).toContain('createEffect(on(() => !app.activeId && !!app.homeCwd, (home) => home && layout().inspector.mode === "float" && prefs.panel && setPrefs("panel", false)));');
    const home = read("components/Home.tsx");
    expect(home).toContain("paneDock(el, box.parentElement!.clientHeight - box.offsetHeight);");
    expect(home).toContain("onCleanup(() => (ro.disconnect(), paneDock(el, undefined)));");
});
