#!/usr/bin/env node
/**
 * Bundle the official @dialectlabs/blinks React renderer into a self-hosted
 * IIFE + CSS under public/, so /blink needs no CDN and stays CSP-compatible
 * (script-src 'self'). Dial.to / Dialect hosts are currently paused.
 */
import * as esbuild from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const result = await esbuild.build({
  absWorkingDir: root,
  entryPoints: ["blink-ui/main.tsx"],
  bundle: true,
  minify: true,
  sourcemap: false,
  format: "iife",
  outfile: "public/blink.js",
  jsx: "automatic",
  platform: "browser",
  target: "es2022",
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "info",
  metafile: true,
});

const sdkCss = readFileSync(join(root, "node_modules/@dialectlabs/blinks/dist/index.css"), "utf8");
const pageCss = readFileSync(join(root, "blink-ui/page.css"), "utf8");
writeFileSync(
  join(root, "public/blink.css"),
  `/* @dialectlabs/blinks official styles, self-hosted. */\n${sdkCss}\n\n/* ApeGuard /blink preview chrome */\n${pageCss}`,
);

const jsBytes = readFileSync(join(root, "public/blink.js")).length;
const cssBytes = readFileSync(join(root, "public/blink.css")).length;
const inputs = Object.keys(result.metafile.inputs).filter((p) => !p.includes("node_modules")).sort();
console.log(`wrote public/blink.js (${jsBytes} bytes) and public/blink.css (${cssBytes} bytes)`);
console.log("app sources:", inputs.join(", "));
