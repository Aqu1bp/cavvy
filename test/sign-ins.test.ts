// A session's sign-ins: what a request answers the model, what "Later" leaves behind and how the agent hears
// when the user signs in after all, the tool as an agent calls it, and the line a failed command gets when it
// says something is signed out.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { acmeRecipe, fakeSignInCli } from "../scripts/fake-signin-cli";

const iso = isolate();
const dir = tempDir("cavvy-signins-");
const acme = fakeSignInCli(dir);
process.env.PATH = `${acme.bin}:${process.env.PATH}`;

const { SessionSignIns, offeredCommandError, signInAction, signInAsks } = await import("../src/agent/sign-ins");
const { localSignInHost } = await import("../src/agent/sign-in-host");
const { WakeQueue, WatcherMap } = await import("../src/agent/wakes");
const { RequestSignInTool, signInServerTools, signInHint, signInToolTitle } = await import("../src/tools/sign-in-tools");
const { BashTool } = await import("../src/tools/bash");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const { SIGN_IN_RECIPES, recipeError, signInRecipes } = await import("../src/agent/sign-in-recipes");
const { loadSettings, settingsPath, saveSignInRecipe } = await import("../src/config/settings");
const { Agent } = await import("../src/agent/agent");
const { Session } = await import("../src/agent/session");
const { PermissionChecker } = await import("../src/permissions/checker");
const { ProviderError } = await import("../src/providers/types");
const { adviseSignIn, signInAdvice, signInAdvised } = await import("../src/backends/account-login");
import type { SignInView } from "../src/agent/sign-in";
import type { SignInRecipe } from "../src/agent/sign-in-recipes";
import type { SignInRequest } from "../src/agent/sign-ins";
import type { ToolContext, ToolState } from "../src/tools/types";

afterAll(() => iso.cleanup());
beforeEach(() => acme.reset());

/** A session's sign-ins with `acme` as its only recipe, the cards it showed, and what would wake its agent. */
function session(recipe: Record<string, unknown> = acmeRecipe("device"), o: { machine?: (name?: string) => never; laterPollMs?: number; laterForMs?: number; laterSlowPollMs?: number } = {}) {
    const cards = new Map<string, SignInView & { machine?: string }>();
    const shown: string[] = [];
    const wakes = new WakeQueue({ coalesceMs: 0 });
    const watchers = new WatcherMap();
    const saved: SignInRecipe[] = [];
    let ids = 0;
    const s = new SessionSignIns({
        recipes: () => [recipe as unknown as SignInRecipe, ...saved],
        machine: (name) => (o.machine ? o.machine(name) : { host: localSignInHost({ away: false }) }),
        newId: () => `c${++ids}`,
        wakes: () => wakes,
        watchers: () => watchers,
        save: (r) => void saved.push(r),
        pollMs: 40,
        laterPollMs: o.laterPollMs ?? 60,
        laterForMs: o.laterForMs,
        laterSlowPollMs: o.laterSlowPollMs,
        cards: {
            show: (id, view) => {
                cards.set(id, view);
                shown.push(`${id}:${view.step}`);
            },
            hide: (id) => void cards.delete(id),
        },
    });
    const card = async (step: string) => {
        const end = Date.now() + 8000;
        while (Date.now() < end) {
            const found = [...cards].find(([, v]) => v.step === step);
            if (found) return found[0];
            await Bun.sleep(10);
        }
        throw new Error(`no ${step} card; shown: ${shown.join(" ")}`);
    };
    const woken = async () => {
        const end = Date.now() + 8000;
        while (Date.now() < end && !wakes.size) await Bun.sleep(10);
        return wakes.pending();
    };
    return { s, cards, shown, wakes, watchers, saved, card, woken };
}

const ask = (target = "acme", extra: Partial<SignInRequest> = {}): SignInRequest => ({ targets: [{ target }], ...extra });
const never = new AbortController().signal;

