// What an agent waits on you for, as a card you answer with your thumb: an
// approval, a question, a plan, a secret, a confirmation, a sign-in. The words
// are the desktop's (gui/src/lib/approval.ts); the buttons sit at the bottom.

import { useState } from "react";
import { ScrollView, View } from "react-native";
import { TextInput } from "../ui/Input";
import * as Haptics from "expo-haptics";
import type { Interaction, InteractionResponse, PermissionInteraction, PlanInteraction, QuestionInteraction } from "@shared/protocol";
import { approvalChoices, approvalQuestion } from "../../../gui/src/lib/approval";
import type { Machine } from "../state/machine";
import { say } from "../state/app";
import { Button } from "../ui/Button";
import { Inline } from "../ui/Inline";
import { Card, Well } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { font, hairline, radius, usePalette } from "../ui/theme";
import { Markdown } from "../transcript/Markdown";
import { Diff } from "../ui/Diff";
import { Circle, CircleCheck, Lock } from "../ui/icons";
import { SignInCard } from "./SignInCard";
import { PlanAskActions } from "../plans/PlanCard";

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

function Frame({ children }: { children: React.ReactNode }) {
    return <View style={{ gap: 12 }}>{children}</View>;
}

function Question0({ before, code }: { before: string; code?: string }) {
    const p = usePalette();
    return (
        <T v="heading" style={{ lineHeight: 23 }}>
            {before}
            {code ? (
                <T v="heading" style={{ fontFamily: font.mono, fontSize: 15, color: p.fg }}>
                    {code}
                </T>
            ) : null}
            ?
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
    return (
        <Frame>
            <Question0 before={q.before} code={q.code} />
            {ask.where ? (
                <T v="meta" tone="fg3" numberOfLines={1}>
                    {ask.where}
                </T>
            ) : null}
            {ask.diff ? <Diff d={ask.diff} maxHeight={200} /> : null}
            {detail && !ask.diff ? (
                // All of it, scrolled past a few lines: what's allowed is what could be read.
                <Well style={{ overflow: "hidden" }}>
                    <ScrollView style={{ maxHeight: 220 }} contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 10 }} nestedScrollEnabled>
                        <T v="code" mono tone="fg" selectable>
                            {detail}
                        </T>
                    </ScrollView>
                </Well>
            ) : null}
            {plain ? (
                <T v="small" tone="fg2" numberOfLines={6}>
                    {plain}
                </T>
            ) : null}
            {ask.reason && ask.dangerous ? (
                <T v="small" tone="danger" numberOfLines={3}>
                    {ask.reason}
                </T>
            ) : null}
            {broader ? <Button kind="quiet" label={broader.short ?? broader.label} busy={busy === broader.id} disabled={!!busy} onPress={() => respond({ kind: "permission", choice: broader.id }, broader.id)} style={{ borderWidth: hairline, borderColor: p.lineStrong }} /> : null}
            <View style={{ flexDirection: "row", gap: 8 }}>
                {deny ? <Button label={deny.short ?? "Deny"} busy={busy === "no"} disabled={!!busy} onPress={() => respond({ kind: "permission", choice: "no" }, "no")} style={{ flex: 1 }} /> : null}
                {yes ? <Button kind="ink" haptic label={yes.short ?? "Allow"} busy={busy === "yes"} disabled={!!busy} onPress={() => respond({ kind: "permission", choice: "yes" }, "yes")} style={{ flex: 1.4 }} /> : null}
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
        <Frame>
            <T v="heading">{ask.question}</T>
            <View style={{ gap: 6 }}>
                {ask.options.map((o) => {
                    const on = picked.includes(o.label);
                    return (
                        <Tap
                            key={o.label}
                            feedback="fill"
                            haptic={!ask.multi}
                            disabled={!!busy}
                            accessibilityRole={ask.multi ? "checkbox" : "button"}
                            accessibilityState={{ checked: on }}
                            onPress={() => (ask.multi ? toggle(o.label) : respond({ kind: "question", answers: [o.label] }, o.label))}
                            style={{ flexDirection: "row", gap: 10, alignItems: "flex-start", paddingHorizontal: 12, paddingVertical: 11, borderRadius: radius.row, backgroundColor: on ? p.sheet2 : "transparent", borderWidth: hairline, borderColor: on ? p.lineStrong : p.line }}
                        >
                            {ask.multi ? on ? <CircleCheck size={18} color={p.fg} style={{ marginTop: 1 }} /> : <Circle size={18} color={p.fg4} style={{ marginTop: 1 }} /> : null}
                            <View style={{ flex: 1, gap: 2 }}>
                                <T v="row" weight="500">
                                    <Inline text={o.label} />
                                </T>
                                {o.description ? (
                                    <T v="meta" tone="fg3">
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
                placeholder={ask.options.length ? "Something else…" : "Your answer"}
                placeholderTextColor={p.fg4}
                style={{ color: p.fg, fontSize: 16, paddingHorizontal: 12, paddingVertical: 10, borderRadius: radius.row, borderWidth: hairline, borderColor: p.line }}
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
    return (
        <Frame>
            <T v="meta" tone="plan" weight="600">
                Plan
            </T>
            {ask.plan.trim() ? (
                <Card style={{ maxHeight: 320 }}>
                    <ScrollView contentContainerStyle={{ padding: 12 }} nestedScrollEnabled>
                        <Markdown text={ask.plan} />
                    </ScrollView>
                </Card>
            ) : (
                // Nothing to read: approving it would approve nothing seen.
                <T v="small" tone="fg3">
                    No plan came with this. Keep planning to ask for it.
                </T>
            )}
            <TextInput
                value={feedback}
                onChangeText={setFeedback}
                placeholder="What to change"
                placeholderTextColor={p.fg4}
                multiline
                style={{ color: p.fg, fontSize: 16, minHeight: 42, maxHeight: 110, paddingHorizontal: 12, paddingVertical: 10, borderRadius: radius.row, borderWidth: hairline, borderColor: p.line }}
            />
            <View style={{ flexDirection: "row", gap: 8 }}>
                <Button label="Keep planning" busy={busy === "no"} disabled={!!busy} onPress={() => respond({ kind: "plan", approved: false, ...(feedback.trim() ? { feedback: feedback.trim() } : {}) }, "no")} style={{ flex: 1 }} />
                <Button kind="ink" haptic label="Approve" busy={busy === "yes"} disabled={!!busy} onPress={() => respond({ kind: "plan", approved: true, ...(feedback.trim() ? { feedback: feedback.trim() } : {}) }, "yes")} style={{ flex: 1 }} />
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
        <Frame>
            <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                <Lock size={16} color={p.fg2} />
                <T v="heading" style={{ fontFamily: font.mono, fontSize: 15 }} numberOfLines={1}>
                    {a.name}
                </T>
            </View>
            <T v="small" tone="fg2" numberOfLines={6}>
                {a.purpose}
            </T>
            <TextInput
                value={value}
                onChangeText={setValue}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="Value"
                placeholderTextColor={p.fg4}
                style={{ color: p.fg, fontSize: 16, fontFamily: font.mono, paddingHorizontal: 12, paddingVertical: 11, borderRadius: radius.row, borderWidth: hairline, borderColor: p.lineStrong }}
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
        <Frame>
            <T v="heading">{a.title}?</T>
            {a.facts?.length ? (
                <View style={{ gap: 4 }}>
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
                <Well style={{ padding: 10 }}>
                    <T v="code" mono selectable>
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
