// A sign-in Cavvy runs for a session (an agent asked for it, or a feature found something signed out), as the
// desktop's card shows it (gui/src/components/SignInCard.tsx): one card that changes as the sign-in goes. The
// question; then what this kind needs from you: a code to enter at a page, a code to paste back, a token, an
// answer at the CLI's prompt, a command to run yourself. It goes once the service says you're signed in.
//
// A sign-in whose page ends on the machine itself (a CLI's own browser sign-in) can't end on the phone: its
// browser can't reach that machine. The card says to finish on the Mac, where Cavvy can.

import { useRef, useState } from "react";
import { Linking, ScrollView, View } from "react-native";
import { Loading } from "../ui/Loading";
import { TextInput } from "../ui/Input";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import type { Interaction, SignInAction, SignInInteraction } from "@shared/protocol";
import type { Machine } from "../state/machine";
import { say } from "../state/app";
import { Button } from "../ui/Button";
import { Well } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { font, hairline, radius, usePalette } from "../ui/theme";
import { ArrowDown, ArrowUp, Check, Copy } from "../ui/icons";

/** "github.com" of "github.com/login/device": a button's worth of the address. */
const host = (site: string | undefined) => site?.split("/")[0] ?? "the page";

export function SignInCard({ ask, machine, sessionId }: { ask: Interaction; machine: Machine; sessionId: string }) {
    const it = ask as SignInInteraction;
    const p = usePalette();
    // Each step is a step in the card, not its answer: the card stays, so the buttons come back once it's taken.
    const [sending, setSending] = useState<string>();
    const send = async (a: SignInAction): Promise<boolean> => {
        setSending(a.action);
        try {
            await machine.call("session.respond", { id: sessionId, interactionId: it.id, response: { kind: "signin", ...a } });
            if (a.action === "start" || a.action === "pick") void Haptics.selectionAsync().catch(() => undefined);
            return true;
        } catch (e) {
            say((e as Error).message || "Couldn't reach the machine", "error");
            return false;
        } finally {
            setSending(undefined);
        }
    };
    // The server it's on: the session names it, or the session's machine is one.
    const where = it.machine ?? (machine.kind === "server" ? machine.name : undefined);
    const named = it.step !== "list" && !!it.name;
    const title = `${named ? `Sign in to ${it.name}` : "Sign in"}${where ? ` on ${where}` : ""}?`;
    const out = (
        <Button
            label={it.back && it.step !== "list" && it.step !== "token" ? "Back" : "Later"}
            busy={sending === "later"}
            disabled={!!sending}
            onPress={() => void send({ action: "later" })}
            style={{ flex: 1 }}
        />
    );
    const problem = it.error ? (
        <T v="small" tone="danger" selectable numberOfLines={6}>
            {it.error}
        </T>
    ) : null;

    let body: React.ReactNode;
    if (it.step === "list") {
        body = (
            <>
                <View>
                    {(it.rows ?? []).map((r) => (
                        <View key={r.target} style={{ minHeight: 50, flexDirection: "row", alignItems: "center", gap: 10, borderTopWidth: hairline, borderTopColor: p.line }}>
                            <T v="row" numberOfLines={1} style={{ flex: 1 }}>
                                {r.name}
                            </T>
                            {r.state === "in" ? (
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                                    <Check size={15} color={p.ok} strokeWidth={2.4} />
                                    <T v="small" tone="fg3" numberOfLines={1}>
                                        {r.who ?? "Signed in"}
                                    </T>
                                </View>
                            ) : (
                                <Small label="Sign in" a11y={`Sign in to ${r.name}`} disabled={!!sending} onPress={() => void send({ action: "pick", target: r.target })} />
                            )}
                        </View>
                    ))}
                </View>
                <View style={{ flexDirection: "row" }}>{out}</View>
            </>
        );
    } else if (it.ended) {
        // The sign-in command gave up: only starting over is left.
        body = (
            <>
                {it.step === "typed" && it.term ? <Term text={it.term} /> : problem}
                <View style={{ flexDirection: "row", gap: 8 }}>
                    {out}
                    <Button kind="ink" haptic label="Try again" busy={sending === "retry"} disabled={!!sending} onPress={() => void send({ action: "retry" })} style={{ flex: 1.4 }} />
                </View>
            </>
        );
    } else if (it.step === "ask") {
        body = it.busy ? (
            <>
                <Waiting text="Starting" />
                <View style={{ flexDirection: "row" }}>{out}</View>
            </>
        ) : (
            <>
                {it.warning ? (
                    <T v="small" tone="warn">
                        {it.warning}
                    </T>
                ) : null}
                {it.canToken ? (
                    <Button kind="quiet" label="Use a token" disabled={!!sending} onPress={() => void send({ action: "token" })} style={{ borderWidth: hairline, borderColor: p.lineStrong }} />
                ) : null}
                <View style={{ flexDirection: "row", gap: 8 }}>
                    {out}
                    <Button kind="ink" haptic label="Sign in" busy={sending === "start"} disabled={!!sending} onPress={() => void send({ action: "start" })} style={{ flex: 1.4 }} />
                </View>
            </>
        );
    } else if (it.step === "browser") {
        body = (
            <>
                {it.busy ? (
                    <Waiting text="Starting" />
                ) : (
                    <T v="small" tone="fg2">
                        {it.open || it.forward || where ? "Open this session in Cavvy on your Mac to finish signing in." : "Finish signing in on your Mac."}
                    </T>
                )}
                <View style={{ flexDirection: "row" }}>{out}</View>
            </>
        );
    } else if (it.step === "code") {
        body = (
            <>
                <Well style={{ flexDirection: "row", alignItems: "center", paddingLeft: 16, paddingRight: 6, minHeight: 56, opacity: it.expired ? 0.5 : 1 }}>
                    <T v="title" selectable style={{ flex: 1, fontFamily: font.mono, fontSize: 22, letterSpacing: 2, textDecorationLine: it.expired ? "line-through" : "none" }}>
                        {it.code}
                    </T>
                    {it.expired ? null : <CopyButton text={it.code ?? ""} label="Copy the code" />}
                </Well>
                {it.expired ? (
                    <T v="small" tone="fg3">
                        This code expired
                    </T>
                ) : (
                    <Waiting text={`Enter the code at ${it.site ?? "the page"}`} />
                )}
                <View style={{ flexDirection: "row", gap: 8 }}>
                    {out}
                    {it.expired ? (
                        <Button kind="ink" haptic label="New code" busy={sending === "retry"} disabled={!!sending} onPress={() => void send({ action: "retry" })} style={{ flex: 1.4 }} />
                    ) : it.url ? (
                        <Button kind="ink" label={`Open ${host(it.site)}`} onPress={() => void Linking.openURL(it.url!)} style={{ flex: 1.4 }} />
                    ) : null}
                </View>
            </>
        );
    } else if (it.step === "paste") {
        body = (
            <Field key="paste" it={it} placeholder="Paste the code from the page" label="Code" action="Continue" send={send} sending={sending} out={out} problem={problem}>
                {it.url ? <Button label="Open page" onPress={() => void Linking.openURL(it.url!)} style={{ flex: 1 }} /> : null}
            </Field>
        );
    } else if (it.step === "token") {
        body = (
            <Field key="token" it={it} placeholder="Token" label={`${it.name ?? ""} token`} action="Sign in" masked send={send} sending={sending} out={out} problem={problem}>
                {it.back ? <Button label="Back" disabled={!!sending} onPress={() => void send({ action: "back" })} style={{ flex: 1 }} /> : null}
            </Field>
        );
    } else if (it.step === "typed") {
        body = <Typed it={it} send={send} out={out} />;
    } else {
        // Nothing Cavvy can run itself: a command for you to run, then say so.
        body = (
            <>
                <Well style={{ flexDirection: "row", alignItems: "flex-start", paddingLeft: 12, paddingRight: 4, paddingVertical: 6 }}>
                    <T v="code" mono selectable style={{ flex: 1, paddingVertical: 6, fontSize: 14, lineHeight: 20 }}>
                        {it.command}
                    </T>
                    <CopyButton text={it.command ?? ""} label="Copy the command" />
                </Well>
                <T v="small" tone="fg2">
                    Run it in a terminal on {where ?? machine.name}, then tap Done.
                </T>
                {problem}
                {it.canSave ? (
                    <Button
                        kind="quiet"
                        label="Done, and remember"
                        disabled={!!sending}
                        onPress={() => void send({ action: "done", save: true })}
                        style={{ borderWidth: hairline, borderColor: p.lineStrong }}
                    />
                ) : null}
                <View style={{ flexDirection: "row", gap: 8 }}>
                    {out}
                    <Button kind="ink" haptic label="Done" busy={sending === "done"} disabled={!!sending} onPress={() => void send({ action: "done" })} style={{ flex: 1.4 }} />
                </View>
            </>
        );
    }
    return (
        <View style={{ gap: 12 }}>
            <T v="heading" style={{ lineHeight: 23 }}>
                {title}
            </T>
            {body}
        </View>
    );
}