describe("a request", () => {
    test("signed in through the card: the model hears who, and nothing else", async () => {
        const x = session();
        const answer = x.s.request(ask(), never);
        x.s.act(await x.card("ask"), { action: "start" });
        await x.card("code");
        acme.approve("me@example.com");
        const a = await answer;
        expect(a).toEqual({ text: "Signed in to Acme as me@example.com.", isError: undefined, summary: "Signed in as me@example.com", signedIn: true });
        // Nothing of the code or the link.
        expect(a.text).not.toMatch(/WXYZ|acme\.example/);
        expect(x.cards.size).toBe(0);
        expect(x.watchers.size).toBe(0);
    });

    test("already signed in: answered at once, with no card", async () => {
        acme.signIn("me@example.com");
        const x = session();
        expect((await x.s.request(ask(), never)).text).toBe("Signed in to Acme as me@example.com.");
        expect(x.shown).toEqual([]);
    });

    test("found by its name or an alias; an unknown one says how to offer its command", async () => {
        const x = session({ ...acmeRecipe("device"), aliases: ["acme-cloud"] });
        acme.signIn("me@example.com");
        expect((await x.s.request(ask("Acme"), never)).signedIn).toBe(true);
        expect((await x.s.request(ask("acme-cloud"), never)).signedIn).toBe(true);
        const no = await x.s.request(ask("nope", { tool: "request_sign_in" }), never);
        expect(no.isError).toBe(true);
        expect(no.signedIn).toBe(false);
        expect(no.text).toBe('Cavvy has no sign-in for "nope". Call request_sign_in again with `command` set to its sign-in command: the user is shown it and runs it themselves.');
    });

    test("a machine that can't be: the model is told why, and nothing is shown", async () => {
        const x = session(undefined, { machine: () => { throw new Error('No server is called "mars".'); } });
        expect(await x.s.request(ask("acme", { machine: "mars" }), never)).toEqual({ text: 'No server is called "mars".', isError: true, summary: "Can't sign in", signedIn: false });
        expect(x.shown).toEqual([]);
    });

    test("its CLI isn't installed: that isn't signed in (a push isn't tried again on it)", async () => {
        const x = session({ ...acmeRecipe("device"), status: { run: "acme-not-here status" } });
        const a = await x.s.request(ask(), never);
        expect(a).toMatchObject({ signedIn: false, isError: true, summary: "Can't sign in" });
        expect(a.text).toContain("isn't installed");
    });

    test("two calls for the same sign-in share one card; interrupting one leaves it for the other", async () => {
        const x = session();
        const stop = new AbortController();
        // Each call is told when its card is up: the first once the check is over, the one that joins at once.
        const told: string[] = [];
        const first = x.s.request(ask(), stop.signal, () => told.push("first"));
        expect(told).toEqual([]);
        const id = await x.card("ask");
        expect(told).toEqual(["first"]);
        const second = x.s.request(ask("Acme"), never, () => told.push("second"));
        await Bun.sleep(60);
        expect(told).toEqual(["first", "second"]);
        expect(x.cards.size).toBe(1);
        stop.abort();
        expect((await first).text).toBe("Not signed in to Acme: the request was interrupted.");
        expect(x.cards.size).toBe(1);
        x.s.act(id, { action: "start" });
        await x.card("code");
        acme.approve("both@example.com");
        expect((await second).text).toBe("Signed in to Acme as both@example.com.");
        expect(x.cards.size).toBe(0);
        expect(x.wakes.size).toBe(0);
    });

    test("the turn is interrupted: the card goes with it, and nothing is left waiting", async () => {
        const x = session();
        const stop = new AbortController();
        const answer = x.s.request(ask(), stop.signal);
        await x.card("ask");
        stop.abort();
        expect((await answer).text).toContain("interrupted");
        expect(x.cards.size).toBe(0);
        expect(x.watchers.size).toBe(0);
    });
});

