// What you write to the agent, docked at the bottom under the thumb: a card
// with what's up next on top, the field, and under it + (a photo), the model
// with its effort (a quiet pill: its picker) and the mode (a pill in its
// colour: a state). Send is the one round ink button; while the agent works it
// stops it, or steers or queues what you wrote. A / command, an @ mention or a
// $ skill being typed opens a list just above it (Suggest.tsx).

import { effortOf, takesEffort, type Effort } from "../../../gui/src/lib/effort";
import { useEffect, useRef, useState } from "react";
import { ActionSheetIOS, Alert, codegenNativeCommands, Image, Platform, Text, View } from "react-native";
import { Loading } from "../ui/Loading";
import { TextInput } from "../ui/Input";
import Animated, { Easing, LinearTransition, ZoomIn } from "react-native-reanimated";
import { router } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import { MODE_LABELS, type FollowUpMode, type PermissionModeId, type SessionState, type WireFile } from "@shared/protocol";
import { slashName } from "../../../gui/src/lib/commands";
import { followUpFor, otherFollowUp, restoreWaits, withDraft } from "../../../gui/src/lib/queue";
import { canStop } from "../../../gui/src/lib/session-status";
import { draftsTaken, say, settings, type OpenSession } from "../state/app";
import { RpcError } from "../state/machine";
import { Store, useStore } from "../state/store";
import { Glass } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { ProviderIcon } from "../ui/ProviderIcon";
import { font, hairline, radius, usePalette, type Palette } from "../ui/theme";
import { ArrowUp, CornerDownRight, FilePen, Hand, ListChecks, ListEnd, Paperclip, Plus, ShieldAlert, X, Zap } from "../ui/icons";
import { runOnPhone } from "./commands";
import { shortModel } from "./models";
import { SignInLater } from "./SignInLater";
import { Suggest } from "./Suggest";
import { mentionText, sameToken, tokenAt, type Suggestion, type Token } from "./tokens";
import { UpNext } from "./UpNext";
import { draftOf, keepDraft } from "./drafts";

export const modeTone = (p: Palette, mode: PermissionModeId) =>
    mode === "auto" ? p.auto : mode === "plan" ? p.plan : mode === "bypassPermissions" ? p.danger : mode === "acceptEdits" ? p.working : p.fg2;

/** A mode's sign: a hand that asks, a pencil that edits, a bolt that goes ahead, a list that plans, a warning that never asks. */
export const MODE_ICON = { default: Hand, acceptEdits: FilePen, auto: Zap, plan: ListChecks, bypassPermissions: ShieldAlert } as const;

export function ModeChip({ mode, onPress }: { mode: PermissionModeId; onPress?: () => void }) {
    const p = usePalette();
    const c = modeTone(p, mode);
    const plain = mode === "default";
    const Icon = MODE_ICON[mode];
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={`Mode: ${MODE_LABELS[mode].label}`}
            onPress={onPress}
            style={{ height: PILL, paddingHorizontal: 11, borderRadius: PILL / 2, flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: p.sheet2 }}
        >
            <Icon size={15} color={c} strokeWidth={2} />
            <T weight="500" style={{ fontSize: 13.5, lineHeight: 18, color: plain ? p.fg : c }}>
                {MODE_LABELS[mode].label}
            </T>
        </Tap>
    );
}

/** An effort level's name, short enough for the pill. */
const EFFORT_SHORT: Record<string, string> = { medium: "Med", xhigh: "X-high" };

/** The model in use: its maker's mark, its name, and how hard it thinks, as a word. Its picker opens on all three. */
export function ModelButton({ label, provider, effort, onPress }: { label: string; provider?: string; effort?: Effort; onPress?: () => void }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={effort ? `Model: ${label}, ${effort.label} effort` : `Model: ${label}`}
            onPress={onPress}
            style={{ height: PILL, paddingHorizontal: 11, borderRadius: PILL / 2, backgroundColor: p.sheet2, flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}
        >
            {provider ? <ProviderIcon id={provider} size={15} /> : null}
            <T weight="500" numberOfLines={1} style={{ flexShrink: 1, fontSize: 13.5, lineHeight: 18 }}>
                {label}
            </T>
            {effort ? (
                <T tone="fg3" weight="500" numberOfLines={1} style={{ fontSize: 13.5, lineHeight: 18 }}>
                    {EFFORT_SHORT[effort.id] ?? effort.label}
                </T>
            ) : null}
        </Tap>
    );
}

