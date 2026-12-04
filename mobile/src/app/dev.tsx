// cavvy://dev?url=ws://127.0.0.1:<port>/ws&token=<token>: a Cavvy the simulator reaches on the Mac's own loopback,
// for building the app against `bun run gui:demo`. Not offered anywhere in the app, and taken only by a development
// build (or one made with EXPO_PUBLIC_DEV_LINK=1): in an app people use, any link could add a "machine" that's
// another app on the phone.

const TAKEN = __DEV__ || process.env.EXPO_PUBLIC_DEV_LINK === "1";

import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { saveMachine } from "../state/registry";

export default function Dev() {
    const { url, token, name } = useLocalSearchParams<{ url?: string; token?: string; name?: string }>();
    useEffect(() => {
        const back = () => (router.canGoBack() ? router.back() : router.replace("/"));
        if (!TAKEN || !url || !/^ws:\/\/(127\.0\.0\.1|localhost):\d+\/ws$/.test(url)) return back();
        void saveMachine({ kind: "dev", id: "dev", name: name || "Dev", url }, token ?? "").then(back);
    }, [url, token, name]);
    return null;
}
