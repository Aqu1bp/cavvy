// How the phone looks: as the system does, or always light or dark. The phone's
// own setting, kept on it; every screen reads it through useColorScheme().

import { Appearance } from "react-native";
import { readJson, writeJson } from "./persist";
import { Store } from "./store";

export type Look = "system" | "light" | "dark";

export const LOOKS: { id: Look; label: string }[] = [
    { id: "system", label: "System" },
    { id: "light", label: "Light" },
    { id: "dark", label: "Dark" },
];

export const look = new Store<Look>(readJson<Look>("appearance", "system"));

const apply = (l: Look) => Appearance.setColorScheme(l === "system" ? "auto" : l);

// Before the first screen draws: the app opens in the look chosen.
if (look.get() !== "system") apply(look.get());

look.subscribe(() => {
    apply(look.get());
    writeJson("appearance", look.get(), true);
});
