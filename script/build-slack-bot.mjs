import { build } from "esbuild";

await build({
  entryPoints: ["server/slack/bot.ts"],
  outfile: "dist/slack-bot.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