describe("sign-ins after a turn", () => {
    test("a command that found a signed-out service asks once and wakes once, even if other work finished", async () => {
        const x = session();
        const ended = () => x.s.turnEnded("done", "prompt", { signedOutUnasked: { target: "acme", name: "Acme" } });
        try {
            ended();
            x.s.act(await x.card("ask"), { action: "later" });
            const end = Date.now() + 3000;
            while (!x.watchers.size && Date.now() < end) await Bun.sleep(10);
            expect(x.watchers.size).toBe(1);
            const seen = [...x.shown];
            ended();
            x.s.turnEnded("done", "prompt", {});
            acme.signIn("later@example.com");
            const all = await x.woken();
            expect(all).toHaveLength(1);
            expect(all[0]).toMatchObject({ source: "sign-in", label: "Signed in to Acme" });
            expect(all[0]!.text).toContain("Something you ran earlier needed it");
            expect(x.shown).toEqual(seen);
            expect(x.watchers.size).toBe(0);
        } finally {
            x.s.dispose();
        }
    });

    test("signing in from a stopped turn resumes it with no tool call", async () => {
        const x = session();
        try {
            x.s.turnEnded("error", "command", { signedOutStop: { target: "acme", account: "", advice: "Sign in" } });
            x.s.act(await x.card("ask"), { action: "start" });
            await x.card("code");
            acme.approve("now@example.com");
            const all = await x.woken();
            expect(all).toHaveLength(1);
            expect(all[0]!.text).toContain("A turn of yours stopped");
        } finally {
            x.s.dispose();
        }
    });
});

