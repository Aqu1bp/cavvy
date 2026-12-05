// What an agent waits on you for, docked over the message box where a thumb
// answers it: an approval, a question, a plan, a secret, a confirmation, a
// sign-in. It opens with "Needs you" and what kind of thing it is; the words
// are the desktop's (gui/src/lib/approval.ts); the buttons sit at the bottom,
// the one to do in ink at the right.

import { useState } from "react";
import { ScrollView, View } from "react-native";
import { TextInput } from "../ui/Input";
import * as Haptics from "expo-haptics";
import type { Interaction, InteractionResponse, PermissionInteraction, PermissionModeId, PlanInteraction, QuestionInteraction } from "@shared/protocol";
import { approvalChoices, approvalQuestion } from "../../../gui/src/lib/approval";
import type { Machine } from "../state/machine";
import { say } from "../state/app";
import { Button } from "../ui/Button";
import { Inline } from "../ui/Inline";
import { Card, Well } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { font, hairline, mono, radius, usePalette, type Palette } from "../ui/theme";

/** A button in a row of two or three: less padding, so its label fits. */
const tight = { paddingHorizontal: 8 };
/** A field in the card: on the page's tone, with an edge. */
const field = (p: Palette) => ({ color: p.fg, fontSize: 16, lineHeight: 22, minHeight: 46, paddingHorizontal: 13, paddingTop: 11, paddingBottom: 11, borderRadius: radius.row, borderWidth: hairline, borderColor: p.lineStrong, backgroundColor: p.base });
import { Markdown } from "../transcript/Markdown";
import { Counts, Diff } from "../ui/Diff";
import { Circle, CircleCheck, ListChecks, Lock } from "../ui/icons";
import { SignInCard } from "./SignInCard";
import { PlanAskActions } from "../plans/PlanCard";
import { approveLabel, planModes } from "../plans/approve-modes";

export interface AskProps {
    ask: Interaction;
    machine: Machine;
    sessionId: string;
}

export function useRespond(machine: Machine, sessionId: string, interactionId: string) {
    const [busy, setBusy] = useState<string | undefined>();
    const respond = async (response: InteractionResponse, which: string) => {
        setBusy(which);
        try {
            await machine.call("session.respond", { id: sessionId, interactionId, response });
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
        } catch (e) {
            say((e as Error).message || "Couldn't answer", "error");
            setBusy(undefined);
        }
    };
    return { busy, respond };
}

export function AskCard(p: AskProps) {
    switch (p.ask.kind) {
        case "permission":
            return <Permission {...p} ask={p.ask} />;
        case "question":
            return <Question {...p} ask={p.ask} />;
        case "plan":
            return <Plan {...p} ask={p.ask} />;
        case "secret":
            return <Secret {...p} />;
        case "confirm":
            return <Confirm {...p} />;
        case "signin":
            return <SignInCard {...p} />;
    }
}

/** The card's top: that it needs you, in the colour that says so, and what kind of thing it is. */
export function AskHead({ kind }: { kind: string }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: p.warn }} />
                <T weight="500" style={{ fontSize: 14, lineHeight: 18, color: p.warn }}>
                    Needs you
                </T>
            </View>
            <T weight="500" tone="fg2" style={{ fontSize: 14, lineHeight: 18 }}>
                {kind}
            </T>
        </View>
    );
}

/** The card, as the desktop's: what's asked at the top (the line above it already says it waits on you), then its details and the answers. */
function Frame({ children }: { kind: string; children: React.ReactNode }) {
    return <View style={{ gap: 10 }}>{children}</View>;
}

/** What's asked, in the card's own size. */
const ASK = { fontSize: 17, lineHeight: 23, letterSpacing: -0.17 } as const;

function Question0({ before, code, counts }: { before: string; code?: string; counts?: React.ReactNode }) {
    const p = usePalette();
    return (
        <T weight="600" style={[ASK, { paddingHorizontal: 4 }]}>
            {before}
            {code ? <T style={{ fontFamily: mono("500").fontFamily, fontSize: 15, lineHeight: 23, color: p.fg }}>{code}</T> : null}?
            {counts ? <T style={ASK}>{"  "}{counts}</T> : null}
        </T>
    );
}

