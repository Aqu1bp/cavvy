// A reply's pictures on the phone: its core as the phone runs it, on a real server. They come over a connection of
// their own, as large as they're drawn, and wait for the connection rather than fail with it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, readFileSync } from "fs";
import { join } from "path";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import { markdown } from "../mobile/core/src/md";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
let session = "";
afterAll(() => (phone?.end(), machine?.stop()));
const run = (name: string, p: object) => phone.run(name, p);

beforeAll(async () => {
    machine = await startMachine();
    session = machine.session;
    phone = startPhone(machine);
    phone.tell("open", "s", "session", JSON.stringify({ id: session }));
    await until(() => phone.views.get("list")?.rows?.some((r: any) => r.id === session));
    void run("activate", { id: session }).catch(() => undefined);
    // Its pictures are drawn once its turns are.
    await until(() => phone.views.get("s")?.turns?.length);
}, 60_000);

const size = async (r: { data: string }) => new Bun.Image(Buffer.from(r.data, "base64")).metadata();

test("a picture comes over a connection of its own, as large as it's drawn; closely, with all of its pixels", async () => {
    const file = readFileSync(join(import.meta.dir, "..", "design", "logo", "preview.png"));
    const whole = await new Bun.Image(file).metadata();
    const drawn = await run("fileImage", { session, path: "shot.png" });
    expect(drawn.copy).toBe(true);
    const d = await size(drawn);
    expect(d.width <= 1200 && d.height <= 960).toBe(true);
    const all = await run("fileImage", { session, path: "shot.png", closely: true, version: drawn.version });
    expect(await size(all)).toMatchObject({ width: whole.width, height: whole.height });
    expect(all.data.length).toBeLessThan(file.length);
    expect(phone.lanes().map((l) => l.answers)).toEqual([["fs.image", "fs.image"]]);
    expect([...phone.sockets.values()].filter((x) => !x.lane).flatMap((x) => x.answers)).not.toContain("fs.image");
});

test("one opened after its file changed isn't another picture under the same name", async () => {
    const project = machine.cwd;
    copyFileSync(join(project, "shot.png"), join(project, "later.png"));
    const drawn = await run("fileImage", { session, path: "later.png" });
    copyFileSync(join(import.meta.dir, "..", "desktop", "src-tauri", "icons", "128x128.png"), join(project, "later.png"));
    expect(await run("fileImage", { session, path: "later.png", closely: true, version: drawn.version }).catch((e) => e.code)).toBe("changed");
});

test("one kept on the phone isn't sent again until its file is another", async () => {
    const file = join(machine.cwd, "kept.png");
    copyFileSync(join(machine.cwd, "shot.png"), file);
    const drawn = await run("fileImage", { session, path: "kept.png", have: "" });
    expect(await run("fileImage", { session, path: "kept.png", have: drawn.version })).toEqual({ same: true });
    copyFileSync(join(import.meta.dir, "..", "desktop", "src-tauri", "icons", "128x128.png"), file);
    const now = await run("fileImage", { session, path: "kept.png", have: drawn.version });
    expect(now.version).not.toBe(drawn.version);
    expect((await size(now)).width).toBe(128);
    expect(await run("roomFor", { session })).toBe("Mac");
    expect(await run("roomFor", { session: "nobody's" })).toBeFalsy();
});

test("a reply's picture is the one it showed, whatever its file is now", async () => {
    const file = join(machine.cwd, "mock.png");
    const other = join(import.meta.dir, "..", "desktop", "src-tauri", "icons", "128x128.png");
    copyFileSync(other, file);
    const rt = machine.engine.runtimes.get(session) as any;
    const turn = rt.addBlock({ t: "text", id: "said-it", text: "![Mock](mock.png)" });
    rt.keepPictures(turn, "said-it");
    await rt.picturesKept();
    copyFileSync(join(machine.cwd, "shot.png"), file);
    // Once the phone has heard of it, the reply says which copy is its own.
    let kept = "";
    for (let i = 0; i < 100 && !kept; i++, await Bun.sleep(20)) kept = await run("pictureOf", { session, reply: "said-it", path: "mock.png" });
    const r = await run("fileImage", { session, path: "mock.png", kept });
    expect((await size(r)).width).toBe(128);
    expect((await size(await run("fileImage", { session, path: "mock.png", kept, closely: true, version: r.version }))).width).toBe(128);
    // None of its own: the file.
    expect(await run("pictureOf", { session, reply: "said-it", path: "constructor" })).toBe("");
    expect((await size(await run("fileImage", { session, path: "mock.png" }))).width).not.toBe(128);
}, 20_000);

