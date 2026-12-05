// Another folder on the machine: its folders, one level at a time, from home.

import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { Loading } from "../ui/Loading";
import { TextInput } from "../ui/Input";
import { tildify } from "../../../gui/src/lib/format";
import type { Machine } from "../state/machine";
import { Button } from "../ui/Button";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, radius, usePalette } from "../ui/theme";
import { ChevronRight, CornerLeftUp, Folder, FolderOpen, Search } from "../ui/icons";

/** Folders shown at once; a longer list is found by typing. */
const SHOWN = 60;
/** What the machine lists of one folder at most (listDirs): past it, a folder is opened by its name. */
const LISTED = 500;

export function FolderBrowser({ machine, onPick }: { machine: Machine; onPick: (path: string) => void }) {
    const p = usePalette();
    const [at, setAt] = useState<{ path: string; parent?: string; dirs: string[] } | undefined>();
    const [error, setError] = useState<string>();
    const [find, setFind] = useState("");
    // The field keeps its own text (the app only reads it): set from here, a re-render of the list could put back an older value and lose what was just typed.
    const field = useRef<React.ComponentRef<typeof TextInput>>(null);
    const go = (path: string) => {
        setError(undefined);
        machine
            .call("fs.dirs", { path })
            .then((r) => {
                setAt(r);
                setFind("");
                field.current?.clear();
            })
            .catch((e: Error) => setError(e.message));
    };
    useEffect(() => go(machine.hello?.homeDir ?? "~"), [machine]);
    if (!at) return error ? <T v="small" tone="danger">{error}</T> : <Loading color={p.fg3} style={{ alignSelf: "flex-start" }} />;
    const home = machine.hello?.homeDir;
    const q = find.trim().toLowerCase();
    const dirs = q ? at.dirs.filter((d) => d.toLowerCase().includes(q)) : at.dirs;
    // A name or path typed that isn't listed (a long folder's list stops at LISTED): opened as typed.
    const typed = find.trim();
    const byName = typed && !at.dirs.includes(typed) ? (/^[/~]/.test(typed) ? typed : `${at.path.replace(/\/$/, "")}/${typed}`) : undefined;
    return (
        <View style={{ gap: 12 }}>
            <View style={{ backgroundColor: p.base, borderRadius: radius.card, borderWidth: hairline, borderColor: p.cardStroke, overflow: "hidden" }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 46, paddingLeft: at.parent ? 4 : 14, paddingRight: 14, backgroundColor: p.well, borderBottomWidth: hairline, borderBottomColor: p.line }}>
                    {at.parent ? (
                        <Tap accessibilityRole="button" accessibilityLabel="Up a folder" feedback="fill" onPress={() => go(at.parent!)} style={{ width: 40, height: 40, borderRadius: 12, alignItems: "center", justifyContent: "center" }}>
                            <CornerLeftUp size={18} color={p.fg2} strokeWidth={2} />
                        </Tap>
                    ) : null}
                    <T mono tone="fg2" numberOfLines={1} ellipsizeMode="head" style={{ flex: 1, fontSize: 13, lineHeight: 18 }}>
                        {tildify(at.path, home)}
                    </T>
                </View>
                {at.dirs.length > 12 ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, height: 44, borderBottomWidth: hairline, borderBottomColor: p.line }}>
                        <Search size={17} color={p.fg3} strokeWidth={2} />
                        <TextInput ref={field} onChangeText={setFind} onSubmitEditing={() => byName && go(byName)} returnKeyType="go" placeholder={at.dirs.length >= LISTED ? "Find or type a folder" : `Find in ${at.dirs.length} folders`} placeholderTextColor={p.fg3} autoCapitalize="none" autoCorrect={false} clearButtonMode="while-editing" accessibilityLabel="Find a folder" style={{ flex: 1, color: p.fg, fontSize: 16 }} />
                    </View>
                ) : null}
                {error ? (
                    <T v="small" tone="danger" style={{ paddingHorizontal: 14, paddingVertical: 10 }}>
                        {error}
                    </T>
                ) : null}
                {byName ? (
                    <Tap feedback="fill" accessibilityRole="button" onPress={() => go(byName)} style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, height: 50, borderBottomWidth: dirs.length ? hairline : 0, borderBottomColor: p.line }}>
                        <T v="row" numberOfLines={1} style={{ flex: 1 }}>
                            Open <T v="row" mono>{typed}</T>
                        </T>
                        <ChevronRight size={18} color={p.fg4} strokeWidth={2} />
                    </Tap>
                ) : null}
                {dirs.slice(0, SHOWN).map((d, i) => (
                    <Tap key={d} feedback="fill" onPress={() => go(`${at.path.replace(/\/$/, "")}/${d}`)} style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, height: 50, borderTopWidth: i ? hairline : 0, borderTopColor: p.line }}>
                        <Folder size={18} color={p.fg3} strokeWidth={2} />
                        <T v="row" weight="500" numberOfLines={1} style={{ flex: 1 }}>
                            {d}
                        </T>
                        <ChevronRight size={18} color={p.fg4} strokeWidth={2} />
                    </Tap>
                ))}
                {!dirs.length && !byName ? (
                    <T v="small" tone="fg3" style={{ padding: 14 }}>
                        No folders in here
                    </T>
                ) : dirs.length > SHOWN ? (
                    <T v="small" tone="fg3" style={{ padding: 14, borderTopWidth: hairline, borderTopColor: p.line }}>
                        {dirs.length - SHOWN} more: type to find them
                    </T>
                ) : null}
            </View>
            <Button kind="ink" size="lg" label={`Use ${at.path.split("/").filter(Boolean).pop() ?? at.path}`} icon={<FolderOpen size={18} color={p.inkFg} strokeWidth={2} />} onPress={() => onPick(at.path)} />
        </View>
    );
}