function Permission({ ask, machine, sessionId }: AskProps & { ask: PermissionInteraction }) {
    const p = usePalette();
    const { busy, respond } = useRespond(machine, sessionId, ask.id);
    const q = approvalQuestion(ask);
    const { row } = approvalChoices(ask.options);
    const detail = !q.inline && (ask.command ?? ask.path ?? ask.url);
    const plain = ask.plain ?? ask.description;
    // Allow once is the ink button at the end, under the thumb; the broader choice beside it; Deny first.
    const deny = row.find((r) => r.o.id === "no")?.o;
    const yes = row.find((r) => r.o.id === "yes")?.o;
    const broader = row.find((r) => r.o.id !== "no" && r.o.id !== "yes")?.o;
    // A third of the card's width holds about a dozen letters.
    const broaderLabel = broader ? broader.label : undefined;
    const beside = broaderLabel && broaderLabel.length <= 13 ? broaderLabel : undefined;
    const wide = broaderLabel && !beside ? broaderLabel : undefined;
    return (
        <Frame kind="Approval">
            <Question0 before={q.before} code={q.code} counts={ask.diff ? <Counts d={ask.diff} size={14} /> : undefined} />
            {ask.where ? (
                <T v="meta" tone="fg3" numberOfLines={1} style={{ paddingHorizontal: 4, marginTop: -6 }}>
                    {ask.where}
                </T>
            ) : null}
            {ask.diff ? <Diff d={ask.diff} maxHeight={200} bare /> : null}
            {detail && !ask.diff ? (
                // All of it, scrolled past a few lines: what's allowed is what could be read.
                <Well style={{ overflow: "hidden", borderRadius: 13 }}>
                    <ScrollView style={{ maxHeight: 220 }} contentContainerStyle={{ paddingHorizontal: 13, paddingVertical: 11 }} nestedScrollEnabled>
                        <T selectable style={{ fontFamily: mono("500").fontFamily, fontSize: 13.5, lineHeight: 20 }}>
                            {ask.command ? <T style={{ fontFamily: font.mono, fontSize: 13.5, lineHeight: 20, color: p.fg3 }}>$ </T> : null}
                            {detail}
                        </T>
                    </ScrollView>
                </Well>
            ) : null}
            {plain ? (
                <T tone="fg2" numberOfLines={6} style={{ fontSize: 14, lineHeight: 20, paddingHorizontal: 4 }}>
                    {plain}
                </T>
            ) : null}
            {ask.reason && ask.dangerous ? (
                <T tone="danger" numberOfLines={3} style={{ fontSize: 14, lineHeight: 20, paddingHorizontal: 4 }}>
                    {ask.reason}
                </T>
            ) : null}
            {/* Deny first, the broader choice beside it when its words fit (over them when they don't), and Allow in ink at the end, under the thumb. */}
            {wide ? <Button lines={2} label={wide} busy={busy === broader!.id} disabled={!!busy} onPress={() => respond({ kind: "permission", choice: broader!.id }, broader!.id)} style={{ marginTop: 2 }} /> : null}
            <View style={{ flexDirection: "row", gap: 8, marginTop: wide ? -2 : 2 }}>
                {deny ? <Button lines={2} kind="danger" label={deny.label} busy={busy === "no"} disabled={!!busy} onPress={() => respond({ kind: "permission", choice: "no" }, "no")} style={[{ flex: beside ? 0.78 : 1 }, tight]} /> : null}
                {beside ? <Button lines={2} label={beside} busy={busy === broader!.id} disabled={!!busy} onPress={() => respond({ kind: "permission", choice: broader!.id }, broader!.id)} style={[{ flex: 1.14 }, tight]} /> : null}
                {yes ? <Button lines={2} kind="ink" haptic label={yes.label} busy={busy === "yes"} disabled={!!busy} onPress={() => respond({ kind: "permission", choice: "yes" }, "yes")} style={[{ flex: beside ? 1.1 : 1.4 }, tight]} /> : null}
            </View>
        </Frame>
    );
}

