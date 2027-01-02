import { machine } from "./platform";

/** A machine of the work's, as it's named in the window: "" is the one its lead is on. */
export const machineLabel = (name: string) => name || machine || "This computer";
