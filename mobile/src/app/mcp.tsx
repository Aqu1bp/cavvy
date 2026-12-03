// A session's MCP servers, as the desktop's dialog lists them (gui/src/components/McpDialog.tsx): each with its
// state, and pressed open, what it runs and what can be done with it. A project server that asks to run shows
// exactly what it would run, and approving approves only that. The states follow the session live.
//
// Signing in to a remote server opens its page in the phone's browser. The page ends by calling the machine's own
// loopback, which the phone's browser can't reach: its address, pasted here, is handed to the machine (mcp.callback),
// as the Mac hands it to a server for a session there.

import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Linking, ScrollView, View } from "react-native";
import { TextInput } from "../ui/Input";
import { useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { McpListInfo, McpServerInfo, McpStatus } from "@shared/protocol";
import { tildify } from "../../../gui/src/lib/format";
import { mergeMcpStatus, statusLabel } from "../../../gui/src/lib/mcp";
import { openSession, say, type OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { Button } from "../ui/Button";
import { Well } from "../ui/Glass";
import { markShown } from "../ui/perf";
import { SheetHeader, SheetScroll } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, radius, usePalette, type Palette } from "../ui/theme";
import { AlertTriangle, ChevronDown, ChevronRight, KeyRound, Plug, ShieldAlert } from "../ui/icons";

const TITLE = "MCP servers";
const NONE: McpStatus[] = [];

export default function McpSheet() {
    const { key: raw, focus } = useLocalSearchParams<{ key: string; focus?: string }>();
    const s = openSession(decodeURIComponent(raw ?? ""));
    useEffect(() => markShown("mcp sheet"), []);
    if (!s)
        return (
            <SheetScroll title={TITLE}>
                <Note text="This session's machine isn't connected." />
            </SheetScroll>
        );
    return <Servers s={s} focus={focus} />;
}

function Note({ text, tone = "fg3" }: { text: string; tone?: "fg3" | "danger" | "warn" }) {
    return (
        <T v="sub" tone={tone} style={{ paddingHorizontal: 22, paddingVertical: 12 }}>
            {text}
        </T>
    );
}

const toneOf = (p: Palette, tone?: "err" | "warn" | "ok") => (tone === "ok" ? p.ok : tone === "warn" ? p.warn : tone === "err" ? p.danger : p.fg3);

function Servers({ s, focus }: { s: OpenSession; focus?: string }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const open = useStore(s.machine.status, (st) => st.phase === "open");
    const live = useStore(s.store, (x) => x.view?.state.mcp ?? NONE);
    const cwd = useStore(s.store, (x) => x.view?.state.cwd);
    const project = useStore(s.store, (x) => x.view?.state.projectName);
    const [list, setList] = useState<McpListInfo>();
    const [failed, setFailed] = useState<string>();
    const [chosen, setChosen] = useState<string | undefined>(focus);
    /** The chosen server in full, when the list only had room for its summary. */
    const [full, setFull] = useState<McpServerInfo>();
    const [busy, setBusy] = useState(false);
    /** A sign-in started here, waiting for its page's address. */
    const [signing, setSigning] = useState<string>();

    const load = () => {
        setFailed(undefined);
        s.machine.call("session.mcp", { id: s.id }).then(
            (l) => {
                setList(l);
                setFull(undefined);
            },
            (e: Error) => setFailed(e.message || "Couldn't list them"),
        );
    };
    useEffect(() => {
        if (open) load();
    }, [open, s]);
    // A server added or gone, approved elsewhere, or a sign-in finishing (whether there's one to sign out of): a fresh list.
    const shape = JSON.stringify(live.map((m) => [m.name, m.approval?.state, m.approval?.reason, m.status === "needs-auth"]));
    useEffect(() => {
        if (list && open) load();
    }, [shape]);
    // One the list only summarised is asked for whole once it's opened.
    const summary = list?.servers.find((x) => x.name === chosen && x.partial);
    useEffect(() => {
        if (!summary) return;
        let current = true;
        s.machine
            .call("session.mcp", { id: s.id, name: summary.name })
            .then((r) => current && setFull(r.servers[0]))
            .catch((e: Error) => current && say(e.message, "error"));
        return () => {
            current = false;
        };
    }, [summary]);

    /** Runs a change, then shows the list it answers with. */
    const act = async (fn: () => Promise<McpListInfo | undefined>) => {
        if (busy) return;
        setBusy(true);
        try {
            const l = await fn();
            if (l) {
                setList(l);
                setFull(undefined);
            }
        } catch (e) {
            say((e as Error).message || "Couldn't do that", "error");
            load();
        } finally {
            setBusy(false);
        }
    };
    const approve = (x: McpServerInfo) =>
        act(async () => {
            const r = await s.machine.call("session.mcpApprove", { id: s.id, name: x.name, fingerprint: x.fingerprint ?? "" });
            if (!r.approved) say(`Not approved: ${x.label} changed. Review it again.`);
            return r.list;
        });
    type Change = "session.mcpReject" | "session.mcpRevoke" | "session.mcpReconnect" | "session.mcpSignOut";
    const change = (method: Change, x: McpServerInfo, done?: string) =>
        act(async () => {
            const l = await s.machine.call(method, { id: s.id, name: x.name });
            // An approval taken back can be given again, for what it ran then.
            if (done && x.fingerprint) say(done, "info", { label: "Undo", run: async () => void (await approve(x)) });
            return l;
        });
    const signIn = (x: McpServerInfo) =>
        act(async () => {
            const { url } = await s.machine.call("session.mcpSignIn", { id: s.id, name: x.name });
            if (!/^https?:\/\//i.test(url)) throw new Error("The sign-in link isn't a web page.");
            setSigning(x.name);
            await Linking.openURL(url);
            return undefined;
        });
    const trust = () => {
        if (!cwd) return;
        Alert.alert("Do you trust the files in this folder?", `${tildify(cwd, s.machine.hello?.homeDir)}\n\nTrust it to approve its MCP servers.`, [
            { text: "Cancel", style: "cancel" },
            {
                text: "Trust this folder",
                onPress: () =>
                    void act(async () => {
                        await s.machine.call("projects.trust", { path: cwd, trust: true });
                        // Its servers may be approved by then.
                        return s.machine.call("session.mcp", { id: s.id });
                    }),
            },
        ]);
    };

    const servers = (list?.servers ?? []).map((x) =>
        mergeMcpStatus(
            x,
            live.find((m) => m.name === x.name),
        ),
    );
    let body: React.ReactNode;
    if (!list && !open) body = <Note text={`${s.machine.name} isn't connected.`} />;
    else if (!list && failed)
        body = (
            <View style={{ gap: 12, paddingBottom: 12 }}>
                <Note text={failed} tone="danger" />
                <Button label="Try again" onPress={load} style={{ marginHorizontal: 20 }} />
            </View>
        );
    else if (!list) body = <ActivityIndicator color={p.fg3} style={{ padding: 30 }} />;
    else
        body = (
            <>
                {!open ? <Note text={`${s.machine.name} isn't connected.`} tone="warn" /> : null}
                {!list.trusted ? <Note text="This folder isn't trusted, so its .mcp.json servers are off." tone="warn" /> : null}
                {!servers.length ? <Note text="No MCP servers. Add one with cavvy mcp add, or in .mcp.json." /> : null}
                {servers.map((x) => {
                    const on = chosen === x.name;
                    const shown = on && x.partial && full?.name === x.name ? { ...full, status: x.status, tools: x.tools, error: x.error } : x;
                    return (
                        <View key={x.name}>
                            <Row x={x} on={on} onPress={() => setChosen(on ? undefined : x.name)} />
                            {on ? (
                                shown.partial && shown.command === undefined && shown.url === undefined ? (
                                    <ActivityIndicator color={p.fg3} style={{ padding: 16 }} />
                                ) : (
                                    <Detail
                                        s={s}
                                        x={shown}
                                        list={list}
                                        busy={busy}
                                        signing={signing === x.name}
                                        approve={() => void approve(shown)}
                                        reject={(done?: string) => void change("session.mcpReject", shown, done)}
                                        revoke={() => void change("session.mcpRevoke", shown, "Approval revoked")}
                                        reconnect={() => void change("session.mcpReconnect", shown)}
                                        signOut={() => void change("session.mcpSignOut", shown)}
                                        signIn={() => void signIn(shown)}
                                        signedIn={() => setSigning(undefined)}
                                        trust={trust}
                                    />
                                )
                            ) : null}
                        </View>
                    );
                })}
                {list.omitted ? <Note text={`${list.omitted} more servers aren't listed.`} /> : null}
            </>
        );
    return (
        // The sheet's own scroller, its header pinned (as SheetScroll's), that lifts what's typed in above the keyboard.
        <ScrollView stickyHeaderIndices={[0]} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}>
            <View style={{ backgroundColor: p.sheet }}>
                <SheetHeader title={TITLE} />
            </View>
            {project ? (
                <T v="sub" tone="fg3" numberOfLines={1} style={{ paddingHorizontal: 20, paddingBottom: 8, textAlign: "center", marginTop: -6 }}>
                    {project}
                </T>
            ) : null}
            {body}
        </ScrollView>
    );
}

function Row({ x, on, onPress }: { x: McpServerInfo; on: boolean; onPress: () => void }) {
    const p = usePalette();
    const st = statusLabel(x);
    const Chevron = on ? ChevronDown : ChevronRight;
    return (
        <Tap
            feedback="fill"
            accessibilityRole="button"
            accessibilityState={{ expanded: on }}
            accessibilityLabel={`${x.label}, ${st.text}`}
            onPress={onPress}
            style={{ minHeight: 60, paddingHorizontal: 20, paddingVertical: 9, flexDirection: "row", alignItems: "center", gap: 14 }}
        >
            <Plug size={19} color={p.fg2} strokeWidth={1.9} />
            <View style={{ flex: 1, gap: 2 }}>
                <T v="row" numberOfLines={1}>
                    {x.label}
                </T>
                <T v="meta" tone="fg3" numberOfLines={1}>
                    {x.source === "project" ? ".mcp.json" : "settings"}
                    {" · "}
                    <T v="meta" style={{ color: toneOf(p, st.tone) }}>
                        {st.text}
                    </T>
                </T>
            </View>
            <Chevron size={18} color={p.fg4} strokeWidth={2} />
        </Tap>
    );
}

interface DetailProps {
    s: OpenSession;
    x: McpServerInfo;
    list: McpListInfo;
    busy: boolean;
    /** A sign-in started here for it: its page's address is asked for. */
    signing: boolean;
    approve: () => void;
    reject: (done?: string) => void;
    revoke: () => void;
    reconnect: () => void;
    signOut: () => void;
    signIn: () => void;
    signedIn: () => void;
    trust: () => void;
}

function Detail(props: DetailProps) {
    const { x, list, busy } = props;
    const p = usePalette();
    const asks = x.source === "project" && (x.approval?.state === "needs-approval" || x.approval?.state === "rejected");
    if (asks) {
        return (
            <View style={{ paddingHorizontal: 20, paddingBottom: 18, gap: 12 }}>
                <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                    <ShieldAlert size={18} color={p.warn} strokeWidth={2} />
                    <T v="heading" numberOfLines={2} style={{ flex: 1 }}>
                        Allow {x.label} to run?
                    </T>
                </View>
                <T v="small" tone="fg2">
                    MCP servers run with your permissions: approve only ones you trust.
                </T>
                {x.approval?.state === "rejected" ? (
                    <T v="small" tone="fg3">
                        You rejected this server.
                    </T>
                ) : null}
                {x.why ? <Warn text={x.why} /> : null}
                <Facts s={props.s} x={x} />
                <Notes x={x} />
                <T v="meta" tone="fg3">
                    {list.meaning}
                </T>
                {x.disabledInFile ? (
                    <T v="small" tone="fg3">
                        It's turned off in .mcp.json.
                    </T>
                ) : null}
                {list.trusted && !list.userTrusted ? <Warn text="Trust this folder to approve its servers." /> : null}
                <View style={{ flexDirection: "row", gap: 8 }}>
                    {x.approval?.state === "needs-approval" ? <Button label="Reject" disabled={busy} onPress={() => props.reject()} style={{ flex: 1 }} /> : null}
                    {list.userTrusted ? (
                        <Button
                            kind="ink"
                            haptic
                            label="Approve and connect"
                            busy={busy}
                            disabled={!x.fingerprint || x.disabledInFile || !list.trusted}
                            onPress={props.approve}
                            style={{ flex: 1.6 }}
                        />
                    ) : (
                        <Button kind="ink" label="Trust this folder…" busy={busy} disabled={!list.trusted} onPress={props.trust} style={{ flex: 1.6 }} />
                    )}
                </View>
            </View>
        );
    }
    const approved = x.source === "project" && x.approval?.state === "approved";
    const revocable = approved && !x.approval?.viaAll;
    const reconnectable = x.status === "failed" || x.status === "connected";
    const needsAuth = x.status === "needs-auth";
    return (
        <View style={{ paddingHorizontal: 20, paddingBottom: 18, gap: 12 }}>
            <Facts s={props.s} x={x} />
            {needsAuth ? (
                <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                    <KeyRound size={15} color={p.warn} strokeWidth={2} />
                    <T v="small" tone="warn" style={{ flex: 1 }}>
                        This server needs you to sign in.
                    </T>
                </View>
            ) : null}
            {x.error && !needsAuth ? (
                <Well style={{ paddingHorizontal: 12, paddingVertical: 10 }}>
                    <T v="sub" mono tone="danger" selectable>
                        {x.error}
                    </T>
                </Well>
            ) : null}
            {x.approval?.viaAll ? (
                <T v="small" tone="fg3">
                    Your settings approve every .mcp.json server, whatever it runs.
                </T>
            ) : null}
            {x.disabledInFile ? (
                <T v="small" tone="fg3">
                    Turned off in .mcp.json.
                </T>
            ) : null}
            <Notes x={x} />
            {needsAuth && props.signing ? <Finish s={props.s} busy={busy} again={props.signIn} done={props.signedIn} /> : null}
            {approved || reconnectable || needsAuth || x.signedIn ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    {x.signedIn ? <Button label="Sign out" disabled={busy} onPress={props.signOut} style={{ flexGrow: 1 }} /> : null}
                    {revocable ? <Button label="Revoke approval" disabled={busy} onPress={props.revoke} style={{ flexGrow: 1 }} /> : null}
                    {approved ? <Button label="Reject" disabled={busy} onPress={() => props.reject("Rejected")} style={{ flexGrow: 1 }} /> : null}
                    {reconnectable ? <Button label="Reconnect" busy={busy} onPress={props.reconnect} style={{ flexGrow: 1 }} /> : null}
                    {needsAuth && !props.signing ? <Button kind="ink" haptic label="Sign in" busy={busy} onPress={props.signIn} style={{ flexGrow: 1 }} /> : null}
                </View>
            ) : null}
        </View>
    );
}

