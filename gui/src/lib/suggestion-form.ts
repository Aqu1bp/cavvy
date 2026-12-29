// Feedback before Start. A card needs two connections when it runs elsewhere.
import { START_LIMITS } from "../../../src/agent/suggest-limits";
import type { suggestionChoices } from "../../../src/agent/suggest-start";

export const LOADING_MODELS = "Loading models…";

export function startOffline(state: string, listedOffline?: boolean) {
    return state !== "open" && (listedOffline || state === "reconnecting" || state === "unavailable" || state === "unauthorized");
}

export function startBlocked(
    p: ReturnType<typeof suggestionChoices>,
    title: string,
    prompt: string,
    models: { known: boolean; failed: boolean },
    offline: (on?: string) => boolean,
    label: (on?: string) => string,
): string | undefined {
    // A task must first be claimed on the machine that suggested it.
    if (offline(p.home)) return `${label(p.home)} isn't connected.`;
    if (p.on !== p.home && offline(p.on)) return `${label(p.on)} isn't connected.`;
    if (!models.known) return models.failed ? `${label(p.on)} didn't answer.` : LOADING_MODELS;
    if (!title.trim()) return "Give it a title.";
    const text = prompt.trim();
    if (!text) return "Write what to do.";
    if (text.length > START_LIMITS.prompt) return "Shorten the prompt.";
    if (!p.ref || !p.model) return "Pick a model.";
    if (!p.cwd) return "Choose a folder.";
}
