// Where a new session works: the machine's recent folders, or any other found
// by browsing from its home folder.

import { useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import * as Haptics from "expo-haptics";
import { tildify } from "../../../gui/src/lib/format";
import { machineById } from "../state/app";
import { draft } from "../state/draft";
import { samePath } from "../sessions/last-folder";
import { useStore } from "../state/store";
import { FolderBrowser } from "../sessions/FolderBrowser";
import { WorktreeChoices } from "../git/Worktrees";
import { Choice } from "../ui/Choice";
import { SheetScroll } from "../ui/Sheet";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";
import { Folder, FolderOpen } from "../ui/icons";

export default function FolderSheet() {
    const p = usePalette();
    const d = useStore(draft);
    const machine = machineById(d.machineId ?? "");
    const recent = d.projects ?? [];
    // Browsing at once only when the machine has said it has no recent folders: while they load, they're what comes.
    const [browsing, setBrowsing] = useState(d.projects !== undefined && !recent.length);
    const pick = (picked: string) => {
        void Haptics.selectionAsync().catch(() => undefined);
        // One listed already under another of its names (/var and /private/var on a Mac): that one.
        const path = recent.find((r) => samePath(r.path, picked, machine?.hello?.platform))?.path ?? picked;
        draft.set((x) => ({
            ...x,
            cwd: path,
            // Another folder: a worktree of its own again, where its machine offers one.
            direct: undefined,
            projects: x.projects?.some((r) => r.path === path) ? x.projects : [{ path, name: path.split("/").filter(Boolean).pop() ?? path, exists: true, trusted: false, needsTrust: [], git: false }, ...(x.projects ?? [])],
        }));
        router.back();
    };
    return (
        <SheetScroll title={browsing ? "Other folder" : "Folder"} keyboard>
                {!machine ? (
                    <T v="small" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 16 }}>
                        No machine chosen
                    </T>
                ) : browsing ? (
                    <View style={{ paddingHorizontal: 16, paddingTop: 2 }}>
                        <FolderBrowser machine={machine} onPick={pick} />
                    </View>
                ) : (
                    <>
                        {recent.map((r) => (
                            <Choice key={r.path} label={r.name} detail={[tildify(r.path, machine.hello?.homeDir), r.branch].filter(Boolean).join(" · ")} icon={<Folder size={20} color={r.path === d.cwd ? p.accentText : p.fg2} strokeWidth={2} />} on={r.path === d.cwd} onPress={() => pick(r.path)} />
                        ))}
                        <Choice label="Other folder…" icon={<FolderOpen size={20} color={p.fg2} strokeWidth={2} />} onPress={() => setBrowsing(true)} />
                        {d.cwd ? <WorktreeChoices machine={machine} cwd={d.cwd} /> : null}
                    </>
                )}
        </SheetScroll>
    );
}
