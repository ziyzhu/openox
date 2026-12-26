import { build, type BuildResult } from "esbuild";
import { access, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import appPackage from "../package.json" with { type: "json" };
import agentPackage from "../../../packages/agent/package.json" with { type: "json" };

const root = dirname(import.meta.dirname);
const require = createRequire(import.meta.url);
const agentRequire = createRequire(join(root, "../../packages/agent/package.json"));
const pdfPackage = dirname(require.resolve("pdfjs-dist/package.json"));
export const output = join(root, "dist", "app");

async function bundlePDF() {
  const folder = join(output, "pdfjs");
  await mkdir(folder, { recursive: true });
  await Promise.all([
    ...["pdf.mjs", "pdf.worker.mjs"].map(name => cp(join(pdfPackage, "legacy", "build", name), join(folder, name))),
    ...["LICENSE", "cmaps", "standard_fonts", "wasm"].map(name => cp(join(pdfPackage, name), join(folder, name), { recursive: true })),
  ]);
}

async function writeNotices(results: BuildResult[]) {
  const inputs = results.flatMap(result => Object.keys(result.metafile!.inputs));
  const folders = new Set(inputs.flatMap(input => resolve(root, input).match(/^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+(?=[\\/])/)?.[0] ?? []));
  const agentPackages = Object.keys(agentPackage.dependencies).filter(name => !name.startsWith("@openox/")).map(name => join(root, "../../packages/agent/node_modules", name));
  const notices = new Map<string, string>();
  for (const folder of [...folders, ...agentPackages, pdfPackage]) {
    const details = JSON.parse(await readFile(join(folder, "package.json"), "utf8")) as { name: string; version: string; license?: string; author?: string | { name: string }; repository?: string | { url: string } };
    const author = typeof details.author === "string" ? details.author : details.author?.name;
    const source = typeof details.repository === "string" ? details.repository : details.repository?.url;
    const files = (await readdir(folder)).filter(name => /^(?:licen[cs]e|notice|copying)(?:[.-]|$)/i.test(name)).sort();
    const texts = await Promise.all(files.map(name => readFile(join(folder, name), "utf8")));
    notices.set(details.name + " " + details.version, [[`License: ${details.license ?? "see below"}`, author && `Copyright: ${author}`, source && `Source: ${source}`].filter(Boolean).join("\n"), ...texts.map(text => text.trim())].join("\n\n"));
  }
  const rule = "=".repeat(78);
  const intro = "OpenOx for Windows includes the open-source software listed below.\nElectron and Chromium notices are in LICENSE and LICENSES.chromium.html in the app folder.";
  const sections = [...notices].sort(([a], [b]) => a.localeCompare(b)).map(([name, text]) => `${rule}\n${name}\n${rule}\n\n${text}`);
  await writeFile(join(output, "THIRD-PARTY-NOTICES.txt"), [intro, ...sections].join("\n\n\n").replace(/\r?\n/g, "\r\n") + "\r\n");
}

export async function buildWindows() {
  const durableBundle = join(root, "../shared/Resources/PiDurable.bundle");
  await access(join(durableBundle, "harness.js")).catch(() => { throw new Error("PiDurable.bundle is missing; run bun run build:agent first"); });
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const code = Promise.all([
    build({
      absWorkingDir: root,
      entryPoints: { main: "Windows/Main/index.ts", "code-worker": "Windows/Main/code-worker.ts", "web-extraction-worker": "Windows/WebExtractionWorker.ts", "durable-worker": "Windows/DurableWorker.ts" },
      outdir: output,
      outExtension: { ".js": ".cjs" },
      bundle: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      external: ["electron"],
      alias: { linkedom: join(dirname(dirname(agentRequire.resolve("linkedom"))), "worker.js") },
      loader: { ".md": "text" },
      plugins: [{
        name: "skill-text",
        setup(build) {
          build.onLoad({ filter: /[\\/]skills[\\/].*\.js$/ }, async args => ({ contents: await readFile(args.path, "utf8"), loader: "text" }));
        },
      }],
      banner: { js: 'const __runtimeFile = require("node:url").pathToFileURL(__filename).href;' },
      define: { "import.meta.url": "__runtimeFile" },
      metafile: true,
    }),
    build({
      absWorkingDir: root, entryPoints: ["Windows/Main/preload.ts"], outfile: join(output, "preload.cjs"),
      bundle: true, format: "cjs", platform: "node", target: "node22", external: ["electron"], metafile: true,
    }),
    build({
      absWorkingDir: root, entryPoints: ["Windows/Main/browser-preload.ts"], outfile: join(output, "browser-preload.cjs"),
      bundle: true, format: "cjs", platform: "node", target: "node22", external: ["electron"], metafile: true,
    }),
    build({
      absWorkingDir: root, entryPoints: ["Windows/Main/page-preload.ts"], outfile: join(output, "page-preload.cjs"),
      bundle: true, format: "cjs", platform: "node", target: "node22", external: ["electron"], metafile: true,
    }),
    build({
      absWorkingDir: root, entryPoints: ["../../packages/protocol/src/installer.ts"], outfile: join(output, "installer-runtime.js"),
      bundle: true, format: "iife", globalName: "OpenOxInstaller", target: "es2020", metafile: true,
    }),
    build({
      absWorkingDir: root,
      entryPoints: { renderer: "Windows/Renderer/index.tsx", browser: "Windows/Renderer/browser.tsx" },
      outdir: output,
      bundle: true,
      format: "esm",
      target: "chrome140",
      jsx: "automatic",
      minify: true,
      splitting: true,
      chunkNames: "chunks/[name]-[hash]",
      assetNames: "fonts/[name]-[hash]",
      loader: { ".woff2": "file", ".xcstrings": "json" },
      metafile: true,
    }),
  ]);
  await Promise.all([
    code.then(writeNotices),
    cp(join(root, "Windows/Renderer/index.html"), join(output, "index.html")),
    cp(join(root, "Windows/Renderer/browser.html"), join(output, "browser.html")),
    cp(join(root, "../shared/Runtime/Canvas/CanvasSDK.js"), join(output, "canvas-sdk.js")),
    cp(join(root, "../shared/Runtime/Services/Web/ServiceActionRuntime.js"), join(output, "service-runtime.js")),
    cp(join(root, "../shared/Runtime/Services/Web/BrowserPageState.js"), join(output, "browser-page-state.js")),
    cp(join(root, "../shared/Runtime/Services/Web/BrowserEventLog.js"), join(output, "browser-event-log.js")),
    cp(join(root, "../shared/Resources/PublicSuffixList.bundle"), join(output, "public-suffix-list"), { recursive: true }),
    cp(require.resolve("quickjs-wasi/quickjs.wasm"), join(output, "quickjs.wasm")),
    cp(join(root, "../shared/Resources/OxServices.bundle"), join(output, "catalog"), { recursive: true }),
    cp(durableBundle, join(output, "PiDurable.bundle"), { recursive: true }),
    cp(join(root, "../shared/Resources/SharedAssets.xcassets/icon.temporary.imageset/icon.temporary.svg"), join(output, "temporary.svg")),
    cp(join(root, "../shared/Resources/SharedAssets.xcassets/icon.temporary.checked.imageset/icon.temporary.checked.svg"), join(output, "temporary-checked.svg")),
    cp(join(root, "Windows/Resources/desktop.ico"), join(output, "desktop.ico")),
    bundlePDF(),
    cp(join(root, "../../LICENSE"), join(output, "LICENSE")),
    cp(join(root, "Windows/Renderer/fonts/OFL-HankenGrotesk.txt"), join(output, "OFL-HankenGrotesk.txt")),
    cp(join(root, "Windows/Renderer/fonts/OFL-SplineSansMono.txt"), join(output, "OFL-SplineSansMono.txt")),
    writeFile(join(output, "package.json"), JSON.stringify({ name: "ox-desktop", productName: "Ox", version: appPackage.version, main: "main.cjs" })),
  ]);
}

if (import.meta.main) await buildWindows();
