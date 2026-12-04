// How hard a model thinks, as one choice among the levels it takes: a segmented control, a stop per level. It applies
// as it's tapped.

import type { EffortLevel } from "@shared/protocol";
import type { Effort } from "../../../gui/src/lib/effort";
import { Segmented } from "../ui/Segmented";

/** Names that fit five across a phone. */
const SHORT: Partial<Record<EffortLevel, string>> = { medium: "Med", xhigh: "X-high" };

export function EffortSlider({ levels, value, onChange }: { levels: Effort[]; value?: EffortLevel; onChange: (id: EffortLevel) => void }) {
    const tight = levels.length > 4;
    return <Segmented label="Effort" value={value} onChange={onChange} options={levels.map((l) => ({ value: l.id, label: tight ? (SHORT[l.id] ?? l.label) : l.label, a11y: l.label }))} />;
}
