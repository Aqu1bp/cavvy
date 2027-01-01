// The session and its agent have to agree on both the model and the client
// that will receive the next prompt. Reading credentials can outlive either.
import type { AutoClassifier, CompleteFn } from "../permissions/classifier";
import { bindModel } from "../providers/model-choice";
import { clientFor, type ProviderListing } from "../providers/models";
import { modelRef, type ModelInfo, type ProviderClient } from "../providers/types";
import type { Agent } from "./agent";
import type { CliGoals } from "./cli-goals";
import type { SessionSchedules } from "./schedule-host";
import type { Session } from "./session";

interface Host {
    session: Session;
    model?: ModelInfo;
    client?: ProviderClient;
    agent?: Agent;
    schedules: SessionSchedules;
    cliGoals: CliGoals;
    classifier: AutoClassifier;
    complete: CompleteFn;
}

interface View {
    closed(): boolean;
    makeAgent(): void;
    absent?(): boolean;
    clearServedModel?(): void;
}

export class SessionModels {
    private loading?: Promise<unknown>;
    private waiting?: PromiseWithResolvers<void>;
    private choosing = 0;
    private selected = 0;
    private reading = 0;

    constructor(private host: Host, private view: View) {}

    /** Startup or a later change. An earlier choice finishing cannot clear a newer one. */
    get setup() {
        return this.loading;
    }

    track<T>(choice: Promise<T>): Promise<T> {
        const current = choice.finally(() => {
            if (this.loading !== current) return;
            this.loading = undefined;
            this.waiting?.resolve();
            this.waiting = undefined;
            // A turn may have come due while the model was changing. Let any waiting sender go first.
            if (this.host.schedules.scheduler.due) queueMicrotask(() => this.host.schedules.poke());
        });
        this.loading = current;
        return current;
    }

    /** A failed choice leaves the last usable model. Recheck for a replacement just before dispatch. */
    async afterSetup<T>(run: () => T | Promise<T>): Promise<T> {
        // Wait for the current choice to finish, even if it overtakes an earlier request.
        while (this.loading) await (this.waiting ??= Promise.withResolvers<void>()).promise;
        return run();
    }

    private helpers() {
        const h = this.host;
        h.classifier.setComplete(h.client ? (...args) => h.complete(...args) : undefined);
    }

    async select(ref: string, listings: ProviderListing[]) {
        const h = this.host, session = h.session, mine = ++this.choosing;
        const current = () => mine >= this.selected && h.session === session && !this.view.closed();
        const result = await bindModel(ref, listings);
        if (!current()) return;
        if (result.error) return result;
        const { model, client } = result;
        const previous = h.model;
        // A failed choice must not invalidate a valid choice still finishing.
        this.selected = mine;
        this.reading++;
        h.model = model;
        // A session whose folder disappeared can still show its choice.
        if (this.view.absent?.()) return result;
        this.view.clearServedModel?.();
        h.client = client;
        h.schedules.cancelLimitResume("model");
        // Pause the old CLI's goal while the agent switches (#412). A pause
        // can outlast a session change, another choice, or a sign-out.
        const leaving = h.cliGoals.switched();
        this.helpers();
        if (!h.agent) this.view.makeAgent();
        else {
            h.agent.setModel(model, client);
            if (!h.agent.conversationStarted) h.agent.dropStateNote("model");
            else if (previous) h.agent.noteModelChange(modelRef(previous), model);
        }
        await leaving;
        if (current() && h.model?.provider === model.provider && h.model.id === model.id) return result;
    }

    /** Fill in the guessed model from a fresh listing, keeping the agent's cache. */
    refreshInfo(listings: ProviderListing[]) {
        const h = this.host, model = h.model;
        if (!model) return;
        const found = listings.find((l) => l.provider.id === model.provider)?.models.find((m) => m.id === model.id);
        if (!found) return;
        h.model = found;
        if (h.agent) h.agent.model = found;
        return found;
    }

    async keyChanged(provider: string) {
        const h = this.host;
        if (this.view.closed() || h.model?.provider !== provider) return;
        const session = h.session, mine = ++this.reading;
        const client = await clientFor(provider).catch(() => undefined);
        if (mine !== this.reading || this.view.closed() || h.session !== session || h.model?.provider !== provider) return;
        h.client = client;
        if (client) h.agent?.setModel(h.model, client);
        else {
            // With no client left its delegated work must stop too.
            h.model = undefined;
            void h.agent?.dispose();
            h.agent = undefined;
        }
        this.helpers();
        return client ? "updated" : "removed";
    }
}