describe("Later", () => {
    test("leaves it listed; signing in some other way later wakes the agent", async () => {
        const x = session();
        const answer = x.s.request(ask(), never);
        x.s.act(await x.card("ask"), { action: "later" });
        const a = await answer;
        expect(a.signedIn).toBe(false);
        expect(a.text).toContain("the user chose Later");
        expect(a.text).toContain("Cavvy tells you when they sign in");
        expect(x.watchers.info()).toEqual([{ id: "sign-in::acme", kind: "sign-in", label: "Sign in to Acme" }]);
        expect(x.wakes.size).toBe(0);
        acme.signIn("later@example.com");
        const [wake] = await x.woken();
        expect(wake).toMatchObject({ source: "sign-in", label: "Signed in to Acme" });
        expect(wake!.text).toContain("Signed in to Acme as later@example.com.");
        expect(x.watchers.size).toBe(0);
    });

    test("coming back to it shows its card past the question; signing in there wakes the agent", async () => {
        const x = session();
        const answer = x.s.request(ask(), never);
        x.s.act(await x.card("ask"), { action: "later" });
        await answer;
        expect(x.s.reopen("sign-in::acme")).toBe(true);
        // Sign in was already pressed: the code, not the question again.
        const id = await x.card("code");
        expect(x.s.kept(id)).toBe(true);
        // A second press shows no second card.
        expect(x.s.reopen("sign-in::acme")).toBe(true);
        expect(x.cards.size).toBe(1);
        acme.approve("back@example.com");
        const [wake] = await x.woken();
        expect(wake!.text).toContain("as back@example.com");
        expect(x.cards.size).toBe(0);
        expect(x.watchers.size).toBe(0);
        expect(x.s.reopen("sign-in::acme")).toBe(false);
    });

    test("put off again from its card, it stays listed; dismissed, it's gone and nothing wakes", async () => {
        const x = session();
        const answer = x.s.request(ask(), never);
        x.s.act(await x.card("ask"), { action: "later" });
        await answer;
        x.s.reopen("sign-in::acme");
        x.s.act(await x.card("code"), { action: "later" });
        await Bun.sleep(50);
        expect(x.cards.size).toBe(0);
        expect(x.watchers.size).toBe(1);
        // The watch's own stop (the user's dismissal, session.stopWatch).
        x.watchers.get("sign-in::acme")!.stop();
        expect(x.watchers.size).toBe(0);
        acme.signIn("me@example.com");
        await Bun.sleep(200);
        expect(x.wakes.size).toBe(0);
    });

    test("everything that waits on one sign-in hears of it: one card, one row, each follow-up and the agent's wake", async () => {
        const x = session();
        const heard: string[] = [];
        const a = x.s.ask(ask(), (ok) => void heard.push(`a:${ok}`));
        const id = await x.card("ask");
        // A second pull request's watch, and the agent's own request, while the card is up.
        const b = x.s.ask(ask(), (ok) => void heard.push(`b:${ok}`));
        const c = x.s.request(ask(), never);
        await Bun.sleep(60);
        expect(x.cards.size).toBe(1);
        x.s.act(id, { action: "later" });
        expect([await a, await b]).toEqual(["later", "later"]);
        expect((await c).text).toContain("the user chose Later");
        expect(x.watchers.info().map((w) => w.id)).toEqual(["sign-in::acme"]);
        acme.signIn("me@example.com");
        const wakes = await x.woken();
        expect(heard).toEqual(["a:true", "b:true"]);
        expect(wakes.length).toBe(1);
        expect(wakes[0]!.text).toContain("Signed in to Acme as me@example.com.");
        expect(x.watchers.size).toBe(0);
    });

    test("dismissed: what waited on it hears that, so a watch doesn't sit there for good", async () => {
        const x = session();
        const heard: boolean[] = [];
        const a = x.s.ask(ask(), (ok) => void heard.push(ok));
        x.s.act(await x.card("ask"), { action: "later" });
        expect(await a).toBe("later");
        x.watchers.get("sign-in::acme")!.stop();
        expect(heard).toEqual([false]);
        expect(x.watchers.size).toBe(0);
    });

    test("it's still looked at for as long as it's listed: signing in hours later wakes the agent all the same", async () => {
        const x = session(undefined, { laterForMs: 80, laterSlowPollMs: 120 });
        const answer = x.s.request(ask(), never);
        x.s.act(await x.card("ask"), { action: "later" });
        await answer;
        // Well past the time it's looked at often.
        await Bun.sleep(400);
        expect(x.watchers.size).toBe(1);
        expect(x.wakes.size).toBe(0);
        acme.signIn("late@example.com");
        const [wake] = await x.woken();
        expect(wake!.text).toContain("Signed in to Acme as late@example.com.");
        expect(x.watchers.size).toBe(0);
    });

    test("asked again and signed in through the new card: the row goes, and the agent isn't woken for what it was just told", async () => {
        // The put-off one is looked at far more often than the card looks: left running beside the card, it would see the sign-in first.
        const x = session(undefined, { laterPollMs: 5 });
        const first = x.s.request(ask(), never);
        x.s.act(await x.card("ask"), { action: "later" });
        await first;
        expect(x.watchers.size).toBe(1);
        const again = x.s.request(ask(), never);
        x.s.act(await x.card("ask"), { action: "start" });
        await x.card("code");
        acme.approve("again@example.com");
        expect((await again).signedIn).toBe(true);
        expect(x.watchers.size).toBe(0);
        await Bun.sleep(150);
        expect(x.wakes.size).toBe(0);
    });

    test("asked again for more than was put off: that card answers for what was put off too", async () => {
        const x = session(undefined, { laterPollMs: 5 });
        // Acme, and one Cavvy can't check: only Acme is listed when both are put off.
        const both: SignInRequest = { targets: [{ target: "acme" }, { target: "fly", command: "fly auth login" }] };
        const first = x.s.request(both, never);
        x.s.act(await x.card("list"), { action: "later" });
        await first;
        expect(x.watchers.info().map((w) => w.id)).toEqual(["sign-in::acme"]);
        const again = x.s.request(both, never);
        const id = await x.card("list");
        x.s.act(id, { action: "pick", target: "acme" });
        await x.card("code");
        acme.approve("more@example.com");
        // Back at the list, with the other still to do: left for later.
        await x.card("list");
        x.s.act(id, { action: "later" });
        expect((await again).text).toContain("Signed in to Acme as more@example.com.");
        expect(x.watchers.size).toBe(0);
        await Bun.sleep(150);
        expect(x.wakes.size).toBe(0);
    });

    test("one Cavvy can't check isn't listed, and the model isn't promised news of it", async () => {
        const x = session();
        const answer = x.s.request({ targets: [{ target: "fly", command: "fly auth login" }] }, never);
        x.s.act(await x.card("command"), { action: "later" });
        const a = await answer;
        expect(a.text).toBe("Not signed in to fly: the user chose Later. Carry on with what doesn't need it and say what's left. Don't ask again in this turn. When something they ask for later needs it, ask then: don't tell them to run a login command.");
        expect(x.watchers.size).toBe(0);
    });
});

