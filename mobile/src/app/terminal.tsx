// A terminal on one of the machines, full screen: its shell's screen, as wide as the phone, and under it the keys a
// phone's keyboard lacks (Esc, Tab, Control, the arrows) with Paste and the keyboard itself. A tap on the screen
// brings the keyboard up; a drag scrolls back. Leaving keeps the shell running (the session's menu lists it);
// the button at the top right stops it.
//
// Params: `machine` (its id), and `id` to attach to a terminal that runs, or else a new one opens in `cwd`, the
// folder of the session `key`, or the home folder. `script`: a project script's id, run in the new terminal (the
// machine types its command once the shell reads). `title`: what the top says.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, View, type ViewStyle } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardStickyView, useKeyboardState } from "react-native-keyboard-controller";
import * as Clipboard from "expo-clipboard";
import { basename } from "../../../gui/src/lib/format";
import { machineById, openSession, rowByKey, splitKey } from "../state/app";
import type { Machine } from "../state/machine";
import { useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { Key, Note, PaneTop } from "../panes/chrome";
import { KeyCatcher, type KeyCatcherHandle } from "../panes/KeyCatcher";
import { newTermId, termConn, type TermConn, type TermStart } from "../panes/term/connection";
import { arrow, control, pasted } from "../panes/term/emulator";
import { TerminalGrid } from "../panes/term/TerminalGrid";
import { Button } from "../ui/Button";
import { Glass } from "../ui/Glass";
import { Round } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { hairline, usePalette } from "../ui/theme";
import { markShown } from "../ui/perf";
import { useToastFloor } from "../ui/Toast";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste, Keyboard, KeyboardOff, SquareX } from "../ui/icons";

/** `login`: `<provider>:<account id>`, an account to sign in, in a new shell in the home folder. */
type Params = { machine?: string; id?: string; key?: string; cwd?: string; script?: string; title?: string; login?: string };

const loginOf = (v?: string) => {
    const i = v ? v.indexOf(":") : -1;
    return v && i > 0 ? { provider: v.slice(0, i), accountId: v.slice(i + 1) } : undefined;
};

/** The keys share the row's width, so all of them fit on any phone; a little more room sets the groups apart. */
const KEY: ViewStyle = { flex: 1, minWidth: 0, paddingHorizontal: 0 };
const GROUP: ViewStyle = { ...KEY, marginLeft: 5 };

export default function TerminalScreen() {
    const params = useLocalSearchParams<Params>();
    const sessionKey = params.key ? decodeURIComponent(params.key) : undefined;
    const machineId = params.machine ?? (sessionKey ? splitKey(sessionKey).machineId : undefined);
    const machine = machineId ? machineById(machineId) : undefined;
    useEffect(() => markShown("terminal"), []);
    if (!machine)
        return (
            <Screen>
                <PaneTop title={params.title ?? "Terminal"} />
                <Note style={{ flex: 1 }} title="This machine isn't on this phone." />
            </Screen>
        );
    return <TerminalOn machine={machine} params={params} sessionKey={sessionKey} />;
}

/** The folder a new terminal opens in: the one asked for, the session's, or the machine's home. */
function folderFor(machine: Machine, params: Params, sessionKey?: string): string | undefined {
    if (params.cwd) return params.cwd;
    return (sessionKey ? (openSession(sessionKey)?.store.get().view?.state.cwd ?? rowByKey(sessionKey)?.cwd) : undefined) ?? machine.hello?.homeDir;
}

