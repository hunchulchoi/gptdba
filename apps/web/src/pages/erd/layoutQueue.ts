import type { LayoutPatch } from "@gptdba/core";
import { createSaveQueue } from "./saveQueue";
import { mergePatch } from "./useLayoutSaver";

/** Shared by every mount of a diagram: layout saves of one diagram never overlap, even across tab switches. */
export const layoutQueue = createSaveQueue<LayoutPatch>(mergePatch);