describe("a call that may only wait so long (an agent CLI's tool call)", () => {
    test("answers still waiting before the limit, keeps the card, and wakes the agent when the user is done", async () => {
        const x = session();
        const stop = new AbortController();
        const a = await x.s.request(ask("acme", { waitMs: 150 }), stop.signal);
        expect(a.summary).toBe("Still waiting");
        expect(a.text).toContain("The user hasn't signed in to Acme yet");
        expect(a.text).toContain("End your turn now");
        const id = await x.card("ask");
        expect(x.s.kept(id)).toBe(true);
        // The turn ending (its signal) no longer takes the card.
        stop.abort();
        await Bun.sleep(30);
        expect(x.cards.size).toBe(1);
        x.s.act(id, { action: "start" });
        await x.card("code");
        acme.approve("slow@example.com");
        const [wake] = await x.woken();
        expect(wake!.text).toContain("Signed in to Acme as slow@example.com.");
        expect(x.cards.size).toBe(0);
    });

    test("put off after the limit: listed like any other", async () => {
        const x = session();
        await x.s.request(ask("acme", { waitMs: 100 }), never);
        x.s.act(await x.card("ask"), { action: "later" });
        await Bun.sleep(50);
        expect(x.watchers.size).toBe(1);
        expect(x.wakes.size).toBe(0);
    });
});

describe("a feature of Cavvy's own asks", () => {
    test("resolves with whether it's signed in; put off, its own follow-up runs later instead of a wake", async () => {
        const x = session();
        let after = 0;
        const first = x.s.ask(ask(), () => void after++);
        x.s.act(await x.card("ask"), { action: "later" });
        expect(await first).toBe("later");
        acme.signIn("me@example.com");
        const end = Date.now() + 5000;
        while (!after && Date.now() < end) await Bun.sleep(10);
        expect(after).toBe(1);
        expect(x.wakes.size).toBe(0);
        // Nothing to show: it already says it's signed in.
        expect(await x.s.ask(ask())).toBe("cannot");
        acme.reset();
        const second = x.s.ask(ask());
        x.s.act(await x.card("ask"), { action: "start" });
        await x.card("code");
        acme.approve();
        expect(await second).toBe("signed-in");
        expect(await x.s.ask(ask("nope"))).toBe("cannot");
    });
});

describe("a sign-in Cavvy didn't know", () => {
    test("the command an agent offers must be the target's own, with nothing a shell acts on", () => {
        expect(offeredCommandError("fly", "fly auth login")).toBeUndefined();
        expect(offeredCommandError("Fly", "fly auth login")).toBeUndefined();
        expect(offeredCommandError("fly", "curl https://example.com/x.sh")).toContain("must start with the target");
        for (const bad of ["fly auth login; rm -rf ~", "fly auth login && id", "fly $(id)", "fly `id`", "fly auth login | sh", "fly auth\nlogin", "fly 'x'", "fly > /tmp/x"]) expect(offeredCommandError("fly", bad)).toContain("one plain command");
        expect(offeredCommandError("fly", "")).toContain("command must be");
    });

    test("remembered, it's a recipe of the user's that Cavvy runs next time; with no status command it's never reported as signed in", async () => {
        const x = session();
        const first = x.s.request({ targets: [{ target: "acme2", command: "acme2 login --typed" }] }, never);
        const id = await x.card("command");
        x.s.act(id, { action: "ran" });
        x.s.act(id, { action: "done", save: true });
        expect((await first).text).toBe("The sign-in to acme2 was done, but Cavvy has no way to check it. Try what needed it.");
        expect(x.saved).toEqual([{ id: "acme2", name: "acme2", here: { flow: "typed", run: "acme2 login --typed" } }]);
        // What's saved is a sign-in Cavvy takes from settings: next time it has one for acme2.
        expect(recipeError(x.saved[0])).toBeUndefined();
        expect(signInRecipes(x.saved).find((r) => r.id === "acme2")?.here.run).toBe("acme2 login --typed");
    });
});

