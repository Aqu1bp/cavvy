// Push, and open a pull request, as the desktop's Push dialog
// (gui/src/components/PublishDialog.tsx): where the branch goes (the remote's
// branch and its address, how far ahead and behind), a tick to push to a
// protected branch, the pull request it already has, or one to open (its base,
// title, description, draft) where the GitHub CLI is signed in. Signed out,
// the session asks for the sign-in, on its own screen. What git or GitHub
// says when it refuses stays on the sheet to read.

import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Linking, ScrollView, View } from "react-native";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import type { GitPublishInfo } from "@shared/protocol";
import { machineById, openSession, say, splitKey, type OpenSession } from "../state/app";
import { RpcError, type MachineStatus } from "../state/machine";
import { Store, useStore } from "../state/store";
import { commitUnavailable, prLine, prs, refreshAll } from "../git/changes";
import { sessionHref } from "../sessions/SessionRow";
import { Button } from "../ui/Button";
import { Choice } from "../ui/Choice";
import { Well } from "../ui/Glass";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { font, hairline, radius, usePalette } from "../ui/theme";
import { Circle, CircleCheck, GitPullRequestArrow } from "../ui/icons";

const IDLE = new Store<MachineStatus>({ phase: "off", attempt: 0 });

export default function PublishSheet() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const s = useMemo(() => openSession(sessionKey), [sessionKey]);
    useEffect(() => markShown("publish"), []);
    if (!s) {
        return (
            <View>
                <SheetHeader title="Push" />
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 18 }}>
                    This session's machine isn't connected
                </T>
            </View>
        );
    }
    return <Publish s={s} />;
}

