// How what arrives in a conversation comes in. What was there when the session
// opened just shows (opening and scrolling stay instant); what comes in while
// you watch eases in: your message rises from the box you sent it from, the
// agent's work and words fade in, its reply flows in rather than landing in
// chunks.

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";

/** When the session on screen opened (Date.now()). */
export const OpenedAt = createContext(0);

/** Whether this mounted after the session was on screen a moment: then it eases in. Fixed at its first render. */
export function useArrives(): boolean {
    const at = useContext(OpenedAt);
    return useRef(at > 0 && Date.now() - at > 600).current;
}

const out = Easing.out(Easing.cubic);

export interface Motion {
    ms: number;
    /** How far below its place it starts. */
    from: number;
}
/** Work, words, a line under a reply: a short fade, up a touch. */
export const arrive: Motion = { ms: 220, from: 6 };
/** Your message: up from the message box. */
export const rise: Motion = { ms: 300, from: 22 };

/**
 * Eases in what comes in while you watch; what was there already is a plain view. Driven by a value on the UI thread
 * rather than an entering animation: what's under a message moves it (the reply starts below it) as it comes in, and
 * an entering animation stops dead when its view moves.
 */
export function Arrive({ how = arrive, children }: { how?: Motion; children: ReactNode }) {
    return useArrives() ? <Rising how={how}>{children}</Rising> : <View>{children}</View>;
}

/**
 * A row that comes in under what's there (the copy button under a reply): it opens its own space as it fades in, so
 * what's above glides up rather than jumping. `height` is the row's; `gap` the space its parent puts before it.
 */
export function Grow({ height, gap, children }: { height: number; gap: number; children: ReactNode }) {
    return useArrives() ? (
        <Growing height={height} gap={gap}>
            {children}
        </Growing>
    ) : (
        <View>{children}</View>
    );
}

function Growing({ height, gap, children }: { height: number; gap: number; children: ReactNode }) {
    const t = useSharedValue(0);
    useEffect(() => {
        t.value = withTiming(1, { duration: 260, easing: out });
    }, []);
    const style = useAnimatedStyle(() => ({ height: t.value * (height + gap), marginTop: -gap, opacity: t.value }));
    return (
        <Animated.View style={[{ overflow: "hidden" }, style]}>
            <View style={{ paddingTop: gap }}>{children}</View>
        </Animated.View>
    );
}

function Rising({ how, children }: { how: Motion; children: ReactNode }) {
    const t = useSharedValue(0);
    useEffect(() => {
        t.value = withTiming(1, { duration: how.ms, easing: out });
    }, []);
    const style = useAnimatedStyle(() => ({ opacity: t.value, transform: [{ translateY: (1 - t.value) * how.from }] }));
    return <Animated.View style={style}>{children}</Animated.View>;
}

/** How often the shown text catches up with what has come, and the least it moves each time. */
const TICK = 33;
const MIN_STEP = 3;

/**
 * A reply as it streams, shown flowing: what arrives in a chunk is let out over a few frames, a word at a time,
 * rather than all at once. Only while there's more come than shown; what was there at first shows at once. What's
 * still to show when the stream ends flows out too, rather than landing at once.
 */
export function useFlowing(text: string, streaming: boolean): [shown: string, behind: boolean] {
    const [shown, setShown] = useState(text.length);
    const target = useRef(text);
    target.current = text;
    const flowed = useRef(streaming);
    if (streaming) flowed.current = true;
    const behind = flowed.current && shown < text.length;
    useEffect(() => {
        if (!behind) return;
        const id = setInterval(() => {
            setShown((n) => {
                const t = target.current;
                if (n >= t.length) return n;
                let next = Math.min(t.length, n + Math.max(MIN_STEP, Math.ceil((t.length - n) / 8)));
                // To the end of a word: half a word doesn't flash up.
                while (next < t.length && !/\s/.test(t[next]!)) next++;
                return next;
            });
        }, TICK);
        return () => clearInterval(id);
    }, [behind]);
    // Text that shrank (it was replaced) shows as it is.
    if (shown > text.length) return [text, false];
    return behind ? [text.slice(0, shown), true] : [text, false];
}