function Question({ ask, machine, sessionId }: AskProps & { ask: QuestionInteraction }) {
    const p = usePalette();
    const { busy, respond } = useRespond(machine, sessionId, ask.id);
    const [picked, setPicked] = useState<string[]>([]);
    const [other, setOther] = useState("");
    const toggle = (label: string) => setPicked((now) => (now.includes(label) ? now.filter((l) => l !== label) : [...now, label]));
    return (
        <Frame kind="A question">
            <T weight="600" style={[ASK, { paddingHorizontal: 4 }]}>
                {ask.question}
            </T>
            <View style={{ gap: 6 }}>
                {ask.options.map((o, i) => {
                    const on = picked.includes(o.label);
                    return (
                        <Tap
                            key={o.label}
                            feedback="dim"
                            haptic={!ask.multi}
                            disabled={!!busy}
                            accessibilityRole={ask.multi ? "checkbox" : "button"}
                            accessibilityState={{ checked: on }}
                            onPress={() => (ask.multi ? toggle(o.label) : respond({ kind: "question", answers: [o.label] }, o.label))}
                            style={{ flexDirection: "row", gap: 12, alignItems: "center", minHeight: 52, paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.row, backgroundColor: on ? p.accentSoft : p.inset }}
                        >
                            {ask.multi ? (
                                on ? (
                                    <CircleCheck size={22} color={p.accentText} strokeWidth={2} />
                                ) : (
                                    <Circle size={22} color={p.fg4} strokeWidth={2} />
                                )
                            ) : (
                                <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: p.card, borderWidth: hairline, borderColor: p.lineStrong, alignItems: "center", justifyContent: "center" }}>
                                    <T weight="600" tone="fg2" style={{ fontSize: 12.5, lineHeight: 16 }}>
                                        {i + 1}
                                    </T>
                                </View>
                            )}
                            <View style={{ flex: 1 }}>
                                <T weight="600" style={{ fontSize: 15.5, lineHeight: 21 }}>
                                    <Inline text={o.label} />
                                </T>
                                {o.description ? (
                                    <T v="sub" tone="fg3">
                                        {o.description}
                                    </T>
                                ) : null}
                            </View>
                        </Tap>
                    );
                })}
            </View>
            <TextInput
                value={other}
                onChangeText={setOther}
                placeholder={ask.options.length ? "Answer in your own words" : "Your answer"}
                placeholderTextColor={p.fg3}
                style={field(p)}
                returnKeyType="send"
                onSubmitEditing={() => other.trim() && respond({ kind: "question", answers: [...picked, other.trim()] }, "other")}
            />
            <View style={{ flexDirection: "row", gap: 10 }}>
                {/* As the desktop's Skip: no answer (an MCP server's form is declined). */}
                <Button label="Skip" busy={busy === "skip"} disabled={!!busy} onPress={() => respond({ kind: "question" }, "skip")} style={{ flex: 1 }} />
                {ask.multi || other.trim() ? (
                    <Button kind="ink" haptic label="Answer" busy={busy === "answer"} disabled={!!busy || (!picked.length && !other.trim())} onPress={() => respond({ kind: "question", answers: [...picked, ...(other.trim() ? [other.trim()] : [])] }, "answer")} style={{ flex: 1 }} />
                ) : null}
            </View>
        </Frame>
    );
}

function Plan({ ask, machine, sessionId }: AskProps & { ask: PlanInteraction }) {
    const p = usePalette();
    const { busy, respond } = useRespond(machine, sessionId, ask.id);
    const [feedback, setFeedback] = useState("");
    const said = feedback.trim() ? { feedback: feedback.trim() } : {};
    // Approved, it goes on in the mode picked: the machine's offer, or (an older one) Accept edits first, Manual, Auto.
    const { primary, others } = planModes(ask);
    const approve = (mode: PermissionModeId) => respond({ kind: "plan", approved: true, mode, ...said }, mode);
    return (
        <Frame kind="Approve the plan?">
            {ask.plan.trim() ? (
                <Well style={{ maxHeight: 320, borderRadius: 13 }}>
                    <ScrollView contentContainerStyle={{ paddingHorizontal: 14, paddingTop: 12, paddingBottom: 14 }} nestedScrollEnabled>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 8 }}>
                            <ListChecks size={16} color={p.plan} strokeWidth={2} />
                            <T v="label" tone="plan">
                                Plan
                            </T>
                        </View>
                        <Markdown text={ask.plan} size={15} />
                    </ScrollView>
                </Well>
            ) : (
                // Nothing to read: approving it would approve nothing seen.
                <T tone="fg2" style={{ fontSize: 14, lineHeight: 20, paddingHorizontal: 4 }}>
                    No plan came with this. Keep planning to ask for it.
                </T>
            )}
            <TextInput
                value={feedback}
                onChangeText={setFeedback}
                placeholder="What to change"
                placeholderTextColor={p.fg3}
                multiline
                style={[field(p), { maxHeight: 110 }]}
            />
            {/* The other modes to go on in over the row of the main two: Keep planning, and the one to offer first in ink, under the thumb. */}
            {others.length ? (
                <View style={{ flexDirection: "row", gap: 8 }}>
                    {others.map((m) => (
                        <Button key={m} label={approveLabel(m, true)} accessibilityLabel={approveLabel(m)} busy={busy === m} disabled={!!busy} onPress={() => approve(m)} style={[{ flex: 1 }, tight]} />
                    ))}
                </View>
            ) : null}
            <View style={{ flexDirection: "row", gap: 8, marginTop: others.length ? -2 : 0 }}>
                <Button label="Keep planning" busy={busy === "no"} disabled={!!busy} onPress={() => respond({ kind: "plan", approved: false, ...said }, "no")} style={{ paddingHorizontal: 14 }} />
                {/* Its words as long as the desktop's: all the room Keep planning leaves. */}
                <Button kind="ink" haptic label={approveLabel(primary)} busy={busy === primary} disabled={!!busy} onPress={() => approve(primary)} style={[{ flex: 1 }, tight]} />
            </View>
            {ask.plan.trim() ? <PlanAskActions machine={machine} sessionId={sessionId} toolId={ask.toolId ?? ask.id} /> : null}
        </Frame>
    );
}

