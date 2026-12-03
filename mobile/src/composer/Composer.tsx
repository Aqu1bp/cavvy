// What you write to the agent, floating at the bottom under the thumb. Idle,
// a slim pill: + attaches, then the field, then Send. While you write it opens
// into a card: what's up next on top, the field, and under it + , the model (a
// grey pill with a chevron: a menu) and the mode (a pill in its colour: a
// state). Send is the one round ink button; while the agent works it stops it,
// or steers or queues what you wrote. A / command, an @ mention or a $ skill
// being typed opens a list just above it (Suggest.tsx).

import { effortOf, takesEffort, type Effort } from "../../../gui/src/lib/effort";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, codegenNativeCommands, Text, View } from "react-native";
import { TextInput } from "../ui/Input";
import Animated, { Easing, FadeIn, LinearTransition, ZoomIn } from "react-native-reanimated";
import { router } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import { MODE_LABELS, type FollowUpMode, type PermissionModeId, type SessionState, type WireFile } from "@shared/protocol";
import { slashName } from "../../../gui/src/lib/commands";
import { followUpFor, restoreWaits, withDraft } from "../../../gui/src/lib/queue";
import { canStop } from "../../../gui/src/lib/session-status";
import { say, settings, type OpenSession } from "../state/app";
import { RpcError } from "../state/machine";
import { Store, useStore } from "../state/store";
import { Glass } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette, type Palette } from "../ui/theme";
import { ArrowUp, ChevronDown, CornerDownRight, ListEnd, Paperclip, Plus, ShieldCheck, X } from "../ui/icons";
import { runOnPhone } from "./commands";
import { shortModel } from "./models";
import { SignInLater } from "./SignInLater";
import { Suggest } from "./Suggest";
import { mentionText, sameToken, tokenAt, type Suggestion, type Token } from "./tokens";
import { UpNext } from "./UpNext";
import { draftOf, keepDraft } from "./drafts";

export const modeTone = (p: Palette, mode: PermissionModeId) =>
    mode === "auto" ? p.auto : mode === "plan" ? p.plan : mode === "bypassPermissions" ? p.danger : mode === "acceptEdits" ? p.working : p.fg2;

export function ModeChip({ mode, onPress }: { mode: PermissionModeId; onPress?: () => void }) {
    const p = usePalette();
    const c = modeTone(p, mode);
    const plain = mode === "default";
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={`Mode: ${MODE_LABELS[mode].label}`}
            onPress={onPress}
            style={{ height: PILL, paddingHorizontal: 13, borderRadius: PILL / 2, flexDirection: "row", alignItems: "center", gap: 5, backgroundColor: plain ? p.sheet2 : `${c}1c` }}
        >
            {mode === "auto" ? <ShieldCheck size={14} color={c} strokeWidth={2.2} /> : null}
            <T v="small" weight="500" style={{ color: plain ? p.fg2 : c }}>
                {MODE_LABELS[mode].label}
            </T>
        </Tap>
    );
}

/** The model in use, and how hard it thinks as five bars filled to its level (the desktop's glyph): its picker opens on both. */
export function ModelButton({ label, effort, onPress }: { label: string; effort?: Effort; onPress?: () => void }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={effort ? `Model: ${label}, ${effort.label} effort` : `Model: ${label}`}
            onPress={onPress}
            style={{ height: PILL, paddingLeft: 13, paddingRight: 10, borderRadius: PILL / 2, backgroundColor: p.sheet2, flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}
        >
            <T v="small" tone="fg2" weight="500" numberOfLines={1} style={{ flexShrink: 1 }}>
                {label}
            </T>
            {effort ? (
                <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 1.5, height: 11 }}>
                    {[1, 2, 3, 4, 5].map((i) => (
                        <View key={i} style={{ width: 2, height: 3 + i * 1.6, borderRadius: 1, backgroundColor: i <= effort.lv ? p.fg2 : p.fg4, opacity: i <= effort.lv ? 1 : 0.5 }} />
                    ))}
                </View>
            ) : null}
            <ChevronDown size={14} color={p.fg3} strokeWidth={2.2} />
        </Tap>
    );
}

/** The round button at the end of the message box: send (or steer, queue), or stop. */
export function SendButton({ kind, on, busy, label, onPress }: { kind: "send" | "steer" | "queue" | "stop"; on: boolean; busy?: boolean; label: string; onPress: () => void }) {
    const p = usePalette();
    const fg = on ? p.inkFg : p.fg4;
    return (
        <Tap
            accessibilityLabel={label}
            haptic
            disabled={!on}
            onPress={onPress}
            style={{ width: PILL, height: PILL, borderRadius: PILL / 2, backgroundColor: on ? p.ink : p.sheet2, alignItems: "center", justifyContent: "center" }}
        >
            <Animated.View key={busy ? "busy" : kind} entering={ZoomIn.duration(160)}>
                {busy ? (
                    <ActivityIndicator size="small" color={p.inkFg} />
                ) : kind === "stop" ? (
                    <View style={{ width: 11, height: 11, borderRadius: 2.5, backgroundColor: p.inkFg }} />
                ) : kind === "steer" ? (
                    <CornerDownRight size={17} color={fg} strokeWidth={2.4} />
                ) : kind === "queue" ? (
                    <ListEnd size={17} color={fg} strokeWidth={2.4} />
                ) : (
                    <ArrowUp size={19} color={fg} strokeWidth={2.5} />
                )}
            </Animated.View>
        </Tap>
    );
}

/** How the message box eases between a slim pill and an open card, and as it grows a line. */
const ease = LinearTransition.duration(200).easing(Easing.out(Easing.cubic));

