// The project's scripts, from the session's menu, as the desktop's scripts
// menu has them (gui/src/components/ProjectScripts.tsx): a tap runs one in a
// new terminal of the session's folder. Edit shows each one's Move up and
// Delete, and a tap then opens it to change; Add script is at the end.

import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SCRIPT_LIMITS, type ProjectScript } from "@shared/protocol";
import { tildify } from "../../../gui/src/lib/format";
import { openSession, type LiveSession, type OpenSession } from "../state/app";
import { Store, useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { Button } from "../ui/Button";
import { Choice } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { font, hairline, usePalette } from "../ui/theme";
import { ArrowUp, Plus, Trash2 } from "../ui/icons";
import { Line } from "../work/Rows";
import { deleteScript, GLYPHS, listKey, loadScripts, moveUp, runScript, scriptLists } from "../work/scripts";

export default function ScriptsSheet() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const s = openSession(decodeURIComponent(raw ?? ""));
    const cwd = useStore(s?.store ?? EMPTY, (x) => x.view?.state.cwd);
    const palette = usePalette();
    useEffect(() => markShown("scripts sheet"), []);
    if (!s || !cwd) return <Sheet>{s ? <ActivityIndicator color={palette.fg3} style={{ padding: 24 }} /> : <Line text="This session's machine isn't connected" />}</Sheet>;
    return <Scripts s={s} cwd={cwd} />;
}

const EMPTY = new Store<LiveSession>({ loading: true });

/** A tall sheet: its header pinned, the rest scrolling under it. */
function Sheet({ right, children }: { right?: React.ReactNode; children: React.ReactNode }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    return (
        <ScrollView stickyHeaderIndices={[0]} contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}>
            <View style={{ backgroundColor: p.sheet }}>
                <SheetHeader title="Scripts" right={right} />
            </View>
            {children}
        </ScrollView>
    );
}

/** True once `on` has held for `ms`: a spinner only for what takes a while. */
function useLate(on: boolean, ms: number): boolean {
    const [late, setLate] = useState(false);
    useEffect(() => {
        if (!on) return setLate(false);
        const t = setTimeout(() => setLate(true), ms);
        return () => clearTimeout(t);
    }, [on]);
    return late;
}

function Scripts({ s, cwd }: { s: OpenSession; cwd: string }) {
    const p = usePalette();
    const m = s.machine;
    const online = usePhase(m) === "open";
    const list = useStore(scriptLists, (all) => all[listKey(m, cwd)]);
    const [failed, setFailed] = useState<string>();
    const [loading, setLoading] = useState(false);
    const [editing, setEditing] = useState(false);
    const late = useLate(loading && !list, 400);
    const load = () => {
        setLoading(true);
        loadScripts(m, cwd)
            .then(() => setFailed(undefined))
            .catch((e: Error) => setFailed(e.message || "Couldn't load the scripts"))
            .finally(() => setLoading(false));
    };
    const project = useRef(list?.project);
    project.current = list?.project;
    // Fresh each time it opens, and again when another window changes them or the connection comes back.
    useEffect(() => {
        const offEvent = m.on((e) => {
            if (e.type === "scripts.changed" && (!project.current || project.current === e.project)) load();
        });
        const offOpen = m.onOpen(load);
        return () => {
            offEvent();
            offOpen();
        };
    }, [m, cwd]);
    const scripts = list?.scripts ?? [];
    const full = scripts.length >= SCRIPT_LIMITS.perProject;
    // One handler for every row, the same each time: a row draws again only when its script does.
    const now = useRef(list);
    now.current = list;
    const act = useCallback(
        (what: "run" | "edit" | "up" | "delete", script: ProjectScript, index: number) => {
            const l = now.current;
            if (what === "edit") return router.push({ pathname: "/script" as never, params: { key: s.key, id: script.id } });
            if (!l) return;
            if (what === "run") runScript(m, cwd, script);
            else if (what === "up") void moveUp(m, cwd, l, index);
            else void deleteScript(m, cwd, l, script);
        },
        [m, cwd, s.key],
    );
    return (
        <Sheet
            right={
                scripts.length ? (
                    <Tap accessibilityRole="button" onPress={() => setEditing(!editing)} style={{ height: 42, paddingHorizontal: 6, justifyContent: "center" }}>
                        <T v="row" weight={editing ? "600" : "400"} style={{ color: p.accent }}>
                            {editing ? "Done" : "Edit"}
                        </T>
                    </Tap>
                ) : undefined
            }
        >
            {!online ? <Line text={`${m.name} isn't connected`} tone="warn" /> : null}
            {failed && !list ? (
                <View style={{ paddingHorizontal: 20, gap: 12, paddingBottom: 12 }}>
                    <T v="sub" tone="danger">
                        {failed}
                    </T>
                    <Button label="Try again" onPress={load} style={{ alignSelf: "flex-start" }} />
                </View>
            ) : null}
            {!list && late ? <ActivityIndicator color={p.fg3} style={{ padding: 24 }} /> : null}
            {list?.setAside ? (
                <Line
                    text={`${list.setAside.count === 1 ? "1 entry" : `${list.setAside.count} entries`} in ${tildify(list.setAside.file, m.hello?.homeDir)} can't be used. Fix ${list.setAside.count === 1 ? "it" : "them"} in the file.`}
                    tone="warn"
                />
            ) : null}
            {list && !scripts.length ? <Line text="Run commands like bun run dev in one tap." /> : null}
            {list ? scripts.map((script, i) => <ScriptRow key={script.id} script={script} index={i} editing={editing} online={online} act={act} />) : null}
            {list && online && !full ? (
                <Choice label="Add script" icon={<Plus size={20} color={p.fg2} strokeWidth={1.8} />} onPress={() => router.push({ pathname: "/script" as never, params: { key: s.key } })} />
            ) : null}
        </Sheet>
    );
}