function Secret({ ask, machine, sessionId }: AskProps) {
    const p = usePalette();
    const a = ask as Extract<Interaction, { kind: "secret" }>;
    const { busy, respond } = useRespond(machine, sessionId, a.id);
    const [value, setValue] = useState("");
    return (
        <Frame kind="A secret">
            <View style={{ flexDirection: "row", gap: 8, alignItems: "center", paddingHorizontal: 4 }}>
                <Lock size={16} color={p.fg2} strokeWidth={2} />
                <T style={{ fontFamily: mono("600").fontFamily, fontSize: 15, lineHeight: 23 }} numberOfLines={1}>
                    {a.name}
                </T>
            </View>
            <T tone="fg2" numberOfLines={6} style={{ fontSize: 14, lineHeight: 20, paddingHorizontal: 4 }}>
                {a.purpose}
            </T>
            <TextInput
                value={value}
                onChangeText={setValue}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Value"
                placeholderTextColor={p.fg3}
                style={[field(p), { fontFamily: font.mono }]}
            />
            <View style={{ flexDirection: "row", gap: 8 }}>
                <Button label="Decline" busy={busy === "no"} disabled={!!busy} onPress={() => respond({ kind: "secret" }, "no")} style={{ flex: 1 }} />
                <Button kind="ink" haptic label="Save" busy={busy === "yes"} disabled={!!busy || !value} onPress={() => respond({ kind: "secret", value }, "yes")} style={{ flex: 1 }} />
            </View>
        </Frame>
    );
}

function Confirm({ ask, machine, sessionId }: AskProps) {
    const a = ask as Extract<Interaction, { kind: "confirm" }>;
    const { busy, respond } = useRespond(machine, sessionId, a.id);
    return (
        <Frame kind="Confirm">
            <T weight="600" style={[ASK, { paddingHorizontal: 4 }]}>
                {a.title}?
            </T>
            {a.facts?.length ? (
                <View style={{ gap: 4, paddingHorizontal: 4 }}>
                    {a.facts.map(([k, v]) => (
                        <View key={k} style={{ flexDirection: "row", gap: 10 }}>
                            <T v="small" tone="fg3" style={{ width: 70 }}>
                                {k}
                            </T>
                            <T v="small" style={{ flex: 1 }}>
                                {v}
                            </T>
                        </View>
                    ))}
                </View>
            ) : null}
            {a.commands?.length ? (
                <Well style={{ paddingHorizontal: 13, paddingVertical: 11, borderRadius: 13 }}>
                    <T selectable style={{ fontFamily: mono("500").fontFamily, fontSize: 13.5, lineHeight: 20 }}>
                        {a.commands.join("\n")}
                    </T>
                </Well>
            ) : null}
            <View style={{ flexDirection: "row", gap: 8 }}>
                <Button label={a.no} busy={busy === "no"} disabled={!!busy} onPress={() => respond({ kind: "confirm", choice: "no" }, "no")} style={{ flex: 1 }} />
                {a.other ? <Button label={a.other} busy={busy === "other"} disabled={!!busy} onPress={() => respond({ kind: "confirm", choice: "other" }, "other")} style={{ flex: 1 }} /> : null}
                <Button kind={a.danger ? "danger" : "ink"} haptic label={a.yes} busy={busy === "yes"} disabled={!!busy} onPress={() => respond({ kind: "confirm", choice: "yes" }, "yes")} style={{ flex: 1 }} />
            </View>
        </Frame>
    );
}
