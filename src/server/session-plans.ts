// The plans a session presented: keeping each as it's presented, the one shown last, and finding one's text again.

import type { Session } from "../agent/session";
import { lastPlanCall } from "../agent/history-digest";
import { toolCallsOf, type Message, type ToolCallPart } from "../providers/types";
import { redact } from "../util/redact";
import { readSegments } from "./history";
import type { Interactions } from "./interactions";
import type { PlanLink, PlanRef, SessionState } from "./protocol";
import { planName } from "./plans";

export interface SessionPlansHost {
    session(): Pick<Session, "addPlan" | "addPlanLink" | "historyDigest" | "messages" | "path" | "planLinks" | "plans">;
    /** The plan on a card that waits for an answer: this one, or the latest. */
    pendingPlan: Interactions["pendingPlan"];
    setState(patch: Pick<SessionState, "plan"> | Pick<SessionState, "planLinks">): void;
}

export class SessionPlans {
    constructor(private readonly host: SessionPlansHost) {}

    /** The latest one, as the window lists it. */
    get shown(): PlanRef | undefined {
        return this.refOf(this.latest());
    }

    /** One presented on its card: kept, and its text as it's shown there. */
    store(id: string, text: string): string {
        const stored = this.host.session().addPlan(id, text);
        this.host.setState({ plan: this.refOf(stored) });
        return stored.text;
    }

    /** A plan that ended without its card (the user went on, or plan mode had ended) can be read, saved and carried out all the same. */
    keep(call: ToolCallPart) {
        const plan = call.name === "ExitPlanMode" ? (call.input as { plan?: unknown } | undefined)?.plan : undefined;
        if (typeof plan !== "string" || !plan.trim() || this.host.session().plans.some((p) => p.id === call.id)) return;
        this.host.setState({ plan: this.refOf(this.host.session().addPlan(call.id, plan)) });
    }

    private refOf(p: { id: string; text: string; at: number } | undefined): PlanRef | undefined {
        return p && { id: p.id, title: planName(p.text) || "Plan", at: p.at };
    }

    /** The plan presented last: one waiting on the card, else the last one recorded, else (older sessions) the last ExitPlanMode call. */
    private latest(): { id: string; text: string; at: number; interactionId?: string } | undefined {
        const pending = this.host.pendingPlan();
        if (pending?.kind === "plan") return { id: pending.toolId ?? pending.id, text: pending.plan, at: Date.now(), interactionId: pending.id };
        const stored = this.host.session().plans.at(-1);
        if (stored) return stored;
        const digest = this.host.session().historyDigest;
        const last = digest ? digest.plan : lastPlanCall(this.host.session().messages);
        return last && { id: last.id, text: redact(last.text), at: 0 };
    }

    /**
     * A plan of this session's, by its id (the ExitPlanMode call's, or its request's), or the latest. The
     * redacted text the card showed; `interactionId` while it's still waiting for an answer.
     */
    text(ref?: string): { id: string; text: string; interactionId?: string } | undefined {
        if (!ref) return this.latest();
        const it = this.host.pendingPlan(ref);
        if (it) return { id: it.toolId ?? it.id, text: it.plan, interactionId: it.id };
        const stored = this.host.session().plans.find((p) => p.id === ref);
        if (stored) return stored;
        const find = (messages: Message[]) => {
            for (const m of messages) {
                if (m.role !== "assistant") continue;
                const call = toolCallsOf(m).find((c) => c.id === ref && c.name === "ExitPlanMode" && typeof c.input?.plan === "string");
                if (call) return { id: call.id, text: redact(String(call.input.plan)) };
            }
            return undefined;
        };
        // From before a compaction, it's still in the transcript file.
        return find(this.host.session().messages) ?? readSegments(this.host.session().path).reduce<{ id: string; text: string } | undefined>((hit, seg) => hit ?? find(seg.messages), undefined);
    }

    addLink(link: PlanLink) {
        this.host.session().addPlanLink(link);
        this.host.setState({ planLinks: [...this.host.session().planLinks] });
    }
}
