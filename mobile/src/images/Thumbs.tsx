// Images in the conversation as thumbnails that open the viewer: those sent
// with a message (over its bubble, as on the desktop), and those a call's
// result brought (in its details, and at the end of its run's line and its
// row, as on the desktop). Each keeps its place while it comes.

import { memo, useEffect, useState } from "react";
import { Image, ScrollView, View } from "react-native";
import type { ToolBlock, Turn } from "@shared/protocol";
import { toolLabel } from "../../../gui/src/lib/tool-words";
import { machineById, splitKey } from "../state/app";
import { usePhase } from "../sessions/MachinesPill";
import type { Machine, Phase } from "../state/machine";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { promptPics, promptPicsNow, toolPic, toolPicNow, viewPics, viewToolPics, type Pic } from "./images";

/** A thumbnail's width at this height, from the image's own size when it's known. */
function widthOf(size: [number, number] | undefined, height: number): number {
    if (!size || !size[0] || !size[1]) return height;
    return Math.round(Math.max(height * 0.6, Math.min(height * 2, (height * size[0]) / size[1])));
}

function Thumb({ pic, width, height, label, onPress }: { pic?: Pic; width: number; height: number; label: string; onPress: () => void }) {
    const p = usePalette();
    const box = { width, height, borderRadius: 14, overflow: "hidden" as const, backgroundColor: p.bubble, borderWidth: hairline, borderColor: p.line };
    if (!pic) return <View style={box} />;
    return (
        <Tap accessibilityRole="imagebutton" accessibilityLabel={label} onPress={onPress} style={box}>
            <Image source={{ uri: pic.uri }} style={{ width, height }} resizeMode="cover" />
        </Tap>
    );
}

/** The images sent with a message, over its bubble. Not to be had (gone, or the machine not there): how many there were. */
export const PromptPics = memo(function PromptPics({ sessionKey, turn }: { sessionKey: string; turn: Turn }) {
    const pr = turn.prompt!;
    const { machineId, sessionId } = splitKey(sessionKey);
    const machine = machineById(machineId);
    const count = pr.images ?? 0;
    const [pics, setPics] = useState<Pic[] | null | undefined>(() => (machine && pr.imagesKey ? promptPicsNow(machine, sessionId, pr.imagesKey) : undefined));
    const online = useOnline(machine);
    useEffect(() => {
        if (!machine || !turn.pos || !pr.imagesKey || pics) return;
        let on = true;
        promptPics(machine, sessionId, turn.pos, pr.imagesKey).then(
            (got) => on && setPics(got.length ? got : null),
            () => on && setPics(null),
        );
        return () => {
            on = false;
        };
    }, [pr.imagesKey, online]);
    if (pics === null || !machine)
        return (
            <T v="meta" tone="fg3" style={{ alignSelf: "flex-end" }}>
                {`${count} image${count > 1 ? "s" : ""}`}
            </T>
        );
    const height = count > 2 ? 64 : 96;
    return (
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 6, alignSelf: "flex-end", maxWidth: "85%" }}>
            {Array.from({ length: pics ? pics.length : count }, (_, i) => (
                <Thumb key={i} pic={pics?.[i]} width={widthOf(pr.imageSizes?.[i], height)} height={height} label={`Image ${i + 1}`} onPress={() => pics && viewPics(pics, i)} />
            ))}
        </View>
    );
});

/** Whether the machine is connected: a fetch that failed for want of it is tried again once it is. */
function useOnline(m: Machine | undefined): boolean {
    return useMachinePhase(m) === "open";
}

/** Where the link to the machine is ("off" for one that isn't there). */
export function useMachinePhase(m: Machine | undefined): Phase {
    // Hooks can't be skipped for a machine that isn't there: an idle stand-in.
    return usePhase(m ?? IDLE);
}

const IDLE = { status: { subscribe: () => () => undefined, get: () => ({ phase: "off" as const, attempt: 0 }) } } as unknown as Machine;

