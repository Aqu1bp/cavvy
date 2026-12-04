// What the browser and the simulator screens share: their session held open while they show (its machine sends a
// session's browser and simulator only to a window that has it open), whether they can watch now, and the picture
// that arrives a frame at a time. A frame is a JPEG in a data URI: only the picture renders again for it, and the
// image view keeps the last frame until the next has decoded, so nothing flashes.

import { memo, useEffect, useMemo } from "react";
import { Image, Platform, type ImageStyle, type StyleProp } from "react-native";
import { holdSession, openSession, type OpenSession } from "../state/app";
import type { Phase } from "../state/machine";
import { Store, useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { useAppActive } from "./chrome";

/** The session a pane shows, held open while the pane is up. */
export function usePaneSession(raw: string | undefined): { sessionKey: string; s: OpenSession | undefined } {
    const sessionKey = decodeURIComponent(raw ?? "");
    const s = useMemo(() => openSession(sessionKey), [sessionKey]);
    useEffect(() => (s ? holdSession(s) : undefined), [s]);
    return { sessionKey, s };
}

/**
 * Whether the pane can watch now: its machine connected, the session open there, the app not in the background.
 * `epoch` counts the connections: what was watched on one that dropped is asked for again on the next.
 */
export function usePaneLive(s: OpenSession): { phase: Phase; loaded: boolean; error?: string; live: boolean } {
    const phase = usePhase(s.machine);
    const loaded = useStore(s.store, (x) => x.view !== undefined);
    const error = useStore(s.store, (x) => (x.view ? undefined : x.error));
    const active = useAppActive();
    return { phase, loaded, error, live: phase === "open" && loaded && active };
}

/** Opened on this connection: after a drop, the session is opened again before its panes are asked about. */
export const sessionReady = (s: OpenSession) => s.load();

export interface Frame {
    uri: string;
    /** The picture's size, in what its coordinates are (the page's CSS pixels; the device's pixels). */
    width: number;
    height: number;
    /** The browser's tab it shows. */
    tab?: number;
    /** The simulator's device it shows. */
    of?: string;
}

export const frameUri = (data: string) => `data:image/jpeg;base64,${data}`;

/** The latest frame, drawn where `place` puts it. */
export const Picture = memo(function Picture({
    frames,
    place,
    style,
}: {
    frames: Store<Frame | undefined>;
    place: (f: Frame) => { x: number; y: number; width: number; height: number };
    style?: StyleProp<ImageStyle>;
}) {
    const f = useStore(frames);
    if (!f) return null;
    const at = place(f);
    if (at.width <= 0 || at.height <= 0) return null;
    return (
        <Image
            source={{ uri: f.uri }}
            fadeDuration={0}
            resizeMode="stretch"
            accessibilityIgnoresInvertColors
            {...(Platform.OS === "android" ? { progressiveRenderingEnabled: false } : {})}
            style={[{ position: "absolute", left: at.x, top: at.y, width: at.width, height: at.height }, style]}
        />
    );
});
