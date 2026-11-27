// The folder Continue from your terminal looks in: the machine's recent
// folders, or any other found by browsing from its home folder.

import { useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import * as Haptics from "expo-haptics";
import { tildify } from "../../../../gui/src/lib/format";
import { useStore } from "../../state/store";
import { FolderBrowser } from "../../sessions/FolderBrowser";
import { cliPick } from "../../settings/cli";
import { useHello, useMachine, useOpen } from "../../settings/data";
import { Choice } from "../../ui/Choice";
import { SheetScroll } from "../../ui/Sheet";
import { T } from "../../ui/Text";
import { usePalette } from "../../ui/theme";
import { Folder, FolderOpen } from "../../ui/icons";

export default function CliFolder() {
    const p = usePalette();
    const pick = useStore(cliPick);
    const machine = useMachine(pick.machineId);
    const open = useOpen(machine);
    const hello = useHello(machine);
    const recent = pick.projects ?? [];
    const [browsing, setBrowsing] = useState(!recent.length);
    const choose = (path: string) => {
        void Haptics.selectionAsync().catch(() => undefined);
        cliPick.set((x) => ({ ...x, cwd: path }));
        router.back();
    };
    return (
        <SheetScroll title={browsing ? "Other folder" : "Folder"} keyboard>
            {!machine || !open ? (
                <T v="sub" tone="fg3" style={{ padding: 20 }}>
                    {machine ? `${machine.name} isn't connected.` : "No machine chosen"}
                </T>
            ) : browsing ? (
                <View style={{ paddingHorizontal: 20, paddingTop: 4 }}>
                    <FolderBrowser machine={machine} onPick={choose} />
                </View>
            ) : (
                <>
                    {recent.map((r) => (
                        <Choice
                            key={r.path}
                            label={r.name}
                            detail={[tildify(r.path, hello?.homeDir), r.branch].filter(Boolean).join(" · ")}
                            icon={<Folder size={20} color={p.fg2} strokeWidth={1.8} />}
                            on={r.path === pick.cwd}
                            onPress={() => choose(r.path)}
                        />
                    ))}
                    <Choice label="Other folder…" icon={<FolderOpen size={20} color={p.fg2} strokeWidth={1.8} />} onPress={() => setBrowsing(true)} />
                </>
            )}
        </SheetScroll>
    );
}
