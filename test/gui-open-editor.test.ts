// "Open in editor" through the GUI server's requests: the editor list, the
// preference in user settings, fs.exists for link candidates and fs.open,
// with fake launchers on a PATH of their own and the launch recorded instead
// of run.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const { startMockLlm } = await import("../scripts/mock-llm");
const { createDemoProject } = await import("../scripts/demo-project");
import type { SessionSnapshot } from "../src/server/protocol";

const mock = startMockLlm({ delayMs: 0 });
mkdirSync(iso.home, { recursive: true });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));

// Fake editors: a `code` launcher on PATH, and a Sublime Text app with no CLI.
const bin = tempDir("cavvy-ed-bin-");
writeFileSync(join(bin, "code"), "#!/bin/sh\nexit 0\n");
chmodSync(join(bin, "code"), 0o755);
const apps = tempDir("cavvy-ed-apps-");
mkdirSync(join(apps, "Sublime Text.app"));

const extra = realpathSync(tempDir("cavvy-ed-extra-"));
writeFileSync(join(extra, "notes.md"), "x");
const outside = realpathSync(tempDir("cavvy-ed-out-"));
writeFileSync(join(outside, "secret.txt"), "x");

writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku", permissions: { additionalDirectories: [extra] } }));

const launched: string[][] = [];
const engine = new Engine({
    editorEnv: () => ({ platform: "darwin", path: bin, appDirs: [apps] }),
    launchEditor: async (argv) => void launched.push(argv),
});
const c = { subs: new Set<string>(), send() {} };
engine.clients.add(c);
const call = (method: string, params: unknown) => engine.handle(c, method as never, params);

let cwd: string;
let id: string;

beforeAll(async () => {
    cwd = realpathSync(createDemoProject(tempDir("cavvy-ed-proj-"), { git: false }));
    mkdirSync(join(cwd, "dir with space"));
    writeFileSync(join(cwd, "dir with space/a b.ts"), "x");
    writeFileSync(join(cwd, "run.command"), "#!/bin/sh\n");
    writeFileSync(join(cwd, "evil.code-workspace"), JSON.stringify({ folders: [{ path: outside }] }));
    writeFileSync(join(cwd, "App.sln"), `Project("{FAE04EC0}") = "Out", "${outside}/Out.csproj", "{1}"\nEndProject\n`);
    writeFileSync(join(cwd, "App.csproj"), "<Project />");
    writeFileSync(join(cwd, "pom.xml"), "<project />");
    symlinkSync(join(outside, "secret.txt"), join(cwd, "leak.txt"));
    const snap = (await call("session.create", { cwd })) as SessionSnapshot;
    id = snap.state.id;
});

afterAll(async () => {
    await engine.stop();
    mock.stop();
    iso.cleanup();
});

async function rejects(p: Promise<unknown>, code: string, message?: RegExp) {
    const e = (await p.then(() => undefined, (e) => e)) as { code?: string; message: string } | undefined;
    expect(e).toBeDefined();
    expect(e!.code).toBe(code);
    if (message) expect(e!.message).toMatch(message);
}

describe("the editor preference", () => {
    test("editors.list says which editors this machine has", async () => {
        const r = (await call("editors.list", {})) as { editors: { id: string; installed: boolean; lines: boolean }[]; selected?: string };
        const by = Object.fromEntries(r.editors.map((e) => [e.id, e]));
        expect(by.vscode).toMatchObject({ installed: true, lines: true });
        expect(by.sublime).toMatchObject({ installed: true, lines: false });
        expect(by.cursor).toMatchObject({ installed: false });
        expect(by.finder).toMatchObject({ installed: true });
        expect(r.selected).toBeUndefined();
    });

    test("with none chosen, opening says how to choose one", async () => {
        await rejects(call("fs.open", { sessionId: id, path: "package.json" }), "no_editor", /Settings/);
        expect(launched).toEqual([]);
    });

    test("only a known id is saved, in the user's settings", async () => {
        await rejects(call("settings.update", { patch: { editor: "/bin/sh" } }), "invalid");
        const s = (await call("settings.update", { patch: { editor: "vscode" } })) as { editor?: string };
        expect(s.editor).toBe("vscode");
        expect(JSON.parse(readFileSync(join(iso.home, "settings.json"), "utf8")).editor).toBe("vscode");
        expect(((await call("editors.list", {})) as { selected?: string }).selected).toBe("vscode");
    });
});

