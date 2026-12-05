import { useEffect, useMemo } from "react";
import { Appearance, View } from "react-native";
import { useFonts } from "expo-font";
import { LIQUID } from "../ui/Glass";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from "expo-router";
import * as SystemUI from "expo-system-ui";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { startAll } from "../state/registry";
// The look picked in Settings (light, dark or the system's), before anything draws.
import "../state/appearance";
import { Toast } from "../ui/Toast";
import { FONTS, palettes, radius, usePalette } from "../ui/theme";

startAll();
// What's behind the screens (the window): seen at their rounded corners while one slides over another, and round a
// sheet. The page's own tone, or those corners flash white.
void SystemUI.setBackgroundColorAsync(palettes[Appearance.getColorScheme() === "light" ? "light" : "dark"].base).catch(() => undefined);

export default function Root() {
    const p = usePalette();
    // Geist and Geist Mono, a file per weight. Nothing draws in a stand-in face first: the page's tone waits for them.
    const [fonts, fontsFailed] = useFonts(FONTS);
    useEffect(() => {
        void SystemUI.setBackgroundColorAsync(p.base).catch(() => undefined);
    }, [p.base]);
    // The navigator paints its theme's background behind every screen: the page's tone, not its light grey default.
    const theme = useMemo(() => {
        const base = p.scheme === "dark" ? DarkTheme : DefaultTheme;
        return {
            ...base,
            colors: {
                ...base.colors,
                background: p.base,
                card: p.sheet,
                text: p.fg,
                border: p.line,
                primary: p.accent,
            },
        };
    }, [p]);
    const sheet = {
        presentation: "formSheet" as const,
        sheetAllowedDetents: "fitToContents" as const,
        sheetGrabberVisible: true,
        sheetCornerRadius: radius.sheet,
        // With iOS's glass, a sheet that fits what it holds is the system's own material: nothing painted over it.
        contentStyle: { backgroundColor: LIQUID ? "transparent" : p.sheet },
    };
    /** A tall sheet, that scrolls under a header: solid, as iOS has a sheet pulled up to its full height. */
    const tall = { ...sheet, contentStyle: { backgroundColor: p.sheet } };
    if (!fonts && !fontsFailed) return <View style={{ flex: 1, backgroundColor: p.base }} />;
    return (
        <GestureHandlerRootView style={{ flex: 1, backgroundColor: p.base }}>
            <KeyboardProvider>
                <StatusBar style={p.scheme === "dark" ? "light" : "dark"} />
                <ThemeProvider value={theme}>
                    <Stack
                        screenOptions={{
                            headerShown: false,
                            contentStyle: { backgroundColor: p.base },
                            animation: "default",
                            // On iOS each screen sets the status bar (the StatusBar above doesn't reach it), and on
                            // its own it follows the system's look, not the one picked in Settings.
                            statusBarStyle: p.scheme === "dark" ? "light" : "dark",
                        }}
                    >
                        <Stack.Screen name="index" />
                        <Stack.Screen name="session/[key]" />
                        <Stack.Screen name="new" />
                        <Stack.Screen name="pick" options={sheet} />
                        <Stack.Screen name="menu" options={{ ...tall, sheetAllowedDetents: [0.62, 1] }} />
                        <Stack.Screen name="terminal" />
                        <Stack.Screen name="browser" />
                        <Stack.Screen name="simulator" />
                        <Stack.Screen name="compare" />
                        <Stack.Screen name="mcp" options={{ ...tall, sheetAllowedDetents: [0.7, 1] }} />
                        <Stack.Screen name="secrets" options={sheet} />
                        <Stack.Screen name="agents" options={{ ...tall, sheetAllowedDetents: [0.6, 1] }} />
                        <Stack.Screen name="agent" />
                        <Stack.Screen name="background" options={{ ...tall, sheetAllowedDetents: [0.6, 1] }} />
                        <Stack.Screen name="scripts" options={{ ...tall, sheetAllowedDetents: [0.6, 1] }} />
                        <Stack.Screen name="script" options={sheet} />
                        <Stack.Screen name="image" options={{ presentation: "fullScreenModal", animation: "fade" }} />
                        {/* A session's plan, goal and schedules. */}
                        <Stack.Screen name="plan" options={{ ...tall, sheetAllowedDetents: [0.7, 1] }} />
                        <Stack.Screen name="plan-form" options={sheet} />
                        <Stack.Screen name="goal" options={sheet} />
                        <Stack.Screen name="snooze" options={sheet} />
                        <Stack.Screen name="schedules" options={{ ...tall, sheetAllowedDetents: [0.5, 1] }} />
                        <Stack.Screen name="loop" options={sheet} />
                        <Stack.Screen name="changes" />
                        <Stack.Screen name="diff" options={{ presentation: "fullScreenModal" }} />
                        <Stack.Screen name="commit" options={{ ...tall, sheetAllowedDetents: [0.86] }} />
                        <Stack.Screen name="publish" options={{ ...tall, sheetAllowedDetents: [0.86] }} />
                        <Stack.Screen name="worktree" options={sheet} />
                        {/* Settings: its screens push; these are its sheets. */}
                        <Stack.Screen name="settings/choose" options={sheet} />
                        <Stack.Screen name="settings/models" options={{ ...tall, sheetAllowedDetents: [0.86] }} />
                        <Stack.Screen name="settings/key" options={sheet} />
                        <Stack.Screen name="settings/account" options={sheet} />
                        <Stack.Screen name="settings/plugin" options={{ ...tall, sheetAllowedDetents: [0.6, 1] }} />
                        <Stack.Screen name="settings/server" options={sheet} />
                        <Stack.Screen name="settings/server-add" options={sheet} />
                        <Stack.Screen name="settings/pair" options={sheet} />
                        <Stack.Screen name="settings/folder" options={{ ...tall, sheetAllowedDetents: [0.6, 1] }} />
                        <Stack.Screen name="rewind" options={{ ...tall, sheetAllowedDetents: [0.86] }} />
                        <Stack.Screen name="account" options={sheet} />
                        <Stack.Screen name="prompt-actions" options={sheet} />
                        <Stack.Screen name="machine" options={sheet} />
                        <Stack.Screen name="machines" options={sheet} />
                        <Stack.Screen name="add" options={sheet} />
                        <Stack.Screen name="model" options={{ ...tall, sheetAllowedDetents: [0.86] }} />
                        <Stack.Screen name="folder" options={{ ...tall, sheetAllowedDetents: [0.6, 1] }} />
                        <Stack.Screen name="archived" options={{ ...tall, sheetAllowedDetents: [0.6, 1] }} />
                        <Stack.Screen name="work" options={{ ...tall, sheetAllowedDetents: [0.55, 1] }} />
                        <Stack.Screen name="tool" options={{ ...tall, sheetAllowedDetents: [0.55, 1] }} />
                        <Stack.Screen name="pair" options={{ presentation: "fullScreenModal", animation: "fade" }} />
                        <Stack.Screen name="dev" options={{ animation: "none" }} />
                    </Stack>
                </ThemeProvider>
                <Toast />
            </KeyboardProvider>
        </GestureHandlerRootView>
    );
}
