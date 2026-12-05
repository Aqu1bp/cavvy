// What the message box offers while you type a / command, an @ mention or a
// $ skill: a list just above the box (never over what you're typing), rows a
// thumb can hit, as the desktop's composer menu (gui/src/components/Composer.tsx)
// fills it: the session's commands filtered as you type, the folder's files and
// the MCP servers' resources searched as you type, the skills by name.

import { useEffect, useState } from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";
import { Loading } from "../ui/Loading";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import type { CommandInfo, McpResourceInfo } from "@shared/protocol";
import { matchSkills } from "../../../gui/src/lib/commands";
import type { OpenSession } from "../state/app";
import { Store, useStore } from "../state/store";
import { Glass } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { Database, FileText, Folder, Slash, Sparkles } from "../ui/icons";
import { cachedCommands, loadCommands, offered } from "./commands";
import { sameToken, type Suggestion, type Token } from "./tokens";

/** A mention's own name: `email.ts` of `src/auth/email.ts`, `auth/` of `src/auth/`. */
const fileName = (path: string) => path.replace(/\/$/, "").split("/").pop()! + (path.endsWith("/") ? "/" : "");
/** The folder it's in: `src/auth` of `src/auth/email.ts`; "" at the top. */
const fileDir = (path: string) => path.replace(/\/$/, "").split("/").slice(0, -1).join("/");

/** The machine is asked once typing pauses this long: a search per key would queue up over the phone's link. */
const SEARCH_AFTER_MS = 150;
/** Searching… shows only for a search slower than this, and only while no rows are up. */
const SLOW_MS = 180;
const ROW = 52;

interface Props {
    s: OpenSession;
    token: Store<Token | undefined>;
    /** Only while the box is being written in. */
    shown: boolean;
    cwd?: string;
    provider?: string;
    /** The MCP servers' prompts (they're commands too): the list is asked for again when they change. */
    prompts: string;
    /** A connected MCP server offers resources: the @ search asks for them too. */
    resources: boolean;
    /** Something is attached: a command that's answered without the model would lose it. */
    attached: boolean;
    onPick: (item: Suggestion) => void;
}

export function Suggest({ s, token, shown, cwd, provider, prompts, resources, attached, onPick }: Props) {
    const p = usePalette();
    const { height } = useWindowDimensions();
    const tok = useStore(token, (t) => t, sameToken);
    const open = useStore(s.machine.status, (st) => st.phase === "open");

    // ---- commands and skills: the session's list, kept for it
    const key = `${cwd ?? ""}\0${provider ?? ""}\0${prompts}`;
    const wantsCommands = shown && (tok?.kind === "command" || tok?.kind === "skill");
    const [commands, setCommands] = useState<{ key: string; list?: CommandInfo[]; failed?: boolean }>(() => ({ key, list: cachedCommands(s.key, key) }));
    useEffect(() => {
        if (!wantsCommands || !cwd || !open) return;
        let live = true;
        loadCommands(s, cwd, provider, key).then(
            (list) => live && setCommands({ key, list }),
            () => live && setCommands((now) => (now.key === key && now.list ? now : { key, failed: true })),
        );
        return () => {
            live = false;
        };
    }, [wantsCommands, key, open, s]);

    // ---- @: the folder's files (and resources), once typing pauses; the rows stay while you type on, till the next come
    const query = shown && tok?.kind === "file" ? tok.query : undefined;
    const [found, setFound] = useState<{ cwd?: string; rows: Suggestion[] } | undefined>();
    const [search, setSearch] = useState<"slow" | "failed" | undefined>();
    useEffect(() => {
        if (query === undefined || !cwd) {
            setFound(undefined);
            setSearch(undefined);
            return;
        }
        if (!open) return;
        let live = true;
        setSearch((now) => (now === "failed" ? undefined : now));
        const slow = setTimeout(() => live && setSearch((now) => now ?? "slow"), SEARCH_AFTER_MS + SLOW_MS);
        const timer = setTimeout(() => {
            Promise.all([
                s.machine.call("fs.mentions", { cwd, query }),
                resources && query ? s.machine.call("session.mcpResources", { id: s.id, query }).catch(() => [] as McpResourceInfo[]) : Promise.resolve([] as McpResourceInfo[]),
            ]).then(
                ([paths, res]) => {
                    if (!live) return;
                    clearTimeout(slow);
                    const files = paths.map((path): Suggestion => ({ kind: "file", path }));
                    const more = res.map((r): Suggestion => ({ kind: "resource", res: r }));
                    // "server:" asks for that server's resources first; otherwise files lead.
                    setFound({ cwd, rows: query.includes(":") ? [...more, ...files].slice(0, 12) : [...files.slice(0, Math.max(6, 12 - more.length)), ...more].slice(0, 12) });
                    setSearch(undefined);
                },
                () => {
                    if (!live) return;
                    clearTimeout(slow);
                    setFound(undefined);
                    setSearch("failed");
                },
            );
        }, SEARCH_AFTER_MS);
        return () => {
            live = false;
            clearTimeout(timer);
            clearTimeout(slow);
        };
    }, [query, cwd, open, resources, s]);

    if (!shown || !tok) return null;
    let rows: Suggestion[] = [];
    let status: string | undefined;
    if (tok.kind === "file") {
        rows = found && found.cwd === cwd ? found.rows : [];
        if (!open) status = `${s.machine.name} isn't connected`;
        else if (!rows.length) status = search === "failed" ? "Could not search files" : search === "slow" ? "Searching…" : undefined;
    } else {
        const list = commands.key === key ? commands.list : undefined;
        if (list && tok.kind === "command") {
            const q = tok.query;
            const cmds = list.filter((c) => (c.name.startsWith(q) || (q.length > 1 && c.name.includes(q))) && offered(c.name)).slice(0, 100);
            rows = cmds.length === 1 && cmds[0]!.name === q ? [] : cmds.map((cmd) => ({ kind: "command", cmd }));
        } else if (list) {
            const skills = matchSkills(list, tok.query);
            rows = skills.length === 1 && skills[0]!.name === tok.query ? [] : skills.map((cmd) => ({ kind: "command", cmd, skill: true }));
        }
        if (!list && !open) status = `${s.machine.name} isn't connected`;
        else if (!list && commands.key === key && commands.failed) status = "Could not load commands";
    }
    // Nothing to offer (none match, or still loading): no list.
    if (!rows.length && !status) return null;
    const maxHeight = Math.min(ROW * 5.5, height * 0.32);
    return (
        <Animated.View entering={FadeIn.duration(120)} exiting={FadeOut.duration(100)} pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, bottom: "100%", marginBottom: 8 }}>
            <Glass solid radius={20} lifted>
                {rows.length ? (
                    <ScrollView style={{ maxHeight, borderRadius: 20 }} keyboardShouldPersistTaps="always" contentContainerStyle={{ paddingVertical: 6 }} accessibilityRole="list">
                        {rows.map((item) => (
                            <Row key={rowKey(item)} item={item} attached={attached} onPick={onPick} />
                        ))}
                    </ScrollView>
                ) : (
                    <View style={{ minHeight: 48, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 18 }} accessibilityRole="text" accessibilityLiveRegion="polite">
                        {status === "Searching…" ? <Loading size="small" color={p.fg3} /> : null}
                        <T v="small" tone={status?.startsWith("Could") ? "danger" : "fg3"}>
                            {status}
                        </T>
                    </View>
                )}
            </Glass>
        </Animated.View>
    );
}

