// An image, whole, over everything: pinch to look closer, swipe to the next of
// the same message or call, × to go back.

import { useEffect, useState } from "react";
import { FlatList, Image, ScrollView, useWindowDimensions, View } from "react-native";
import { router } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { viewing, type Pic } from "../images/images";
import { useStore } from "../state/store";
import { markShown } from "../ui/perf";
import { Pane, Round, ROUND } from "../ui/Round";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";
import { X } from "../ui/icons";

export default function ImageViewer() {
    const p = usePalette();
    const shown = useStore(viewing);
    const insets = useSafeAreaInsets();
    const { width, height } = useWindowDimensions();
    const [at, setAt] = useState(shown?.index ?? 0);
    useEffect(() => markShown("image"), []);
    if (!shown) return <View style={{ flex: 1, backgroundColor: "#000" }} />;
    const many = shown.pics.length > 1;
    return (
        <View style={{ flex: 1, backgroundColor: "#000" }}>
            <StatusBar style="light" />
            <FlatList
                data={shown.pics}
                horizontal
                pagingEnabled
                showsHorizontalScrollIndicator={false}
                initialScrollIndex={shown.index}
                getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
                keyExtractor={(_, i) => String(i)}
                onMomentumScrollEnd={(e) => setAt(Math.round(e.nativeEvent.contentOffset.x / width))}
                renderItem={({ item }) => <Page pic={item} width={width} height={height} />}
                windowSize={3}
                initialNumToRender={1}
            />
            <View pointerEvents="box-none" style={{ position: "absolute", top: insets.top + 4, left: 8, right: 8, flexDirection: "row", alignItems: "center" }}>
                <Round float accessibilityLabel="Close" onPress={() => router.back()}>
                    <X size={22} color={p.fg} strokeWidth={2} />
                </Round>
                {/* Which of them, on glass as Close is: it sits over the image's own top. */}
                {many ? (
                    <View pointerEvents="none" style={{ flex: 1, alignItems: "center", marginRight: ROUND }}>
                        <View style={{ height: 34, paddingHorizontal: 14, borderRadius: 17, justifyContent: "center" }}>
                            <Pane radius={17} />
                            <T v="meta" weight="500" style={{ color: p.fg, fontVariant: ["tabular-nums"] }}>
                                {`${at + 1} of ${shown.pics.length}`}
                            </T>
                        </View>
                    </View>
                ) : null}
            </View>
        </View>
    );
}

/** One image, fitted to the screen; pinch zooms it (iOS). */
function Page({ pic, width, height }: { pic: Pic; width: number; height: number }) {
    return (
        <ScrollView
            style={{ width, height }}
            contentContainerStyle={{ width, height, alignItems: "center", justifyContent: "center" }}
            maximumZoomScale={4}
            minimumZoomScale={1}
            centerContent
            showsHorizontalScrollIndicator={false}
            showsVerticalScrollIndicator={false}
            bouncesZoom
        >
            <Image source={{ uri: pic.uri }} style={{ width, height }} resizeMode="contain" accessibilityIgnoresInvertColors />
        </ScrollView>
    );
}
