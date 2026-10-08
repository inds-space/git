// Builds the single-page app (web/src) into public/ for Workers Static Assets.
//   node web/build.ts            production build
//   node web/build.ts --watch    rebuild on change (local development)

import { context, type BuildOptions } from "esbuild";
import { cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const out = join(root, "public");
const watch = process.argv.includes("--watch");
const AUTH_ORIGIN = process.env.AUTH_ORIGIN ?? "https://auth.inds.space";

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  // README images may live anywhere; they never carry credentials.
  "img-src 'self' data: https:",
  "media-src 'self'",
  `connect-src 'self' ${AUTH_ORIGIN}`,
  "font-src 'self'",
  "manifest-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join("; ");

const HEADERS = `/*
  Content-Security-Policy: ${CSP}
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
  Cross-Origin-Opener-Policy: same-origin

/assets/*
  Cache-Control: public, max-age=31536000, immutable
`;

function html(css: string, js: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#0f1218">
<meta name="description" content="Git hosting on Cloudflare for people and agents.">
<title>IND's Space Git</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/${css}">
<link rel="modulepreload" href="/assets/${js}">
<script type="module" src="/assets/${js}"></script>
</head>
<body>
<div id="app"></div>
<noscript>Turn on JavaScript to use IND's Space Git. Git itself works without it: <code>git clone https://git.inds.space/OWNER/REPO.git</code></noscript>
</body>
</html>
`;
}

const options: BuildOptions = {
  absWorkingDir: root,
  entryPoints: { app: "web/src/main.tsx", styles: "web/src/styles/app.css" },
  outdir: join(out, "assets"),
  entryNames: "[name]-[hash]",
  chunkNames: "chunk-[hash]",
  assetNames: "[name]-[hash]",
  bundle: true,
  splitting: true,
  format: "esm",
  target: "es2022",
  minify: !watch,
  sourcemap: watch ? "inline" : false,
  jsx: "automatic",
  jsxImportSource: "preact",
  metafile: true,
  legalComments: "none",
  define: { __AUTH_ORIGIN__: JSON.stringify(AUTH_ORIGIN), "process.env.NODE_ENV": JSON.stringify(watch ? "development" : "production") },
  plugins: [{
    name: "pages",
    setup(build) {
      build.onStart(async () => {
        await mkdir(out, { recursive: true });
        for (const entry of await readdir(out)) await rm(join(out, entry), { recursive: true, force: true });
      });
      build.onEnd(async (result) => {
        if (result.errors.length || !result.metafile) return;
        const outputs = Object.entries(result.metafile.outputs);
        const file = (entry: string) => outputs.find(([, meta]) => meta.entryPoint === entry)?.[0].split("/").pop();
        const js = file("web/src/main.tsx");
        const css = file("web/src/styles/app.css");
        if (!js || !css) throw new Error("missing build outputs");
        await writeFile(join(out, "index.html"), html(css, js));
        await writeFile(join(out, "_headers"), HEADERS);
        await cp(join(root, "web/static"), out, { recursive: true });
        const bytes = outputs.reduce((total, [, meta]) => total + meta.bytes, 0);
        console.log(`web: ${(bytes / 1024).toFixed(0)} KiB in ${outputs.length} files`);
      });
    },
  }],
};

const ctx = await context(options);
if (watch) {
  await ctx.watch();
  console.log("web: watching for changes");
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
