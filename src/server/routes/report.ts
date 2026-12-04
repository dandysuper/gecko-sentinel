import { isSolanaAddress } from "../../solana/client.js";
import { HttpError } from "../http.js";
import type { FeatureRoute } from "./types.js";

/**
 * Shareable verdict report short-link route:
 *   GET / HEAD /r/<mint> -> 302 redirect to /report?mint=<mint>
 * Validates <mint> as a base58 Solana address and returns 400 on invalid input.
 */
export const handle: FeatureRoute = async (_ctx, req, res, u) => {
  const method = req.method ?? "GET";
  if ((method !== "GET" && method !== "HEAD") || !u.pathname.startsWith("/r/")) {
    return false;
  }

  const raw = u.pathname.slice(3);
  if (!raw || raw.includes("/") || !isSolanaAddress(raw)) {
    throw new HttpError(400, "mint must be a valid Solana address");
  }

  res.writeHead(302, {
    location: `/report?mint=${raw}`,
    "cache-control": "no-store",
  });
  res.end();
  return true;
};
