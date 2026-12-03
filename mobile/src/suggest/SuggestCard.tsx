// A task the agent suggested (its SuggestTask call), in its turn, as the desktop's card: what it is and why, then
// Start or Dismiss. Start makes a session for it on this session's machine, in its folder, with the model and
// effort the desktop would pick (start.ts); it then says where it went, with the way to it. Dismissed, it says so,
// with Restore.

import { memo, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { SessionState, SuggestionStarted, SuggestionState, ToolBlock } from "@shared/protocol";
import { keyOf, machineById, models, readSettings, say, settings, splitKey } from "../state/app";
import type { Machine } from "../state/machine";
import { Store, useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { goToSession } from "../sessions/SessionRow";
import { shortModel } from "../composer/models";
import { Button } from "../ui/Button";
import { Card } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { ChevronRight, Sparkles } from "../ui/icons";
import { blockedWhy, pickFor, startSuggestion, visible, whyLine } from "./start";

/** What the phone knows of each card's Start, by `<session key>#<suggestion id>`: kept while the card is drawn again. */
interface Local {
    busy?: boolean;
    problem?: { message: string; retry?: boolean };
    /** The worktree an earlier Start made before what came after failed: started in, not made again. */
    resume?: string;
    /** Started from here: shown even if the suggesting session couldn't be told. */
    started?: SuggestionStarted;
}
const local = new Store<Record<string, Local>>({});
const setLocal = (key: string, patch: Local) => local.set((all) => ({ ...all, [key]: { ...all[key], ...patch } }));
/** When the phone first saw each claim: one a minute old with no word since may be taken over (as the desktop's). */
const claimSeen = new Map<string, { claimedAt: number; at: number }>();
const STALE_CLAIM_MS = 60_000;

export const SuggestCard = memo(function SuggestCard({ t, state, sessionKey }: { t: ToolBlock; state: SessionState; sessionKey: string }) {
    const s = state.suggestions?.find((x) => x.id === t.id);
    const { machineId, sessionId } = splitKey(sessionKey);
    const machine = machineById(machineId);
    if (!s || !machine) return null;
    return <Suggestion s={s} state={state} machine={machine} sessionId={sessionId} cardKey={`${sessionKey}#${s.id}`} />;
});

function Suggestion({ s, state, machine, sessionId, cardKey }: { s: SuggestionState; state: SessionState; machine: Machine; sessionId: string; cardKey: string }) {
    const p = usePalette();
    const mine = useStore(local, (all) => all[cardKey]);
    const started = (s.state === "started" ? s.started : undefined) ?? (s.state === "dismissed" ? undefined : mine?.started);
    const set = (action: "dismissed" | "pending") => void machine.call("session.suggestion", { id: sessionId, suggestionId: s.id, action }).catch((e: Error) => say(e.message || "Couldn't do that", "error"));

    if (started) {
        const where = started.problem ? `Started, but the prompt wasn't sent: ${started.problem}` : `Started “${visible(started.title)}”`;
        return (
            <Tap feedback="fill" accessibilityRole="button" accessibilityLabel={where} accessibilityHint="Opens that session" onPress={() => goToSession(keyOf(machine.id, started.sessionId))} style={{ flexDirection: "row", alignItems: "center", gap: 9, minHeight: 44 }}>
                <Sparkles size={16} color={p.fg3} strokeWidth={2} />
                <T v="small" tone={started.problem ? "warn" : "fg2"} numberOfLines={2} style={{ flex: 1 }}>
                    {where}
                </T>
                <ChevronRight size={16} color={p.fg4} strokeWidth={2} />
            </Tap>
        );
    }
    if (s.state === "dismissed")
        return (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 9, minHeight: 44 }}>
                <Sparkles size={16} color={p.fg4} strokeWidth={2} />
                <T v="small" tone="fg3" numberOfLines={1} style={{ flex: 1 }}>
                    Dismissed “{visible(s.title)}”
                </T>
                <Button kind="quiet" size="sm" label="Restore" onPress={() => set("pending")} />
            </View>
        );
    return <Pending s={s} state={state} machine={machine} sessionId={sessionId} cardKey={cardKey} mine={mine} onDismiss={() => set("dismissed")} />;
}