test("nothing that happens is told on it a second time", async () => {
    await run("rename", { id: session, title: "Pictures" });
    await until(() => phone.views.get("s")?.title === "Pictures");
    expect(phone.lanes().map((l) => l.events)).toEqual([0]);
});

test("a picture that isn't there says so, and one the connection was in the way of can be asked for once it's back", async () => {
    expect(await run("fileImage", { session, path: "gone.png" }).catch((e) => e.code)).toBe("not_found");
    phone.away = true;
    phone.drop();
    await until(() => phone.views.get("s")?.conn !== "open");
    expect(await run("fileImage", { session, path: "shot.png" }).catch((e) => e.code)).toBe("disconnected");
    const back = run("backOn", { session });
    expect(await Promise.race([back.then((b) => (b ? "back" : "not yet")), Bun.sleep(50).then(() => "waiting")])).toBe("waiting");
    phone.away = false;
    await back;
    expect((await run("fileImage", { session, path: "shot.png" })).copy).toBe(true);
}, 20_000);

test("every picture in a reply is drawn where it's written", () => {
    const img = (f: string, alt = "") => ({ k: "img", f, alt });
    const p = (t: string) => ({ k: "p", r: [{ t }] });
    // One a line, as models write several: a paragraph of its own to Markdown.
    expect(markdown("![One](shots/one.png)\n![Two](shots/two.png)\n![](a%20b.png)") as unknown[]).toEqual([img("shots/one.png", "One"), img("shots/two.png", "Two"), img("a b.png")]);
    expect(markdown("Before: ![a](a.png) after.") as unknown[]).toEqual([p("Before:"), img("a.png", "a"), p("after.")]);
    expect(markdown("[![a](a.png)](https://example.com)") as unknown[]).toEqual([img("a.png", "a")]);
    expect(markdown("- ![a](file:///tmp/a.png)") as unknown[]).toEqual([{ k: "list", items: [{ md: [img("/tmp/a.png", "a")] }] }]);
    expect(markdown("| Before | After |\n|---|---|\n| ![b](b.png) | now ![a](a.png) |")[0]).toMatchObject({ rows: [[[{ t: "b", p: "b.png" }], [{ t: "now " }, { t: "a", p: "a.png" }]]] });
    expect(markdown("| ![b](b.png) |\n|---|\n| x |")[0]).toMatchObject({ head: [[{ t: "b", p: "b.png" }]] });
    // In bold, among a link's words, in a heading: what's around it stays what it was.
    expect(markdown("**![a](a.png)**") as unknown[]).toEqual([img("a.png", "a")]);
    expect(markdown("[See ![a](a.png) here](https://example.com)") as unknown[]).toEqual([{ k: "p", r: [{ t: "See", a: "https://example.com" }] }, img("a.png", "a"), { k: "p", r: [{ t: "here", a: "https://example.com" }] }]);
    expect(markdown("## Result ![a](a.png)") as unknown[]).toEqual([{ k: "h", n: 2, r: [{ t: "Result" }] }, img("a.png", "a")]);
    expect(markdown("![Progress](100%.png)") as unknown[]).toEqual([img("100%.png", "Progress")]);
    // From the web it isn't loaded: a link to it, in a line too.
    expect(markdown("See ![a chart](https://example.com/a.png)") as unknown[]).toEqual([{ k: "p", r: [{ t: "See " }, { t: "a chart", a: "https://example.com/a.png" }] }]);
});
