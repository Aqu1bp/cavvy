// Settings' parts. A page has the bar the other screens have (Back, then its
// name at the left, and under it which machine). Under it, groups: a quiet
// label over each, its rows together in a card with a hairline between them,
// and where it helps a line under the card. A row has its name, a line under
// it, what it's set to in grey at its right, and a chevron where it leads
// somewhere; an icon, where one helps find the row, sits in a soft square.

import { Children, createContext, Fragment, isValidElement, useContext, type ReactNode } from "react";
import { ScrollView, Switch, View, type StyleProp, type TextInputProps, type ViewStyle } from "react-native";
import { Loading } from "../ui/Loading";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { phaseColor } from "../sessions/MachinesPill";
import type { Phase } from "../state/machine";
import { Chip } from "../home/Home";
import { field, TextInput } from "../ui/Input";
import { NavBar } from "../ui/NavBar";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { useToastFloor } from "../ui/Toast";
import { hairline, radius, usePalette } from "../ui/theme";
import { ChevronRight } from "../ui/icons";

/** Where a card starts from the screen's edge, and a label over it (in line with the card's own text). */
const EDGE = 16;
const LABEL = 20;
/** Inside a card, from its edge to a row's text. */
const PAD = 14;
/** An icon's soft square. */
const TILE = 38;

/** A settings screen: Back, the title (and under it, which machine), then what scrolls. */
export function Page({ title, sub, right, children, keyboard }: { title: string; sub?: string; right?: ReactNode; children: ReactNode; keyboard?: boolean }) {
    const insets = useSafeAreaInsets();
    // Nothing floats at its bottom: a toast sits just above the edge.
    useToastFloor(0);
    return (
        <Screen>
            <NavBar big title={title} sub={sub} right={right} />
            <ScrollView keyboardShouldPersistTaps={keyboard ? "handled" : undefined} keyboardDismissMode="on-drag" contentContainerStyle={{ paddingTop: 10, paddingBottom: insets.bottom + 20 }}>
                {children}
            </ScrollView>
        </Screen>
    );
}

/** A quiet label over a group: what it's about, and at its right, how it stands (a machine's). */
export function Heading({ children, dot, aside }: { children: ReactNode; dot?: string; aside?: string }) {
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: LABEL, paddingBottom: 8 }}>
            {dot ? <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: dot }} /> : null}
            <T v="label" tone="fg3" numberOfLines={1} accessibilityRole="header" style={{ flexShrink: 1 }}>
                {children}
            </T>
            {aside ? (
                <T v="meta" tone="fg3" numberOfLines={1} style={{ marginLeft: "auto", flexShrink: 1 }}>
                    {aside}
                </T>
            ) : null}
        </View>
    );
}

/** A machine's heading: its dot and name, and when it isn't connected, that. */
export function MachineHeading({ name, phase }: { name: string; phase: Phase }) {
    const p = usePalette();
    return (
        <Heading dot={phaseColor(p, phase)} aside={phase === "open" ? undefined : phase === "needs-you" ? "Needs you" : phase === "off" ? "Not connected" : "Connecting…"}>
            {name}
        </Heading>
    );
}

/** Which row of its group a row is: the first has no line above it. Outside a group, none. */
const RowIndex = createContext(-1);

/** Rows that belong together, in a card, a hairline between each; a label over them and a line under, if given. `bare`: no card (what's in it draws its own). */
export function Group({ title, note, children, style, bare }: { title?: ReactNode; note?: ReactNode; children: ReactNode; style?: StyleProp<ViewStyle>; bare?: boolean }) {
    const p = usePalette();
    const rows = flat(children);
    const body = rows.map((r, i) => (
        <RowIndex.Provider key={(isValidElement(r) && r.key) || i} value={i}>
            {r}
        </RowIndex.Provider>
    ));
    return (
        <View style={[{ marginBottom: 24 }, style]}>
            {typeof title === "string" ? <Heading>{title}</Heading> : title}
            {bare ? <View style={{ marginHorizontal: EDGE }}>{body}</View> : <View style={{ marginHorizontal: EDGE, borderRadius: radius.card, borderWidth: hairline, borderColor: p.cardStroke, backgroundColor: p.card, overflow: "hidden" }}>{body}</View>}
            {note ? (
                typeof note === "string" ? (
                    <T v="meta" tone="fg3" style={{ paddingHorizontal: LABEL, paddingTop: 9, lineHeight: 18 }}>
                        {note}
                    </T>
                ) : (
                    note
                )
            ) : null}
        </View>
    );
}

