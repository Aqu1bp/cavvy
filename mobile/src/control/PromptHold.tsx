// One of your messages in the conversation, held: its sheet (copy it, fork from here, rewind to here).

import { Pressable, type StyleProp, type ViewStyle } from "react-native";
import { router } from "expo-router";
import * as Haptics from "expo-haptics";

export function PromptHold({ sessionKey, turnId, style, children }: { sessionKey: string; turnId: string; style?: StyleProp<ViewStyle>; children: React.ReactNode }) {
    // Nothing to act on in a message just sent (shown before the machine has it, under the phone's own id) or in a
    // sub-agent's instructions (shown as its prompt): neither can be forked or rewound.
    const held = !turnId.startsWith("sent-") && !turnId.startsWith("agent:");
    return (
        <Pressable
            style={style}
            disabled={!held}
            delayLongPress={350}
            accessibilityHint={held ? "Copy, fork or rewind" : undefined}
            onLongPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
                router.push({ pathname: "/prompt-actions", params: { key: sessionKey, turn: turnId } });
            }}
        >
            {children}
        </Pressable>
    );
}
