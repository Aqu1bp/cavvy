// The session's browser, full screen: the page the agent (or you) has open, live, as wide as the phone. Its machine
// sizes the page to the screen and sends it a frame at a time while this shows (each acknowledged as it comes, as the
// desktop's pane does, so a phone on mobile data gets no more than it takes in). A tap is a click, a drag scrolls the
// page, and the keyboard button types into it. The title is the address: press it to go somewhere. At the bottom:
// back, forward, reload; at the top right, the tabs.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, PixelRatio, Pressable, ScrollView, View } from "react-native";
import { TextInput } from "../ui/Input";
import { useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import type { BrowserCommand, BrowserInput, BrowserState, BrowserTabInfo } from "@shared/protocol";
import { addressOf, currentTab, pagePoint, paneSize, paneStatus, placeFrame, resized, tabLabel, type Size } from "../../../gui/src/lib/browser";
import { say, type OpenSession } from "../state/app";
import { Store } from "../state/store";
import { Key, Note, PaneTop } from "../panes/chrome";
import { KeyCatcher, type KeyCatcherHandle } from "../panes/KeyCatcher";
import { fling } from "../panes/fling";
import { frameUri, Picture, sessionReady, usePaneLive, usePaneSession, type Frame } from "../panes/stream";
import { usePaneShown } from "../panes/Pip";
import { Button } from "../ui/Button";
import { Glass } from "../ui/Glass";
import { Round, ROUND } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { markShown } from "../ui/perf";
import { useToastFloor } from "../ui/Toast";
import { ArrowLeft, ArrowRight, Check, Keyboard, KeyboardOff, Plus, RotateCw, X } from "../ui/icons";

/** The page's size is sent this long after the screen's stops changing (the keyboard coming up). */
const RESIZE_MS = 250;

export default function BrowserScreen() {
    const { key } = useLocalSearchParams<{ key: string }>();
    const { s } = usePaneSession(key);
    useEffect(() => markShown("browser"), []);
    if (!s)
        return (
            <Screen>
                <PaneTop title="Browser" />
                <Note style={{ flex: 1 }} title="This session's machine isn't on this phone." />
            </Screen>
        );
    return <BrowserOf s={s} />;
}

function BrowserOf({ s }: { s: OpenSession }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const { phase, loaded, error, live } = usePaneLive(s);
    const [state, setState] = useState<BrowserState>();
    const frames = useMemo(() => new Store<Frame | undefined>(undefined), []);
    const [hasPicture, setHasPicture] = useState(false);
    const [box, setBox] = useState<Size>({ width: 0, height: 0 });
    const [bar, setBar] = useState(60 + insets.bottom);
    const kb = useKeyboardState((k) => (k.isVisible ? k.height : 0));
    useToastFloor(bar + (kb ? kb - insets.bottom : 0));
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState("");
    const [tabsOpen, setTabsOpen] = useState(false);
    const [typing, setTyping] = useState(false);
    const [dialogText, setDialogText] = useState("");
    const keys = useRef<KeyCatcherHandle>(null);

    const tab = currentTab(state);
    const status = paneStatus(state);
    const watching = live && box.width > 0 && box.height > 0;
    const now = useRef({ watching, box });
    now.current = { watching, box };

    // Kept at once, not at the next render: a new tab's first frame comes right after the state that announces it.
    const latest = useRef<BrowserState | undefined>(undefined);
    const adopt = useCallback((next: BrowserState) => {
        latest.current = next;
        setState(next);
    }, []);
    const fail = (e: Error) => say(e.message || "Couldn't do that", "error");

    // The machine's word on the browser and its frames.
    useEffect(
        () =>
            s.machine.on((e) => {
                if (e.type === "browser.state" && e.sessionId === s.id) adopt(e.state);
                else if (e.type === "browser.frame" && e.sessionId === s.id) {
                    // Receipt lets the next frame come; one that can't show now is let go of.
                    void s.machine.call("browser.ack", { id: s.id, frameId: e.frameId }).catch(() => undefined);
                    if (!now.current.watching || e.tab !== currentTab(latest.current)?.id) return;
                    frames.set({ uri: frameUri(e.data), width: e.width, height: e.height, tab: e.tab });
                }
            }),
        [s, adopt, frames],
    );
    // Whether there's a picture changes with the first frame and when it's let go of, not with each.
    useEffect(() => frames.subscribe(() => setHasPicture(frames.get() !== undefined)), [frames]);

    // Where the browser stands, once the session is open on the machine (and again after a drop).
    useEffect(() => {
        if (phase !== "open" || !loaded) return;
        let gone = false;
        void sessionReady(s)
            .then(() => s.machine.call("browser.state", { id: s.id }))
            .then((st) => !gone && adopt(st))
            .catch(() => undefined);
        return () => {
            gone = true;
        };
    }, [phase, loaded, s, adopt]);

    // Watched while it shows: the page sized to the screen. A new size (the keyboard) is sent once it settles.
    const sized = useRef<Size | undefined>(undefined);
    useEffect(() => {
        if (!watching) return;
        const size = paneSize(box);
        const go = () => {
            sized.current = size;
            void sessionReady(s)
                .then(() => s.machine.call("browser.watch", { id: s.id, ...size, scale: Math.min(PixelRatio.get(), 2) }))
                .then(adopt)
                .catch(() => undefined);
        };
        if (!sized.current) go();
        else if (resized(sized.current, size)) {
            const t = setTimeout(go, RESIZE_MS);
            return () => clearTimeout(t);
        }
    }, [watching, box, s, adopt]);
    useEffect(() => {
        if (watching) return;
        sized.current = undefined;
        if (phase === "open") void s.machine.call("browser.unwatch", { id: s.id }).catch(() => undefined);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [watching]);
    useEffect(() => () => void s.machine.call("browser.unwatch", { id: s.id }).catch(() => undefined), [s]);
    // After the unwatch above: closing, the floating view's watch comes after it.
    usePaneShown(s.key, "browser");

    // Another tab: what was drawn belongs to the one before.
    useEffect(() => {
        if (frames.get() && frames.get()!.tab !== tab?.id) frames.set(undefined);
    }, [tab?.id, frames]);

    // ---------------------------------------------------------------------
    // Your input

    const send = useCallback(
        (input: BrowserInput) => {
            const t = currentTab(latest.current);
            if (!t || !now.current.watching) return;
            void s.machine.call("browser.input", { id: s.id, tab: t.id, input }).catch(() => undefined);
        },
        [s],
    );
    /** A point on the screen as one on the page. */
    const pointAt = useCallback(
        (x: number, y: number) => {
            const f = frames.get();
            if (!f) return undefined;
            return pagePoint({ x, y }, placeFrame(now.current.box, f), f);
        },
        [frames],
    );
    const stopFling = useRef<() => void>(() => {});
    useEffect(() => () => stopFling.current(), []);
    // The scroll under way, in an object: the gesture's callbacks are made into worklets, and each gets its own copy of
    // a plain variable, so what one callback sets the next wouldn't see.
    const scrolling = useRef<{ at?: { x: number; y: number }; last: { x: number; y: number }; pending: { x: number; y: number }; frame: number }>({ last: { x: 0, y: 0 }, pending: { x: 0, y: 0 }, frame: 0 });
    const gesture = useMemo(() => {
        // Scrolling: the wheel at where the finger went down, its turns gathered and sent once a frame.
        const t = scrolling.current;
        const flush = () => {
            t.frame = 0;
            if (!t.at || (!t.pending.x && !t.pending.y)) return;
            send({ kind: "wheel", x: t.at.x, y: t.at.y, deltaX: t.pending.x, deltaY: t.pending.y });
            t.pending = { x: 0, y: 0 };
        };
        const wheel = (dx: number, dy: number) => {
            const f = frames.get();
            const k = f ? placeFrame(now.current.box, f).width / f.width || 1 : 1;
            // Content follows the finger: a drag up scrolls down.
            t.pending = { x: t.pending.x - dx / k, y: t.pending.y - dy / k };
            t.frame ||= requestAnimationFrame(flush);
        };
        const pan = Gesture.Pan()
            .runOnJS(true)
            .minDistance(6)
            .onBegin(() => stopFling.current())
            .onStart((e) => {
                t.at = pointAt(e.x, e.y);
                t.last = { x: e.translationX, y: e.translationY };
            })
            .onUpdate((e) => {
                wheel(e.translationX - t.last.x, e.translationY - t.last.y);
                t.last = { x: e.translationX, y: e.translationY };
            })
            .onEnd((e) => {
                stopFling.current = fling(e.velocityX, e.velocityY, wheel);
            });
        const tap = Gesture.Tap()
            .runOnJS(true)
            .maxDistance(10)
            .onEnd((e, ok) => {
                if (!ok) return;
                const point = pointAt(e.x, e.y);
                if (!point) return;
                send({ kind: "mouse", type: "down", ...point, button: "left", buttons: 1, clickCount: 1 });
                send({ kind: "mouse", type: "up", ...point, button: "left", buttons: 0, clickCount: 1 });
            });
        return Gesture.Race(pan, tap);
    }, [send, pointAt, frames]);

    const key = (name: string) => {
        send({ kind: "key", type: "down", key: name, code: name });
        send({ kind: "key", type: "up", key: name, code: name });
    };

    // ---------------------------------------------------------------------
    // The address, the buttons, the tabs

    const command = (c: BrowserCommand, extra: { url?: string; tab?: number } = {}) =>
        void s.machine
            .call("browser.command", { id: s.id, command: c, ...extra })
            .then(adopt)
            .catch(fail);
    const go = () => {
        const url = draft.trim();
        setEditing(false);
        if (url) command("goto", { url, ...(tab ? { tab: tab.id } : {}) });
    };
    const edit = () => {
        setDraft(addressOf(tab?.url ?? ""));
        setEditing(true);
    };
    const answer = (accept: boolean) => {
        const text = dialogText;
        setDialogText("");
        void s.machine.call("browser.dialog", { id: s.id, accept, ...(tab?.dialog?.type === "prompt" ? { text } : {}), ...(tab ? { tab: tab.id } : {}) }).catch(fail);
    };
    const choose = (list: number, index?: number) => void s.machine.call("browser.choose", { id: s.id, list, ...(index !== undefined ? { index } : {}), ...(tab ? { tab: tab.id } : {}) }).catch(fail);

    const host = (() => {
        const url = addressOf(tab?.url ?? "");
        try {
            return url ? new URL(url).host || url : undefined;
        } catch {
            return url || undefined;
        }
    })();
    const sub = phase !== "open" ? (s.machine.status.get().problem?.message ?? "Connecting…") : status === "agent" ? "Agent is using this tab" : (host ?? (tab?.loading ? "Loading…" : undefined));

    // What shows in place of the page.
    let note: React.ReactNode = null;
    if (phase !== "open" && !hasPicture)
        note = <Note style={{ flex: 1 }} title={s.machine.status.get().problem?.message ?? `${s.machine.name} isn't connected.`} action={{ label: "Try again", onPress: () => s.machine.retry() }} />;
    else if (error) note = <Note style={{ flex: 1 }} title={error} action={{ label: "Try again", onPress: () => void s.load(true) }} />;
    else if (!state) note = <Note style={{ flex: 1 }} busy title="" />;
    else if (status === "unavailable") note = <Note style={{ flex: 1 }} title="No browser to run" detail={state.error} />;
    else if (!tab)
        note =
            status === "starting" ? (
                <Note style={{ flex: 1 }} busy title="Starting the browser…" />
            ) : (
                <Note
                    style={{ flex: 1 }}
                    title={status === "crashed" ? "The browser stopped" : "No page open"}
                    detail={status === "crashed" ? state.error : undefined}
                    action={{ label: "Open a page", onPress: edit }}
                />
            );
    else if (!hasPicture) note = <Note style={{ flex: 1 }} busy title="Loading page…" />;

    const tabsButton = (
        <Round accessibilityLabel={`Tabs, ${state?.tabs.length ?? 0}`} disabled={!state || status === "unavailable"} onPress={() => setTabsOpen((o) => !o)}>
            <View style={{ minWidth: 22, height: 22, paddingHorizontal: 4, borderRadius: 6, borderWidth: 1.6, borderColor: p.fg, alignItems: "center", justifyContent: "center" }}>
                <T v="tiny" weight="700" style={{ fontSize: 11, lineHeight: 13 }}>
                    {state?.tabs.length ?? 0}
                </T>
            </View>
        </Round>
    );

    return (
        <Screen>
            <PaneTop
                title={tab ? tabLabel(tab) : "Browser"}
                sub={sub}
                warn={phase !== "open"}
                onTitle={status === "unavailable" ? undefined : edit}
                titleLabel={`Address, ${addressOf(tab?.url ?? "") || "none"}`}
                right={tabsButton}
            >
                {editing ? (
                    <View
                        style={{
                            alignSelf: "stretch",
                            height: ROUND,
                            borderRadius: ROUND / 2,
                            backgroundColor: p.ctl,
                            borderWidth: hairline,
                            borderColor: p.ctlStroke,
                            flexDirection: "row",
                            alignItems: "center",
                            paddingLeft: 16,
                            paddingRight: 4,
                        }}
                    >
                        <TextInput
                            autoFocus
                            value={draft}
                            onChangeText={setDraft}
                            onSubmitEditing={go}
                            onBlur={() => setEditing(false)}
                            selectTextOnFocus
                            keyboardType="url"
                            returnKeyType="go"
                            autoCapitalize="none"
                            autoCorrect={false}
                            spellCheck={false}
                            placeholder="Enter an address"
                            placeholderTextColor={p.fg4}
                            accessibilityLabel="Address"
                            keyboardAppearance={p.scheme}
                            style={{ flex: 1, color: p.fg, fontSize: 16, height: ROUND }}
                        />
                        {draft ? (
                            <Tap accessibilityLabel="Clear" onPress={() => setDraft("")} style={{ width: 38, height: 38, alignItems: "center", justifyContent: "center" }}>
                                <X size={16} color={p.fg3} strokeWidth={2.2} />
                            </Tap>
                        ) : null}
                    </View>
                ) : undefined}
            </PaneTop>
            <View
                // Above the keyboard while typing into the page (it's sized again to stay in view); the address's keyboard just covers it.
                style={{ flex: 1, marginBottom: bar + (kb && typing ? kb - insets.bottom : 0), overflow: "hidden" }}
                onLayout={(e) => setBox({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
            >
                <GestureDetector gesture={gesture}>
                    <View style={{ flex: 1 }} accessible accessibilityLabel="Page" accessibilityHint="Tap to click, drag to scroll">
                        <Picture frames={frames} place={(f) => placeFrame(box, f)} />
                    </View>
                </GestureDetector>
                {note ? <View style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, backgroundColor: p.base }}>{note}</View> : null}
                {tab?.dialog ? (
                    <View style={{ position: "absolute", left: 16, right: 16, top: 24 }}>
                        <Glass radius={24} style={{ padding: 18, gap: 14, backgroundColor: p.sheet }}>
                            <T v="body" selectable>
                                {tab.dialog.message}
                            </T>
                            {tab.dialog.type === "prompt" ? (
                                <TextInput
                                    value={dialogText}
                                    onChangeText={setDialogText}
                                    placeholder={tab.dialog.defaultPrompt}
                                    placeholderTextColor={p.fg4}
                                    accessibilityLabel="Answer"
                                    keyboardAppearance={p.scheme}
                                    style={{ height: 44, borderRadius: 12, paddingHorizontal: 14, color: p.fg, fontSize: 16, backgroundColor: p.sheet2 }}
                                />
                            ) : null}
                            <View style={{ flexDirection: "row", gap: 10, justifyContent: "flex-end" }}>
                                {tab.dialog.type !== "alert" ? <Button label="Cancel" onPress={() => answer(false)} /> : null}
                                <Button kind="ink" label="OK" onPress={() => answer(true)} />
                            </View>
                        </Glass>
                    </View>
                ) : tab?.choice ? (
                    <View style={{ position: "absolute", left: 12, right: 12, bottom: 12, maxHeight: "70%" }}>
                        <Glass radius={24} style={{ paddingVertical: 8, backgroundColor: p.sheet }}>
                            <ScrollView>
                                {tab.choice.options.map((o, i) => (
                                    <Tap
                                        key={i}
                                        feedback="fill"
                                        disabled={o.disabled}
                                        accessibilityRole="button"
                                        accessibilityState={{ selected: i === tab.choice!.selected, disabled: o.disabled }}
                                        onPress={() => choose(tab.choice!.id, i)}
                                        style={{ minHeight: 48, paddingHorizontal: 18, flexDirection: "row", alignItems: "center", gap: 10, opacity: o.disabled ? 0.4 : 1 }}
                                    >
                                        <View style={{ width: 18 }}>{i === tab.choice!.selected ? <Check size={17} color={p.fg} strokeWidth={2.4} /> : null}</View>
                                        <T v="row" numberOfLines={2} style={{ flex: 1 }}>
                                            {o.label}
                                        </T>
                                    </Tap>
                                ))}
                            </ScrollView>
                            <View style={{ paddingHorizontal: 12, paddingTop: 6 }}>
                                <Button label="Cancel" onPress={() => choose(tab.choice!.id)} />
                            </View>
                        </Glass>
                    </View>
                ) : null}
            </View>
            {tabsOpen && state ? (
                <Tabs
                    state={state}
                    onClose={() => setTabsOpen(false)}
                    onPick={(t) => {
                        setTabsOpen(false);
                        if (t.id !== state.active) command("switch_tab", { tab: t.id });
                    }}
                    onShut={(t) => command("close_tab", { tab: t.id })}
                    onNew={() => {
                        setTabsOpen(false);
                        command("new_tab");
                    }}
                />
            ) : null}
            <KeyboardStickyView offset={{ opened: insets.bottom }} style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
                <View
                    onLayout={(e) => setBar(e.nativeEvent.layout.height)}
                    style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: insets.bottom + 6, backgroundColor: p.base }}
                >
                    <Key accessibilityLabel="Back" disabled={!tab?.canGoBack} onPress={() => tab && command("back", { tab: tab.id })} style={{ width: 46 }}>
                        <ArrowLeft size={19} color={p.fg} strokeWidth={2} />
                    </Key>
                    <Key accessibilityLabel="Forward" disabled={!tab?.canGoForward} onPress={() => tab && command("forward", { tab: tab.id })} style={{ width: 46 }}>
                        <ArrowRight size={19} color={p.fg} strokeWidth={2} />
                    </Key>
                    <Key accessibilityLabel="Reload" disabled={!tab} onPress={() => tab && command("reload", { tab: tab.id })} style={{ width: 46 }}>
                        {tab?.loading ? <ActivityIndicator size="small" color={p.fg2} /> : <RotateCw size={18} color={p.fg} strokeWidth={2} />}
                    </Key>
                    <View style={{ flex: 1 }} />
                    <Key accessibilityLabel={typing ? "Hide keyboard" : "Keyboard"} disabled={!tab || !hasPicture} onPress={() => keys.current?.toggle()} style={{ width: 46 }}>
                        {typing ? <KeyboardOff size={19} color={p.fg} strokeWidth={1.9} /> : <Keyboard size={19} color={p.fg} strokeWidth={1.9} />}
                    </Key>
                </View>
            </KeyboardStickyView>
            <KeyCatcher
                ref={keys}
                label="Type into the page"
                onText={(text) => send({ kind: "text", text })}
                onDelete={(n) => {
                    for (let i = 0; i < n; i++) key("Backspace");
                }}
                onEnter={() => key("Enter")}
                onFocusChange={setTyping}
            />
        </Screen>
    );
}

/** The browser's tabs, over the page under the top: each to switch to or close, and a new one. */
function Tabs({ state, onClose, onPick, onShut, onNew }: { state: BrowserState; onClose: () => void; onPick: (t: BrowserTabInfo) => void; onShut: (t: BrowserTabInfo) => void; onNew: () => void }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    return (
        <Pressable accessibilityLabel="Close tabs" onPress={onClose} style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }}>
            <View style={{ position: "absolute", right: 12, top: insets.top + 6 + ROUND + 8, width: 300, maxWidth: "92%" }}>
                <Glass radius={22} style={{ paddingVertical: 6, backgroundColor: p.sheet }}>
                    <ScrollView style={{ maxHeight: 360 }}>
                        {state.tabs.map((t) => (
                            <View key={t.id} style={{ flexDirection: "row", alignItems: "center" }}>
                                <Tap
                                    feedback="fill"
                                    accessibilityRole="button"
                                    accessibilityState={{ selected: t.id === state.active }}
                                    onPress={() => onPick(t)}
                                    style={{ flex: 1, minHeight: 48, paddingLeft: 14, flexDirection: "row", alignItems: "center", gap: 10 }}
                                >
                                    <View style={{ width: 18 }}>{t.id === state.active ? <Check size={16} color={p.fg} strokeWidth={2.4} /> : null}</View>
                                    <T v="row" numberOfLines={1} style={{ flex: 1, fontSize: 16 }}>
                                        {tabLabel(t)}
                                    </T>
                                </Tap>
                                <Tap
                                    accessibilityRole="button"
                                    accessibilityLabel={`Close ${tabLabel(t)}`}
                                    onPress={() => onShut(t)}
                                    style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                                >
                                    <X size={16} color={p.fg3} strokeWidth={2.2} />
                                </Tap>
                            </View>
                        ))}
                    </ScrollView>
                    <Tap
                        feedback="fill"
                        accessibilityRole="button"
                        onPress={onNew}
                        style={{ minHeight: 48, paddingLeft: 14, flexDirection: "row", alignItems: "center", gap: 10, borderTopWidth: state.tabs.length ? hairline : 0, borderTopColor: p.line }}
                    >
                        <View style={{ width: 18 }}>
                            <Plus size={17} color={p.fg2} strokeWidth={2} />
                        </View>
                        <T v="row" style={{ fontSize: 16 }}>
                            New tab
                        </T>
                    </Tap>
                </Glass>
            </View>
        </Pressable>
    );
}
