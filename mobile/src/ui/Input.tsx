// React Native's text field, in Geist. A field doesn't take the app's type from anywhere, so every one comes through
// here; otherwise it is the plain one, and stays uncontrolled (callers pass no `value`).

import type { ComponentProps, ComponentRef, Ref } from "react";
import { StyleSheet, TextInput as RNTextInput, type TextStyle } from "react-native";
import { isMono, monoFace, uiFace } from "./theme";

export function TextInput({ style, ref, ...rest }: Omit<ComponentProps<typeof RNTextInput>, "ref"> & { ref?: Ref<ComponentRef<typeof RNTextInput>> }) {
    const flat: TextStyle = style ? (StyleSheet.flatten(style) ?? {}) : {};
    const face = isMono(flat.fontFamily) ? monoFace(flat.fontWeight) : uiFace(flat.fontWeight);
    return <RNTextInput ref={ref} {...rest} style={[style, { fontFamily: face }]} />;
}
