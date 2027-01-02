import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import appPackage from "../../../../apps/windows/package.json";
import { ROOT, run } from "../../../lib.ts";

const TAG_PREFIX = "windows-v";
const SETUP = "OpenOx-Setup-x64.exe";
const ARCHIVE = "OpenOx-Windows-x64.zip";
const SUMS = "SHA256SUMS";
const MAX_NOTES = 7;
const MAX_NOTE_LENGTH = 200;

const MODES = ["preview", "draft"] as const;

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    mode: { type: "string", default: "preview" },
    notes: { type: "string" },
    out: { type: "string" },
  },
  strict: true,
});

const mode = MODES.find((candidate) => candidate === values.mode);
if (!mode) throw new Error(`--mode must be one of ${MODES.join(", ")}`);
if (!values.notes || !values.out) throw new Error("Use --notes <file> and --out <folder outside Git>");

const out = resolve(values.out);
const version = appPackage.version;
const tag = `${TAG_PREFIX}${version}`;
const title = `OpenOx for Windows ${version}`;

async function releaseNotes(path: string): Promise<string[]> {
  const lines = (await Bun.file(path).text()).split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length || lines.length > MAX_NOTES) throw new Error(`Write 1 to ${MAX_NOTES} notes`);
  return lines.map((line) => {
    if (!line.startsWith("• ")) throw new Error(`Every note starts with "• ": ${line}`);
    const note = line.slice(2).trim();
    if (note.length > MAX_NOTE_LENGTH) throw new Error(`Keep a note under ${MAX_NOTE_LENGTH} characters: ${note}`);
    if (!/^[A-Z].*[^.]\.$/.test(note)) throw new Error(`Write a note as a sentence with a capital and a period: ${note}`);
    if (/bug fixes and (other )?improvements/i.test(note)) throw new Error("Say what was fixed");
    return note;
  });
}

async function output(...command: string[]): Promise<string> {
  return (await run(command, { capture: true })).stdout.trim();
}

async function verifySource(): Promise<string> {
  if (await output("git", "status", "--porcelain")) throw new Error("Commit every change before a release");
  await run(["git", "fetch", "--quiet", "origin", "main"]);
  const commit = await output("git", "rev-parse", "HEAD");
  if (commit !== await output("git", "rev-parse", "FETCH_HEAD")) throw new Error("Release the newest commit on main");
  const releases = JSON.parse(await output("gh", "release", "list", "--limit", "1000", "--json", "tagName")) as { tagName: string }[];
  for (const { tagName } of releases) {
    const other = tagName.startsWith(TAG_PREFIX) ? tagName.slice(TAG_PREFIX.length).split("-")[0] : undefined;
    if (other && Bun.semver.order(version, other) <= 0) throw new Error(`${version} must be higher than ${tagName}, which is already on GitHub`);
  }
  return commit;
}

async function build(): Promise<void> {
  for (const name of [SETUP, ARCHIVE, SUMS]) await rm(join(out, name), { force: true });
  await run([process.execPath, "run", "lint"]);
  await run([process.execPath, "run", "build:agent"]);
  if (await output("git", "status", "--porcelain")) throw new Error("Commit the rebuilt agent bundle before a release");
  await run(["node", "apps/windows/Windows/build.ts"]);
  await run(["node", "apps/windows/Windows/smoke.ts", "--headless"]);
  await run(["node", "apps/windows/Windows/cli-check.ts"]);
  await run(["node", "apps/windows/Windows/package.ts", "--arch", "x64", "--installer", "--out", out]);
}

async function describe(name: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(out, name))) hash.update(chunk);
  return { name, size: (await stat(join(out, name))).size, sha256: hash.digest("hex") };
}

function body(notes: string[], files: Awaited<ReturnType<typeof describe>>[]): string {
  const rows = files.map(({ name, size, sha256 }) => `| ${name} | ${Math.round(size / 1024 / 1024)} MB | \`${sha256}\` |`);
  return `## What's New

${notes.map((note) => `- ${note}`).join("\n")}

## Install

Download **${SETUP}** and open it. To update, quit OpenOx and open the new installer; your conversations and files stay. Needs Windows 10 or later on a 64-bit Intel or AMD PC.

OpenOx is not code-signed yet, so Windows may warn you when you open it. If it does, choose **More info**, then **Run anyway**.

To use OpenOx without installing, extract all of **${ARCHIVE}** and open **OpenOx.exe**.

## Files

| File | Size | SHA-256 |
| --- | ---: | --- |
${rows.join("\n")}
`;
}

async function draft(commit: string, notesPath: string, files: Awaited<ReturnType<typeof describe>>[]): Promise<void> {
  await run(["gh", "release", "create", tag, ...files.map(({ name }) => join(out, name)), join(out, SUMS), "--draft", "--latest",
    "--target", commit, "--title", title, "--notes-file", notesPath]);
  type Asset = { name: string; size: number; digest: string };
  const { assets } = JSON.parse(await output("gh", "release", "view", tag, "--json", "assets")) as { assets: Asset[] };
  for (const { name, size, sha256 } of files) {
    if (!assets.some((asset) => asset.name === name && asset.size === size && asset.digest === `sha256:${sha256}`)) throw new Error(`${name} did not upload intact`);
  }
}

const notes = await releaseNotes(resolve(values.notes));
const inside = relative(ROOT, out);
if (!inside.startsWith("..") && !isAbsolute(inside)) throw new Error("--out must be outside the repository");
await mkdir(out, { recursive: true });
const commit = mode === "draft" ? await verifySource() : null;
if (commit) await build();
const files = [await describe(SETUP), await describe(ARCHIVE)];
await Bun.write(join(out, SUMS), files.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join(""));
const notesPath = join(out, `${tag}.md`);
await Bun.write(notesPath, body(notes, files));
if (commit) await draft(commit, notesPath, files);
console.log(JSON.stringify({ event: "windows_release", mode, tag, title, commit, notes: notesPath }));
