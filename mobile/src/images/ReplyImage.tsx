// An image a reply links to (![Home](/Users/me/shot.png)), in its place in the
// reply: a file on the session's machine, read there as the desktop reads it
// (images.ts), drawn as wide as the reply in its own shape and at most 360 pt
// tall. While it comes, its place is a well the shape of a screen; one that
// can't be shown (no such file, not an image, the machine not there) is a line
// with its name. An image on the web is never loaded, as on the desktop:
// showing it would tell its server the reply was read. Its line opens it.

import { createContext, useEffect, useMemo, useState } from "react";
import { Image, Linking, StyleSheet, View } from "react-native";
import { pathScale, type Size } from "../../../gui/src/lib/image-view";
import { machineById, splitKey } from "../state/app";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { ImageIcon } from "../ui/icons";
import { hairline, radius, usePalette, type Palette } from "../ui/theme";
import { replyPic, replyPicNow, viewPics, type Pic } from "./images";
import { useMachinePhase } from "./Thumbs";

/** The reply a Markdown shows: the session whose machine reads the files it links to. Without one, its images are their names. */
export const ImageSource = createContext<{ sessionKey: string; reply: string } | undefined>(undefined);

/** The tallest a reply's image is drawn: a phone's screenshot fits whole, with some of the reply around it. */
const TALLEST = 360;
/** Its place's shape while it comes: a screen's. */
const WAITING = 16 / 9;

/** An image that isn't shown: its name, in its place. With `url` (an image on the web), the line opens it. */
export function ImageLine({ label, url }: { label: string; url?: string }) {
    const p = usePalette();
    const line = (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
            <ImageIcon size={15} color={p.fg3} strokeWidth={2} />
            <T v="small" tone={url ? "accentText" : "fg3"} numberOfLines={1} style={{ flexShrink: 1 }}>
                {label}
            </T>
        </View>
    );
    if (!url)
        return (
            <View accessible accessibilityLabel={`${label} couldn't be shown`} style={{ alignSelf: "flex-start", maxWidth: "100%" }}>
                {line}
            </View>
        );
    return (
        <Tap accessibilityRole="link" accessibilityLabel={label} onPress={() => void Linking.openURL(url)} style={{ alignSelf: "flex-start", maxWidth: "100%" }}>
            {line}
        </Tap>
    );
}

/**
 * A file the reply links to, as an image. Asked for once its link is whole (a path half written isn't a link yet),
 * and once for the reply however often it's drawn. `shots` are the reply's images in order, this one the `n`th: the
 * viewer steps through those that came.
 */
export function ReplyImage({ src, path, label, shots, n }: { src: { sessionKey: string; reply: string }; path: string; label: string; shots: readonly string[]; n: number }) {
    const p = usePalette();
    const { machineId, sessionId } = splitKey(src.sessionKey);
    const machine = machineById(machineId);
    const phase = useMachinePhase(machine);
    const [pic, setPic] = useState<Pic | null | undefined>(() => (machine ? replyPicNow(machine, sessionId, src.reply, path) : undefined));
    // Asked, and the machine couldn't be (or it wasn't there to ask): its name shows until it's read.
    const [away, setAway] = useState(false);
    const [again, setAgain] = useState(0);
    const open = phase === "open";
    // Its name shown for want of the machine stays until the image comes, rather than giving way to a place for it first.
    const reaching = open || phase === "connecting";
    useEffect(() => {
        if (!reaching) setAway(true);
    }, [reaching]);
    useEffect(() => {
        if (!machine || pic !== undefined || !open) return;
        let on = true;
        let wait: ReturnType<typeof setTimeout> | undefined;
        replyPic(machine, sessionId, src.reply, path).then(
            (got) => on && setPic(got),
            () => {
                if (!on) return;
                setAway(true);
                // Just reconnected, the session may not be open there yet: asked again in a moment, twice at most.
                if (again < 2) wait = setTimeout(() => setAgain((x) => x + 1), 1500);
            },
        );
        return () => {
            on = false;
            if (wait) clearTimeout(wait);
        };
    }, [open, again]);

    if (pic) {
        const view = () => {
            if (!machine) return;
            const all = shots.map((s) => replyPicNow(machine, sessionId, src.reply, s));
            viewPics(
                all.filter((x): x is Pic => !!x),
                all.slice(0, n).filter(Boolean).length,
            );
        };
        return <Shown pic={pic} path={path} label={label} onPress={view} />;
    }
    // Its place while it's asked for, or while the machine is still being reached for the first time.
    if (machine && pic === undefined && !away && reaching)
        return (
            <Frame ratio={WAITING} widest={TALLEST * WAITING}>
                <View accessible accessibilityLabel={label} style={[well(p), { flex: 1 }]} />
            </Frame>
        );
    return <ImageLine label={label} />;
}

const well = (p: Palette) => ({ borderRadius: radius.well, overflow: "hidden" as const, backgroundColor: p.well, borderWidth: hairline, borderColor: p.wellStroke });

/**
 * As wide as the reply, no wider than `widest`, `ratio` its shape. Two boxes: Yoga works out one box's height from
 * its width before its widest is applied, so a single box would be the reply's width tall.
 */
function Frame({ ratio, widest, children }: { ratio: number; widest?: number; children: React.ReactNode }) {
    return (
        <View style={{ alignSelf: "flex-start", width: "100%", maxWidth: widest }}>
            <View style={{ width: "100%", aspectRatio: ratio }}>{children}</View>
        </View>
    );
}

function Shown({ pic, path, label, onPress }: { pic: Pic; path: string; label: string; onPress: () => void }) {
    const p = usePalette();
    // A JPEG whose header didn't say: its size once it's decoded, drawn in a screen's shape until then.
    const [decoded, setDecoded] = useState<Size>();
    const size = pic.size ?? decoded;
    const ratio = size ? size.width / size.height : WAITING;
    // Never wider than it is (a 2× screenshot, shot@2x.png, as wide as the page it shows, as on the desktop), nor taller than TALLEST.
    const widest = size ? Math.min(size.width / pathScale(path), TALLEST * ratio) : undefined;
    const source = useMemo(() => ({ uri: pic.uri }), [pic.uri]);
    return (
        <Frame ratio={ratio} widest={widest ?? TALLEST * WAITING}>
            <Tap accessibilityRole="imagebutton" accessibilityLabel={label} onPress={onPress} style={[well(p), { flex: 1 }]}>
                <Image
                    source={source}
                    style={StyleSheet.absoluteFill}
                    resizeMode="contain"
                    accessibilityIgnoresInvertColors
                    onLoad={
                        size
                            ? undefined
                            : (e) => {
                                  const s = e.nativeEvent.source;
                                  if (s?.width && s.height) setDecoded({ width: s.width, height: s.height });
                              }
                    }
                />
            </Tap>
        </Frame>
    );
}