/**
 * The end of a sign-in on the phone: its page ends on the machine's own address, which the phone's browser can't open.
 * That address, pasted, goes to the machine.
 */
function Finish({ s, busy, again, done }: { s: OpenSession; busy: boolean; again: () => void; done: () => void }) {
    const p = usePalette();
    const value = useRef("");
    const [ready, setReady] = useState(false);
    const [sending, setSending] = useState(false);
    const [problem, setProblem] = useState<string>();
    const finish = async () => {
        const raw = value.current.trim();
        const query = raw.includes("?") ? raw.slice(raw.indexOf("?") + 1).split("#")[0]! : "";
        if (!/(^|&)state=/.test(query)) return setProblem("That isn't the page's address. Copy it from the address bar.");
        setSending(true);
        setProblem(undefined);
        try {
            const { status } = await s.machine.call("mcp.callback", { query });
            if (status === 200) {
                say("Signed in");
                done();
            } else setProblem(status === 404 ? "This sign-in has ended. Sign in again." : "The sign-in didn't go through. Sign in again.");
        } catch (e) {
            setProblem((e as Error).message || "Couldn't reach the machine.");
        } finally {
            setSending(false);
        }
    };
    return (
        <View style={{ gap: 10 }}>
            <T v="small" tone="fg2">
                After you sign in, the page won't load: copy its address and paste it here.
            </T>
            <TextInput
                onChangeText={(t) => {
                    value.current = t;
                    setReady(!!t.trim());
                }}
                placeholder="Page address"
                placeholderTextColor={p.fg4}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                returnKeyType="done"
                onSubmitEditing={() => void finish()}
                accessibilityLabel="Page address"
                style={{ color: p.fg, fontSize: 16, paddingHorizontal: 14, height: 46, borderRadius: radius.control, backgroundColor: p.sheet2, borderWidth: hairline, borderColor: p.lineStrong }}
            />
            {problem ? (
                <T v="small" tone="danger">
                    {problem}
                </T>
            ) : null}
            <View style={{ flexDirection: "row", gap: 8 }}>
                <Button label="Open again" disabled={busy || sending} onPress={again} style={{ flex: 1 }} />
                <Button kind="ink" haptic label="Finish" busy={sending} disabled={!ready} onPress={() => void finish()} style={{ flex: 1 }} />
            </View>
        </View>
    );
}

