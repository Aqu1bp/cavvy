// A one-line label that may name code (`bun test`): the code in mono, without its backticks.

import { font } from "./theme";
import { T } from "./Text";

export const plain = (s: string) => s.replace(/`([^`]+)`/g, "$1");

export function Inline({ text, size = 15 }: { text: string; size?: number }) {
    const parts = text.split(/(`[^`]+`)/);
    if (parts.length === 1) return <>{text}</>;
    return (
        <>
            {parts.map((part, i) =>
                part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
                    <T key={i} style={{ fontFamily: font.mono, fontSize: size - 1 }}>
                        {part.slice(1, -1)}
                    </T>
                ) : (
                    part
                ),
            )}
        </>
    );
}