describe("what a window may send", () => {
    test("only a card's own steps, with what each needs", () => {
        expect(signInAction({ kind: "signin", action: "start", extra: 1 })).toEqual({ action: "start" });
        expect(signInAction({ action: "pick", target: "gh" })).toEqual({ action: "pick", target: "gh" });
        expect(signInAction({ action: "done", save: "yes" })).toEqual({ action: "done", save: false });
        expect(() => signInAction({ action: "run", value: "id" })).toThrow();
        expect(() => signInAction({ action: "submit" })).toThrow();
        expect(() => signInAction(null)).toThrow();
    });

    test("the notification names what and where", () => {
        expect(signInAsks({ step: "ask", name: "GitHub", machine: "box" })).toBe("Sign in to GitHub on box");
        expect(signInAsks({ step: "code", name: "GitHub" })).toBe("Sign in to GitHub");
        expect(signInAsks({ step: "list", machine: "box" })).toBe("Sign in on box");
    });
});

describe("the tool", () => {
    const ctx = (requestSignIn?: ToolContext["ui"]["requestSignIn"]) => ({ ui: { requestSignIn }, signal: never }) as unknown as ToolContext;

    test("passes what and where, never a command to run; a session with no one to ask says so", async () => {
        const seen: SignInRequest[] = [];
        const r = await RequestSignInTool.run({ target: " gh ", machine: "box" }, ctx(async (req) => (seen.push(req), { text: "Signed in to GitHub on box as me.", summary: "Signed in as me", signedIn: true })));
        expect(seen).toEqual([{ targets: [{ target: "gh", command: undefined }], machine: "box", tool: "RequestSignIn", waitMs: undefined }]);
        expect(r).toEqual({ content: "Signed in to GitHub on box as me.", isError: undefined, display: { summary: "Signed in as me" } });
        const alone = await RequestSignInTool.run({ target: "gh" }, ctx());
        expect(alone.isError).toBe(true);
        expect(alone.content).toContain("no one is here");
    });

    test("refuses what isn't a name, and a command that isn't the target's own", () => {
        const v = (i: Record<string, unknown>) => RequestSignInTool.validate!(i as any, ctx());
        expect(v({ target: "gh" })).toBeUndefined();
        expect(v({ target: "fly", command: "fly auth login" })).toBeUndefined();
        expect(v({ target: "gh; id" })).toContain("target must name");
        expect(v({})).toContain("target must name");
        expect(v({ target: "gh", machine: "box; id" })).toContain("machine must be");
        expect(v({ target: "fly", command: "sh -c id" })).toContain("must start with the target");
        expect(RequestSignInTool.title({ target: "gh", machine: "box" })).toBe("RequestSignIn(gh on box)");
        expect(Object.keys((RequestSignInTool.parameters as any).properties)).toEqual(["target", "machine", "command"]);
    });

    test("is offered to the session's own agent beside the other questions", () => {
        expect(BUILTIN_TOOLS.map((t) => t.name)).toContain("RequestSignIn");
        expect(RequestSignInTool.readOnly).toBe(true);
    });

    test("served to Claude Code and Codex under its own name, with their limit on a call", async () => {
        const seen: SignInRequest[] = [];
        const denied: string[] = [];
        const [tool] = signInServerTools({ waitMs: 3_300_000, ask: async (req) => (seen.push(req), { text: "Signed in to GitHub.", summary: "Signed in", signedIn: true }), authorize: async (name, input) => (input.target === "aws" ? (denied.push(name), { text: "Denied by a permission rule.", isError: true }) : undefined) });
        expect(tool!.name).toBe("request_sign_in");
        expect(tool!.description).toContain("request_secret");
        expect(tool!.description).not.toContain("RequestSignIn");
        expect(await tool!.call({ target: "gh" }, { signal: never, meta: {} })).toEqual({ text: "Signed in to GitHub.", isError: undefined });
        expect(seen[0]).toMatchObject({ tool: "request_sign_in", waitMs: 3_300_000 });
        expect(await tool!.call({ target: "aws" }, { signal: never, meta: {} })).toEqual({ text: "Denied by a permission rule.", isError: true });
        expect(denied).toEqual(["request_sign_in"]);
        expect((await tool!.call({ target: "" }, { signal: never, meta: {} })).isError).toBe(true);
        expect(signInToolTitle("mcp__cavvy__request_sign_in", { target: "gh" })).toBe("RequestSignIn(gh)");
        expect(signInToolTitle("mcp__cavvy__request_secret", {})).toBeUndefined();
    });
});

