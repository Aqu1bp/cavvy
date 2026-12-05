// Above the message box, what stops the session that you can do something about, as the desktop offers it: the plan
// limit its last turn hit (another signed-in account to use; whether it picks up by itself once the limit resets, and
// when), and its CLI's account gone (messages wait until you choose another). The conversation keeps the limit's own
// card; this one goes once there's nothing left to do, or when you put it away.

import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import Animated, { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";
import type { AccountInfo, NoticeBlock, SessionState, Turn } from "@shared/protocol";
import { limitCardLive, limitOffers, until, type LimitCard as Limit } from "../../../gui/src/lib/limits";
import { errorParts, isLatestLimitCard, plainOf, untilLabel, waitingResume } from "../../../gui/src/lib/notices";
import { say, type OpenSession } from "../state/app";
import { usePhase } from "../sessions/MachinesPill";
import { Button } from "../ui/Button";
import { Glass } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { radius, usePalette } from "../ui/theme";
import { AlertCircle, Hourglass, X } from "../ui/icons";
import { errText, warmAccounts } from "./actions";

/** Limit cards put away, by their notice's id: they stay away for as long as the app runs. */
const putAway = new Set<string>();

/** The time, moved on every half minute while `on` and the screen is in front. */
function useClock(on: boolean): number {
    const [now, setNow] = useState(Date.now);
    useFocusEffect(
        useCallback(() => {
            if (!on) return;
            setNow(Date.now());
            const t = setInterval(() => setNow(Date.now()), 30_000);
            return () => clearInterval(t);
        }, [on]),
    );
    return now;
}

/** The last turn's latest limit card: the one that says what to do about the limit. */
function latestLimit(blocks: Turn["blocks"] | undefined): NoticeBlock | undefined {
    if (!blocks) return undefined;
    for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i]!;
        if (b.t === "notice" && b.level === "error" && b.limit) return b;
    }
    return undefined;
}

export const SessionCards = memo(function SessionCards({ s, state, last }: { s: OpenSession; state: SessionState; last?: Turn }) {
    const provider = state.model?.provider;
    const connected = usePhase(s.machine) === "open";
    // The menu then knows at once whether the session's CLI has accounts to switch to.
    useEffect(() => {
        if (connected) warmAccounts(s.machine, provider);
    }, [s.machine, provider, connected]);
    const card = useMemo(() => latestLimit(last?.blocks), [last?.blocks]);
    return (
        <>
            {state.accountNeeded ? (
                <Float>
                    <AccountGone sessionKey={s.key} />
                </Float>
            ) : null}
            {card && last ? <LimitCard key={card.id} s={s} state={state} card={card} blocks={last.blocks} /> : null}
        </>
    );
});

function Float({ children }: { children: React.ReactNode }) {
    return (
        <Animated.View entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)} layout={LinearTransition.duration(180)}>
            <Glass solid radius={radius.float} style={{ paddingHorizontal: 12, paddingTop: 13, paddingBottom: 12, gap: 12 }}>
                {children}
            </Glass>
        </Animated.View>
    );
}

function Head({ icon, title, sub, onClose }: { icon: React.ReactNode; title: string; sub?: string; onClose?: () => void }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", gap: 9, alignItems: "flex-start", paddingHorizontal: 4 }}>
            <View style={{ paddingTop: 2 }}>{icon}</View>
            <View style={{ flex: 1, gap: 2 }}>
                <T weight="600" style={{ fontSize: 15, lineHeight: 20 }}>
                    {title}
                </T>
                {sub ? (
                    <T v="sub" tone="fg2">
                        {sub}
                    </T>
                ) : null}
            </View>
            {onClose ? (
                <Tap
                    accessibilityRole="button"
                    accessibilityLabel="Dismiss"
                    onPress={onClose}
                    style={{ width: 32, height: 32, marginTop: -6, marginRight: -6, alignItems: "center", justifyContent: "center" }}
                >
                    <X size={17} color={p.fg3} strokeWidth={2.2} />
                </Tap>
            ) : null}
        </View>
    );
}

