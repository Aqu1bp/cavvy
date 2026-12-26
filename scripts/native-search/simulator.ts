// Keep the fixture's local sign-in alive during the Simulator test.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startMachine } from "../../test/helpers/phone-core";
import { history } from "./fixture";

const machine = await startMachine(history);
try {
    const file = join(machine.dir, "fixture.json");
    const { port, token, id } = machine;
    writeFileSync(file, JSON.stringify({ port, token, id }), { mode: 0o600 });
    const test = Bun.spawn(["bash", "scripts/native-search/iphone.sh", ...process.argv.slice(2)], {
        env: { ...process.env, CAVVY_SEARCH_FIXTURE: file }, stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = await test.exited;
} finally {
    await machine.stop();
}