/** The height of the message box's controls: round buttons and pills. */
export const PILL = 38;
/** The message box, slim: one line between + and Send. */
const SLIM = 56;
/** What's written, and how it sits in the open box. */
const TYPE = { fontSize: 17, lineHeight: 24 };
const OPEN_PAD = { paddingHorizontal: 18, paddingTop: 8, paddingBottom: 12 };
/** The open box's height: one line, up to about six (then it scrolls). */
const LOWEST = 44;
const TALLEST = 160;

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
            style={{ position: "absolute", left: 0, top: 0, width, opacity: 0, ...TYPE, ...OPEN_PAD }}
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

/** `onSent`: a message is going (shown at once, before the machine has it); `onFailed`: it didn't go, and is back in the box. */
export function Composer({ s, state, onSent, onFailed }: { s: OpenSession; state: SessionState; onSent?: (m: Sent) => void; onFailed?: () => void }) {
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
        input.current?.focus();
    }, [back, sending, command]);

    const busy = state.busy;
    const stoppable = canStop(state);
    const has = typed || images.length > 0 || files.length > 0;
    const mode = followUpFor(follow, false, state.model?.steers !== false);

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

    const send = () => {
        const message = text.current;
        if (!(message.trim() || images.length || files.length) || sending) return;
        // What the desktop does in its own window (the model, the mode, MCP servers…) is the phone's to do: nothing goes.
        if (runOnPhone(s, message)) {
            clear();
            return;
        }
        const atts = images;
        const brought = files;
        const steer = busy ? mode : undefined;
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
            if (item.cmd.args) input.current?.focus();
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

    const showStop = stoppable && !has;
    const modelLabel = shortModel(state.model);
    // Open (the model and mode under what's written) while you write, or something's in it; a slim pill otherwise.
    const expanded = focused || has || state.queued.length > 0;
    const action = showStop ? (
        <SendButton kind="stop" on label="Stop" onPress={stop} />
    ) : (
        <SendButton
            kind={busy ? (mode === "steer" ? "steer" : "queue") : "send"}
            on={has && !sending && s.machine.open}
            label={busy ? (mode === "steer" ? "Steer the current turn" : "Queue for after this turn") : "Send"}
            onPress={send}
        />
    );
    const plus = (
        <Tap
            accessibilityLabel="Attach a photo"
            onPress={() => void attach()}
            style={{ width: PILL, height: PILL, borderRadius: PILL / 2, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center" }}
        >
            <Plus size={20} color={p.fg2} strokeWidth={2} />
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
                <Glass radius={28} layout={ease} style={{ paddingTop: expanded ? 6 : 0 }}>
                    {expanded ? <UpNext s={s} state={state} /> : null}
                    {expanded && (images.length || files.length) ? (
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 14, paddingTop: 8 }}>
                            {images.map((img, i) => (
                                <Tap
                                    key={img.uri}
                                    accessibilityLabel={`Remove image ${i + 1}`}
                                    onPress={() => setImages((now) => now.filter((_, j) => j !== i))}
                                    style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, height: 28, borderRadius: 14, backgroundColor: p.sheet2 }}
                                >
                                    <T v="tiny" tone="fg2">
                                        Image {i + 1}
                                    </T>
                                    <X size={12} color={p.fg3} />
                                </Tap>
                            ))}
                            {files.map((f, i) => (
                                <Tap
                                    key={`${f.name}-${i}`}
                                    accessibilityLabel={`Remove ${f.name}`}
                                    onPress={() => setFiles((now) => now.filter((_, j) => j !== i))}
                                    style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, height: 28, maxWidth: 180, borderRadius: 14, backgroundColor: p.sheet2 }}
                                >
                                    <Paperclip size={11} color={p.fg3} />
                                    <T v="tiny" tone="fg2" numberOfLines={1} style={{ flexShrink: 1 }}>
                                        {f.pasted ? "Pasted text" : f.name}
                                    </T>
                                    <X size={12} color={p.fg3} />
                                </Tap>
                            ))}
                        </View>
                    ) : null}
                    <View style={{ flexDirection: "row", alignItems: "center" }}>
                        {expanded ? null : <View style={{ paddingLeft: 9 }}>{plus}</View>}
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
                            placeholder={busy ? (mode === "steer" ? "Steer" : "Queue for after this turn") : "Message"}
                            placeholderTextColor={p.fg3}
                            style={
                                expanded
                                    ? { flex: 1, color: p.fg, ...TYPE, height: Math.min(TALLEST, Math.max(LOWEST, tall ?? 0)), ...OPEN_PAD }
                                    : { flex: 1, color: p.fg, ...TYPE, height: SLIM, paddingHorizontal: 12, paddingTop: (SLIM - TYPE.lineHeight) / 2, paddingBottom: (SLIM - TYPE.lineHeight) / 2 }
                            }
                            onLayout={expanded ? (e) => setWide(e.nativeEvent.layout.width) : undefined}
                            accessibilityLabel="Message"
                        />
                        {expanded && wide ? <Measure text={written} width={wide} onHeight={setTall} /> : null}
                        {expanded ? null : <View style={{ paddingRight: 9 }}>{action}</View>}
                    </View>
                    {expanded ? (
                        <Animated.View entering={FadeIn.duration(180)} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingBottom: 10 }}>
                            {plus}
                            <ModelButton
                                label={modelLabel}
                                effort={takesEffort(state.model) ? effortOf(state.effort) : undefined}
                                onPress={() => router.push({ pathname: "/model", params: { key: s.key } })}
                            />
                            <ModeChip mode={state.mode} onPress={() => router.push({ pathname: "/pick", params: { kind: "mode", key: s.key } })} />
                            <View style={{ flex: 1 }} />
                            {action}
                        </Animated.View>
                    ) : null}
                </Glass>
            </View>
        </View>
    );
}