function Waiting({ text }: { text: string }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }} accessibilityRole="text" accessibilityLiveRegion="polite">
            <Loading size="small" color={p.fg3} />
            <T v="small" tone="fg3" style={{ flex: 1 }}>
                {text}
            </T>
        </View>
    );
}

function Small({ label, a11y, disabled, onPress }: { label: string; a11y?: string; disabled?: boolean; onPress: () => void }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={a11y ?? label}
            disabled={disabled}
            haptic
            onPress={onPress}
            style={{ height: 38, paddingHorizontal: 14, borderRadius: 11, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.45 : 1 }}
        >
            <T v="small" weight="600">
                {label}
            </T>
        </Tap>
    );
}

function CopyButton({ text, label }: { text: string; label: string }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={label}
            onPress={() => void Clipboard.setStringAsync(text).then(() => say("Copied"))}
            style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
            <Copy size={18} color={p.fg2} strokeWidth={2} />
        </Tap>
    );
}

/**
 * A code to paste back, or a token: one field. What's typed stays in the field alone (no state, nothing kept), and
 * leaves it once it's sent.
 */
function Field(props: {
    it: SignInInteraction;
    placeholder: string;
    label: string;
    action: string;
    masked?: boolean;
    send: (a: SignInAction) => Promise<boolean>;
    sending?: string;
    out: React.ReactNode;
    problem: React.ReactNode;
    children?: React.ReactNode;
}) {
    const p = usePalette();
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    const value = useRef("");
    const [ready, setReady] = useState(false);
    const submit = async () => {
        const v = value.current.trim();
        if (!v || props.it.busy) return;
        if (await props.send({ action: "submit", value: v })) {
            input.current?.clear();
            value.current = "";
            setReady(false);
        }
    };
    return (
        <>
            <TextInput
                ref={input}
                onChangeText={(t) => {
                    value.current = t;
                    setReady(!!t.trim());
                }}
                secureTextEntry={props.masked}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                textContentType={props.masked ? "password" : "oneTimeCode"}
                editable={!props.it.busy}
                placeholder={props.placeholder}
                placeholderTextColor={p.fg3}
                returnKeyType="done"
                onSubmitEditing={() => void submit()}
                accessibilityLabel={props.label}
                style={{ color: p.fg, fontSize: 16, fontFamily: font.mono, paddingHorizontal: 14, height: 48, borderRadius: radius.row, borderWidth: hairline, borderColor: p.lineStrong }}
            />
            {props.it.busy ? <Waiting text="Checking" /> : props.problem}
            {props.masked && props.it.tokenUrl ? (
                <Tap accessibilityRole="link" onPress={() => void Linking.openURL(props.it.tokenUrl!)} style={{ alignSelf: "flex-start", paddingVertical: 4 }}>
                    <T v="small" weight="500" style={{ color: p.accent }}>
                        New token
                    </T>
                </Tap>
            ) : null}
            <View style={{ flexDirection: "row", gap: 8 }}>
                {props.out}
                {props.children}
                <Button
                    kind="ink"
                    haptic
                    label={props.action}
                    busy={props.sending === "submit" || !!props.it.busy}
                    disabled={!ready || !!props.sending}
                    onPress={() => void submit()}
                    style={{ flex: 1.3 }}
                />
            </View>
        </>
    );
}

