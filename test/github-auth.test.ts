// Signing gh in from the GitHub page (src/github/auth.ts): the session card's sign-in, started at once, its device
// code handed to the page, and told when it's done; already signed in, it says so without starting anything.
import { expect, test } from "bun:test";
import { GhAuth } from "../src/github/auth";
import type { SignInHost, SignInProcess } from "../src/agent/sign-in";

function host(o: { signedIn?: () => boolean; print?: string; missing?: boolean }) {
    const started: string[][] = [];
    let exit!: (code: number) => void;
    let data!: (text: string) => void;
    const h: SignInHost = {
        away: false,
        async run(_r, words) {
            if (o.missing) return { code: 127, out: "", missing: true };
            if (words.join(" ").startsWith("gh auth status")) return o.signedIn?.() ? { code: 0, out: "✓ Logged in to github.com account octo (keyring)" } : { code: 1, out: "You are not logged into any GitHub hosts." };
            return { code: 0, out: "" };
        },
        start(_r, words, opts): SignInProcess {
            started.push(words);
            data = opts.onData;
            queueMicrotask(() => opts.onData(o.print ?? "! First copy your one-time code: AB12-CD34\nOpen this URL to continue in your web browser: https://github.com/login/device\n"));
            return { write() {}, kill() { exit?.(1); }, exited: new Promise((r) => (exit = r)) };
        },
    };
    return { h, started, exit: (c: number) => exit(c), say: (text: string) => data(text) };
}

test("signed out: the code to enter, then signed in", async () => {
    let signedIn = false;
    const fake = host({ signedIn: () => signedIn });
    const done: unknown[] = [];
    const auth = new GhAuth({ host: () => fake.h });
    const r = await auth.start((x) => done.push(x));
    expect(r).toEqual({ signedIn: false, code: "AB12-CD34", url: "https://github.com/login/device" });
    expect(fake.started[0]!.slice(0, 3)).toEqual(["gh", "auth", "login"]);
    // A second window asking meanwhile gets the same code; one sign-in runs.
    expect(await auth.start((x) => done.push(x))).toEqual(r);
    expect(fake.started).toHaveLength(1);
    signedIn = true;
    fake.exit(0);
    for (let i = 0; i < 100 && done.length < 2; i++) await Bun.sleep(20);
    expect(done).toEqual([{ signedIn: true, login: "octo" }, { signedIn: true, login: "octo" }]);
});

test("a code that ran out ends the sign-in: the next Sign in starts a new one", async () => {
    const fake = host({ signedIn: () => false });
    const done: unknown[] = [];
    const auth = new GhAuth({ host: () => fake.h });
    expect((await auth.start((x) => done.push(x))).code).toBe("AB12-CD34");
    fake.say("error: the code has expired\n");
    fake.exit(1);
    for (let i = 0; i < 100 && !done.length; i++) await Bun.sleep(20);
    expect(done).toEqual([{ signedIn: false }]);
    expect((await auth.start()).code).toBe("AB12-CD34");
    expect(fake.started).toHaveLength(2);
});

test("the code comes before the page's address (as gh prints them): the device page is sent with it", async () => {
    const fake = host({ signedIn: () => false, print: "! One-time code (AB12-CD34) copied to clipboard\n" });
    const r = await new GhAuth({ host: () => fake.h }).start();
    expect(r).toEqual({ signedIn: false, code: "AB12-CD34", url: "https://github.com/login/device" });
});

test("already signed in: said at once, nothing started, nothing more to hear", async () => {
    const fake = host({ signedIn: () => true });
    const done: unknown[] = [];
    const r = await new GhAuth({ host: () => fake.h }).start((x) => done.push(x));
    expect(r).toEqual({ signedIn: true, login: "octo" });
    expect(fake.started).toHaveLength(0);
    await Bun.sleep(20);
    expect(done).toEqual([]);
});

test("gh missing: GitHub needs the GitHub CLI", async () => {
    const e = await new GhAuth({ host: () => host({ missing: true }).h }).start().catch((x) => x);
    expect(e.code).toBe("gh_missing");
});