const ScriptRow = memo(function ScriptRow({
    script,
    index,
    editing,
    online,
    act,
}: {
    script: ProjectScript;
    index: number;
    editing: boolean;
    online: boolean;
    act: (what: "run" | "edit" | "up" | "delete", script: ProjectScript, index: number) => void;
}) {
    const p = usePalette();
    const Glyph = GLYPHS[script.icon ?? "play"].icon;
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={editing ? `Edit ${script.name}` : `Run ${script.name}`}
            accessibilityHint={editing ? undefined : script.command}
            feedback="fill"
            disabled={!online}
            onPress={() => act(editing ? "edit" : "run", script, index)}
            style={{ flexDirection: "row", alignItems: "center", gap: 14, minHeight: 60, paddingVertical: 8, paddingLeft: 20, paddingRight: editing ? 8 : 20, opacity: online ? 1 : 0.5 }}
        >
            <View style={{ width: 24, alignItems: "center" }}>
                <Glyph size={20} color={p.fg2} strokeWidth={1.8} />
            </View>
            <View style={{ flex: 1, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <T v="row" numberOfLines={1} style={{ flexShrink: 1 }}>
                        {script.name}
                    </T>
                    {script.runOnWorktreeCreate ? (
                        <View style={{ paddingHorizontal: 7, paddingVertical: 1, borderRadius: 8, borderWidth: hairline, borderColor: p.lineStrong }}>
                            <T v="tiny" tone="fg3">
                                Setup
                            </T>
                        </View>
                    ) : null}
                </View>
                <T v="meta" tone="fg3" numberOfLines={1} style={{ fontFamily: font.mono, fontSize: 12.5 }}>
                    {script.command}
                </T>
            </View>
            {editing ? (
                <>
                    {index > 0 ? (
                        <Tap
                            accessibilityRole="button"
                            accessibilityLabel={`Move ${script.name} up`}
                            disabled={!online}
                            onPress={() => act("up", script, index)}
                            style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                        >
                            <ArrowUp size={19} color={p.fg2} strokeWidth={2} />
                        </Tap>
                    ) : null}
                    <Tap
                        accessibilityRole="button"
                        accessibilityLabel={`Delete ${script.name}`}
                        disabled={!online}
                        onPress={() => act("delete", script, index)}
                        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                    >
                        <Trash2 size={19} color={p.danger} strokeWidth={1.9} />
                    </Tap>
                </>
            ) : null}
        </Tap>
    );
});
