// The seam between the review guide (piece 2: src/github/guide*.ts, src/server/github-guide.ts) and the engine
// (piece 1: src/server/engine.ts). The guide can't reach the engine's state (the project's model, its windows), and
// the engine shouldn't know how a guide is written: the engine makes a GuideHost, hands it to githubGuideRpc(), and
// routes github.guide, github.writeGuide and github.cancelGuide to what that returns. Not re-exported to the GUI.

import type { GhWhere } from "../server/protocol";
import type { GhGuideState, GitHubApi } from "./types";

/** The model a guide is written with: the project's default (docs/pull-requests.md, "Review guide"). */
export interface GuideModel {
    /** "provider:id". */
    ref: string;
    /** As the user knows it: "Claude Sonnet 5.5". */
    name: string;
}

export interface GuideCompletion {
    text: string;
    model: string;
    /** In US dollars, when the model's price is known. */
    cost?: number;
    tokens?: { input: number; output: number };
}

/** What the engine gives the guide (piece 1 writes it in engine.ts, as suggestBranch picks its model). */
export interface GuideHost {
    api: GitHubApi;
    /** The model the folder's project would write a guide with, or undefined (then the guide fails with no_model). */
    model(cwd: string): Promise<GuideModel | undefined>;
    /**
     * One request to that model, no tools. `onText`: its words as they come, when it streams them. Fails with a
     * GhError: no_model (it can't answer one-off requests), or gh for the provider's own failure (logged, not shown).
     */
    complete(cwd: string, req: { system: string; prompt: string; maxTokens: number; signal: AbortSignal; onText?: (chunk: string) => void }): Promise<GuideCompletion>;
    /** Sends a `github.guide` event to the windows that asked about this pull request. */
    emit(e: { cwd: string; repo: string; number: number; head: string; state: GhGuideState }): void;
    /** Where guides are kept: ~/.cavvy/github/guides on this machine. */
    dir: string;
    log(message: string): void;
}

export interface GuideRpc {
    guide(p: GhWhere & { number: number; head: string }): Promise<GhGuideState>;
    write(p: GhWhere & { number: number; head: string }): Promise<GhGuideState>;
    cancel(p: GhWhere & { number: number }): Promise<null>;
}

/** What src/server/github-guide.ts exports as `githubGuideRpc`. */
export type MakeGuideRpc = (host: GuideHost) => GuideRpc;
