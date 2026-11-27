// The phone's keyboard for what isn't a text box: a terminal, a page, a simulator. An input nobody sees takes what's
// typed, and what changed in it becomes text typed, characters deleted, or Return. Autocorrect and the like are off:
// what's typed is what goes.

import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { TextInput } from "react-native";
import { usePalette } from "../ui/theme";
import { heldBefore, plainText, typedSince } from "./typing";

export interface KeyCatcherHandle {
    focus(): void;
    blur(): void;
    toggle(): void;
    focused(): boolean;
}

export interface KeyCatcherProps {
    onText: (text: string) => void;
    /** Characters deleted (Backspace), however many. */
    onDelete: (count: number) => void;
    onEnter: () => void;
    onFocusChange?: (focused: boolean) => void;
    label: string;
}

/**
 * Past this, what the input holds (it's never shown) is let go of, once typing has paused for QUIET ms, or when the
 * keyboard goes. Never while keys come: a key on its way as the input empties is lost, and nothing says so.
 */
const HOLD = 4000;
const QUIET = 2000;


export const KeyCatcher = forwardRef<KeyCatcherHandle, KeyCatcherProps>(function KeyCatcher({ onText, onDelete, onEnter, onFocusChange, label }, ref) {
    const p = usePalette();
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    /** What the input holds, as last seen. */
    const held = useRef("");
    /**
     * What it held when it was last told to empty. The native input drops a clear that comes while a key's change is
     * still on its way (it counts changes, and the count it's given is a render behind), so whether it emptied is only
     * known from what it says next: what it had then, and more, or only what was typed since.
     */
    const clearing = useRef<string | undefined>(undefined);
    const isFocused = useRef(false);
    /** The last key pressed, as onKeyPress said (it comes before the change it makes). */
    const lastKey = useRef("");
    const quiet = useRef<ReturnType<typeof setTimeout>>(undefined);
    const clear = () => {
        clearTimeout(quiet.current);
        if (!held.current) return;
        clearing.current = held.current;
        input.current?.clear();
    };
    useEffect(() => () => clearTimeout(quiet.current), []);
    useImperativeHandle(ref, () => ({
        focus: () => input.current?.focus(),
        blur: () => input.current?.blur(),
        toggle: () => (isFocused.current ? input.current?.blur() : input.current?.focus()),
        focused: () => isFocused.current,
    }));
    return (
        <TextInput
            ref={input}
            accessibilityLabel={label}
            pointerEvents="none"
            style={{ position: "absolute", left: 0, top: 0, width: 1, height: 1, opacity: 0 }}
            autoCorrect={false}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            textContentType="none"
            importantForAutofill="no"
            smartInsertDelete={false}
            keyboardAppearance={p.scheme}
            returnKeyType="default"
            submitBehavior="submit"
            caretHidden
            contextMenuHidden
            onFocus={() => {
                isFocused.current = true;
                onFocusChange?.(true);
            }}
            onBlur={() => {
                isFocused.current = false;
                onFocusChange?.(false);
                // No key comes now: what it holds can go.
                clear();
            }}
            onChangeText={(next) => {
                let base = held.current;
                const before = clearing.current;
                if (before !== undefined) {
                    clearing.current = undefined;
                    base = heldBefore(before, next, lastKey.current);
                }
                const change = typedSince(base, next);
                held.current = next;
                if (change.deleted) onDelete(change.deleted);
                const typed = plainText(change.typed);
                if (typed) onText(typed);
                clearTimeout(quiet.current);
                if (next.length > HOLD) quiet.current = setTimeout(clear, QUIET);
            }}
            onKeyPress={(e) => {
                lastKey.current = e.nativeEvent.key;
                // Backspace in an empty input changes nothing in it, so only the key says it was pressed.
                if (e.nativeEvent.key === "Backspace" && (held.current === "" || clearing.current !== undefined)) onDelete(1);
            }}
            // Return goes as a key; what's held stays (emptying it now could lose the next key, see HOLD).
            onSubmitEditing={onEnter}
        />
    );
});