const rowKey = (item: Suggestion) => (item.kind === "command" ? `${item.skill ? "$" : "/"}${item.cmd.name}` : item.kind === "file" ? `@${item.path}` : `r:${item.res.server}:${item.res.uri}`);

function Row({ item, attached, onPick }: { item: Suggestion; attached: boolean; onPick: (item: Suggestion) => void }) {
    const p = usePalette();
    let icon: React.ReactNode;
    let name: React.ReactNode;
    let label: string;
    let detail: string | undefined;
    let warn = false;
    if (item.kind === "command") {
        const c = item.cmd;
        icon = c.skill ? <Sparkles size={17} color={p.fg3} strokeWidth={2} /> : <Slash size={17} color={p.fg3} strokeWidth={2} />;
        label = `${item.skill ? "$" : "/"}${c.name}`;
        name = (
            <>
                {label}
                {c.args && !item.skill ? (
                    <T v="row" mono tone="fg3">
                        {` ${c.args}`}
                    </T>
                ) : null}
            </>
        );
        // /compact and the like answer without the model: what's attached would be lost, so the machine refuses it.
        warn = !!c.noAttachments && !item.skill && attached;
        detail = warn ? "Doesn't take attachments: send them on their own" : c.description;
    } else if (item.kind === "resource") {
        icon = <Database size={17} color={p.fg3} strokeWidth={2} />;
        label = `${item.res.server}:${item.res.uri}`;
        name = label;
        detail = item.res.title ?? (item.res.name !== item.res.uri ? item.res.name : item.res.description);
    } else {
        icon = item.path.endsWith("/") ? <Folder size={17} color={p.fg3} strokeWidth={2} /> : <FileText size={17} color={p.fg3} strokeWidth={2} />;
        label = fileName(item.path);
        name = label;
        detail = fileDir(item.path) || undefined;
    }
    const mono = item.kind !== "file";
    return (
        <Tap
            feedback="fill"
            accessibilityRole="button"
            accessibilityLabel={detail ? `${label}, ${detail}` : label}
            onPress={() => onPick(item)}
            style={{ minHeight: ROW, marginHorizontal: 6, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 14, flexDirection: "row", alignItems: "center", gap: 12 }}
        >
            {icon}
            <View style={{ flex: 1, gap: 1 }}>
                <T v="row" mono={mono} numberOfLines={1} ellipsizeMode={item.kind === "resource" ? "middle" : "tail"}>
                    {name}
                </T>
                {detail ? (
                    <T v="sub" tone={warn ? "warn" : "fg3"} numberOfLines={1} ellipsizeMode={item.kind === "file" ? "head" : "tail"}>
                        {detail}
                    </T>
                ) : null}
            </View>
        </Tap>
    );
}
