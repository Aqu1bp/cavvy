// An agent CLI's sign-in started from a window, with no session behind it (src/server/cli-sign-ins.ts): the setup
// screen's "Sign in". Run against the pretend CLI for real: what each window is sent on the way, that it's turned on
// only once the CLI's own status says it's signed in, and that a sign-in nobody is left to see is stopped.

import { afterAll, beforeEach, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";
import { acmeRecipe, fakeSignInCli } from "../scripts/fake-signin-cli";

const iso = isolate();
const dir = tempDir("cavvy-cli-signin-");
const acme = fakeSignInCli(dir);
process.env.PATH = `${acme.bin}:${process.env.PATH}`;

const { CliSignIns } = await import("../src/server/cli-sign-ins");
const { localSignInHost } = await import("../src/agent/sign-in-host");
import type { CliSignIn } from "../src/server/protocol";
import type { SignInHost } from "../src/agent/sign-in";
import type { SignInRecipe } from "../src/agent/sign-in-recipes";

afterAll(() => iso.cleanup());
beforeEach(() => acme.reset());

/** The pretend CLI's sign-in, as an agent CLI's recipe: found by its provider, run as `acme`. */
function signIns(flow: Parameters<typeof acmeRecipe>[0] = "browser", o: { connect?: () => Promise<void> } = {}) {
    const recipe = { ...acmeRecipe(flow), provider: "claude-code" } as SignInRecipe;
    const real = localSignInHost({ away: false });
    // Run as the pretend CLI, not as this machine's own Claude Code.
    const bare = (r: SignInRecipe) => ({ ...r, provider: undefined });
    const host: SignInHost = { ...real, run: (r, w, x) => real.run(bare(r), w, x), start: (r, w, x) => real.start(bare(r), w, x) };
    const sent = new Map<string, CliSignIn[]>();
    const connected: string[] = [];
    const s = new CliSignIns<string>({
        recipes: () => [recipe],
        host: () => host,
        send: (client, ev) => void sent.set(client, [...(sent.get(client) ?? []), ev]),
        signedIn: async (provider) => {
            await o.connect?.();
            connected.push(provider);
        },
    });
    const of = (client: string) => sent.get(client) ?? [];
    const until = async (client: string, ok: (ev: CliSignIn) => boolean, what: string) => {
        const end = Date.now() + 8000;
        while (Date.now() < end) {
            const last = of(client).at(-1);
            if (last && ok(last)) return last;
            await Bun.sleep(15);
        }
        throw new Error(`${client} was never sent ${what}; last: ${JSON.stringify(of(client).at(-1))}`);
    };
    return { s, of, until, connected };
}

test("only a CLI Cavvy has a sign-in for can be signed in from a window", () => {
    const x = signIns();
    expect([...x.s.providers()]).toEqual(["claude-code"]);
    expect(x.s.start("opencode", "w1")).toBe(false);
    expect(x.of("w1")).toEqual([]);
});

test("the window is sent how it stands, past its question, and it's turned on once the CLI says it's signed in", async () => {
    const x = signIns();
    expect(x.s.start("claude-code", "w1")).toBe(true);
    const wait = await x.until("w1", (ev) => ev.view?.step === "browser" && Boolean(ev.view.url), "the wait for the browser");
    expect(wait.view).toMatchObject({ target: "acme", url: "https://acme.example/authorize?state=abc" });
    // The user pressed Sign in: nothing asked them again.
    expect(x.of("w1").some((ev) => ev.view?.step === "ask" && !ev.view.busy)).toBe(false);
    expect(x.connected).toEqual([]);
    acme.approve("me@example.com");
    expect(await x.until("w1", (ev) => Boolean(ev.end), "its end")).toEqual({ provider: "claude-code", end: "in" });
    expect(x.connected).toEqual(["claude-code"]);
});

test("already signed in: turned on at once, with nothing to show", async () => {
    acme.signIn("me@example.com");
    const x = signIns();
    x.s.start("claude-code", "w1");
    expect(await x.until("w1", (ev) => Boolean(ev.end), "its end")).toEqual({ provider: "claude-code", end: "in" });
    expect(x.of("w1")).toHaveLength(1);
    expect(x.connected).toEqual(["claude-code"]);
});

test("signed in but not turned on: the window is told why", async () => {
    acme.signIn("me@example.com");
    const x = signIns("browser", { connect: async () => { throw new Error("Claude Code couldn't list its models."); } });
    x.s.start("claude-code", "w1");
    expect(await x.until("w1", (ev) => Boolean(ev.end), "its end")).toEqual({ provider: "claude-code", end: "in", error: "Claude Code couldn't list its models." });
});

test("put off: its command is stopped, nothing is turned on, and it can be started again", async () => {
    const x = signIns();
    x.s.start("claude-code", "w1");
    await x.until("w1", (ev) => ev.view?.step === "browser" && Boolean(ev.view.url), "the wait for the browser");
    x.s.act("claude-code", "w1", { action: "later" });
    expect(await x.until("w1", (ev) => Boolean(ev.end), "its end")).toEqual({ provider: "claude-code", end: "later" });
    // The page finished after all: nobody is waiting for it.
    acme.approve();
    await Bun.sleep(200);
    expect(x.connected).toEqual([]);
    expect(x.s.start("claude-code", "w1")).toBe(true);
    x.s.stop();
});

test("a code to paste back goes to the CLI; other steps of a card aren't a window's to take here", async () => {
    const x = signIns("paste");
    x.s.start("claude-code", "w1");
    // On this machine a paste sign-in asks first for nothing: its field comes with the link.
    await x.until("w1", (ev) => ev.view?.step === "paste", "the field");
    expect(() => x.s.act("claude-code", "w1", { action: "token" })).toThrow("That can't be done here.");
    expect(() => x.s.act("claude-code", "w1", { action: "keys", value: "x" })).toThrow();
    x.s.act("claude-code", "w1", { action: "submit", value: "good-code" });
    expect(await x.until("w1", (ev) => Boolean(ev.end), "its end")).toMatchObject({ end: "in" });
    expect(x.connected).toEqual(["claude-code"]);
});

test("a second window joins the one under way and is shown where it stands; both hear its end", async () => {
    const x = signIns();
    x.s.start("claude-code", "w1");
    const wait = await x.until("w1", (ev) => ev.view?.step === "browser" && Boolean(ev.view.url), "the wait for the browser");
    expect(x.s.start("claude-code", "w2")).toBe(true);
    expect(x.of("w2")).toEqual([wait]);
    acme.approve();
    await x.until("w1", (ev) => ev.end === "in", "its end");
    expect(x.of("w2").at(-1)).toEqual({ provider: "claude-code", end: "in" });
    // One sign-in, turned on once.
    expect(x.connected).toEqual(["claude-code"]);
});

test("put off in one window, it goes on in another that shows it; one that has left can't change it", async () => {
    const x = signIns();
    x.s.start("claude-code", "w1");
    x.s.start("claude-code", "w2");
    await x.until("w1", (ev) => ev.view?.step === "browser" && Boolean(ev.view.url), "the wait for the browser");
    x.s.act("claude-code", "w1", { action: "later" });
    expect(x.of("w1").at(-1)).toEqual({ provider: "claude-code", end: "later" });
    x.s.act("claude-code", "w1", { action: "later" });
    expect(x.of("w2").some((ev) => ev.end)).toBe(false);
    acme.approve();
    await x.until("w2", (ev) => ev.end === "in", "its end");
    expect(x.of("w1").at(-1)).toEqual({ provider: "claude-code", end: "later" });
});

test("a sign-in no window is left to show is stopped; one still shown elsewhere goes on", async () => {
    const x = signIns();
    x.s.start("claude-code", "w1");
    x.s.start("claude-code", "w2");
    await x.until("w1", (ev) => ev.view?.step === "browser" && Boolean(ev.view.url), "the wait for the browser");
    x.s.drop("w1");
    await Bun.sleep(100);
    expect(x.of("w2").some((ev) => ev.end)).toBe(false);
    x.s.drop("w2");
    await Bun.sleep(100);
    // Stopped, with nobody to tell: starting again is a new sign-in (one joined would be shown where it stands at once).
    expect(x.s.start("claude-code", "w3")).toBe(true);
    expect(x.of("w3")).toEqual([]);
    expect(x.connected).toEqual([]);
    x.s.stop();
});
