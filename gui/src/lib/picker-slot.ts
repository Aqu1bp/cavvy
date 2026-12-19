// The model picker, for a part loaded after the window (a suggested task's card). Imported from such a part, the
// window's own code is split into ten more files to fetch before anything shows (measured); taken from here, none.
import type { ModelPicker } from "../components/ModelPicker";

export const pickerSlot: { ModelPicker?: typeof ModelPicker } = {};
