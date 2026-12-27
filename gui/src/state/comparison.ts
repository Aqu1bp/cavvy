import { createRoot } from "solid-js";
import { createComparison } from "../lib/comparison";
import { app, homeDraftKey, homeOn, machinesInside, toast } from "./app";

export const comparison = createRoot(() => createComparison(homeDraftKey, () => {
    const on = homeOn();
    return on === undefined ? (app.modelsLoaded ? app.models : undefined) : machinesInside.machineModels[on];
}, (message) => toast(message, "warn")));
