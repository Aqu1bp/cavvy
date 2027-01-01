import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { initProject } from "../scripts/native-search/project";
import { startMachine, startPhone, until } from "./helpers/phone-core";

const picture = { name: "picture.png", type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" };
const opus = "mock:mock-opus", sonnet = "mock:mock-sonnet";
let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
let omit = "", textOnly = "";
beforeAll(async () => {
    machine = await startMachine(undefined, { project: initProject, models: () =>
        ["Opus", "Sonnet", "Haiku", "Small", "Tiny"].filter((name) => name !== omit).map((name) => ({
            provider: "mock", id: "mock-" + name.toLowerCase(), name: "Mock " + name, supportsImages: name !== "Haiku" && name !== textOnly,
        })),
    });
}, 60_000);
afterEach(() => phone?.end());
afterAll(() => machine?.stop());

const home = () => phone.views.get("home");
const models = () => phone.views.get("models");
const pick = (ref: string) => phone.run("models.pick", { ref });
const sent = () => [...phone.sockets.values()].flatMap((s) => [...s.asked.values()]).filter((m) => ["session.create", "session.send", "runs.start"].includes(m));

async function begin(storage?: Record<string, string>) {
    omit = textOnly = "";
    await machine.handle("models.list", { refresh: true });
    phone = startPhone(machine, { storage });
    for (const view of ["home", "box"]) phone.tell("open", view, view, "{}");
    await phone.run("start.on", { on: "Mac" });
    await until(() => home()?.git && !home().asking && home().model.name === "Mock Opus");
    phone.tell("open", "models", "models", "{}");
    await phone.run("models.several", { on: true });
    expect(models().picks).toEqual([opus]);
}

test("one or zero picks keep the draft without starting a run or sending a single message", async () => {
    await begin();
    for (const n of [1, 0]) {
        if (!n) await pick(opus);
        expect(models().picks).toHaveLength(n);
        expect(home()).toMatchObject({ several: "Pick 2–4 models", compareBlocked: "Pick 2–4 models" });
        expect(await phone.run("submit", { text: "Compare these" })).toEqual({ how: "kept" });
        expect(sent()).toEqual([]);
        phone.tell("open", "box", "box", "{}");
        expect(phone.views.get("box").text).toBe("Compare these");
    }
    for (const id of ["opus", "sonnet", "haiku", "small", "tiny"]) await pick("mock:mock-" + id);
    expect(models().picks).toEqual([opus, sonnet, "mock:mock-haiku", "mock:mock-small"]);
    expect(home().several).toBe("4 models");
    await phone.run("models.several", { on: false });
    expect(home().several).toBeUndefined();
    expect(models().picks).toBeUndefined();
}, 15_000);

test("incompatible attachments block all models until corrected, then successful runs clear only the submitted draft", async () => {
    await begin();
    const name = "mock:mock-haiku";
    await pick(name);
    const { id } = await phone.run("attach", picture);
    const box = () => phone.views.get("box");
    expect(box().blocked).toContain("Mock Haiku");
    expect(box().blocked).toContain("images");
    expect(await phone.run("submit", { text: "Read the picture" })).toEqual({ how: "kept" });
    expect(sent()).toEqual([]);
    expect(box().attachments[0].id).toBe(id);
    expect(models().picks).toEqual([opus, name]);
    await pick(name);
    await pick(sonnet);
    expect(home().compareBlocked).toBeUndefined();
    expect(box().blocked).toBeUndefined();
    phone.tell("open", "run", "page:run", "{}");
    const run = () => phone.views.get("run");
    const pending = phone.run("submit", { text: "Read the picture" });
    await until(() => run()?.title && !run().title.startsWith("Starting"), 15_000);
    if (run().title === "Trust this project first?") await phone.run("run.trust", { folder: machine.cwd, yes: true });
    expect(run().title).toBe("Sent to 2 of 2 models");
    expect(sent().every((m) => m === "runs.start")).toBe(true);
    await phone.run("typed", { text: "Next prompt" });
    const added = await phone.run("attach", { ...picture, name: "next.png" });
    await phone.run("run.close", {});
    expect(await pending).toEqual({ how: "sent" });
    expect(box().text).toBe("Next prompt");
    expect(box().attachments.map((a: { id: string }) => a.id)).toEqual([added.id]);
    expect(models().picks).toBeUndefined();
    expect(await phone.run("history", {})).toContain("Read the picture");
}, 30_000);

const twoMachines = () => begin({ "phone.machines": JSON.stringify([
        { key: "Mac", name: "Mac", id: machine.id, platform: "darwin" },
        { key: "Other", name: "Other", id: "second", platform: "darwin" },
    ]) });
async function go(machine: string) {
    await phone.run("homeOn", { machine });
    await until(() => home()?.on === machine && !home().going && !home().asking);
}

test("each machine keeps its own selection, even with identical model lists", async () => {
    await twoMachines();
    await pick(sonnet);
    await go("Other");
    expect(models().picks).toBeUndefined();
    await phone.run("models.several", { on: true });
    await pick("mock:mock-small");
    expect(models().picks).toEqual([opus, "mock:mock-small"]);
    await go("Mac");
    expect(models().picks).toEqual([opus, sonnet]);
    await phone.run("models.several", { on: false });
    await go("Other");
    expect(models().picks).toEqual([opus, "mock:mock-small"]);
    expect(sent()).toEqual([]);
}, 20_000);

test("a temporary listing gap never silently starts a smaller run", async () => {
    await begin();
    await pick(sonnet);
    await pick("mock:mock-small");
    phone.tell("close", "models");
    omit = "Sonnet";
    await phone.run("models.refresh", {});
    await until(() => home().compareBlocked);
    expect(home().compareBlocked).toContain("Mock Sonnet");
    expect((await phone.run("submit", { text: "Review" })).how).toBe("kept");
    expect(sent()).toEqual([]);
    phone.tell("open", "models", "models", "{}");
    expect(models().picks).toEqual([opus, sonnet, "mock:mock-small"]);
    expect(models().missing).toEqual([{ name: "Mock Sonnet", ref: sonnet }]);
    omit = "";
    await phone.run("models.refresh", {});
    await until(() => !home().compareBlocked);
    expect(models().picks).toEqual([opus, sonnet, "mock:mock-small"]);
    omit = "Sonnet";
    await phone.run("models.refresh", {});
    await until(() => home().compareBlocked);
    await pick(sonnet); // Explicitly remove the absent model.
    expect(models().picks).toEqual([opus, "mock:mock-small"]);
    expect(home().compareBlocked).toBeUndefined();
    expect(sent()).toEqual([]);
}, 15_000);

test("changing to a non-Git project explains the disabled button and keeps the selection", async () => {
    await begin();
    await pick(sonnet);
    await phone.run("project", { path: machine.dir });
    await until(() => home()?.cwd === machine.dir && !home().asking);
    expect(home().compareBlocked).toContain("Git");
    expect(models().canCompare).toBeUndefined();
    expect((await phone.run("submit", { text: "Review" })).how).toBe("kept");
    expect(sent()).toEqual([]);
    expect(models().picks).toEqual([opus, sonnet]);
    await phone.run("project", { path: machine.cwd });
    await until(() => !home().compareBlocked);
    expect(models().canCompare).toBe(true);
}, 15_000);

test("an offline comparison is kept without opening an uncertain run sheet", async () => {
    await begin();
    await pick(sonnet);
    phone.tell("open", "run", "page:run", "{}");
    phone.away = true;
    phone.drop();
    await until(() => !phone.sockets.size);
    expect(await phone.run("submit", { text: "Offline" })).toEqual({ how: "kept" });
    expect(phone.views.get("run")?.title).toBeUndefined();
    expect(models().picks).toEqual([opus, sonnet]);
    phone.tell("open", "box", "box", "{}");
    expect(phone.views.get("box").text).toBe("Offline");
}, 15_000);

test("the server refuses newly incompatible media even if the phone missed the listing change", async () => {
    await begin();
    await pick(sonnet);
    const { id } = await phone.run("attach", picture);
    for (const { ws } of phone.sockets.values()) {
        const deliver = ws.onmessage!;
        ws.onmessage = (e) => { if (!String(e.data).includes("models.changed")) deliver.call(ws, e); };
    }
    textOnly = "Sonnet";
    await machine.handle("models.list", { refresh: true });
    const box = () => phone.views.get("box");
    expect(box().blocked).toBeUndefined();
    phone.tell("open", "run", "page:run", "{}");
    const pending = phone.run("submit", { text: "Read the screenshot" });
    await until(() => phone.views.get("run")?.title === "The run didn't start");
    expect(JSON.stringify(phone.views.get("run"))).toContain("Mock Sonnet can't read images");
    await phone.run("run.close", {});
    expect(await pending).toEqual({ how: "kept" });
    phone.tell("open", "box", "box", "{}");
    expect(box().text).toBe("Read the screenshot");
    expect(box().attachments[0].id).toBe(id);
    expect(models().picks).toEqual([opus, sonnet]);
}, 15_000);

test("a successful run clears its restored prompt after switching machines and back", async () => {
    await twoMachines();
    await pick(sonnet);
    phone.tell("open", "run", "page:run", "{}");
    const pending = phone.run("submit", { text: "Test the project" });
    const run = () => phone.views.get("run");
    await until(() => run()?.title && !run().title.startsWith("Starting"), 15_000);
    if (run().title === "Trust this project first?") await phone.run("run.trust", { folder: machine.cwd, yes: true });
    expect(run().title).toBe("Sent to 2 of 2 models");
    await go("Other");
    await phone.run("typed", { text: "Other prompt" });
    await go("Mac");
    expect(phone.views.get("box").text).toBe("Test the project");
    await phone.run("run.close", {});
    expect(await pending).toEqual({ how: "sent" });
    expect(phone.views.get("box").text).toBe("");
    expect(models().picks).toBeUndefined();
    await go("Other");
    expect(phone.views.get("box").text).toBe("Other prompt");
}, 30_000);