function Warn({ text }: { text: string }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
            <AlertTriangle size={15} color={p.warn} strokeWidth={2} style={{ marginTop: 2 }} />
            <T v="small" tone="warn" style={{ flex: 1 }}>
                {text}
            </T>
        </View>
    );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <View style={{ gap: 3 }}>
            <T v="meta" tone="fg3">
                {label}
            </T>
            {children}
        </View>
    );
}

function Code({ text }: { text?: string }) {
    return (
        <T v="sub" mono selectable>
            {text ?? ""}
        </T>
    );
}

function Names({ names }: { names?: string[] }) {
    if (!names?.length)
        return (
            <T v="sub" tone="fg3">
                none
            </T>
        );
    return (
        <T v="sub" selectable>
            <T v="sub" mono>
                {names.join("  ")}
            </T>
            <T v="meta" tone="fg3">
                {"  values not shown"}
            </T>
        </T>
    );
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What it runs (or where it is), what it offers, and where it's declared. */
function Facts({ s, x }: { s: OpenSession; x: McpServerInfo }) {
    return (
        <Well style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 12 }}>
            {x.transport === "stdio" ? (
                <>
                    <Fact label="Command">
                        <Code text={x.command} />
                    </Fact>
                    <Fact label="Arguments">
                        {x.args?.length ? (
                            x.args.map((a, i) => <Code key={i} text={a} />)
                        ) : (
                            <T v="sub" tone="fg3">
                                none
                            </T>
                        )}
                    </Fact>
                    <Fact label="Runs in">
                        <Code text={x.cwd} />
                    </Fact>
                    <Fact label="Env">
                        <Names names={x.envNames} />
                    </Fact>
                </>
            ) : (
                <>
                    <Fact label="URL">
                        <Code text={x.transport === "sse" ? `${x.url} (SSE)` : x.transport === "ws" ? `${x.url} (WebSocket)` : x.url} />
                    </Fact>
                    <Fact label="Headers">
                        <Names names={x.headerNames} />
                    </Fact>
                </>
            )}
            {x.status === "connected" ? (
                <Fact label="Offers">
                    <T v="sub">
                        {[
                            count(x.tools, "tool"),
                            ...(x.resources ? [`${count(x.resources, "resource")} (attach with @)`] : []),
                            ...(x.prompts ? [`${count(x.prompts, "prompt")} (run as /mcp__…)`] : []),
                        ].join(" · ")}
                    </T>
                </Fact>
            ) : null}
            <Fact label="From">{x.declaredIn ? <Code text={tildify(x.declaredIn, s.machine.hello?.homeDir)} /> : <T v="sub">Your settings</T>}</Fact>
        </Well>
    );
}

function Notes({ x }: { x: McpServerInfo }) {
    return (
        <>
            {x.masked ? (
                <T v="small" tone="fg3">
                    Values that look like secrets are masked.
                </T>
            ) : null}
            {x.hidden ? <Warn text="It contains invisible or control characters, shown as ⟨U+…⟩." /> : null}
            {(x.cut ?? []).map((c) => (
                <Warn key={c} text={`Cut to fit: ${c}.`} />
            ))}
        </>
    );
}