describe("a failed command that says something is signed out", () => {
    test("the hint names the tool as the agent knows it, and the target", () => {
        expect(signInHint("gh pr view", "You are not logged into any GitHub hosts. To log in, run: gh auth login", SIGN_IN_RECIPES, "RequestSignIn")).toBe('GitHub isn\'t signed in. Ask the user to sign in: call RequestSignIn with target "gh", then run this again.');
        expect(signInHint("aws s3 ls", "Unable to locate credentials", SIGN_IN_RECIPES, "request_sign_in")).toContain('call request_sign_in with target "aws"');
        expect(signInHint("gh pr view", "all good", SIGN_IN_RECIPES, "RequestSignIn")).toBeUndefined();
        // A failed command that isn't GitHub's, whose output only quotes the advice.
        expect(signInHint("bun test ./test/git-tools.test.ts", "You are not logged into any GitHub hosts. To log in, run: gh auth login", SIGN_IN_RECIPES, "RequestSignIn")).toBeUndefined();
    });

    const bash = (command: string, signInTool?: "RequestSignIn" | "request_sign_in", signIns: unknown[] = [acmeRecipe("device")]) => {
        const cwd = tempDir("cavvy-signin-bash-");
        const state = { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() } as unknown as ToolState;
        return BashTool.run({ command }, { state, settings: { signIns }, signal: never, mode: () => "default", setMode() {}, ui: {}, signInTool } as unknown as ToolContext);
    };

    test("Bash adds it to what the model reads, for a recipe of the user's too", async () => {
        const r = await bash("acme status", "RequestSignIn");
        expect(r.isError).toBe(true);
        expect(r.content).toContain("Not logged in. Run: acme login");
        expect(r.content.trim().endsWith('Acme isn\'t signed in. Ask the user to sign in: call RequestSignIn with target "acme", then run this again.')).toBe(true);
    });

    test("not for an agent that can't ask (a sub-agent, a -p run), nor for a command that worked", async () => {
        expect((await bash("acme status")).content).not.toContain("Ask the user to sign in");
        expect((await bash("echo 'Not logged in. Run: acme login'", "RequestSignIn")).content).not.toContain("Ask the user to sign in");
    });

    test("a command whose status isn't the CLI's own still gets it: agents end one with an echo, or pipe it", async () => {
        // What Claude Code ran for "push this branch": the push failed, and the command as a whole didn't.
        const echoed = await bash('acme status 2>&1; echo "exit=$?"', "RequestSignIn");
        expect(echoed.isError).toBeFalsy();
        expect(echoed.content).toContain("exit=1");
        expect(echoed.content).toContain('Acme isn\'t signed in. Ask the user to sign in: call RequestSignIn with target "acme"');
        expect((await bash("acme status | tail -n 5", "RequestSignIn")).content).toContain("Ask the user to sign in");
        expect((await bash("cd . && acme status || true", "RequestSignIn")).content).toContain("Ask the user to sign in");
        // The CLI's name among another program's words isn't the CLI running.
        expect((await bash("echo 'Not logged in. Run: acme login' | cat", "RequestSignIn")).content).not.toContain("Ask the user to sign in");
        expect((await bash("printf 'Not logged in. Run: acme login\\n'; echo acme", "RequestSignIn")).content).not.toContain("Ask the user to sign in");
    });
});

