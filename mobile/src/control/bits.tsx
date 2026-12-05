// What a sheet of this area shows while it waits, or instead of what it lists: a quiet spinner (only once it's been a
// while), or one short line, with a way out when there is one.

import { useEffect, useState } from "react";
import { View } from "react-native";
import { Loading } from "../ui/Loading";
import { Button } from "../ui/Button";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";

/** A spinner that shows only if the wait goes on. */
export function Late({ ms = 350 }: { ms?: number }) {
    const p = usePalette();
    const [shown, setShown] = useState(false);
    useEffect(() => {
        const t = setTimeout(() => setShown(true), ms);
        return () => clearTimeout(t);
    }, [ms]);
    return <View style={{ height: 64, alignItems: "center", justifyContent: "center" }}>{shown ? <Loading color={p.fg3} /> : null}</View>;
}

/** One line in place of a list; `action`: what to do about it. */
export function Note({ text, action }: { text: string; action?: { label: string; run: () => void } }) {
    return (
        <View style={{ paddingHorizontal: 20, paddingVertical: 16, gap: 14, alignItems: "flex-start" }}>
            <T v="small" tone="fg3">
                {text}
            </T>
            {action ? <Button label={action.label} onPress={action.run} /> : null}
        </View>
    );
}