function TerminalOn({ machine, params, sessionKey }: { machine: Machine; params: Params; sessionKey?: string }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const phase = usePhase(machine);
    const [conn, setConn] = useState<TermConn>(() => termConn(machine, params.id ?? newTermId()));
    // An id alone is a terminal that runs; with a script, it's the one to open for it (unless it has opened already:
    // the terminal keeps the first start it's told, work/scripts.ts).
    const start = useRef<TermStart | undefined>(params.id && !params.script ? { kind: "attach" } : undefined);
    const status = useStore(conn.status);
    const [ready, setReady] = useState(!!conn.term);
    const [focused, setFocused] = useState(false);
    const [ctrl, setCtrl] = useState(false);
    const [bar, setBar] = useState(56 + insets.bottom);
    const kb = useKeyboardState((s) => (s.isVisible ? s.height : 0));
    useToastFloor(bar + (kb ? kb - insets.bottom : 0));
    const keys = useRef<KeyCatcherHandle>(null);

    // A new shell needs a folder: known now, or once the machine has said where home is.
    if (!start.current) {
        const cwd = folderFor(machine, params, sessionKey);
        const login = loginOf(params.login);
        if (cwd) start.current = { kind: "new", cwd, ...(params.script ? { script: params.script } : {}), ...(login ? { login } : {}) };
    }
    // Nothing to show until the machine is back: what it printed comes with it.
    const offline = phase !== "open" && !conn.hasOutput;

    // Shown: attached (or opened) once the emulator has its size, and while the screen is up.
    useEffect(() => {
        if (!ready) return;
        const s =
            start.current ??
            (() => {
                const cwd = folderFor(machine, params, sessionKey);
                return cwd ? (start.current = { kind: "new", cwd }) : undefined;
            })();
        if (!s) return;
        return conn.show(s);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [conn, ready, phase === "open"]);

    // Opened: the route names it, so coming back to this screen attaches rather than opening another.
    useEffect(() => {
        // Its script ran: coming back doesn't run it again.
        if (status.phase === "open" && (params.id !== conn.id || params.script || params.login)) router.setParams({ id: conn.id, script: undefined, login: undefined });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [status.phase, conn]);

    const onSize = useCallback(
        (cols: number, rows: number) => {
            if (!conn.term) {
                conn.ensure(cols, rows);
                setReady(true);
            } else conn.resize(cols, rows);
        },
        [conn],
    );

    const type = (data: string) => {
        conn.term?.scrollToBottom();
        conn.send(data);
    };
    const onText = (text: string) => {
        let data = text.replace(/\n/g, "\r");
        if (ctrl) {
            const first = Array.from(data)[0] ?? "";
            data = (control(first) ?? first) + data.slice(first.length);
            setCtrl(false);
        }
        type(data);
    };
    const onTap = useCallback(() => keys.current?.toggle(), []);

    /** A new shell in its place, in the same folder: after it exited, or stopped. */
    const restart = () => {
        const old = conn;
        const cwd = old.status.get().cwd ?? folderFor(machine, params, sessionKey);
        if (!cwd) return;
        if (old.status.get().phase === "ended") void old.close().catch(() => undefined);
        start.current = { kind: "new", cwd };
        const next = termConn(machine, newTermId());
        setReady(false);
        setConn(next);
    };

    const close = () => {
        const done = () => {
            void conn.close().catch(() => undefined);
            router.back();
        };
        if (status.phase === "ended" || status.phase === "gone" || status.phase === "failed") return done();
        Alert.alert("Close this terminal?", "What runs in it stops.", [
            { text: "Cancel", style: "cancel" },
            { text: "Close", style: "destructive", onPress: done },
        ]);
    };

    const cwd = status.cwd ?? (start.current?.kind === "new" ? start.current.cwd : undefined);
    const title = params.title ?? status.script ?? ((cwd && basename(cwd)) || "Terminal");
    const sub = phase !== "open" ? (machine.status.get().problem?.message ?? "Connecting…") : status.phase === "opening" ? "Opening…" : status.phase === "away" ? "Reconnecting…" : machine.name;

    // What's said over the screen, at its foot, while the output stays readable above.
    let banner: { text: string; action?: { label: string; onPress: () => void } } | undefined;
    if (status.phase === "ended") banner = { text: `Shell exited (${status.code ?? 0})`, action: { label: "Restart", onPress: restart } };
    else if (status.phase === "gone") banner = { text: "This terminal has stopped.", action: { label: "New terminal", onPress: restart } };
    else if (status.phase === "moved") banner = { text: "Opened elsewhere.", action: { label: "Show here", onPress: () => conn.takeBack() } };

    const repeat = useRepeat();
    const arrowKey = (dir: "up" | "down" | "left" | "right", label: string, Icon: typeof ArrowUp, style: ViewStyle = KEY) => (
        <Key style={style} accessibilityLabel={label} onPressIn={() => repeat.start(() => type(arrow(conn.term, dir)))} onPressOut={repeat.stop}>
            <Icon size={17} color={p.fg} strokeWidth={2} />
        </Key>
    );

    return (
        <Screen>
            <PaneTop
                title={title}
                sub={sub}
                warn={phase !== "open" || status.phase === "away"}
                right={
                    <Round accessibilityLabel="Close terminal" onPress={close}>
                        <SquareX size={20} color={p.fg} strokeWidth={2} />
                    </Round>
                }
            />
            <View style={{ flex: 1, marginBottom: bar + (kb ? kb - insets.bottom : 0) }}>
                {status.phase === "failed" ? (
                    <Note style={{ flex: 1 }} title={status.message ?? "Couldn't open a terminal."} action={{ label: "Try again", onPress: restart }} />
                ) : offline ? (
                    <Note style={{ flex: 1 }} title={machine.status.get().problem?.message ?? `${machine.name} isn't connected.`} action={{ label: "Try again", onPress: () => machine.retry() }} />
                ) : (
                    <>
                        <TerminalGrid key={conn.id} conn={conn} focused={focused} onTap={onTap} onSize={onSize} />
                        {status.phase === "opening" && !conn.hasOutput ? <Note busy title="" style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0 }} /> : null}
                        {banner ? (
                            <View pointerEvents="box-none" style={{ position: "absolute", left: 10, right: 10, bottom: 10 }}>
                                <Glass radius={18} lifted style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingLeft: 16, paddingRight: 6, paddingVertical: 6 }}>
                                    <T v="small" tone="fg2" style={{ flex: 1 }} numberOfLines={2}>
                                        {banner.text}
                                    </T>
                                    {banner.action ? <Button size="sm" label={banner.action.label} onPress={banner.action.onPress} /> : null}
                                </Glass>
                            </View>
                        ) : null}
                    </>
                )}
            </View>
            <KeyboardStickyView offset={{ opened: insets.bottom }} style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
                <View
                    onLayout={(e) => setBar(e.nativeEvent.layout.height)}
                    style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, paddingTop: 10, paddingBottom: insets.bottom + 4, backgroundColor: p.base, borderTopWidth: hairline, borderTopColor: p.line }}
                >
                    <Key style={KEY} accessibilityLabel="Escape" onPress={() => type("\x1b")}>
                        <T v="meta" weight="500">
                            esc
                        </T>
                    </Key>
                    <Key style={KEY} accessibilityLabel="Tab" onPress={() => type("\t")}>
                        <T v="meta" weight="500">
                            tab
                        </T>
                    </Key>
                    <Key style={KEY} on={ctrl} accessibilityLabel="Control" accessibilityState={{ selected: ctrl }} onPress={() => setCtrl((c) => !c)}>
                        <T v="meta" weight="500" tone={ctrl ? "accentText" : "fg"}>
                            ctrl
                        </T>
                    </Key>
                    {arrowKey("left", "Left", ArrowLeft, GROUP)}
                    {arrowKey("up", "Up", ArrowUp)}
                    {arrowKey("down", "Down", ArrowDown)}
                    {arrowKey("right", "Right", ArrowRight)}
                    <Key
                        style={GROUP}
                        accessibilityLabel="Paste"
                        onPress={() =>
                            void Clipboard.getStringAsync()
                                .then((text) => text && type(pasted(conn.term, text)))
                                .catch(() => undefined)
                        }
                    >
                        <ClipboardPaste size={17} color={p.fg} strokeWidth={2} />
                    </Key>
                    <Key style={KEY} accessibilityLabel={focused ? "Hide keyboard" : "Keyboard"} onPress={onTap}>
                        {focused ? <KeyboardOff size={18} color={p.fg} strokeWidth={2} /> : <Keyboard size={18} color={p.fg} strokeWidth={2} />}
                    </Key>
                </View>
            </KeyboardStickyView>
            <KeyCatcher ref={keys} label="Terminal input" onText={onText} onDelete={(n) => type("\x7f".repeat(n))} onEnter={() => type("\r")} onFocusChange={setFocused} />
        </Screen>
    );
}

/** A key held down repeats, as on a keyboard: once at once, then again after a moment, quickly, until it's let go. */
function useRepeat() {
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const stop = useCallback(() => {
        clearTimeout(timer.current);
        clearInterval(timer.current);
        timer.current = undefined;
    }, []);
    useEffect(() => stop, [stop]);
    return useMemo(
        () => ({
            start(fn: () => void) {
                stop();
                fn();
                timer.current = setTimeout(() => {
                    timer.current = setInterval(fn, 60);
                }, 380);
            },
            stop,
        }),
        [stop],
    );
}