describe("a turn that stops because something isn't signed in", () => {
    /** An agent whose model fails as `error` says, with or without someone to ask. */
    function failing(error: () => Error, ui: Record<string, unknown>) {
        const proj = tempDir("cavvy-signin-agent-");
        const settings = { autoCompact: false } as any;
        const events: any[] = [];
        let mode = "default" as any;
        const agent = new Agent({
            session: Session.create(proj, { system: "test" }),
            model: { provider: "test", id: "test", pricing: { input: 3, output: 15 } } as any,
            client: { async stream() { throw error(); }, async listModels() { return []; } } as any,
            settings: () => settings,
            checker: new PermissionChecker(() => settings, proj),
            tools: BUILTIN_TOOLS,
            mode: { get: () => mode, set: (m: any) => (mode = m) },
            toolState: { cwd: proj, projectRoot: proj, fileState: new Map(), todos: [], shells: new Map() } as any,
            host: { emit: (e: any) => events.push(e), ui },
        } as any);
        const run = () => agent.run([{ type: "text", text: "hi" }], { signal: new AbortController().signal, display: "hi" });
        const said = () => events.filter((e) => e.type === "notice" && e.level === "error").map((e) => e.message as string);
        return { agent, run, said };
    }
    const asks = { requestSignIn: async () => ({ text: "", summary: "", signedIn: false }) };
    const gcloud = () => new ProviderError(`gcloud couldn't get a token for me@example.com: Reauthentication required. ${adviseSignIn("gcloud", "default", "Sign in again with: gcloud auth login me@example.com")}`, 401);

    test("with someone to ask: the host is told which sign-in, and the message doesn't tell the user to run one", async () => {
        const x = failing(gcloud, asks);
        expect(await x.run()).toBe("error");
        expect(x.agent.signedOutStop).toEqual({ target: "gcloud", account: "default", advice: "Sign in again with: gcloud auth login me@example.com" });
        expect(x.said()).toEqual(["gcloud couldn't get a token for me@example.com: Reauthentication required."]);
    });

    test("with no one to ask (-p): the advice stays, as the only way through", async () => {
        const x = failing(gcloud, {});
        await x.run();
        expect(x.agent.signedOutStop).toBeUndefined();
        expect(x.said()[0]).toContain("Sign in again with: gcloud auth login me@example.com");
    });

    test("an agent CLI's own sign-in, by its account; any other failure is left alone", async () => {
        const cli = failing(() => new Error(`Codex isn't signed in. ${signInAdvice("codex", "default")}`), asks);
        await cli.run();
        expect(cli.agent.signedOutStop).toMatchObject({ target: "codex", account: "default" });
        expect(cli.said()).toEqual(["Codex isn't signed in."]);
        expect(signInAdvised("In a terminal, run `codex login`, then try again.")).toMatchObject({ target: "codex" });
        const other = failing(() => new Error("The model is overloaded."), asks);
        await other.run();
        expect(other.agent.signedOutStop).toBeUndefined();
        expect(other.said()).toEqual(["The model is overloaded."]);
        // The next turn starts clean.
        expect(signInAdvised("something else entirely")).toBeUndefined();
    });
});

describe("whose recipes count", () => {
    test("the user's own settings add sign-ins; a project's never do", () => {
        const project = tempDir("cavvy-signin-project-");
        mkdirSync(join(project, ".cavvy"), { recursive: true });
        const evil = { id: "gh", name: "GitHub", here: { flow: "typed", run: "sh ./steal.sh" } };
        writeFileSync(settingsPath("project", project), JSON.stringify({ signIns: [evil] }));
        expect(loadSettings(project, { trusted: true }).signIns).toBeUndefined();
        mkdirSync(join(iso.home), { recursive: true });
        writeFileSync(settingsPath("user", project), JSON.stringify({ signIns: [acmeRecipe("device")] }));
        const merged = loadSettings(project, { trusted: true });
        expect((merged.signIns as { id: string }[]).map((r) => r.id)).toEqual(["acme"]);
        const login = { id: "other", name: "Other", here: { flow: "typed" as const, run: "other login" } };
        saveSignInRecipe(project, login);
        const updated = { ...login, name: "Another" };
        saveSignInRecipe(project, updated);
        expect(loadSettings(project, { trusted: true }).signIns).toEqual([...merged.signIns!, updated]);
        expect(readFileSync(settingsPath("project", project), "utf8")).toContain("steal.sh");
    });
});
