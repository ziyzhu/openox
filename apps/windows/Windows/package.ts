import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, lstat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { parseArgs, promisify } from "node:util";
import { downloadArtifact, initializeProxy } from "@electron/get";
import yauzl from "yauzl";
import yazl from "yazl";
import { buildWindows, output } from "./build.ts";
import appPackage from "../package.json" with { type: "json" };

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const resources = join(import.meta.dirname, "Resources");
const { values } = parseArgs({ options: { arch: { type: "string", default: "x64" }, out: { type: "string" }, "electron-zip": { type: "string" }, installer: { type: "boolean", default: false } } });
const arch = values.arch;
if (!["x64", "arm64"].includes(arch)) throw new Error("Use --arch x64 or --arch arm64");
const electron = require("electron/package.json") as { version: string };
const electronFolder = dirname(require.resolve("electron/package.json"));
const checksums = JSON.parse(await readFile(join(electronFolder, "checksums.json"), "utf8")) as Record<string, string>;
const filename = "electron-v" + electron.version + "-win32-" + arch + ".zip";
const out = resolve(values.out ?? dirname(output));
await mkdir(out, { recursive: true });
await buildWindows();
if (!values["electron-zip"]) initializeProxy();
const zip = values["electron-zip"] ? resolve(values["electron-zip"]) : await downloadArtifact({
  version: electron.version, platform: "win32", arch, artifactName: "electron", checksums,
});
const sha = createHash("sha256");
for await (const chunk of createReadStream(zip)) sha.update(chunk);
if (!checksums[filename] || sha.digest("hex") !== checksums[filename]) throw new Error("Electron archive does not match the official checksum for " + filename);

async function hardenRuntime(executable: string) {
  const binary = await readFile(executable);
  const marker = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX");
  const found = binary.indexOf(marker);
  const layout = found + marker.length;
  if (found < 0 || binary[layout] !== 1 || binary.indexOf(marker, layout) >= 0) throw new Error("This Electron runtime has an unknown fuse layout");
  const fuses = { runAsNode: 0, nodeOptions: 2, nodeInspect: 3 };
  for (const [name, index] of Object.entries(fuses)) {
    if (binary[layout + 2 + index] !== 0x31) throw new Error(`Electron fuse ${name} has an unexpected default`);
    binary[layout + 2 + index] = 0x30;
  }
  await writeFile(executable, binary);
}

async function buildInstaller(product: string, scratch: string) {
  const files = (await readdir(product, { withFileTypes: true, recursive: true })).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  const sizes = await Promise.all(files.map(async file => (await lstat(file)).size));
  const topLevel = join(scratch, "files.nsh");
  await writeFile(topLevel, files.filter(file => dirname(file) === product).map(file => `!insertmacro ${"${ITEM}"} "${basename(file)}"`).join("\r\n"));
  const setup = join(out, `OpenOx-Setup-${arch}.exe`);
  const defines = { VERSION: appPackage.version, SOURCE: product, FILES: topLevel, OUTPUT: setup, SIZE: Math.ceil(sizes.reduce((total, size) => total + size, 0) / 1024) };
  await run(process.env.MAKENSIS ?? "makensis", ["/V2", "/WX", ...Object.entries(defines).map(([name, value]) => `/D${name}=${value}`), join(resources, "installer.nsi")], { windowsHide: true });
  console.log(setup);
}

async function extract(archive: string, folder: string) {
  const zip = await promisify<string, yauzl.Options, yauzl.ZipFile>(yauzl.open)(archive, { lazyEntries: true });
  const opened = promisify(zip.openReadStream.bind(zip)) as (entry: yauzl.Entry) => Promise<NodeJS.ReadableStream>;
  await new Promise<void>((done, failed) => {
    zip.on("error", failed);
    zip.on("end", done);
    zip.on("entry", (entry: yauzl.Entry) => {
      const target = resolve(folder, entry.fileName);
      const directory = entry.fileName.endsWith("/");
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (!target.startsWith(folder + sep) || kind !== 0 && kind !== (directory ? 0o040000 : 0o100000)) {
        failed(new Error("Electron archive has an unsafe entry: " + entry.fileName));
        return;
      }
      (directory ? mkdir(target, { recursive: true }) : mkdir(dirname(target), { recursive: true })
        .then(() => opened(entry)).then(stream => pipeline(stream, createWriteStream(target, { flags: "wx" }))))
        .then(() => zip.readEntry(), failed);
    });
    zip.readEntry();
  }).finally(() => zip.close());
}

const scratch = await mkdtemp(join(tmpdir(), "openox-package-"));
const packageName = "OpenOx-Windows-" + arch;
const product = join(scratch, packageName);
const final = join(out, packageName + ".zip");
const pending = final + "." + randomUUID() + ".partial";
try {
  await extract(zip, product);
  const executable = join(product, "OpenOx.exe");
  await rename(join(product, "electron.exe"), executable);
  await hardenRuntime(executable);
  await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(resources, "brand.ps1"),
    "-Executable", executable, "-Icon", join(resources, "desktop.ico"), "-Version", appPackage.version], { windowsHide: true });
  await rm(join(product, "resources", "default_app.asar"), { force: true });
  await cp(output, join(product, "resources", "app"), { recursive: true });
  const archive = new yazl.ZipFile();
  const copied = pipeline(archive.outputStream, createWriteStream(pending, { flags: "wx" }));
  async function add(folder: string, prefix: string) {
    for (const entry of (await readdir(folder)).sort()) {
      const source = join(folder, entry);
      const target = prefix + "/" + entry;
      const stat = await lstat(source);
      if (stat.isDirectory()) await add(source, target);
      else if (stat.isFile()) archive.addFile(source, target);
    }
  }
  try { await add(product, basename(product)); }
  finally { archive.end(); }
  await copied;
  await rename(pending, final);
  console.log(final);
  if (values.installer) await buildInstaller(product, scratch);
} finally {
  await rm(scratch, { force: true, recursive: true });
  await rm(pending, { force: true });
}