/** The images a call's result brought, in its details: each as it comes; one that's gone leaves no gap. */
export function ToolPics({ sessionKey, t }: { sessionKey: string; t: ToolBlock }) {
    const keys = t.imageKeys ?? [];
    const { machineId, sessionId } = splitKey(sessionKey);
    const machine = machineById(machineId);
    const online = useOnline(machine);
    const [pics, setPics] = useState<(Pic | null | undefined)[]>(() => keys.map((k) => (machine ? toolPicNow(machine, sessionId, k) : undefined)));
    useEffect(() => {
        if (!machine) return;
        let on = true;
        keys.forEach((k, i) => {
            if (pics[i]) return;
            toolPic(machine, sessionId, k).then(
                (pic) => on && setPics((now) => now.map((x, j) => (j === i ? pic : x))),
                () => on && setPics((now) => now.map((x, j) => (j === i ? null : x))),
            );
        });
        return () => {
            on = false;
        };
    }, [keys.join(), online]);
    const shown = pics.filter((x): x is Pic => !!x);
    if (!keys.length || pics.every((x) => x === null)) return null;
    const height = 120;
    return (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }} style={{ marginHorizontal: -20 }}>
            <View style={{ width: 12 }} />
            {pics.map((pic, i) =>
                pic === null ? null : <Thumb key={keys[i]} pic={pic} width={height} height={height} label={`Image ${i + 1}`} onPress={() => pic && viewPics(shown, shown.indexOf(pic))} />,
            )}
            <View style={{ width: 12 }} />
        </ScrollView>
    );
}

/** The name an image a call brought goes by: its file's, else "Image" (as on the desktop). */
const imageName = (t: ToolBlock) => toolLabel(t).arg?.split("/").pop() || "Image";

/** Opens the viewer on the images a call's result brought, at `index`; when none can be had, `otherwise`. */
export function viewCallPics(sessionKey: string, t: ToolBlock, index: number, otherwise?: () => void) {
    const { machineId, sessionId } = splitKey(sessionKey);
    const machine = machineById(machineId);
    if (machine) viewToolPics(machine, sessionId, t.imageKeys ?? [], index, otherwise);
    else otherwise?.();
}

const RUN_W = 42;
const RUN_H = 28;

/**
 * What a run's calls looked at (a screenshot, an image read), the first three, at the end of its line or a call's
 * row: each opens the viewer on its call's images. Its place is kept while it comes; one that's gone leaves none.
 */
export function RunPics({ sessionKey, tools }: { sessionKey: string; tools: readonly ToolBlock[] }) {
    const looked = tools.flatMap((t) => (t.imageKeys ?? []).map((key, index) => ({ t, key, index }))).slice(0, 3);
    if (!looked.length) return null;
    return (
        <View style={{ flexDirection: "row", gap: 4 }}>
            {looked.map((l) => (
                <RunThumb key={`${l.t.id}:${l.index}`} sessionKey={sessionKey} t={l.t} imageKey={l.key} index={l.index} />
            ))}
        </View>
    );
}

function RunThumb({ sessionKey, t, imageKey, index }: { sessionKey: string; t: ToolBlock; imageKey: string; index: number }) {
    const p = usePalette();
    const { machineId, sessionId } = splitKey(sessionKey);
    const machine = machineById(machineId);
    const online = useOnline(machine);
    const [pic, setPic] = useState<Pic | null | undefined>(() => (machine ? toolPicNow(machine, sessionId, imageKey) : undefined));
    useEffect(() => {
        if (!machine || pic) return;
        let on = true;
        toolPic(machine, sessionId, imageKey).then(
            (got) => on && setPic(got),
            () => on && setPic(null),
        );
        return () => {
            on = false;
        };
    }, [imageKey, online]);
    if (pic === null) return null;
    if (!pic) return <View style={{ width: RUN_W, height: RUN_H }} />;
    const name = imageName(t);
    return (
        <Tap
            accessibilityRole="imagebutton"
            accessibilityLabel={`View ${(t.imageKeys?.length ?? 0) > 1 ? `${name} (${index + 1})` : name}`}
            hitSlop={{ top: 8, bottom: 8 }}
            onPress={() => viewCallPics(sessionKey, t, index)}
            style={{ width: RUN_W, height: RUN_H, borderRadius: 6, overflow: "hidden", backgroundColor: p.well, borderWidth: hairline, borderColor: p.line }}
        >
            <Image source={{ uri: pic.uri }} style={{ width: RUN_W, height: RUN_H }} resizeMode="cover" />
        </Tap>
    );
}
