// GitHub accounts' pictures (a plugin's maker, a pull request's author), fetched by the server once per account: the
// page loads no outside images itself.
import { rpc } from "../state/app";

const logos = new Map<string, Promise<string | undefined>>();
export function logoFor(owner: string): Promise<string | undefined> {
    let hit = logos.get(owner);
    if (!hit) {
        // Only a logo is kept here. Without one (none, GitHub busy, offline) it's asked again the next time the
        // page shows it, and the server answers an account without an avatar from its own memory.
        hit = rpc.call("plugins.logo", { owner }).then(
            (l) => (l ? `data:${l.mediaType};base64,${l.data}` : undefined),
            () => undefined,
        );
        void hit.then((src) => src || logos.delete(owner));
        logos.set(owner, hit);
    }
    return hit;
}