/** The line above a row of a group (not its first), across the card. */
export function RowLine() {
    const p = usePalette();
    const i = useContext(RowIndex);
    return i > 0 ? <View pointerEvents="none" style={{ position: "absolute", top: 0, left: 0, right: 0, height: hairline, backgroundColor: p.line }} /> : null;
}

/** The children that draw something (fragments opened up), so the hairlines go only between rows. */
function flat(children: ReactNode): ReactNode[] {
    const out: ReactNode[] = [];
    Children.forEach(children, (c) => {
        if (c === null || c === undefined || c === false || c === "") return;
        if (isValidElement(c) && c.type === Fragment) out.push(...flat((c.props as { children?: ReactNode }).children));
        else out.push(c);
    });
    return out;
}

export interface RowProps {
    label: string;
    /** What it's set to, grey at the right. */
    value?: string;
    /** A line under the label. */
    detail?: string;
    detailTone?: "fg3" | "danger" | "warn" | "ok";
    icon?: ReactNode;
    /** The icon in a soft square, as the session list's marks are. */
    round?: boolean;
    /** A dot on the square's corner: how the thing stands (a machine's link). */
    badge?: string;
    /** Something of its own at the right (a switch, a button). */
    right?: ReactNode;
    onPress?: () => void;
    /** Leads to another screen or sheet. Rows that do something at once (Add, Remove) have no chevron. */
    chevron?: boolean;
    tone?: "accent" | "accentText" | "danger" | "fg3";
    disabled?: boolean;
    busy?: boolean;
    a11y?: string;
    mono?: boolean;
    /** More of its own under the row's line (a machine's plan limits). */
    below?: ReactNode;
}

export function Row({ label, value, detail, detailTone = "fg3", icon, round, badge, right, onPress, chevron, tone, disabled, busy, a11y, mono, below }: RowProps) {
    const p = usePalette();
    const line = (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 54, paddingVertical: 9 }}>
            {icon && round ? (
                <View style={{ width: TILE, height: TILE, borderRadius: radius.tile, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center" }}>
                    {icon}
                    {badge ? <View style={{ position: "absolute", right: -2, bottom: -2, width: 11, height: 11, borderRadius: 5.5, backgroundColor: badge, borderWidth: 2, borderColor: p.card }} /> : null}
                </View>
            ) : icon ? (
                <View style={{ width: 22, alignItems: "center" }}>{icon}</View>
            ) : null}
            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <T v="row" weight="500" tone={tone === "accent" ? "accentText" : (tone ?? "fg")} numberOfLines={2}>
                    {label}
                </T>
                {detail ? (
                    <T v="sub" tone={detailTone} mono={mono} numberOfLines={3} selectable={detailTone === "danger"} style={mono ? { fontSize: 12.5 } : undefined}>
                        {detail}
                    </T>
                ) : null}
            </View>
            {value ? (
                <T tone="fg2" numberOfLines={1} style={{ maxWidth: "52%", textAlign: "right", fontSize: 15, lineHeight: 20 }}>
                    {value}
                </T>
            ) : null}
            {busy ? <Loading size="small" color={p.fg3} /> : null}
            {right}
            {(chevron ?? (onPress && !right)) ? <ChevronRight size={18} color={p.fg4} strokeWidth={2} /> : null}
        </View>
    );
    const body = (
        <>
            <RowLine />
            {line}
            {below}
        </>
    );
    const style = { paddingHorizontal: PAD, opacity: disabled ? 0.45 : 1 };
    if (!onPress)
        return (
            <View style={style} accessible={!right} accessibilityLabel={a11y ?? [label, value, detail].filter(Boolean).join(", ")}>
                {body}
            </View>
        );
    return (
        <Tap feedback="fill" hitSlop={0} accessibilityRole="button" accessibilityLabel={a11y ?? [label, value, detail].filter(Boolean).join(", ")} disabled={disabled || busy} onPress={onPress} style={style}>
            {body}
        </Tap>
    );
}