function Publish({ s }: { s: OpenSession }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const machine = machineById(splitKey(s.key).machineId);
    const connected = useStore(machine?.status ?? IDLE, (x) => x.phase === "open");
    const blocked = useStore(s.store, (x) =>
        x.view
            ? commitUnavailable(x.view.state, x.view.agents)
                  ?.replace(/committing/g, "publishing")
                  .replace("Git runs the repository's hooks", "Git transports can run configured programs")
            : undefined,
    );
    const [info, setInfo] = useState<GitPublishInfo>();
    const [loadError, setLoadError] = useState<string>();
    const [again, setAgain] = useState(0);
    // The fields keep their own text (the app only reads it), filled from what the machine drafted.
    const base = useRef("");
    const title = useRef("");
    const body = useRef("");
    const drafted = useRef(false);
    /** What the fields start with: the machine's draft. */
    const [initial, setInitial] = useState({ base: "", title: "", body: "" });
    const [filled, setFilled] = useState({ base: false, title: false });
    const [confirmed, setConfirmed] = useState(false);
    const [draft, setDraft] = useState(false);
    const [busy, setBusy] = useState<"push" | "pr">();
    const [error, setError] = useState<string>();
    const live = useRef(true);
    useEffect(
        () => () => {
            live.current = false;
        },
        [],
    );

    useEffect(() => {
        if (!connected) return;
        let on = true;
        setLoadError(undefined);
        s.machine
            .call("session.gitPublishInfo", { id: s.id })
            .then((i) => {
                if (!on) return;
                // Read again (the branch moved): what's been written in the fields stays.
                if (!drafted.current) {
                    drafted.current = true;
                    base.current = i.base ?? "";
                    title.current = i.title;
                    body.current = i.body;
                    setInitial({ base: i.base ?? "", title: i.title, body: i.body });
                    setFilled({ base: !!(i.base ?? "").trim(), title: !!i.title.trim() });
                }
                setInfo(i);
            })
            .catch((e: Error) => on && setLoadError(e.message || "Couldn't read the branch"));
        return () => {
            on = false;
        };
    }, [s, connected, again]);

    const open = info?.pr && (info.pr.state === "open" || info.pr.state === "draft") ? info.pr : undefined;
    /** A pull request to open: GitHub's CLI signed in, and none open for the branch yet (pushing updates that one). */
    const form = !!info?.gh && !open;
    const ready = !!info && connected && !busy && !blocked && (!(info.protected || info.defaultUnknown) || confirmed);

    const publish = async (action: "push" | "pr") => {
        const i = info;
        if (!i || !ready || (action === "pr" && (!title.current.trim() || !base.current.trim()))) return;
        setBusy(action);
        setError(undefined);
        try {
            const r = await s.machine.call("session.gitPublish", {
                id: s.id,
                fingerprint: i.fingerprint,
                action,
                confirmProtected: confirmed,
                base: base.current.trim(),
                title: title.current,
                body: body.current,
                draft,
            });
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
            prs.set((all) => ({ ...all, [s.key]: { pr: r.pr } }));
            refreshAll(s.key);
            const pr = r.pr;
            say(pr ? `Pushed ${i.remote}/${i.target} · PR #${pr.number}` : `Pushed ${i.remote}/${i.target}`, "info", pr ? { label: "Open", run: () => void Linking.openURL(pr.url) } : undefined);
            if (live.current) router.back();
        } catch (e) {
            if (!live.current) return;
            const code = e instanceof RpcError ? e.code : undefined;
            // Signed out since the sheet opened: the way to sign in, not the CLI's advice.
            if (code === "sign_in") setInfo({ ...i, gh: false, ghSignedOut: true });
            else {
                setError((e as Error).message || "Couldn't push");
                // The branch or where it goes moved meanwhile: read again, so the next try is of what's there now.
                if (code === "stale") setAgain((n) => n + 1);
            }
        } finally {
            if (live.current) setBusy(undefined);
        }
    };

    // GitHub is only signed out: the session's own card takes it from here, on the session's screen.
    const signIn = () => {
        router.dismissTo(sessionHref(s.key));
        s.machine
            .call("session.askSignIn", { id: s.id, target: "gh" })
            .then((r) => r === "signed-in" && say("Signed in to GitHub"))
            .catch((e: Error) => say(e.message || "Couldn't sign in", "error"));
    };

    const field = { color: p.fg, fontSize: 16, paddingHorizontal: 14, borderRadius: radius.row + 6, backgroundColor: p.sheet2, borderWidth: hairline, borderColor: p.lineStrong } as const;
    let content: React.ReactNode;
    if (!info && !connected) content = <Note text={`${machine?.name ?? "Its machine"} isn't connected.`} />;
    else if (!info && loadError)
        content = (
            <View style={{ paddingHorizontal: 20, paddingTop: 4, gap: 14, alignItems: "flex-start" }}>
                <T v="sub" tone="fg2" selectable>
                    {loadError}
                </T>
                <Button label="Try again" onPress={() => setAgain((n) => n + 1)} />
            </View>
        );
    else if (!info) content = <ActivityIndicator color={p.fg3} style={{ padding: 30 }} />;
    else
        content = (
            <View style={{ gap: 12 }}>
                <View style={{ paddingHorizontal: 20, gap: 4 }}>
                    <T v="body" selectable>
                        Push{" "}
                        <T v="body" mono weight="600">
                            {info.branch}
                        </T>{" "}
                        to{" "}
                        <T v="body" mono weight="600">
                            {info.remote}/{info.target}
                        </T>
                    </T>
                    <T v="meta" tone="fg3" mono selectable numberOfLines={2}>
                        {info.destination}
                    </T>
                    <T v="meta" tone="fg3">
                        {info.ahead ?? "Unknown"} ahead · {info.behind ?? "Unknown"} behind
                    </T>
                </View>
                {info.protected || info.defaultUnknown ? (
                    <Check
                        on={confirmed}
                        disabled={!!busy}
                        tone="warn"
                        label={`I confirm pushing to this protected branch${info.defaultUnknown ? " (remote default is unknown)" : ""}.`}
                        onPress={() => setConfirmed((c) => !c)}
                    />
                ) : null}
                {info.pr ? (
                    <Choice
                        label={`#${info.pr.number} ${info.pr.title}`}
                        detail={prLine(info.pr)}
                        icon={<GitPullRequestArrow size={20} color={p.fg2} />}
                        onPress={() => void Linking.openURL(info.pr!.url).catch(() => say("Couldn't open it", "error"))}
                    />
                ) : null}
                {info.prError ? <Note text={`PR state unavailable: ${info.prError}`} tone="warn" /> : null}
                {form ? (
                    <View style={{ paddingHorizontal: 16, gap: 10 }}>
                        <T v="sub" tone="fg3" style={{ paddingHorizontal: 4, paddingTop: 6 }}>
                            Pull request
                        </T>
                        <Labelled label="Base branch">
                            <TextInput
                                defaultValue={initial.base}
                                onChangeText={(t) => {
                                    base.current = t;
                                    if (!!t.trim() !== filled.base) setFilled((f) => ({ ...f, base: !!t.trim() }));
                                }}
                                editable={!busy}
                                autoCapitalize="none"
                                autoCorrect={false}
                                accessibilityLabel="Base branch"
                                style={[field, { height: 46, fontFamily: font.mono, fontSize: 15 }]}
                            />
                        </Labelled>
                        <Labelled label="Title">
                            <TextInput
                                defaultValue={initial.title}
                                onChangeText={(t) => {
                                    title.current = t;
                                    if (!!t.trim() !== filled.title) setFilled((f) => ({ ...f, title: !!t.trim() }));
                                }}
                                editable={!busy}
                                maxLength={250}
                                accessibilityLabel="Pull request title"
                                style={[field, { height: 46 }]}
                            />
                        </Labelled>
                        <Labelled label="Description">
                            <TextInput
                                defaultValue={initial.body}
                                onChangeText={(t) => {
                                    body.current = t;
                                }}
                                editable={!busy}
                                multiline
                                maxLength={16000}
                                accessibilityLabel="Description"
                                style={[field, { minHeight: 110, maxHeight: 220, paddingTop: 12, paddingBottom: 12, lineHeight: 22, textAlignVertical: "top" }]}
                            />
                        </Labelled>
                    </View>
                ) : null}
                {form ? <Check on={draft} disabled={!!busy} label="Draft" onPress={() => setDraft((d) => !d)} /> : null}
                {!info.gh ? (
                    <View style={{ paddingHorizontal: 20, gap: 10, alignItems: "flex-start" }}>
                        {info.ghSignedOut ? (
                            <Button label="Sign in to GitHub" disabled={!!busy} onPress={signIn} />
                        ) : (
                            <T v="meta" tone="fg3">
                                Pull requests need the GitHub CLI.
                            </T>
                        )}
                        {info.compareUrl ? (
                            <Tap
                                accessibilityRole="link"
                                onPress={() => void Linking.openURL(info.compareUrl!).catch(() => say("Couldn't open it", "error"))}
                                style={{ minHeight: 36, justifyContent: "center" }}
                            >
                                <T v="sub" tone="accent">
                                    Compare on GitHub
                                </T>
                            </Tap>
                        ) : null}
                    </View>
                ) : null}
                <View style={{ paddingHorizontal: 16, gap: 10, paddingTop: 4 }}>
                    {blocked ? (
                        <T v="meta" tone="warn">
                            {blocked}
                        </T>
                    ) : !connected ? (
                        <T v="meta" tone="warn">{`${machine?.name ?? "Its machine"} isn't connected.`}</T>
                    ) : null}
                    {error ? (
                        <Well>
                            <ScrollView nestedScrollEnabled style={{ maxHeight: 220 }} contentContainerStyle={{ padding: 12 }}>
                                <T selectable accessibilityRole="alert" style={{ fontFamily: font.mono, fontSize: 12.5, lineHeight: 18, color: p.danger }}>
                                    {error}
                                </T>
                            </ScrollView>
                        </Well>
                    ) : null}
                    {form ? (
                        <View style={{ flexDirection: "row", gap: 10 }}>
                            <Button size="lg" label="Push" busy={busy === "push"} disabled={!ready} onPress={() => void publish("push")} style={{ flex: 1 }} />
                            <Button
                                size="lg"
                                kind="ink"
                                label="Open pull request"
                                busy={busy === "pr"}
                                disabled={!ready || !filled.title || !filled.base}
                                onPress={() => void publish("pr")}
                                style={{ flex: 1.4 }}
                            />
                        </View>
                    ) : (
                        <Button size="lg" kind="ink" label="Push" busy={busy === "push"} disabled={!ready} onPress={() => void publish("push")} />
                    )}
                </View>
            </View>
        );

    return (
        <ScrollView
            style={{ backgroundColor: p.sheet }}
            stickyHeaderIndices={[0]}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            automaticallyAdjustKeyboardInsets
            contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        >
            <View collapsable={false} style={{ backgroundColor: p.sheet }}>
                <SheetHeader title={form ? "Push and open pull request" : "Push"} />
            </View>
            {content}
        </ScrollView>
    );
}

