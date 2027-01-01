// Signing an agent CLI in from a window, with no session behind it: the setup screen's "Sign in". The same flow a
// session's sign-in card runs (agent/sign-in.ts), started by the user and shown to the windows that asked: Cavvy
// runs the CLI's own sign-in command, reads the link or code from what it prints, and decides it worked by the
// CLI's own status check.

import { SignInFlow, type SignInHost, type SignInView } from "../agent/sign-in";
import type { SignInRecipe } from "../agent/sign-in-recipes";
import type { CliSignIn, SignInAction } from "./protocol";

/** What a window may do in one: start it over, put it off, or send the code its page gave. */
const ACTIONS: ReadonlySet<SignInAction["action"]> = new Set(["retry", "later", "submit"]);

export interface CliSignInsOptions<Client> {
    recipes(): readonly SignInRecipe[];
    host(): SignInHost;
    /** Whether a window is on another machine than this one. */
    far?(client: Client): boolean;
    send(client: Client, ev: CliSignIn): void;
    /** Signed in: turns the CLI on here. What it throws is what the window is told. */
    signedIn(provider: string): Promise<void>;
}

interface Active<Client> {
    flow: SignInFlow;
    stop: AbortController;
    clients: Set<Client>;
    view?: SignInView;
}

export class CliSignIns<Client> {
    private active = new Map<string, Active<Client>>();

    constructor(private o: CliSignInsOptions<Client>) {}

    /** The CLIs whose sign-in Cavvy can run itself (the others have theirs in a terminal). Reads the user's settings. */
    providers(): Set<string | undefined> {
        return new Set(this.o.recipes().map((r) => r.provider));
    }

    private recipe(provider: string): SignInRecipe | undefined {
        return this.o.recipes().find((r) => r.provider === provider);
    }

    /** Starts the CLI's sign-in for `client`, or shows it the one already under way. False: Cavvy has none for it. */
    start(provider: string, client: Client): boolean {
        const had = this.active.get(provider);
        if (had) {
            had.clients.add(client);
            if (had.view) this.o.send(client, { provider, view: had.view });
            return true;
        }
        const recipe = this.recipe(provider);
        if (!recipe) return false;
        const stop = new AbortController();
        const entry: Active<Client> = {
            stop,
            clients: new Set([client]),
            flow: new SignInFlow({
                wants: [{ target: recipe.id, recipe }],
                host: this.o.host(),
                // The user pressed Sign in: it starts past its question.
                asked: true,
                far: this.o.far?.(client),
                show: (view) => {
                    entry.view = view;
                    for (const c of entry.clients) this.o.send(c, { provider, view });
                },
            }),
        };
        this.active.set(provider, entry);
        void entry.flow.run(stop.signal).then(
            async (outcome) => {
                let ev: CliSignIn = { provider, end: outcome.end === "later" ? "later" : "stopped" };
                if (outcome.results[0]?.state === "in") {
                    ev = { provider, end: "in" };
                    try {
                        await this.o.signedIn(provider);
                    } catch (e) {
                        ev.error = e instanceof Error ? e.message : String(e);
                    }
                }
                this.finish(provider, entry, ev);
            },
            (e) => this.finish(provider, entry, { provider, end: "stopped", error: e instanceof Error ? e.message : String(e) }),
        );
        return true;
    }

    private finish(provider: string, entry: Active<Client>, ev: CliSignIn) {
        if (this.active.get(provider) === entry) this.active.delete(provider);
        for (const c of entry.clients) this.o.send(c, ev);
    }

    /** A step the user took in `client`. Throws what the window should say when it can't be taken. */
    act(provider: string, client: Client, action: SignInAction) {
        if (!ACTIONS.has(action.action)) throw new Error("That can't be done here.");
        const entry = this.active.get(provider);
        if (!entry?.clients.has(client)) return;
        // Put off in one window while another still shows it: only this one is done with it.
        if (action.action === "later" && entry.clients.size > 1) {
            entry.clients.delete(client);
            return this.o.send(client, { provider, end: "later" });
        }
        entry.flow.act(action, this.o.far?.(client));
    }

    /** A window went: a sign-in nobody is left to see is stopped, and its command with it. */
    drop(client: Client) {
        for (const entry of this.active.values()) if (entry.clients.delete(client) && !entry.clients.size) entry.stop.abort();
    }

    stop() {
        for (const entry of this.active.values()) entry.stop.abort();
    }
}
