import type { FeatureRoute } from "./types.js";

/** discover routes (feature branch fills this in). Return true when the request was handled. */
export const handle: FeatureRoute = async () => false;
