// Keep the same isolated server alive across the two builds and all four launches.
// The shell waits for the atomic rename, then stops this process during cleanup.
import { renameSync, writeFileSync } from "node:fs";
import { startMachine } from "../../test/helpers/phone-core";
import { initProject } from "./project";
import { pagedHistory } from "./fixture";

const file = process.argv[2]!;
const machine = await startMachine(pagedHistory, { project: initProject, models: () =>
    ["Opus", "Sonnet", "Haiku"].map((name) => ({ provider: "mock", id: "mock-" + name.toLowerCase(), name: "Mock " + name })),
});
try {
    const { port, token, id, cwd } = machine;
    writeFileSync(file + ".tmp", JSON.stringify({ port, token, id, cwd }), { mode: 0o600 });
    renameSync(file + ".tmp", file);
    await new Promise<void>((resolve) => process.once("SIGTERM", () => resolve()));
} finally {
    await machine.stop();
}
