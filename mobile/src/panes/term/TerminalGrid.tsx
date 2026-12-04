// The terminal's screen: the emulator's rows as monospaced text, as many columns as fit the width at a size that
// reads on a phone. Output is drawn at most once a frame, and only the rows that changed render again. A tap brings
// the keyboard up (or down); a drag scrolls back through the output (in a full-screen program, it's arrow keys, as
// a wheel is in xterm.js), and a flick carries on.

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Text, View, type LayoutChangeEvent, type TextStyle } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { font, usePalette } from "../../ui/theme";
import { fling } from "../fling";
import type { TermConn } from "./connection";
import { arrow, styleOf, visibleRows, type Row, type SpanStyle, type TermTheme } from "./emulator";

export const TERM_FONT = 11;
export const TERM_LINE = 14;
const PAD_X = 8;
const PAD_Y = 4;
const MEASURE = "0".repeat(32);

/** One character's width in the terminal's font, measured once. */
let measured: number | undefined;

const base: TextStyle = {
    fontFamily: font.mono,
    fontSize: TERM_FONT,
    lineHeight: TERM_LINE,
    height: TERM_LINE,
    ...(Platform.OS === "android" ? { includeFontPadding: false } : {}),
};

const Line = memo(
    function Line({ row, style }: { row: Row; style: (k: string) => SpanStyle }) {
        if (!row.spans.length) return <View style={{ height: TERM_LINE }} />;
        return (
            <Text allowFontScaling={false} numberOfLines={1} ellipsizeMode="clip" style={base}>
                {row.spans.map((s, i) => (
                    <Text key={i} style={style(s.k)}>
                        {s.t}
                    </Text>
                ))}
            </Text>
        );
    },
    (a, b) => a.row.sig === b.row.sig && a.style === b.style,
);

export function TerminalGrid({ conn, focused, onTap, onSize }: { conn: TermConn; focused: boolean; onTap: () => void; onSize: (cols: number, rows: number) => void }) {
    const p = usePalette();
    const [charW, setCharW] = useState(measured);
    const [rows, setRows] = useState<Row[]>([]);
    const size = useRef({ w: 0, h: 0 });
    const frame = useRef(0);
    const stopFling = useRef<() => void>(() => {});
    const carry = useRef(0);

    const theme: TermTheme = useMemo(() => ({ fg: p.fg, bg: p.well, cursor: p.fg, cursorIdle: p.fg4 }), [p]);
    // Each run's style, made once per look, theme and focus: a row that didn't change keeps its style function.
    const style = useMemo(() => {
        const cache = new Map<string, SpanStyle>();
        return (k: string) => {
            let s = cache.get(k);
            if (!s) cache.set(k, (s = styleOf(k, theme, focused)));
            return s;
        };
    }, [theme, focused]);

    // What the emulator holds, drawn at most once a frame.
    useEffect(() => {
        const draw = () => {
            frame.current = 0;
            const t = conn.term;
            if (t) setRows(visibleRows(t, true));
        };
        const later = () => {
            frame.current ||= requestAnimationFrame(draw);
        };
        later();
        const off = conn.onDraw(later);
        return () => {
            off();
            cancelAnimationFrame(frame.current);
            frame.current = 0;
        };
    }, [conn]);

    useEffect(() => () => stopFling.current(), []);

    // The size in cells: as many columns as fit the width, as many rows as fit the height (told again when the
    // keyboard comes or goes).
    const fit = () => {
        if (!charW || !size.current.w || !size.current.h) return;
        const cols = Math.max(20, Math.floor((size.current.w - 2 * PAD_X) / charW));
        const count = Math.max(4, Math.floor((size.current.h - 2 * PAD_Y) / TERM_LINE));
        onSize(cols, count);
    };
    useEffect(fit, [charW]);
    const onLayout = (e: LayoutChangeEvent) => {
        const { width, height } = e.nativeEvent.layout;
        size.current = { w: width, h: height };
        fit();
    };

    /** Scrolls by `dy` points: back through the output, or arrow keys in a full-screen program. */
    const scroll = (dy: number) => {
        const t = conn.term;
        if (!t) return;
        carry.current += dy;
        const lines = Math.trunc(carry.current / TERM_LINE);
        if (!lines) return;
        carry.current -= lines * TERM_LINE;
        if (t.buffer.active.type === "alternate") {
            conn.send(arrow(t, lines > 0 ? "up" : "down").repeat(Math.abs(lines)));
            return;
        }
        t.scrollLines(-lines);
        conn.redraw();
    };

    // Where the drag was, in an object: the gesture's callbacks are made into worklets, and each gets its own copy of a
    // plain variable, so what one callback sets the next wouldn't see.
    const dragged = useRef({ y: 0 });
    const gesture = useMemo(() => {
        const t = dragged.current;
        const pan = Gesture.Pan()
            .runOnJS(true)
            .activeOffsetY([-8, 8])
            .failOffsetX([-40, 40])
            .onBegin(() => stopFling.current())
            .onStart(() => {
                t.y = 0;
                carry.current = 0;
            })
            .onUpdate((e) => {
                scroll(e.translationY - t.y);
                t.y = e.translationY;
            })
            .onEnd((e) => {
                stopFling.current = fling(0, e.velocityY, (_dx, dy) => scroll(dy));
            });
        const tap = Gesture.Tap()
            .runOnJS(true)
            .maxDistance(12)
            .onEnd((_e, ok) => {
                if (ok) onTap();
            });
        return Gesture.Race(pan, tap);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [conn, onTap]);

    return (
        <GestureDetector gesture={gesture}>
            <View
                style={{ flex: 1, paddingHorizontal: PAD_X, paddingVertical: PAD_Y, overflow: "hidden", backgroundColor: p.well }}
                onLayout={onLayout}
                accessible
                accessibilityLabel="Terminal"
                accessibilityHint="Tap to type"
            >
                {measured === undefined ? (
                    <Text
                        allowFontScaling={false}
                        style={[base, { position: "absolute", opacity: 0 }]}
                        numberOfLines={1}
                        onTextLayout={(e) => {
                            const w = e.nativeEvent.lines[0]?.width;
                            if (w && !measured) setCharW((measured = w / MEASURE.length));
                        }}
                    >
                        {MEASURE}
                    </Text>
                ) : null}
                {rows.map((r, i) => (
                    <Line key={i} row={r} style={style} />
                ))}
            </View>
        </GestureDetector>
    );
}
