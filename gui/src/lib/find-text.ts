import { createFindText } from "../../../src/transcript/find-text";
import { decodeHTML } from "./entity-decoder";

export { MAX_MATCHES, type FindMatch } from "../../../src/transcript/find-text";
export const { findParts, findMatches, plain } = createFindText(decodeHTML);