/** A CLI that asks at prompts: what it shows, and a line to answer with (Enter alone with nothing typed), and ↑ ↓ for its menus. */
function Typed({ it, send, out }: { it: SignInInteraction; send: (a: SignInAction) => Promise<boolean>; out: React.ReactNode }) {
    const p = usePalette();
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    const value = useRef("");
    const keys = (k: string) => void send({ action: "keys", value: k });
    const answer = async () => {
        if (await send({ action: "keys", value: `${value.current.replace(/\r?\n/g, "\r")}\r` })) {
            input.current?.clear();
            value.current = "";
        }
    };
    const arrow = (label: string, k: string, Icon: typeof ArrowUp) => (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={label}
            onPress={() => keys(k)}
            style={{ width: 44, height: 44, borderRadius: radius.control, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center" }}
        >
            <Icon size={18} color={p.fg2} strokeWidth={2.2} />
        </Tap>
    );
    return (
        <>
            <Term text={it.term ?? ""} />
            <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                <TextInput
                    ref={input}
                    onChangeText={(t) => (value.current = t)}
                    autoCapitalize="none"
                    autoCorrect={false}
                    autoComplete="off"
                    placeholder="Answer"
                    placeholderTextColor={p.fg3}
                    returnKeyType="send"
                    onSubmitEditing={() => void answer()}
                    accessibilityLabel="Answer at the prompt"
                    style={{ flex: 1, color: p.fg, fontSize: 16, fontFamily: font.mono, paddingHorizontal: 14, height: 44, borderRadius: radius.row, borderWidth: hairline, borderColor: p.lineStrong }}
                />
                {arrow("Up", "\x1b[A", ArrowUp)}
                {arrow("Down", "\x1b[B", ArrowDown)}
            </View>
            <View style={{ flexDirection: "row", gap: 8 }}>
                {out}
                <Button kind="ink" haptic label="Send" onPress={() => void answer()} style={{ flex: 1.4 }} />
            </View>
        </>
    );
}

/** What the CLI shows at its prompt, its end in view. */
function Term({ text }: { text: string }) {
    const scroller = useRef<React.ComponentRef<typeof ScrollView>>(null);
    return (
        <Well style={{ overflow: "hidden" }}>
            <ScrollView
                ref={scroller}
                style={{ maxHeight: 180 }}
                contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 10 }}
                nestedScrollEnabled
                onContentSizeChange={() => scroller.current?.scrollToEnd({ animated: false })}
            >
                <T v="code" mono selectable>
                    {text}
                </T>
            </ScrollView>
        </Well>
    );
}
