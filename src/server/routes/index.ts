import type { FeatureRoute } from "./types.js";
import { handle as chat } from "./chat.js";
import { handle as discover } from "./discover.js";
import { handle as report } from "./report.js";

/** Feature routes tried in order after the core routes. */
export const FEATURE_ROUTES: FeatureRoute[] = [chat, discover, report];