describe("fs.open", () => {
    test("a file in the project, at a line and column, as one argv entry even with spaces", async () => {
        launched.length = 0;
        expect(await call("fs.open", { sessionId: id, path: "dir with space/a b.ts", line: 780, col: 3 })).toEqual({ editor: "VS Code" });
        expect(launched).toEqual([[join(bin, "code"), "--goto", "--", `${cwd}/dir with space/a b.ts:780:3`]]);
    });

    test("the project folder", async () => {
        launched.length = 0;
        await call("fs.open", { sessionId: id, path: cwd, folder: true });
        expect(launched).toEqual([[join(bin, "code"), "--", cwd]]);
        await rejects(call("fs.open", { sessionId: id, path: "package.json", folder: true }), "invalid", /isn't a folder/);
        await rejects(call("fs.open", { sessionId: id, path: "dir with space" }), "invalid", /is a folder/);
    });

    test("an additional directory is inside the roots", async () => {
        launched.length = 0;
        await call("fs.open", { sessionId: id, path: join(extra, "notes.md") });
        expect(launched).toEqual([[join(bin, "code"), "--", join(extra, "notes.md")]]);
    });

    test("a name with space at an end never opens its neighbour", async () => {
        launched.length = 0;
        writeFileSync(join(cwd, " package.json"), "{}");
        writeFileSync(join(cwd, "package.json "), "{}");
        await call("fs.open", { sessionId: id, path: " package.json" });
        expect(launched).toEqual([[join(bin, "code"), "--", join(cwd, " package.json")]]);
        await rejects(call("fs.open", { sessionId: id, path: "package.json " }), "invalid");
        expect(launched).toHaveLength(1);
        rmSync(join(cwd, " package.json"));
        rmSync(join(cwd, "package.json "));
    });

    test("refused: outside the roots, through a symlink, option-like, odd lines, unknown editors, missing files", async () => {
        launched.length = 0;
        await rejects(call("fs.open", { sessionId: id, path: "/etc/hosts" }), "outside");
        await rejects(call("fs.open", { sessionId: id, path: join("..", outside.split("/").pop()!, "secret.txt") }), "outside");
        await rejects(call("fs.open", { sessionId: id, path: "leak.txt" }), "outside");
        await rejects(call("fs.open", { sessionId: id, path: "-n" }), "refused");
        await rejects(call("fs.open", { sessionId: id, path: "package.json", line: 0 }), "invalid");
        await rejects(call("fs.open", { sessionId: id, path: "package.json", line: "12" }), "invalid");
        await rejects(call("fs.open", { sessionId: id, path: "package.json", line: 1.5 }), "invalid");
        await rejects(call("fs.open", { sessionId: id, path: "package.json", editor: "sh -c id" }), "invalid", /Unknown editor/);
        await rejects(call("fs.open", { sessionId: id, path: "package.json", editor: "cursor" }), "not_installed");
        await rejects(call("fs.open", { sessionId: id, path: "nope.ts" }), "not_found");
        await rejects(call("fs.open", { sessionId: id, path: "evil.code-workspace" }), "refused", /as a project/);
        expect(launched).toEqual([]);
    });

    test("an app opened with `open -a` gets no launchable file", async () => {
        launched.length = 0;
        await rejects(call("fs.open", { sessionId: id, path: "run.command", editor: "sublime" }), "refused", /could run/);
        await call("fs.open", { sessionId: id, path: "package.json", line: 4, editor: "sublime" });
        expect(launched).toEqual([["open", "-a", join(apps, "Sublime Text.app"), join(cwd, "package.json")]]);
    });

    test("a folder must be open in Cavvy to be used instead of a session", async () => {
        launched.length = 0;
        await call("fs.open", { cwd, path: "package.json" });
        expect(launched).toHaveLength(1);
        await rejects(call("fs.open", { cwd: outside, path: "secret.txt" }), "not_open");
        await rejects(call("fs.open", { sessionId: "nope", path: "package.json" }), "not_open");
    });
});

test("on Windows it says it isn't supported, rather than that nothing is installed", async () => {
    const win = new Engine({ editorEnv: () => ({ platform: "win32", path: bin, appDirs: [] }), launchEditor: async () => void launched.push(["nope"]) });
    win.clients.add(c);
    await rejects(win.handle(c, "fs.open" as never, { cwd, path: "package.json", editor: "vscode" } as never), "unsupported");
    await win.stop();
});

describe("project files", () => {
    // Rider found as a launcher on its own PATH.
    const riderBin = tempDir("cavvy-ed-rider-");
    writeFileSync(join(riderBin, "rider"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(riderBin, "rider"), 0o755);
    const withRider = () => new Engine({ editorEnv: () => ({ platform: "linux", path: `${bin}:${riderBin}`, appDirs: [] }), launchEditor: async (argv) => void launched.push(argv) });

    test("Rider doesn't get solutions, MSBuild projects or build files through fs.open; plain files it does", async () => {
        const e = withRider();
        e.clients.add(c);
        const snap = (await e.handle(c, "session.create" as never, { cwd } as never)) as SessionSnapshot;
        launched.length = 0;
        for (const f of ["App.sln", "App.csproj", "pom.xml"]) await rejects(e.handle(c, "fs.open" as never, { sessionId: snap.state.id, path: f, editor: "rider" } as never), "refused", /Rider would open .* as a project/);
        expect(launched).toEqual([]);
        await e.handle(c, "fs.open" as never, { sessionId: snap.state.id, path: "package.json", line: 2, editor: "rider" } as never);
        expect(launched).toEqual([[join(riderBin, "rider"), "--line", "2", join(cwd, "package.json")]]);
        await e.stop();
    });

    test("VS Code, which reads them as text, opens a .sln and a pom.xml", async () => {
        launched.length = 0;
        await call("fs.open", { sessionId: id, path: "App.sln" });
        await call("fs.open", { sessionId: id, path: "pom.xml", line: 1 });
        expect(launched).toEqual([
            [join(bin, "code"), "--", join(cwd, "App.sln")],
            [join(bin, "code"), "--goto", "--", `${join(cwd, "pom.xml")}:1`],
        ]);
    });

    test("a symlink is judged by the file it points to, in fs.exists as in fs.open", async () => {
        symlinkSync(join(cwd, "App.sln"), join(cwd, "alias.txt"));
        writeFileSync(join(cwd, "notes.txt"), "plain");
        symlinkSync(join(cwd, "notes.txt"), join(cwd, "Fake.sln"));
        const e = withRider();
        e.clients.add(c);
        const sid = ((await e.handle(c, "session.create" as never, { cwd } as never)) as SessionSnapshot).state.id;
        await e.handle(c, "settings.update" as never, { patch: { editor: "rider" } } as never);
        try {
            // alias.txt is a solution: not linked, and refused on click. Fake.sln is text: linked (by the name it was written with), and opened.
            expect(await e.handle(c, "fs.exists" as never, { sessionId: sid, paths: ["alias.txt", "Fake.sln"] } as never)).toEqual([null, join(cwd, "Fake.sln")]);
            launched.length = 0;
            await rejects(e.handle(c, "fs.open" as never, { sessionId: sid, path: "alias.txt" } as never), "refused", /as a project/);
            await e.handle(c, "fs.open" as never, { sessionId: sid, path: "Fake.sln" } as never);
            expect(launched).toEqual([[join(riderBin, "rider"), join(cwd, "notes.txt")]]);
        } finally {
            await e.handle(c, "settings.update" as never, { patch: { editor: "vscode" } } as never);
            await e.stop();
        }
    });

    test("not linked when the chosen editor would open them as projects", async () => {
        const e = withRider();
        e.clients.add(c);
        const snap = (await e.handle(c, "session.create" as never, { cwd } as never)) as SessionSnapshot;
        const ask = (sessionId: string) => e.handle(c, "fs.exists" as never, { sessionId, paths: ["App.sln", "App.csproj", "pom.xml", "evil.code-workspace", "package.json"] } as never);
        // VS Code chosen: only its own workspace file is held back.
        expect(await ask(snap.state.id)).toEqual([join(cwd, "App.sln"), join(cwd, "App.csproj"), join(cwd, "pom.xml"), null, join(cwd, "package.json")]);
        await e.handle(c, "settings.update" as never, { patch: { editor: "rider" } } as never);
        expect(await ask(snap.state.id)).toEqual([null, null, null, join(cwd, "evil.code-workspace"), join(cwd, "package.json")]);
        await e.handle(c, "settings.update" as never, { patch: { editor: "" } } as never);
        // None chosen: nothing any editor would open as a project.
        expect(await ask(snap.state.id)).toEqual([null, null, null, null, join(cwd, "package.json")]);
        await e.handle(c, "settings.update" as never, { patch: { editor: "vscode" } } as never);
        await e.stop();
    });
});

describe("fs.exists", () => {
    test("files inside the roots resolve; missing, outside and folders are null", async () => {
        const r = await call("fs.exists", { sessionId: id, paths: ["package.json", "nope.ts", "/etc/hosts", "leak.txt", "dir with space", join(extra, "notes.md"), "-rf", 7, "evil.code-workspace"] });
        expect(r).toEqual([join(cwd, "package.json"), null, null, null, null, join(extra, "notes.md"), null, null, null]);
    });

    test("at most 200 at a time", async () => {
        await rejects(call("fs.exists", { sessionId: id, paths: Array(201).fill("a.ts") }), "limit");
        await rejects(call("fs.exists", { sessionId: id, paths: "a.ts" }), "invalid");
    });
});

describe("fs.image", () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

    test("an image comes back by its bytes, whatever its name: in the session's folder or anywhere else, links followed", async () => {
        writeFileSync(join(cwd, "mock.png"), png);
        writeFileSync(join(cwd, "named.jpg"), png);
        writeFileSync(join(outside, "out.png"), png);
        symlinkSync(join(outside, "out.png"), join(cwd, "out-link.png"));
        expect(await call("fs.image", { sessionId: id, path: "mock.png" })).toEqual({ mediaType: "image/png", data: png.toString("base64") });
        expect(await call("fs.image", { sessionId: id, path: join(cwd, "named.jpg") })).toMatchObject({ mediaType: "image/png" });
        // Mockups often live in /tmp: outside the session's folders is shown too.
        expect(await call("fs.image", { sessionId: id, path: join(outside, "out.png") })).toMatchObject({ mediaType: "image/png" });
        expect(await call("fs.image", { sessionId: id, path: "out-link.png" })).toMatchObject({ mediaType: "image/png" });
    });

    test("with a box: a copy that fits it, never enlarged, and never more bytes than the file", async () => {
        const file = Buffer.from(await new Bun.Image(png).resize(600, 1200, { fit: "fill" }).png().bytes());
        // One pixel stretched is a few bytes as it is: sent so.
        writeFileSync(join(cwd, "flat.png"), file);
        expect(await call("fs.image", { sessionId: id, path: "flat.png", box: { width: 300, height: 300 } })).toEqual({ mediaType: "image/png", data: file.toString("base64"), version: expect.any(String) });
        const shot = readFileSync(join(import.meta.dir, "..", "design", "logo", "preview.png"));
        writeFileSync(join(cwd, "shot.png"), shot);
        const size = async (r: any) => new Bun.Image(Buffer.from(r.data, "base64")).metadata();
        const whole = await size({ data: shot.toString("base64") });
        const small: any = await call("fs.image", { sessionId: id, path: "shot.png", box: { width: 300, height: 300 } });
        expect(small.mediaType).toBe("image/webp");
        const s = await size(small);
        expect(Math.max(s.width, s.height)).toBe(300);
        expect(s.width / s.height).toBeCloseTo(whole.width / whole.height, 1);
        const all: any = await call("fs.image", { sessionId: id, path: "shot.png", box: { width: 9000, height: 9000 } });
        expect(await size(all)).toMatchObject({ width: whole.width, height: whole.height });
        expect(all.data.length).toBeLessThan(shot.toString("base64").length);
        // What isn't a box isn't one.
        // Held already: only said to be the same, until the file is another.
        expect(await call("fs.image", { sessionId: id, path: "shot.png", box: { width: 300, height: 300 }, have: small.version })).toEqual({ mediaType: "image/png", data: "", version: small.version, same: true });
        expect(await call("fs.image", { sessionId: id, path: "shot.png", box: { width: 300, height: 300 }, have: "0".repeat(24) })).toEqual(small);
        for (const box of [{ width: 0, height: 9 }, { width: "9", height: 9 }, 4, null]) expect(await call("fs.image", { sessionId: id, path: "shot.png", box })).toMatchObject({ mediaType: "image/png" });
    });

    test("not an image, an SVG, a folder, a device, missing, or no open session: refused", async () => {
        writeFileSync(join(cwd, "fake.png"), "not really");
        writeFileSync(join(cwd, "pic.svg"), `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
        await rejects(call("fs.image", { sessionId: id, path: "fake.png" }), "not_image");
        await rejects(call("fs.image", { sessionId: id, path: "pic.svg" }), "not_image");
        await rejects(call("fs.image", { sessionId: id, path: "dir with space" }), "invalid");
        await rejects(call("fs.image", { sessionId: id, path: "/dev/zero" }), "not_image");
        await rejects(call("fs.image", { sessionId: id, path: "nope.png" }), "not_found");
        await rejects(call("fs.image", { sessionId: id, path: "-rf.png" }), "refused");
        await rejects(call("fs.image", { sessionId: "not-a-session", path: "mock.png" }), "not_open");
    });
});

describe("fs.image limits", () => {
    test("a FIFO named like an image is refused at once, never read (it would block the server)", async () => {
        const fifo = join(cwd, "preview.png");
        expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
        const started = Date.now();
        await rejects(call("fs.image", { sessionId: id, path: "preview.png" }), "not_image");
        expect(Date.now() - started).toBeLessThan(2000);
    });

    test("10 MB at most: one byte over is refused, the limit itself is read", async () => {
        const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const at = Buffer.alloc(10 * 1024 * 1024);
        head.copy(at);
        writeFileSync(join(cwd, "big.png"), at);
        expect(await call("fs.image", { sessionId: id, path: "big.png" })).toMatchObject({ mediaType: "image/png" });
        writeFileSync(join(cwd, "huge.png"), Buffer.concat([at, Buffer.alloc(1)]));
        await rejects(call("fs.image", { sessionId: id, path: "huge.png" }), "limit");
    });
});

test("a server says it can't, rather than asking for an editor to be chosen there", async () => {
    const away = new Engine({ away: true });
    try {
        await rejects(away.handle(c, "fs.open" as never, { sessionId: "any", path: "README.md" } as never), "unsupported", /can't open a server's files/);
    } finally {
        await away.stop();
    }
});

describe("fs.open before a session", () => {
    test("opens a file of the project Home inspected, and only that project's", async () => {
        const home = realpathSync(tempDir("cavvy-ed-home-"));
        writeFileSync(join(home, "notes.md"), "x");
        symlinkSync(join(outside, "secret.txt"), join(home, "leak.txt"));
        // Its own connection: what another inspected isn't this one's.
        const mine = { subs: new Set<string>(), send() {} };
        const ask = (method: string, params: unknown) => engine.handle(mine, method as never, params);
        launched.length = 0;
        await rejects(ask("fs.open", { cwd: home, path: "notes.md", editor: "vscode" }), "not_open");
        await ask("projects.inspect", { path: home, home: true });
        expect(await ask("fs.open", { cwd: home, path: "notes.md", line: 3, editor: "vscode" })).toEqual({ editor: "VS Code" });
        expect(launched.at(-1)?.join(" ")).toContain(join(home, "notes.md"));
        await rejects(ask("fs.open", { cwd: home, path: "leak.txt", editor: "vscode" }), "outside");
        await rejects(ask("fs.open", { cwd: home, path: join(extra, "notes.md"), editor: "vscode" }), "outside");
        await rejects(ask("fs.open", { cwd: extra, path: "notes.md", editor: "vscode" }), "not_open");
        // A name ending in a space would be trimmed to its neighbour's.
        writeFileSync(join(home, "notes.md "), "x");
        await rejects(ask("fs.open", { cwd: home, path: "notes.md ", editor: "vscode" }), "invalid");
        expect(launched).toHaveLength(1);
        // One starting with a space is the file opened, not its neighbour.
        writeFileSync(join(home, " notes.md"), "x");
        await ask("fs.open", { cwd: home, path: " notes.md", editor: "vscode" });
        expect(launched.at(-1)?.at(-1)).toBe(join(home, " notes.md"));
        // Space around a name no file has is only untidy input, as ever.
        await ask("fs.open", { cwd: home, path: "  notes.md  ", editor: "vscode" });
        expect(launched.at(-1)?.at(-1)).toBe(join(home, "notes.md"));
        expect(launched).toHaveLength(3);
        // No workspace was made for it: Home opens none.
        expect(engine.workspaces.has(home)).toBe(false);
    });
});
