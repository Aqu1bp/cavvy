// Commands that say a CLI isn't signed in, and whether the agent asked the user about it.
import { signedOutIn, signInRecipes, findRecipe, type SignInRecipe } from "./sign-in-recipes";
import type { AgentOptions } from "./agent";
import type { ServerTool } from "../mcp/server";
import type { ToolState } from "../tools/types";

/** What it needs of the agent. */
interface SignInWatchHost {
    readonly o: Pick<AgentOptions, "isSubagent" | "settings">;
    readonly oneShot: boolean;
    readonly serverTools: ServerTool[];
    readonly state: Pick<ToolState, "wakes">;
}

export class SignInWatch {
    constructor(private readonly host: SignInWatchHost) {}

    /** A message of the user's own: what it runs into is pointed out afresh. */
    newTurn() {
        this.pointed.clear();
    }

    /** A run starts: nothing asked or said yet. */
    newRun() {
        this.unasked = undefined;
        this.asked.clear();
    }

    /** When each sign-in was last pointed to, so a command run again and again doesn't bring the same news each time. */
    private pointed = new Map<string, number>();

    /**
     * What Cavvy's own Bash appends to a failed command (src/tools/bash.ts), for an agent CLI whose shell Cavvy only
     * watches: a wake that joins the turn (or starts one, if the CLI has already ended it by telling the user to sign in).
     */
    pointToSignIn(recipe: SignInRecipe) {
        if (!this.host.state.wakes || !this.host.serverTools.some((t) => t.name === "request_sign_in")) return;
        const now = Date.now();
        if (now - (this.pointed.get(recipe.id) ?? 0) < 10 * 60_000) return;
        this.pointed.set(recipe.id, now);
        this.host.state.wakes.push({ source: "sign-in", key: `sign-in-hint:${recipe.id}`, label: `${recipe.name} isn't signed in`, text: `A command just said ${recipe.name} isn't signed in. Ask the user to sign in: call request_sign_in with target "${recipe.id}", then run the command again. Don't tell them to run a login command themselves.` });
    }

    /** What the agent asked the user to sign in to in this turn: their answer stands for the turn. */
    private asked = new Set<string>();

    /**
     * A command in this turn said one of these isn't signed in, and the agent hasn't asked the user about it. Whether
     * an agent asks is its own choice (one told "not now" earlier may never ask again); when the turn ends with this
     * still set, the host puts the sign-in in front of the user itself.
     */
    unasked?: { target: string; name: string };

    /**
     * The sign-in a command's output says is missing, if it ran that CLI. Whether or not the call counts as failed
     * when its status may not be the CLI's own: agents end a command with `; echo "exit=$?"` or pipe it into tail.
     */
    sawSignedOut(command: unknown, output: string, failed: boolean): SignInRecipe | undefined {
        if (typeof command !== "string" || this.host.o.isSubagent || this.host.oneShot) return undefined;
        const recipe = signedOutIn(output, signInRecipes(this.host.o.settings().signIns), command, failed);
        if (recipe && !this.asked.has(recipe.id)) this.unasked = { target: recipe.id, name: recipe.name };
        return recipe;
    }

    /** The agent asked the user to sign in to `target`: however that ended, nothing more is asked about it this turn. */
    askedToSignIn(target: unknown) {
        const asked = findRecipe(String(target ?? ""), signInRecipes(this.host.o.settings().signIns));
        if (!asked) return;
        this.asked.add(asked.id);
        this.pointed.set(asked.id, Date.now());
        if (this.unasked?.target === asked.id) this.unasked = undefined;
    }
}