/** The round button at the end of the message box: send (or steer, queue), or stop. */
export function SendButton({
    kind,
    on,
    busy,
    label,
    onPress,
    other,
}: {
    kind: "send" | "steer" | "queue" | "stop";
    on: boolean;
    busy?: boolean;
    label: string;
    onPress: () => void;
    /** Held (or VoiceOver's action): the other way, for this message. */
    other?: { label: string; run: () => void };
}) {
    const p = usePalette();
    const fg = on ? p.inkFg : p.fg4;
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityActions={other && on ? [{ name: "other", label: other.label }] : undefined}
            onAccessibilityAction={(e) => e.nativeEvent.actionName === "other" && other?.run()}
            haptic
            disabled={!on}
            onPress={onPress}
            delayLongPress={350}
            onLongPress={other && on ? other.run : undefined}
            style={{ width: SEND, height: SEND, borderRadius: SEND / 2, backgroundColor: on ? p.ink : p.fill2, alignItems: "center", justifyContent: "center" }}
        >
            <Animated.View key={busy ? "busy" : kind} entering={ZoomIn.duration(160)}>
                {busy ? (
                    <Loading size="small" color={p.inkFg} />
                ) : kind === "stop" ? (
                    <View style={{ width: 14, height: 14, borderRadius: 3, backgroundColor: p.inkFg }} />
                ) : kind === "steer" ? (
                    <CornerDownRight size={19} color={fg} strokeWidth={2.4} />
                ) : kind === "queue" ? (
                    <ListEnd size={19} color={fg} strokeWidth={2.4} />
                ) : (
                    <ArrowUp size={20} color={fg} strokeWidth={2.5} />
                )}
            </Animated.View>
        </Tap>
    );
}

/** The send button's words while a turn runs, each way. */
const FOLLOW_LABEL: Record<FollowUpMode, string> = { steer: "Steer the current turn", queue: "Queue for after this turn" };

/** How the message box eases as it grows a line. */
const ease = LinearTransition.duration(200).easing(Easing.out(Easing.cubic));

/** The height of the message box's pills (the model, the mode), and of its round buttons (+, Send). */
export const PILL = 36;
export const SEND = 40;
/** What's written, and how it sits in the box. */
const TYPE = { fontSize: 16, lineHeight: 22 };
const OPEN_PAD = { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 7 };
/** The field's height: one line, up to six (then it scrolls). */
const LOWEST = 43;
const TALLEST = 153;

/**
 * How tall `text` is in the open box, laid out unseen at its width. The box takes that height: React Native measures
 * a multiline box that started empty as its placeholder for good (its first layout leaves its text unrecorded), so
 * left to grow by itself it stays one line however much is written.
 */
function Measure({ text, width, onHeight }: { text: Store<string>; width: number; onHeight: (h: number) => void }) {
    const t = useStore(text);
    return (
        <Text
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            pointerEvents="none"
            style={{ position: "absolute", left: 0, top: 0, width, opacity: 0, fontFamily: font.ui, ...TYPE, ...OPEN_PAD }}
            onLayout={(e) => onHeight(Math.ceil(e.nativeEvent.layout.height))}
        >
            {/* A last empty line counts too. */}
            {`${t}​`}
        </Text>
    );
}

interface Picked {
    /** Where it came from: its key in the row. */
    uri: string;
    mediaType: string;
    data: string;
}

let backs = 0;

/**
 * The box's own command for its text and caret: what a controlled box sends after each change, sent here only when
 * the phone puts text in (a draft coming back, a command or mention picked). The box stays uncontrolled: a
 * controlled one dropped letters typed fast.
 */
