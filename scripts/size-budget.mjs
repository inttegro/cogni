import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { buildSync } from "esbuild";

const require = createRequire(import.meta.url);
const dir = "packages/client/dist/";
const manifest = JSON.parse(readFileSync("packages/client/package.json", "utf8"));
for (const name of Object.keys(manifest.exports)) {
  if (name.endsWith(".json")) continue;
  const entry = manifest.name + name.slice(1);
  const cjs = require(entry);
  const esm = await import(entry);
  assert.deepEqual(Object.keys(cjs).sort(), Object.keys(esm).sort(), entry);
}
const core =
  'export {PredictionScheduler} from "@inttegro/cogni-client";export {createBrowserPredictionSchedulerRuntime,observeBrowserPredictionEnvironment} from "@inttegro/cogni-client/browser";';
const entries = {
  core: [core, 5400],
  shadow: [
    'export {createChromePromptCandidateRanker} from "@inttegro/cogni-client/chrome-ai";',
    1600,
  ],
  learning: [
    'export {createBrowserPredictionCalibration} from "@inttegro/cogni-client/learning/browser";',
    4300,
  ],
  protocol: ['export * from "@inttegro/cogni-client/protocol";', 2900],
  next: [
    'export {NextCogniProvider,PredictiveLink} from "@inttegro/cogni-next";',
    12000,
  ],
};
for (const [name, [contents, limit]] of Object.entries(entries)) {
  const { outputFiles, metafile } = buildSync({
    stdin: { contents, resolveDir: process.cwd() },
    bundle: true,
    logLevel: "error",
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    treeShaking: true,
    external: ["react", "react-dom", "next"],
    write: false,
    metafile: true,
  });
  if (name === "core")
    assert(
      !Object.keys(Object.values(metafile.outputs)[0].inputs).some((f) =>
        /chrome-ai|learning-browser/.test(f),
      ),
    );
  const bytes = gzipSync(outputFiles[0].contents, { level: 9 }).length;
  console.log(name, bytes, "gzip bytes, budget", limit);
  if (bytes > limit) process.exitCode = 1;
}
for (const [suffix, limit] of [
  [".cjs", 95000],
  [".js", 95000],
  [".d.ts", 58000],
]) {
  const total = readdirSync(dir)
    .filter((f) => f.endsWith(suffix))
    .reduce((n, f) => n + statSync(dir + f).size, 0);
  console.log(suffix, total, "bytes, budget", limit);
  if (total > limit) process.exitCode = 1;
}
