// React Native's text field, in Geist. A field doesn't take the app's type from anywhere, so every one comes through
// here; otherwise it is the plain one, and stays uncontrolled (callers pass no `value`).

import type { ComponentProps, ComponentRef, Ref } from "react";
import { StyleSheet, TextInput as RNTextInput, type TextStyle } from "react-native";
import { hairline, isMono, monoFace, radius, uiFace, type Palette } from "./theme";

/** A field on a sheet or a page: the page's tone inside, an edge round it. One line is 48 tall; more grow from that. */
export const field = (p: Palette) => ({ color: p.fg, fontSize: 16, minHeight: 48, paddingHorizontal: 14, borderRadius: radius.control, backgroundColor: p.base, borderWidth: hairline, borderColor: p.lineStrong }) as const;
/** The same for a field of several lines. */
export const area = (p: Palette) => ({ ...field(p), lineHeight: 22, paddingTop: 12, paddingBottom: 12, textAlignVertical: "top" }) as const;

export function TextInput({ style, ref, ...rest }: Omit<ComponentProps<typeof RNTextInput>, "ref"> & { ref?: Ref<ComponentRef<typeof RNTextInput>> }) {
    const flat: TextStyle = style ? (StyleSheet.flatten(style) ?? {}) : {};
    const face = isMono(flat.fontFamily) ? monoFace(flat.fontWeight) : uiFace(flat.fontWeight);
    return <RNTextInput ref={ref} {...rest} style={[style, { fontFamily: face }]} />;
}
