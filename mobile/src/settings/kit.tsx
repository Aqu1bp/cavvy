// Settings' parts, in the manner of the phone's own Settings but in Cavvy's
// look, the session list's: a page with a round Back at its top left and its
// title centred, as the other screens have; groups of rows straight on the
// page, a quiet heading over each and, where it helps, a line under it; a
// hairline between rows from where their text starts; rows at the reading size
// (17), an icon in a round well where one helps find the row, what they're set
// to in grey at their right, and a chevron where they lead somewhere.

import { Children, createContext, Fragment, isValidElement, useContext, type ReactNode } from "react";
import { ActivityIndicator, ScrollView, Switch, View, type StyleProp, type TextInputProps, type ViewStyle } from "react-native";
import { TextInput } from "../ui/Input";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { phaseColor } from "../sessions/MachinesPill";
import type { Phase } from "../state/machine";
import { Round, ROUND } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { useToastFloor } from "../ui/Toast";
import { TopFade } from "../ui/TopFade";
import { hairline, radius, usePalette } from "../ui/theme";
import { ChevronLeft, ChevronRight } from "../ui/icons";

/** Where rows and headings start from the screen's edge, as the session list's do. */
const EDGE = 20;
/** A round icon's well. */
const WELL = 36;

/** A settings screen: Back, the title (and under it, which machine), then what scrolls. */
export function Page({ title, sub, right, children, keyboard }: { title: string; sub?: string; right?: ReactNode; children: ReactNode; keyboard?: boolean }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const top = insets.top + 6;
    const head = ROUND;
    // Nothing floats at its bottom: a toast sits just above the edge.
    useToastFloor(0);
    return (
        <Screen>
            <ScrollView
                keyboardShouldPersistTaps={keyboard ? "handled" : undefined}
                keyboardDismissMode="on-drag"
                contentContainerStyle={{ paddingTop: top + head + 18, paddingBottom: insets.bottom + 40 }}
            >
                {children}
            </ScrollView>
            <TopFade height={top + head + 22} solid={top + head - 6} />
            <View style={{ position: "absolute", top, left: 16, right: 16, height: ROUND, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Round accessibilityLabel="Back" onPress={() => router.back()}>
                    <ChevronLeft size={24} color={p.fg} strokeWidth={2.1} style={{ marginLeft: -2 }} />
                </Round>
                <View pointerEvents="none" style={{ position: "absolute", left: ROUND + 8, right: ROUND + 8, top: 0, bottom: 0, alignItems: "center", justifyContent: "center" }}>
                    <T v="title" numberOfLines={1} accessibilityRole="header">
                        {title}
                    </T>
                    {sub ? (
                        <T v="meta" tone="fg3" numberOfLines={1}>
                            {sub}
                        </T>
                    ) : null}
                </View>
                <View style={{ minWidth: ROUND, alignItems: "flex-end" }}>{right}</View>
            </View>
        </Screen>
    );
}

/** A quiet heading over a group: what it's about, and at its right, how it stands (a machine's). */
export function Heading({ children, dot, aside }: { children: ReactNode; dot?: string; aside?: string }) {
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: EDGE, paddingBottom: 4 }}>
            {dot ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dot }} /> : null}
            <T v="sub" tone="fg3" numberOfLines={1} accessibilityRole="header" style={{ flexShrink: 1 }}>
                {children}
            </T>
            {aside ? (
                <T v="sub" tone="fg3" numberOfLines={1} style={{ marginLeft: "auto", flexShrink: 1 }}>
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

/** Rows that belong together, a hairline between each; a heading over them and a line under, if given. */
export function Group({ title, note, children, style }: { title?: ReactNode; note?: ReactNode; children: ReactNode; style?: StyleProp<ViewStyle> }) {
    const rows = flat(children);
    return (
        <View style={[{ marginBottom: 28 }, style]}>
            {typeof title === "string" ? <Heading>{title}</Heading> : title}
            {rows.map((r, i) => (
                <RowIndex.Provider key={(isValidElement(r) && r.key) || i} value={i}>
                    {r}
                </RowIndex.Provider>
            ))}
            {note ? (
                typeof note === "string" ? (
                    <T v="meta" tone="fg3" style={{ paddingHorizontal: EDGE, paddingTop: 8 }}>
                        {note}
                    </T>
                ) : (
                    note
                )
            ) : null}
        </View>
    );
}

/** The line above a row of a group (not its first), from where its text starts. */
function RowLine({ inset }: { inset: number }) {
    const p = usePalette();
    const i = useContext(RowIndex);
    return i > 0 ? <View pointerEvents="none" style={{ position: "absolute", top: 0, left: inset, right: 0, height: hairline, backgroundColor: p.line }} /> : null;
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
    /** The icon in a round well, as the session list's marks are. */
    round?: boolean;
    /** A dot on the well's corner: how the thing stands (a machine's link). */
    badge?: string;
    /** Something of its own at the right (a switch, a button). */
    right?: ReactNode;
    onPress?: () => void;
    /** Leads to another screen or sheet. Rows that do something at once (Add, Remove) have no chevron. */
    chevron?: boolean;
    tone?: "accent" | "danger" | "fg3";
    disabled?: boolean;
    busy?: boolean;
    a11y?: string;
    mono?: boolean;
}

export function Row({ label, value, detail, detailTone = "fg3", icon, round, badge, right, onPress, chevron, tone, disabled, busy, a11y, mono }: RowProps) {
    const p = usePalette();
    const inset = EDGE + (icon ? (round ? WELL : 26) + 12 : 0);
    const body = (
        <>
            <RowLine inset={inset} />
            {icon && round ? (
                <View style={{ width: WELL, height: WELL, borderRadius: WELL / 2, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center" }}>
                    {icon}
                    {badge ? <View style={{ position: "absolute", right: -1, bottom: -1, width: 12, height: 12, borderRadius: 6, backgroundColor: badge, borderWidth: 2.5, borderColor: p.base }} /> : null}
                </View>
            ) : icon ? (
                <View style={{ width: 26, alignItems: "center" }}>{icon}</View>
            ) : null}
            <View style={{ flex: 1, gap: 2, paddingVertical: 12 }}>
                <T v="row" tone={tone ?? "fg"} numberOfLines={2}>
                    {label}
                </T>
                {detail ? (
                    <T v="meta" tone={detailTone} mono={mono} numberOfLines={3} selectable={detailTone === "danger"}>
                        {detail}
                    </T>
                ) : null}
            </View>
            {value ? (
                <T v="row" tone="fg3" numberOfLines={1} style={{ maxWidth: "52%", textAlign: "right" }}>
                    {value}
                </T>
            ) : null}
            {busy ? <ActivityIndicator size="small" color={p.fg3} /> : null}
            {right}
            {(chevron ?? (onPress && !right)) ? <ChevronRight size={18} color={p.fg4} strokeWidth={2} /> : null}
        </>
    );
    const style = { flexDirection: "row" as const, alignItems: "center" as const, gap: 12, minHeight: round ? 60 : 52, paddingHorizontal: EDGE, opacity: disabled ? 0.45 : 1 };
    if (!onPress)
        return (
            <View style={style} accessible={!right} accessibilityLabel={a11y ?? [label, value, detail].filter(Boolean).join(", ")}>
                {body}
            </View>
        );
    return (
        <Tap feedback="fill" accessibilityRole="button" accessibilityLabel={a11y ?? [label, value, detail].filter(Boolean).join(", ")} disabled={disabled || busy} onPress={onPress} style={style}>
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
                    trackColor={{ true: danger ? p.stop : p.accent }}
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
        <View style={[{ paddingHorizontal: EDGE, paddingBottom: 20 }, style]}>
            <T v="sub" tone={tone} selectable={tone === "danger"}>
                {children}
            </T>
        </View>
    );
}

/** Loading: quiet, where the content will be. */
export function Quiet() {
    const p = usePalette();
    return <ActivityIndicator color={p.fg3} style={{ alignSelf: "flex-start", marginLeft: EDGE, marginBottom: 20 }} />;
}

/** A few views of one thing, as pills in a row (Installed, Discover, Marketplaces), as the session list's filters are. */
export function Tabs<V extends string>({ value, options, onChange, style }: { value: V; options: { value: V; label: string }[]; onChange: (v: V) => void; style?: StyleProp<ViewStyle> }) {
    const p = usePalette();
    return (
        <View style={[{ flexDirection: "row", gap: 8, paddingHorizontal: EDGE, marginBottom: 18 }, style]}>
            {options.map((o) => {
                const on = o.value === value;
                return (
                    <Tap
                        key={o.value}
                        accessibilityRole="tab"
                        accessibilityLabel={o.label}
                        accessibilityState={{ selected: on }}
                        onPress={() => {
                            if (on) return;
                            void Haptics.selectionAsync().catch(() => undefined);
                            onChange(o.value);
                        }}
                        style={{ height: 36, paddingHorizontal: 15, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: on ? p.ink : p.sheet2 }}
                    >
                        <T v="sub" weight="500" tone={on ? "inkFg" : "fg2"} numberOfLines={1}>
                            {o.label}
                        </T>
                    </Tap>
                );
            })}
        </View>
    );
}

/** A box to type in. It keeps its own text (read with onChangeText): a value set from here could undo what was just typed. */
export function Field({ style, ...rest }: Omit<TextInputProps, "value"> & { ref?: React.Ref<React.ComponentRef<typeof TextInput>> }) {
    const p = usePalette();
    return (
        <TextInput
            placeholderTextColor={p.fg4}
            autoCapitalize="none"
            autoCorrect={false}
            {...rest}
            style={[{ color: p.fg, fontSize: 17, paddingHorizontal: 16, height: 50, borderRadius: radius.control, backgroundColor: p.sheet2, borderWidth: hairline, borderColor: p.lineStrong }, style]}
        />
    );
}

/** A bar for a share (a plan's window, a source's part of the cost): its colour, on a quiet track. */
export function Bar({ pct, color, height = 6 }: { pct: number; color: string; height?: number }) {
    const p = usePalette();
    return (
        <View style={{ height, borderRadius: height / 2, backgroundColor: p.sheet2, overflow: "hidden" }}>
            <View style={{ width: `${Math.max(0, Math.min(100, pct))}%`, height, borderRadius: height / 2, backgroundColor: color }} />
        </View>
    );
}

/** What a row does when tapped, at its right, where it doesn't open something: "Restore", "Remove". */
export function Verb({ label, tone = "accent" }: { label: string; tone?: "accent" | "danger" | "fg3" }) {
    return (
        <T v="row" tone={tone} numberOfLines={1}>
            {label}
        </T>
    );
}