/** The CLI account the session used was removed: its messages wait for another. */
function AccountGone({ sessionKey }: { sessionKey: string }) {
    const p = usePalette();
    return (
        <>
            <Head icon={<AlertCircle size={17} color={p.warn} strokeWidth={2} />} title="This session's account was removed" />
            <Button label="Choose another" onPress={() => router.push({ pathname: "/account", params: { key: sessionKey } })} />
        </>
    );
}

/**
 * The limit, while it's still in the way (the session on the account that's out, before it resets) or the session
 * waits to pick up by itself: when that is, and what can be done. Nothing to do, no card.
 */
function LimitCard({ s, state, card, blocks }: { s: OpenSession; state: SessionState; card: NoticeBlock; blocks: Turn["blocks"] }) {
    const p = usePalette();
    const limit = card.limit!;
    const resume = useMemo(() => (state.schedules?.length ? waitingResume(card, blocks, state.schedules) : undefined), [card, blocks, state.schedules]);
    const lc: Limit & { resume?: string } = { provider: limit.provider, accountId: limit.accountId, resetsAt: limit.resetsAt, latest: isLatestLimitCard(card, blocks), ...(resume ? { resume: resume.id } : {}) };
    const [away, setAway] = useState(() => putAway.has(card.id));
    // The time moves on only while the card says one, or goes when the limit resets.
    const now = useClock(!away && (!!resume || (limit.resetsAt !== undefined && limitCardLive(lc, state, Date.now))));
    const live = limitCardLive(lc, state, () => now);
    // Only an account that's signed in helps: each is asked, as the desktop does when the card is drawn.
    const [accounts, setAccounts] = useState<AccountInfo[]>([]);
    useEffect(() => {
        if (!live) return;
        let on = true;
        s.machine
            .call("accounts.list", { provider: limit.provider, refresh: true }, 60_000)
            .then((list) => on && setAccounts(list))
            .catch(() => undefined);
        return () => {
            on = false;
        };
    }, [live, s.machine, limit.provider]);
    const [doing, setDoing] = useState<string>();
    // What it offers, as the desktop's card (lib/limits.ts limitOffers): other accounts, and continuing after the reset.
    const offers = limitOffers(lc, state, accounts, now);
    if (away || !(offers.accounts.length || offers.resume)) return null;

    const title = plainOf(errorParts(card, now, !!resume).title);
    const sub = resume ? `Continues at ${untilLabel(resume.nextAt, now)}${resume.nextAt - now >= 60_000 ? ` · in ${until(resume.nextAt, now)}` : ""}` : undefined;

    const switchTo = async (a: AccountInfo) => {
        setDoing(a.id);
        try {
            await s.machine.call("session.setAccount", { id: s.id, provider: limit.provider, accountId: a.id }, 120_000);
            say("Account switched. Send your message again.");
        } catch (e) {
            say(errText(e, "Couldn't switch"), "error");
        } finally {
            setDoing(undefined);
        }
    };
    const toggleResume = async () => {
        setDoing("resume");
        try {
            if (resume) await s.machine.call("session.schedule", { id: s.id, scheduleId: resume.id, action: "delete" });
            else await s.machine.call("session.resumeAfterLimit", { id: s.id });
        } catch (e) {
            say(errText(e, "Couldn't change that"), "error");
        } finally {
            setDoing(undefined);
        }
    };
    return (
        <Float>
            <Head
                icon={<Hourglass size={17} color={p.danger} strokeWidth={2} />}
                title={title}
                sub={sub}
                onClose={() => {
                    putAway.add(card.id);
                    setAway(true);
                }}
            />
            <View style={{ gap: 8 }}>
                {offers.accounts.map((a) => (
                    <Button key={a.id} label={`Use ${a.name} account`} busy={doing === a.id} disabled={offers.switchWaits || !!doing} onPress={() => void switchTo(a)} />
                ))}
                {offers.resume ? (
                    <Button label={offers.resume.label} busy={doing === "resume"} disabled={!!doing} onPress={() => void toggleResume()} />
                ) : null}
            </View>
        </Float>
    );
}