function Pending({ s, state, machine, sessionId, cardKey, mine, onDismiss }: { s: SuggestionState; state: SessionState; machine: Machine; sessionId: string; cardKey: string; mine?: Local; onDismiss: () => void }) {
    const p = usePalette();
    const connected = usePhase(machine) === "open";
    const lists = useStore(models, (all) => all[machine.id]);
    const defaults = useStore(settings, (all) => all[machine.id]);
    // The machine's models, to start it on one it has: asked for when the card shows and they aren't known.
    useEffect(() => {
        if (lists) return;
        return machine.onOpen(() => {
            void machine
                .call("models.list", {})
                .then((r) => models.set((m) => ({ ...m, [machine.id]: r })))
                .catch(() => undefined);
            if (!settings.get()[machine.id]) readSettings(machine);
        });
    }, [machine, lists]);
    const pick = pickFor(s, state, lists, defaults);
    // Claimed elsewhere a minute ago with no word since (the window that claimed it went): Start is offered again,
    // timed by the phone's clock from when it first saw the claim; a one-off timer says when that minute is up.
    const [, tick] = useState(0);
    if (s.state === "starting" && claimSeen.get(cardKey)?.claimedAt !== (s.claimedAt ?? 0)) claimSeen.set(cardKey, { claimedAt: s.claimedAt ?? 0, at: Date.now() });
    const seenAt = claimSeen.get(cardKey)?.at ?? Date.now();
    const stale = s.state === "starting" && Date.now() - seenAt > STALE_CLAIM_MS;
    useEffect(() => {
        if (s.state !== "starting") return;
        const left = STALE_CLAIM_MS - (Date.now() - seenAt);
        if (left <= 0) return;
        const timer = setTimeout(() => tick((n) => n + 1), left + 50);
        return () => clearTimeout(timer);
    }, [s.state, seenAt]);
    const starting = (!!mine?.busy || s.state === "starting") && !stale;
    const blocked = blockedWhy(pick, { connected, listed: !!lists, machine: machine.name });
    const message = !connected ? undefined : (mine?.problem?.message ?? s.failed);
    const why = whyLine(s);

    const start = async () => {
        if (starting || blocked) return;
        setLocal(cardKey, { busy: true, problem: undefined });
        const out = await startSuggestion(
            { sessionId, sessionTitle: state.title ?? "", suggestion: s, pick, machine: machine.name, resume: local.get()[cardKey]?.resume },
            { suggestion: (params) => machine.call("session.suggestion", params as never, 60_000), start: (params) => machine.call("tasks.start", params, 120_000) },
        );
        if (out.kind === "started") return setLocal(cardKey, { busy: false, started: out.started, resume: undefined });
        if (out.kind === "superseded") return setLocal(cardKey, { busy: false });
        if (out.kind === "trust") {
            setLocal(cardKey, { busy: false, resume: out.resume });
            // Its agent would run the folder's own hooks: asked first, as a message to it is; then started.
            Alert.alert("Do you trust the files in this folder?", out.folder, [
                { text: "Cancel", style: "cancel" },
                {
                    text: "Trust this folder",
                    onPress: () =>
                        void machine
                            .call("projects.trust", { path: out.folder, trust: true })
                            .then(() => start())
                            .catch((e: Error) => say(e.message || "Couldn't trust it", "error")),
                },
            ]);
            return;
        }
        setLocal(cardKey, { busy: false, problem: out.message ? { message: out.message, retry: out.retry } : undefined, ...(out.resume ? { resume: out.resume } : {}) });
    };

    const runs = [pick.modelInfo ? shortModel(pick.modelInfo) : undefined, pick.effort, pick.worktree ? "new worktree" : undefined].filter(Boolean).join(" · ");
    return (
        <Card accessibilityLabel={`Suggested task: ${s.title}`} style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 14, gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Sparkles size={16} color={p.accentText} strokeWidth={2} />
                <T v="label" tone="accentText" style={{ flex: 1 }}>
                    Suggested task
                </T>
            </View>
            <T weight="600" numberOfLines={3} style={{ fontSize: 18, lineHeight: 23.5, letterSpacing: -0.27 }}>
                {visible(s.title)}
            </T>
            {why ? (
                <T tone="fg2" numberOfLines={4} style={{ fontSize: 15, lineHeight: 22 }}>
                    {visible(why)}
                </T>
            ) : null}
            {runs ? (
                <T v="meta" tone="fg3" numberOfLines={1}>
                    {runs}
                </T>
            ) : null}
            {starting ? (
                <T v="small" tone="fg3" accessibilityLiveRegion="polite">
                    Starting…
                </T>
            ) : message ? (
                <T v="small" tone="danger" accessibilityLiveRegion="polite">
                    {message}
                </T>
            ) : blocked && connected ? (
                <T v="small" tone="fg3">
                    {blocked}
                </T>
            ) : null}
            <View style={{ flexDirection: "row", gap: 8, marginTop: 6 }}>
                <Button label="Dismiss" size="sm" disabled={starting} onPress={onDismiss} style={{ flex: 1 }} />
                <Button kind="ink" size="sm" label={mine?.problem?.retry && !starting ? "Try again" : "Start"} busy={starting} disabled={!!blocked} onPress={() => void start()} style={{ flex: 1 }} />
            </View>
        </Card>
    );
}