function Note({ text, tone = "fg3" }: { text: string; tone?: "fg3" | "warn" }) {
    return (
        <T v="sub" tone={tone} selectable style={{ paddingHorizontal: 20, paddingVertical: 6 }}>
            {text}
        </T>
    );
}

function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <View style={{ gap: 6 }}>
            <T v="meta" tone="fg3" style={{ paddingHorizontal: 4 }}>
                {label}
            </T>
            {children}
        </View>
    );
}

/** A choice to tick: the protected branch's confirmation, Draft. */
function Check({ on, label, disabled, tone, onPress }: { on: boolean; label: string; disabled?: boolean; tone?: "warn"; onPress: () => void }) {
    const p = usePalette();
    return (
        <Tap
            feedback="fill"
            accessibilityRole="checkbox"
            accessibilityState={{ checked: on, disabled }}
            accessibilityLabel={label}
            disabled={disabled}
            onPress={() => {
                void Haptics.selectionAsync().catch(() => undefined);
                onPress();
            }}
            style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, minHeight: 50, paddingVertical: 8 }}
        >
            {on ? <CircleCheck size={22} color={tone === "warn" ? p.warn : p.fg} strokeWidth={1.9} /> : <Circle size={22} color={tone === "warn" ? p.warn : p.fg4} strokeWidth={1.9} />}
            <T v="row" tone={tone} style={{ flex: 1 }}>
                {label}
            </T>
        </Tap>
    );
}
