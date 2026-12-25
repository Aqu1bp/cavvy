// Guides to pull requests: written by a model when the user asks for one, and kept by commit (store.ts).

import { modelRef, textOf } from "../providers/types";
import { providerLabel } from "../providers/registry";
import { WholeTurnsOnly } from "../backends/one-off";
import { GUIDE_SYSTEM, guidePrompt, parseGuide } from "./guide";
import { readPull, readFiles } from "./read";
import { clientFor } from "../providers/models";
import { RpcError } from "../util/rpc-error";
import { readGuide, keepGuide } from "./store";
import type { Github } from "./api";
import type { GhGuide } from "./types";
import type { ModelInfo } from "../providers/types";

export interface GuidesHost {
    /** The model the project in this folder works with. */
    modelFor(cwd: string): ModelInfo | undefined;
    /** Something that failed, for the log. */
    failed(msg: string, e?: unknown): void;
}

export class Guides {
    constructor(private readonly o: GuidesHost) {}

    /** Guides being written, by repository and number: asked for again (another window, the screen left and come back to), it's the same one. */
    private writing = new Map<string, Promise<GhGuide>>();

    /** The guide kept for a pull request; `write`: a new one, by the project's model (the user asked for it: it isn't a session's cost). */
    async get(gh: Github, number: number, write: boolean): Promise<{ guide?: GhGuide; writing?: boolean }> {
        const key = `${gh.repo.toLowerCase()}#${number}`;
        const under = this.writing.get(key);
        if (!write) return { guide: readGuide(gh.repo, number), ...(under ? { writing: true } : {}) };
        if (under) return { guide: await under };
        const work = this.writeGuide(gh, number).finally(() => this.writing.delete(key));
        this.writing.set(key, work);
        return { guide: await work };
    }

    private async writeGuide(gh: Github, number: number): Promise<GhGuide> {
        // The model the project works with, not a small one: what comes first and what's worth checking takes judgement.
        const model = this.o.modelFor(gh.cwd);
        const none = () => new RpcError("Choose a model in Settings to write a guide.", "no_model");
        if (!model) throw none();
        const client = await clientFor(model.provider).catch(() => { throw none(); });
        const [pr, changes] = await Promise.all([readPull(gh, number), readFiles(gh, number)]);
        if (!changes.files.length) throw new RpcError("This pull request changes no files.", "invalid");
        const res = await client
            .stream({ model, system: GUIDE_SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: guidePrompt(pr, changes.files) }] }], tools: [], maxTokens: 8000, effort: "low", lightweight: true, signal: AbortSignal.timeout(180_000) }, () => {})
            .catch((e) => {
                if (e instanceof WholeTurnsOnly) throw new RpcError(`${providerLabel(model.provider)} can't write a guide. Choose another default model in Settings.`, "no_model");
                this.o.failed(`Write a guide for #${number}: ${(e as Error)?.message ?? e}`, e);
                throw new RpcError("Couldn't write the guide.", "draft_failed");
            });
        const read = parseGuide(textOf(res), changes.files);
        if (!read) throw new RpcError("Couldn't write the guide.", "draft_failed");
        const guide: GhGuide = { headOid: changes.headOid, base: changes.base, model: modelRef(model), at: Date.now(), ...read };
        try {
            keepGuide(gh.repo, number, guide);
        } catch (e) {
            // It's written and paid for: shown all the same.
            this.o.failed(`Keep the guide for #${number}: ${(e as Error)?.message ?? e}`, e);
        }
        return guide;
    }
}