const box = codegenNativeCommands<{ setTextAndSelection: (ref: React.ComponentRef<typeof TextInput>, changes: number, text: string | null, start: number, end: number) => void }>({
    supportedCommands: ["setTextAndSelection"],
});

/** What was just sent: `turn`, it starts a turn (the agent was idle), so the conversation can show it at once. */
export interface Sent {
    text: string;
    images: number;
    files: WireFile[];
    turn: boolean;
}

/**
 * `onSent`: a message is going (shown at once, before the machine has it); `onFailed`: it didn't go, and is back in the box.
 * `denying`: an approval waits; what's written goes as what to do instead, denying it, as on the desktop.
 */
export function Composer({ s, state, onSent, onFailed, denying }: { s: OpenSession; state: SessionState; onSent?: (m: Sent) => void; onFailed?: () => void; denying?: string }) {
    // As it is when a send runs, not when a menu that sends was opened.
    const denyingNow = useRef(denying);
    denyingNow.current = denying;
    const p = usePalette();
    // What was written here and not sent, as it was left (drafts.ts).
    const [initial] = useState(() => draftOf(s.key));
    // What's typed lives here, not in state: typing draws nothing but what changes with it (Send lighting up, the list above).
    const text = useRef(initial);
    const caret = useRef(initial.length);
    /** The box's count of its own changes, as its last change said: text put in from here names it (one that's stale is dropped there). */
    const changes = useRef(0);
    const [typed, setTyped] = useState(() => initial.trim().length > 0);
    /** It holds a /command or a !shell line: a steer handed back waits for it to go. */
    const [command, setCommand] = useState(() => /^\s*[/!]/.test(initial));
    const [token] = useState(() => new Store<Token | undefined>(undefined));
    /** The same text, for measuring the open box (Measure): only that redraws as you type. */
    const [written] = useState(() => new Store(initial));
    const [wide, setWide] = useState<number>();
    const [tall, setTall] = useState<number>();
    const [images, setImages] = useState<Picked[]>([]);
    /** Files a message brought back with it (edited out of the queue, a steer the turn never took): sent with it again. */
    const [files, setFiles] = useState<WireFile[]>([]);
    const [sending, setSending] = useState(false);
    const [focused, setFocused] = useState(false);
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    const follow = useStore(settings, (all) => all[s.machine.id]?.followUpBehavior);
    const back = useStore(s.draftBack);
    const taken = useRef(0);

    /** What's in the box changed (typed, or put in from here), the caret at `at`: what follows from it. */
    const changed = (t: string, at: number) => {
        text.current = t;
        written.set(t);
        keepDraft(s.key, t);
        caret.current = at;
        setTyped(t.trim().length > 0);
        setCommand(/^\s*[/!]/.test(t));
        const next = tokenAt(t, at);
        if (!sameToken(next, token.get())) token.set(next);
    };
    /** Puts `t` in the box with the caret at `at` (its end). */
    const put = (t: string, at = t.length) => {
        if (input.current) box.setTextAndSelection(input.current, changes.current, t, at, at);
        changed(t, at);
    };
    // Not the box's own clear(): its count of changes is a render behind a key just typed, and a stale one is dropped.
    const clear = () => put("", 0);

    // What comes back for the box (unsent messages after a stop, a steer the turn never took, a message edited
    // out of the queue) goes in with what's typed, once nothing being sent would clear it.
    useEffect(() => {
        if (!back || back.at === taken.current || (back.after && restoreWaits(text.current, sending))) return;
        taken.current = back.at;
        // Taken once: the session keeps no copy, or it would come back each time the session is opened again.
        s.draftBack.set((now) => (now === back ? undefined : now));
        put(withDraft(text.current, back.text, back.after));
        if (back.images?.length) setImages((now) => [...now, ...back.images!.map((i) => ({ uri: `back-${++backs}`, mediaType: i.mediaType, data: i.data }))].slice(0, 4));
        if (back.files?.length) setFiles((now) => [...now, ...back.files!]);
        // In the box now: the machine that kept it for the phone needn't any more.
        if (back.ids?.length) draftsTaken(s, back.ids);
        input.current?.focus();
    }, [back, sending, command]);

    const busy = state.busy;
    const stoppable = canStop(state);
    const has = typed || images.length > 0 || files.length > 0;
    const steers = state.model?.steers !== false;
    const mode = followUpFor(follow, false, steers);

    // A message being written holds off the machine's compacting while idle, as a window's does: told when that
    // changes, not at each key.
    useEffect(() => {
        if (!has) return;
        void s.machine.call("session.draft", { id: s.id, present: true }).catch(() => undefined);
        return () => void s.machine.call("session.draft", { id: s.id, present: false }).catch(() => undefined);
    }, [has, s]);

    /** Why it didn't go, said; the message is back in the box by then. */
    const failed = (e: Error, message: string, atts: Picked[], brought: WireFile[], steer?: FollowUpMode) => {
        const code = e instanceof RpcError ? e.code : undefined;
        if (code === "unknown_command") {
            // A mistyped command isn't sent to the model; it waits in the box, and goes as a message if you say so.
            say(`Unknown command /${slashName(message) ?? message.trim().slice(1)}`, "info", {
                label: "Send as message",
                run: async () => {
                    await s.machine.call("session.send", {
                        id: s.id,
                        text: message,
                        literal: true,
                        ...(atts.length ? { images: atts.map((i) => ({ mediaType: i.mediaType, data: i.data })) } : {}),
                        ...(brought.length ? { files: brought } : {}),
                        ...(steer ? { mode: steer } : {}),
                    });
                    if (text.current === message) {
                        clear();
                        setImages([]);
                        setFiles([]);
                    }
                },
            });
            return;
        }
        // Its agent would run the folder's own hooks: the message waits in the box until the folder is trusted.
        if (code === "needs_trust" && e instanceof RpcError && e.folder) {
            const folder = e.folder;
            Alert.alert("Do you trust the files in this folder?", e.message.replace(/\s*\(\/trust\)/, ""), [
                { text: "Cancel", style: "cancel" },
                {
                    text: "Trust this folder",
                    onPress: () =>
                        void s.machine
                            .call("projects.trust", { path: folder, trust: true })
                            .then(() => input.current?.focus())
                            .catch((x: Error) => say(x.message || "Couldn't trust it", "error")),
                },
            ]);
            return;
        }
        say(e.message || "Couldn't send", "error");
    };

    /** `opposite`: the other way from the setting (steer when it queues, queue when it steers), for this message. */
    const send = (opposite = false) => {
        const message = text.current;
        if (!(message.trim() || images.length || files.length) || sending) return;
        const deny = denyingNow.current;
        // The steer/queue menu, chosen after an approval came: nothing goes; the draft stays for "Deny, with this".
        if (deny && opposite) return;
        if (deny) {
            // What to do instead is words: pictures and files wait in the box for a message after.
            if (!message.trim()) return;
            setSending(true);
            clear();
            void s.machine
                .call("session.respond", { id: s.id, interactionId: deny, response: { kind: "permission", choice: "no", feedback: message.trim() } })
                .catch((e: Error) => {
                    // Back in the box, before anything written since.
                    put(text.current ? `${message}\n${text.current}` : message);
                    say(e.message || "Couldn't answer", "error");
                })
                .finally(() => setSending(false));
            return;
        }
        // What the desktop does in its own window (the model, the mode, MCP servers…) is the phone's to do: nothing goes.
        if (runOnPhone(s, message)) {
            clear();
            return;
        }
        const atts = images;
        const brought = files;
        const steer = busy ? followUpFor(follow, opposite, steers) : undefined;
        // A command or a shell line doesn't show as a turn of its own at once: the conversation shows what comes of it.
        const plain = !/^\s*[/!]/.test(message);
        // The box empties in the tap's own frame; the message shows in the conversation and goes to the machine in the
        // next one, so the tap answers at once however long the conversation takes to draw it.
        setSending(true);
        clear();
        setImages([]);
        setFiles([]);
        requestAnimationFrame(() => {
            onSent?.({ text: message, images: atts.length, files: brought, turn: !busy && plain });
            s.machine
                .call("session.send", {
                    id: s.id,
                    text: message,
                    ...(atts.length ? { images: atts.map((i) => ({ mediaType: i.mediaType, data: i.data })) } : {}),
                    ...(brought.length ? { files: brought } : {}),
                    ...(steer ? { mode: steer } : {}),
                })
                .catch((e: Error) => {
                    onFailed?.();
                    if (!text.current) put(message);
                    setImages((i) => (i.length ? i : atts));
                    setFiles((f) => (f.length ? f : brought));
                    failed(e, message, atts, brought, steer);
                })
                .finally(() => setSending(false));
        });
    };

    /** A row of the list above the box: a command fills the box (one that takes nothing goes at once, as a click on it does on the desktop); a mention or a skill goes where it was being typed. */
    const pick = (item: Suggestion) => {
        if (item.kind === "command" && !item.skill) {
            put(`/${item.cmd.name}${item.cmd.args ? " " : ""}`);
            // While an approval waits, what's sent denies it: a command goes only when sent on purpose.
            if (item.cmd.args || denyingNow.current) input.current?.focus();
            else send();
            return;
        }
        const tok = token.get();
        if (!tok || tok.kind === "command") return;
        const t = text.current;
        const ins = item.kind === "command" ? `$${item.cmd.name} ` : mentionText(item);
        put(t.slice(0, tok.start) + ins + t.slice(tok.end), tok.start + ins.length);
        input.current?.focus();
    };

    const stop = () => {
        void s.machine.call("session.interrupt", { id: s.id }).catch((e: Error) => say(e.message, "error"));
    };

    const attach = async () => {
        const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], allowsMultipleSelection: true, selectionLimit: 4, base64: true, quality: 0.8 });
        if (r.canceled) return;
        setImages((now) => [...now, ...r.assets.filter((a) => a.base64).map((a) => ({ uri: a.uri, mediaType: a.mimeType ?? "image/jpeg", data: a.base64! }))].slice(0, 4));
    };

    /** The send button held while a turn runs: the other way offered, for this message only. */
    const sendOther = () => {
        const other = FOLLOW_LABEL[otherFollowUp(mode)];
        if (Platform.OS === "ios") ActionSheetIOS.showActionSheetWithOptions({ options: [other, "Cancel"], cancelButtonIndex: 1 }, (i) => i === 0 && send(true));
        else Alert.alert(other, undefined, [{ text: "Cancel", style: "cancel" }, { text: other, onPress: () => send(true) }]);
    };

    // While an approval waits only words can go (they deny it): pictures alone leave Stop where it was.
    const showStop = stoppable && !(denying ? typed : has);
    const modelLabel = shortModel(state.model);
    const action = showStop ? (
        <SendButton kind="stop" on label="Stop" onPress={stop} />
    ) : (
        <SendButton
            kind={busy && !denying ? (mode === "steer" ? "steer" : "queue") : "send"}
            on={(denying ? typed : has) && !sending && s.machine.open}
            label={denying ? "Deny, with this" : busy ? FOLLOW_LABEL[mode] : "Send"}
            onPress={() => send()}
            other={busy && steers && !denying ? { label: FOLLOW_LABEL[otherFollowUp(mode)], run: sendOther } : undefined}
        />
    );
    const plus = (
        <Tap accessibilityRole="button" accessibilityLabel="Attach a photo" feedback="fill" onPress={() => void attach()} style={{ width: SEND, height: SEND, borderRadius: SEND / 2, alignItems: "center", justifyContent: "center" }}>
            <Plus size={21} color={p.fg2} strokeWidth={2} />
        </Tap>
    );
    return (
        <View>
            <SignInLater s={s} state={state} />
            <View>
                <Suggest
                    s={s}
                    token={token}
                    shown={focused}
                    cwd={state.cwd}
                    provider={state.model?.provider}
                    prompts={state.mcp.map((m) => `${m.name}:${m.prompts ?? 0}`).join("\0")}
                    resources={state.mcp.some((m) => m.status === "connected" && !!m.resources)}
                    attached={images.length > 0 || files.length > 0}
                    onPick={pick}
                />
                <Glass radius={radius.float} layout={ease} style={focused ? { borderColor: p.accent } : undefined}>
                    <UpNext s={s} state={state} />
                    {images.length || files.length ? (
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", gap: 8, paddingHorizontal: 12, paddingTop: 12 }}>
                            {images.map((img, i) => (
                                <Tap key={img.uri} accessibilityRole="button" accessibilityLabel={`Remove image ${i + 1}`} onPress={() => setImages((now) => now.filter((_, j) => j !== i))} style={{ width: 60, height: 60 }}>
                                    <Image source={{ uri: img.uri.startsWith("back-") ? `data:${img.mediaType};base64,${img.data}` : img.uri }} style={{ width: 60, height: 60, borderRadius: 13, borderWidth: hairline, borderColor: p.line }} />
                                    <View style={{ position: "absolute", top: -6, right: -6, width: 22, height: 22, borderRadius: 11, backgroundColor: p.fg, borderWidth: 2, borderColor: p.card, alignItems: "center", justifyContent: "center" }}>
                                        <X size={12} color={p.base} strokeWidth={2.75} />
                                    </View>
                                </Tap>
                            ))}
                            {files.map((f, i) => (
                                <Tap
                                    key={`${f.name}-${i}`}
                                    accessibilityLabel={`Remove ${f.name}`}
                                    onPress={() => setFiles((now) => now.filter((_, j) => j !== i))}
                                    style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, height: 30, maxWidth: 180, borderRadius: 15, backgroundColor: p.sheet2 }}
                                >
                                    <Paperclip size={12} color={p.fg3} />
                                    <T v="meta" tone="fg2" numberOfLines={1} style={{ flexShrink: 1 }}>
                                        {f.pasted ? "Pasted text" : f.name}
                                    </T>
                                    <X size={12} color={p.fg3} />
                                </Tap>
                            ))}
                        </View>
                    ) : null}
                    <View style={{ flexDirection: "row", alignItems: "center" }}>
                        <TextInput
                            ref={input}
                            defaultValue={initial}
                            onChange={(e) => {
                                const t = e.nativeEvent.text;
                                changes.current = e.nativeEvent.eventCount;
                                // Typed at the end, the caret is at the new end (its own event may come after this one).
                                changed(t, caret.current >= text.current.length ? t.length : Math.min(caret.current, t.length));
                            }}
                            onSelectionChange={(e) => {
                                const at = e.nativeEvent.selection.end;
                                if (at === caret.current) return;
                                caret.current = at;
                                const next = tokenAt(text.current, at);
                                if (!sameToken(next, token.get())) token.set(next);
                            }}
                            onFocus={() => setFocused(true)}
                            onBlur={() => setFocused(false)}
                            multiline
                            placeholder={denying ? "Tell it what to do instead…" : busy ? (mode === "steer" ? "Steer" : "Queue for after this turn") : "Message"}
                            placeholderTextColor={p.fg3}
                            style={{ flex: 1, color: p.fg, ...TYPE, height: Math.min(TALLEST, Math.max(LOWEST, tall ?? 0)), ...OPEN_PAD }}
                            onLayout={(e) => setWide(e.nativeEvent.layout.width)}
                            accessibilityLabel="Message"
                        />
                        {wide ? <Measure text={written} width={wide} onHeight={setTall} /> : null}
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 6, paddingBottom: 6 }}>
                        {plus}
                        <ModelButton
                            label={modelLabel}
                            provider={state.model?.provider}
                            effort={takesEffort(state.model) ? effortOf(state.effort) : undefined}
                            onPress={() => router.push({ pathname: "/model", params: { key: s.key } })}
                        />
                        <ModeChip mode={state.mode} onPress={() => router.push({ pathname: "/pick", params: { kind: "mode", key: s.key } })} />
                        <View style={{ flex: 1 }} />
                        {action}
                    </View>
                </Glass>
            </View>
        </View>
    );
}
