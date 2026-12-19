import { build } from "esbuild";
import ts from "typescript";
import { copyFile, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeGuidanceSource } from "./native-guidance";

function usesNodeRuntime(text: string) {
  const source = ts.createSourceFile("bundle.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let found = false;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node.expression) && node.expression.text === "require")) found = true;
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && ts.isIdentifier(node.expression) && node.expression.text === "process") found = true;
    if (!found) ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const destination = `${root}apps/shared/Resources/PiDurable.bundle`;
const packages = { durable: "1.8.0", ai: "1.8.0", chord: "1.8.0" };
for (const [key, version] of Object.entries(packages)) {
  const name = key === "chord" ? key : `pi-${key}`;
  const metadata = await Bun.file(new URL("../package.json", import.meta.resolve(`@earendil-works/${name}`))).json();
  if (metadata.version !== version) throw new Error(`Unverified ${name} version ${metadata.version}; audit the host adapters before upgrading`);
}
const result = await build({
  absWorkingDir: root,
  entryPoints: { harness: "packages/agent/src/adapters/ios/index.ts", "harness-storage": "packages/agent/src/adapters/ios/storage-diagnostics.ts" },
  bundle: true, platform: "browser", format: "iife", globalName: "OxDurable",
  target: "es2022", minify: true, legalComments: "eof", write: false, metafile: true,
  outdir: destination,
  plugins: [{ name: "native-auth-context", setup(builder) {
    builder.onLoad({ filter: /[\\/]pi-ai[\\/]dist[\\/]auth[\\/]context\.js$/ }, async () => ({
      contents: await Bun.file(`${root}packages/agent/src/adapters/ios/auth-context.ts`).text(),
      loader: "ts", resolveDir: `${root}packages/agent`,
    }));
    builder.onLoad({ filter: /[\\/]pi-durable[\\/]dist[\\/]tools[\\/]index\.js$/ }, args => ({
      contents: 'export { createReadTool } from "./read.js"; export { createWriteTool } from "./write.js"; export { createEditTool } from "./edit.js";',
      loader: "js", resolveDir: dirname(args.path),
    }));
  } }],
});
const promptResult = await build({
  absWorkingDir: root, entryPoints: { prompts: "packages/agent/src/core/prompt-renderer.ts" },
  bundle: true, platform: "browser", format: "iife", globalName: "OxPrompts",
  target: "es2022", minify: true, legalComments: "eof", write: false, metafile: true, outdir: destination,
});
const validationResult = await build({
  absWorkingDir: root, entryPoints: { "service-validation": "packages/agent/src/adapters/ios/service-validation.ts" },
  bundle: true, platform: "browser", format: "iife", globalName: "OxServiceValidation",
  target: "es2022", minify: true, legalComments: "eof", write: false, metafile: true, outdir: destination,
});
const extractionResult = await build({
  absWorkingDir: root, entryPoints: { "web-extraction": "packages/agent/src/adapters/ios/web-extraction.ts" },
  bundle: true, platform: "neutral", mainFields: ["main", "module"], conditions: ["node"],
  alias: { linkedom: `${root}packages/agent/node_modules/linkedom/worker.js` },
  format: "iife", globalName: "OxWebExtraction", target: "es2022", minify: true,
  legalComments: "eof", write: false, metafile: true, outdir: destination,
});
await mkdir(destination, { recursive: true });
await Promise.all(["harness-proof.js", "agent-files.json", "default-soul.md"].map(name => rm(`${destination}/${name}`, { force: true })));
const bundles: Record<string, { bytes: number; sha256: string }> = {};
for (const generated of [result, promptResult, extractionResult, validationResult]) for (const file of generated.outputFiles) {
  const name = basename(file.path);
  const output = Object.entries(generated.metafile.outputs).find(([path]) => path.endsWith(`/${name}`))![1];
  const inputs = Object.entries(output.inputs).filter(([, contribution]) => contribution.bytesInOutput > 0).map(([path]) => path);
  const forbidden = inputs.filter(path => /\/(env\/node|storage\/.*\/node|api\/(?!lazy\.js$).*|providers\/|node\/).*\.js$|\/tools\/bash\.js$/.test(path)
    || (name === "harness.js" && /\/(storage-diagnostics\.ts$|storage-check\.ts$|storage-benchmark\.ts$)/.test(path))
    || (name === "harness-storage.js" && /\/src\/(core\/|profile\/|adapters\/ios\/(agent|native-model)\.ts$)/.test(path))
    || (name === "prompts.js" && !/\/pi-codemode\/dist\/(declarations|identifier)\.js$/.test(path) && !/^packages\/(protocol\/src\/(skills|model-actions)\.ts|agent\/(skills\/[^?]+|src\/((adapters\/ios\/prompt-renderer|core\/(prompts|provider-prompts|tool-prompts|guidance-texts|bundled-skills|runtime-prompts|device-context|ox-prompts|prompt-renderer)|functions\/(guidance|[a-z]+\/guidance|service\/standard-actions))\.ts|functions\/((fs|service|web)\/contracts|service\/standard-actions)\.json)))$/.test(path)));
  const external = output.imports.filter(item => item.external);
  if (forbidden.length || external.length || usesNodeRuntime(file.text)) {
    throw new Error(`Non-portable ${name}: ${JSON.stringify({ forbidden, external })}`);
  }
  await writeFile(file.path, file.text);
  bundles[name] = { bytes: file.contents.length, sha256: new Bun.CryptoHasher("sha256").update(file.text).digest("hex") };
  console.log(`PASS ${name} audit: ${inputs.length} inputs, ${file.contents.length} bytes, no external imports or Node runtime`);
}
const guidancePath = `${root}apps/shared/Runtime/Agent/ModelGuidance.generated.swift`;
const guidanceSource = nativeGuidanceSource();
if (!await Bun.file(guidancePath).exists() || await Bun.file(guidancePath).text() !== guidanceSource) {
  const temporary = `${guidancePath}.${process.pid}.tmp`;
  await writeFile(temporary, guidanceSource);
  await rename(temporary, guidancePath);
}
const resources: Record<string, { bytes: number; sha256: string }> = {};
await copyFile(`${root}packages/agent/UPSTREAM_LICENSE.txt`, `${destination}/UPSTREAM_LICENSE.txt`);
const extractionPackages = new Set(Object.keys(extractionResult.metafile.inputs)
  .flatMap(path => path.match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1] ?? []));
const extractionLicenses: string[] = [];
for (const path of [...extractionPackages].sort()) {
  const metadata = await Bun.file(`${root}${path}/package.json`).json();
  for (const file of await readdir(`${root}${path}`, { withFileTypes: true })) {
    if (file.isFile() && /^(licen[cs]e|copying)(\.|$)/i.test(file.name)) {
      extractionLicenses.push(`${metadata.name}@${metadata.version}\n\n${await Bun.file(`${root}${path}/${file.name}`).text()}`);
    }
  }
}
await writeFile(`${destination}/WEB_EXTRACTION_LICENSES.txt`, extractionLicenses.join("\n\n---\n\n"));
await writeFile(`${destination}/manifest.json`, JSON.stringify({
  format: 1, purpose: "isolated-native-rollout", packages, bundles, resources,
}, null, 2) + "\n");