/** A setting that's on or off: it changes as it's flipped. */
export function SwitchRow({
    label,
    detail,
    value,
    onChange,
    disabled,
    danger,
}: {
    label: string;
    detail?: string;
    value: boolean;
    onChange: (v: boolean) => void;
    disabled?: boolean;
    danger?: boolean;
}) {
    const p = usePalette();
    return (
        <Row
            label={label}
            detail={detail}
            disabled={disabled}
            a11y={label}
            right={
                <Switch
                    accessibilityLabel={label}
                    // React Native's iOS switch sits at the top of its row unless told otherwise.
                    style={{ alignSelf: "center" }}
                    value={value}
                    disabled={disabled}
                    trackColor={{ true: danger ? p.stop : p.accent, false: p.fill3 }}
                    ios_backgroundColor={p.fill3}
                    onValueChange={(v) => {
                        void Haptics.selectionAsync().catch(() => undefined);
                        onChange(v);
                    }}
                />
            }
        />
    );
}

/** One line on its own: a state (empty, failed, not connected), in the page's margins. */
export function Note({ children, tone = "fg3", style }: { children: ReactNode; tone?: "fg3" | "danger" | "warn"; style?: StyleProp<ViewStyle> }) {
    return (
        <View style={[{ paddingHorizontal: LABEL, paddingBottom: 20 }, style]}>
            <T v="small" tone={tone} selectable={tone === "danger"}>
                {children}
            </T>
        </View>
    );
}

/** Loading: quiet, where the content will be. */
export function Quiet() {
    const p = usePalette();
    return <Loading color={p.fg3} style={{ alignSelf: "flex-start", marginLeft: LABEL, marginBottom: 20 }} />;
}

/** A few views of one thing, as chips in a row (Installed, Discover, Marketplaces), as the session list's filters are. */
export function Tabs<V extends string>({ value, options, onChange, style }: { value: V; options: { value: V; label: string }[]; onChange: (v: V) => void; style?: StyleProp<ViewStyle> }) {
    return (
        <View accessibilityRole="tablist" style={[{ flexDirection: "row", gap: 8, paddingHorizontal: EDGE, marginBottom: 18 }, style]}>
            {options.map((o) => (
                <Chip
                    key={o.value}
                    label={o.label}
                    on={o.value === value}
                    onPress={() => {
                        if (o.value === value) return;
                        void Haptics.selectionAsync().catch(() => undefined);
                        onChange(o.value);
                    }}
                />
            ))}
        </View>
    );
}

/** A box to type in. It keeps its own text (read with onChangeText): a value set from here could undo what was just typed. */
export function Field({ style, ...rest }: Omit<TextInputProps, "value"> & { ref?: React.Ref<React.ComponentRef<typeof TextInput>> }) {
    const p = usePalette();
    return <TextInput placeholderTextColor={p.fg3} autoCapitalize="none" autoCorrect={false} {...rest} style={[field(p), { height: 48 }, style]} />;
}

/** A bar for a share (a plan's window, a source's part of the cost): its colour, on a quiet track. */
export function Bar({ pct, color, height = 4 }: { pct: number; color: string; height?: number }) {
    const p = usePalette();
    return (
        <View style={{ height, borderRadius: height / 2, backgroundColor: p.fill2, overflow: "hidden" }}>
            <View style={{ width: `${Math.max(0, Math.min(100, pct))}%`, height, borderRadius: height / 2, backgroundColor: color }} />
        </View>
    );
}

/** What a row does when tapped, at its right, where it doesn't open something: "Restore", "Remove". */
export function Verb({ label, tone = "accent" }: { label: string; tone?: "accent" | "accentText" | "danger" | "fg3" }) {
    return (
        <T weight="600" tone={tone === "accent" ? "accentText" : tone} numberOfLines={1} style={{ fontSize: 15, lineHeight: 20 }}>
            {label}
        </T>
    );
}
