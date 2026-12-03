// A new session's worktree, in its folder sheet, as the desktop's worktree
// picker under the new chat's composer (gui/src/components/WorktreePicker.tsx):
// the folder's repository's worktrees, to start the session in one; New
// worktree…; and, for those Cavvy made (in .claude/worktrees), Remove. Git
// keeps the branch; it asks before deleting ignored files with the folder.

import { memo, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { router } from "expo-router";
import * as Haptics from "expo-haptics";
import type { WorktreeInfo } from "@shared/protocol";
import { tildify } from "../../../gui/src/lib/format";
import { say } from "../state/app";
import { draft } from "../state/draft";
import { useStore } from "../state/store";
import { RpcError, type Machine } from "../state/machine";
import { Choice } from "../ui/Choice";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { radius, usePalette } from "../ui/theme";
import { Check, FolderGit2, GitBranch, Plus, Trash2 } from "../ui/icons";

/** A worktree by its branch, as the desktop names it. */
export const worktreeName = (w: WorktreeInfo) => w.branch || (w.detached ? `Detached · ${w.head?.slice(0, 7) ?? "HEAD"}` : "Worktree");

const folderName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;

/** The new session's folder: this worktree, listed with its branch. */
function chooseWorktree(path: string, branch: string | undefined, repo: string) {
    draft.set((x) => ({
        ...x,
        cwd: path,
        // Picked itself: no worktree of its own for the session.
        direct: path,
        projects: [{ path, name: repo, exists: true, trusted: false, needsTrust: [], git: true, ...(branch ? { branch } : {}) }, ...(x.projects ?? []).filter((r) => r.path !== path)],
    }));
}

/**
 * Removes a worktree Cavvy made, once asked; its ignored files only once agreed to, and in a repository whose own config
 * could run commands, once trusted. `repo`: a folder of the repository to ask from (its main checkout); `main`: where a
 * new session that was to start in it starts instead.
 */
function askToRemove(machine: Machine, repo: string, w: WorktreeInfo, main: string | undefined, removed: () => void) {
    const run = async (deleteIgnored?: string, trust?: string) => {
        try {
            if (trust) await machine.call("projects.trust", { path: trust, trust: true });
            const r = await machine.call("projects.removeWorktree", { path: repo, worktree: w.path, ...(deleteIgnored ? { deleteIgnored } : {}) });
            if (!r.removed) {
                const rest = r.total - r.ignored.length;
                Alert.alert("Delete its ignored files?", `${r.ignored.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`, [
                    { text: "Cancel", style: "cancel" },
                    { text: "Delete them and remove", style: "destructive", onPress: () => void run(r.confirm, trust) },
                ]);
                return;
            }
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
            say("Removed worktree");
            draft.set((x) => ({ ...x, projects: x.projects?.filter((p) => p.path !== w.path), ...(x.cwd === w.path && main ? { cwd: main } : {}) }));
            removed();
        } catch (e) {
            if (e instanceof RpcError && e.code === "needs_trust") {
                const folder = e.folder ?? repo;
                Alert.alert(`Trust ${folderName(folder)}?`, "Its settings can run commands on this machine.", [
                    { text: "Cancel", style: "cancel" },
                    { text: "Trust and remove", onPress: () => void run(deleteIgnored, folder) },
                ]);
                return;
            }
            Alert.alert("Couldn't remove the worktree", (e as Error).message);
        }
    };
    Alert.alert("Remove this worktree?", w.branch ? `Branch ${w.branch} is kept.` : "Its commit stays in the repository.", [
        { text: "Cancel", style: "cancel" },
        { text: "Remove", style: "destructive", onPress: () => void run() },
    ]);
}

export function WorktreeChoices({ machine, cwd }: { machine: Machine; cwd: string }) {
    const p = usePalette();
    const own = useStore(draft, (d) => (d.inspected?.cwd === cwd && d.inspected.own ? d.direct !== cwd : undefined));
    const [list, setList] = useState<{ cwd: string; worktrees: WorktreeInfo[] }>();
    const [again, setAgain] = useState(0);
    // Listed each time the sheet opens: one may have been made or removed elsewhere since.
    useEffect(() => {
        let on = true;
        machine
            .call("projects.worktrees", { path: cwd })
            .then((w) => on && setList({ cwd, worktrees: w }))
            // Not a Git repository (or not one it can read): nothing to choose here.
            .catch(() => on && setList({ cwd, worktrees: [] }));
        return () => {
            on = false;
        };
    }, [machine, cwd, again]);
    // Only this folder's: another's, kept while this one's loads, would branch from that one.
    const here = list?.cwd === cwd ? list.worktrees : undefined;
    if (!here?.length) return null;
    const main = here.find((w) => w.main);
    const current = here.find((w) => w.current);

    const remove = (w: WorktreeInfo) => askToRemove(machine, main?.path ?? cwd, w, main?.path, () => setAgain((n) => n + 1));

    return (
        <View>
            {/* Its machine makes the session a worktree of its own here, unless a folder is picked to work in as it is. */}
            {own !== undefined ? (
                <Choice
                    label="Own worktree"
                    detail={`A new one, from ${current?.branch || "HEAD"}`}
                    on={own}
                    icon={<FolderGit2 size={20} color={own ? p.accentText : p.fg2} strokeWidth={2} />}
                    onPress={() => {
                        void Haptics.selectionAsync().catch(() => undefined);
                        draft.set((x) => ({ ...x, direct: undefined }));
                        router.back();
                    }}
                />
            ) : null}
            <T v="label" tone="fg3" accessibilityRole="header" style={{ marginHorizontal: 20, marginTop: 14, marginBottom: 4 }}>
                Worktrees
            </T>
            {here.map((w) => (
                <WorktreeRow key={w.path} w={w} on={w.current && own !== true} repo={folderName(main?.path ?? w.path)} home={machine.hello?.homeDir} removable={w.managed && !!main} onRemove={remove} />
            ))}
            {main ? (
                <Choice
                    label="New worktree…"
                    icon={<Plus size={20} color={p.fg2} strokeWidth={2} />}
                    onPress={() => router.replace({ pathname: "/worktree", params: { cwd, main: main.path, base: current?.branch || current?.head || "" } })}
                />
            ) : null}
        </View>
    );
}

/** `repo`: the repository's name (its main checkout's folder), which the new session's folder chip shows with the branch. */
/** `on`: the one the session works in (the folder picked itself, not a worktree of its own). */
const WorktreeRow = memo(function WorktreeRow({ w, on, repo, home, removable, onRemove }: { w: WorktreeInfo; on: boolean; repo: string; home?: string; removable: boolean; onRemove: (w: WorktreeInfo) => void }) {
    const p = usePalette();
    const usable = w.exists && w.prunable === undefined;
    const state = !w.exists
        ? "Folder missing"
        : w.prunable !== undefined
          ? `Unavailable${w.prunable ? `: ${w.prunable}` : ""}`
          : w.locked !== undefined
            ? `Locked${w.locked ? `: ${w.locked}` : ""}`
            : undefined;
    const detail = [`${tildify(w.path, home)}${w.main ? " · main checkout" : ""}`, state].filter(Boolean).join("\n");
    const Icon = w.main ? GitBranch : FolderGit2;
    return (
        <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 8, marginBottom: 2, borderRadius: radius.row, backgroundColor: on ? p.accentSoft : undefined }}>
            <Tap
                feedback={on ? "dim" : "fill"}
                accessibilityRole="button"
                accessibilityLabel={`${worktreeName(w)}, ${detail}`}
                accessibilityState={{ selected: on, disabled: !usable }}
                disabled={!usable}
                onPress={() => {
                    void Haptics.selectionAsync().catch(() => undefined);
                    chooseWorktree(w.path, w.branch, repo);
                    router.back();
                }}
                style={{
                    flex: 1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    paddingLeft: 12,
                    paddingRight: removable ? 4 : 12,
                    minHeight: 56,
                    paddingVertical: 8,
                    borderRadius: radius.row,
                    opacity: usable ? 1 : 0.5,
                }}
            >
                <Icon size={20} color={on ? p.accentText : p.fg2} strokeWidth={2} />
                <View style={{ flex: 1, gap: 1 }}>
                    <T v="row" weight="500" numberOfLines={1} style={{ fontSize: 16.5 }}>
                        {worktreeName(w)}
                    </T>
                    <T v="sub" tone={on ? "fg2" : "fg3"} numberOfLines={2}>
                        {detail}
                    </T>
                </View>
                {on ? <Check size={18} color={p.accentText} strokeWidth={2.5} /> : null}
            </Tap>
            {removable ? (
                <Tap
                    accessibilityRole="button"
                    accessibilityLabel={`Remove worktree ${worktreeName(w)}`}
                    onPress={() => onRemove(w)}
                    style={{ width: 48, height: 48, alignItems: "center", justifyContent: "center", borderRadius: radius.row }}
                >
                    <Trash2 size={18} color={p.fg3} strokeWidth={2} />
                </Tap>
            ) : null}
        </View>
    );
});
