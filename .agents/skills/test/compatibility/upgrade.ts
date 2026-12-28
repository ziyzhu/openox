import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ROOT, run } from "../../../lib.ts";

const CORPUS = join(import.meta.dir, "corpus");
const FILE = "artifacts/agent-image.svg";
const FILE_TEXT = "Hello, Ox!";
const RELEASE = /^ios-v(\d+\.\d+\.\d+)$/;
const IDENTITY = /^ai\.openox\.compat\.r[0-9a-f]{12}$/;
const usage = `Usage: bun run compat record (--tag ios-vX.Y.Z | --missing)
       bun run compat verify [--app <Ox.app>] [--keep]
       bun run compat coverage
record    Build a released tag for macOS, drive it with Mock through that tag's CLI, and add an immutable corpus entry; --missing does so for every unrecorded release.
verify    Replay every corpus entry through the current macOS build twice and require complete, unchanged data.
coverage  Require a corpus entry for every ios-v* release tag.`;

type Part = { type: string; text?: string; name?: string };
type Message = { type: string; tool?: string; error?: boolean; parts: Part[] };
type Expectation = {
  tag: string; commit: string; build: { version: string; build: string }; milestone: string;
  toolchain: { xcode: string; macOS: string }; archive: { sha256: string; bytes: number };
  conversationId: string; title: string; memory: string; file: { path: string; text: string }; transcript: Message[];
};
type Session = { endpoint: string; stop: () => Promise<void> };

function transcript(snapshot: { messages: Record<string, any>[] }): Message[] {
  return snapshot.messages.map(message => {
    const body = message[message.type];
    const content: Record<string, any>[] = Array.isArray(body.content) ? body.content : [{ type: "text", text: { text: String(body.content) } }];
    const parts = content.map((part): Part => {
      const value = part[part.type];
      if (part.type === "toolCall") return { type: part.type, name: value.name };
      if (part.type === "thinking") return { type: part.type, text: value.thinking };
      return { type: part.type, text: typeof value?.text === "string" ? value.text : JSON.stringify(value) };
    });
    return body.toolName ? { type: message.type, tool: body.toolName, error: body.isError, parts } : { type: message.type, parts };
  });
}

function fileText(result: { value?: unknown }): unknown {
  const value = result.value;
  return value && typeof value === "object" && "text" in value ? value.text : value;
}

async function output(cmd: string[], cwd = ROOT): Promise<string> {
  return (await run(cmd, { cwd, capture: true })).stdout.trim();
}

async function plist(app: string, key: string): Promise<string> {
  return output(["plutil", "-extract", key, "raw", "-o", "-", join(app, "Contents/Info.plist")]);
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function reachable(port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}

function newIdentity(): string {
  return `ai.openox.compat.r${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

async function isolate(source: string, directory: string, identity: string): Promise<string> {
  const app = join(directory, "Ox.app");
  await run(["ditto", source, app]);
  const keys = {
    CFBundleIdentifier: identity, OXKeychainService: `${identity}.llm`, OXAppGroupIdentifier: `group.${identity}`,
    OXICloudContainerIdentifier: `iCloud.${identity}`, OXWebsiteDataNamespace: `${identity}.web`,
  };
  for (const [key, value] of Object.entries(keys)) await run(["plutil", "-replace", key, "-string", value, join(app, "Contents/Info.plist")]);
  return app;
}

async function release(identity: string): Promise<void> {
  if (!IDENTITY.test(identity)) throw new Error(`Refusing to clean unexpected identity ${identity}`);
  await run(["defaults", "delete", identity], { capture: true, allowFailure: true });
  for (const path of [`Preferences/${identity}.plist`, `Caches/${identity}`, `WebKit/${identity}`, `HTTPStorages/${identity}`,
    `HTTPStorages/${identity}.binarycookies`, `Group Containers/group.${identity}`, `Saved Application State/${identity}.savedState`]) {
    await rm(join(homedir(), "Library", path), { recursive: true, force: true });
  }
  while ((await run(["security", "delete-generic-password", "-s", `${identity}.llm`], { capture: true, allowFailure: true })).code === 0);
}

async function logLines(home: string): Promise<{ level: string; msg: string }[]> {
  const lines: { level: string; msg: string }[] = [];
  for (const path of (await files(home)).filter(path => path.endsWith("logs.jsonl"))) {
    for (const line of (await readFile(join(home, path), "utf8")).split("\n")) {
      try { if (line) lines.push(JSON.parse(line)); } catch {}
    }
  }
  return lines;
}

async function launch(app: string, home: string): Promise<Session> {
  const port = await freePort();
  const endpoint = `ws://127.0.0.1:${port}`;
  const child = Bun.spawn([join(app, "Contents/MacOS", await plist(app, "CFBundleExecutable")), "--allow-connections", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"], {
    env: {
      PATH: Bun.env.PATH, TMPDIR: Bun.env.TMPDIR, USER: Bun.env.USER, LOGNAME: Bun.env.LOGNAME, HOME: home, CFFIXED_USER_HOME: home,
      OX_PROFILE_LOOPBACK: "1", OX_HOST_LOOPBACK: "1", OX_PROFILE_ENDPOINT: endpoint, OX_HOST_ENDPOINT: endpoint,
    },
    stdout: "ignore", stderr: "ignore",
  });
  let exited = false;
  void child.exited.then(() => { exited = true; });
  const stop = async () => {
    if (exited) throw new Error(`Ox exited early with ${child.exitCode}`);
    child.kill("SIGTERM");
    if (await Promise.race([child.exited.then(() => true), Bun.sleep(30_000).then(() => false)])) return;
    child.kill("SIGKILL");
    throw new Error("Ox did not stop within 30 seconds");
  };
  const deadline = Date.now() + 60_000;
  while (!await reachable(port)) {
    if (exited) throw new Error(`Ox exited with ${child.exitCode} before accepting connections`);
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      await child.exited;
      throw new Error("Ox did not open the Profile within 60 seconds");
    }
    await Bun.sleep(250);
  }
  return { endpoint, stop };
}

function client(cwd: string, selector: string, endpoint: string) {
  return async (args: string[]) => output(["bun", "--no-env-file", "apps/cli/src/ox.ts", selector, endpoint, ...args], cwd);
}

async function files(directory: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) found.push(...await files(join(directory, entry.name), path + "/"));
    else found.push(path);
  }
  return found;
}

async function profileRoot(home: string): Promise<string> {
  const names = await readdir(join(home, "Documents/Profiles"));
  if (names.length !== 1) throw new Error(`Expected one Profile, found ${names.length}`);
  return join(home, "Documents/Profiles", names[0]);
}

async function sanitize(home: string): Promise<void> {
  const stem = hostname().replace(/\.local$/i, "");
  const pattern = new RegExp(`${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.local)?`, "gi");
  for (const path of (await files(home)).filter(path => path.endsWith(".sqlite"))) {
    const db = new Database(join(home, path));
    let changed = 0;
    const tables = db.query<{ name: string }, []>("select name from sqlite_master where type = 'table' and sql not like 'CREATE VIRTUAL%'").all();
    for (const { name } of tables) {
      let rows: Record<string, unknown>[];
      try { rows = db.query<Record<string, unknown>, []>(`select rowid as ox_rowid, * from "${name}"`).all(); } catch { continue; }
      for (const row of rows) {
        for (const [column, value] of Object.entries(row)) {
          if (column === "ox_rowid" || typeof value !== "string" || !pattern.test(value)) continue;
          pattern.lastIndex = 0;
          db.run(`update "${name}" set "${column}" = ? where rowid = ?`, [value.replace(pattern, "ox-compat"), row.ox_rowid as number]);
          changed++;
        }
        pattern.lastIndex = 0;
      }
    }
    if (changed) {
      for (const { name } of db.query<{ name: string }, []>("select name from sqlite_master where sql like 'CREATE VIRTUAL TABLE % USING fts5%'").all()) {
        db.run(`insert into "${name}"("${name}") values ('rebuild')`);
      }
      db.run("VACUUM");
    }
    db.close();
  }
  const needles = [...new Set([userInfo().username, stem, homedir(), await realpath(tmpdir()), "/private/var/folders"].map(value => value.toLowerCase()))].filter(value => value.length >= 4);
  const leaks: string[] = [];
  for (const path of await files(home)) {
    const text = Buffer.from(await Bun.file(join(home, path)).arrayBuffer()).toString("latin1").toLowerCase();
    for (const needle of needles) if (text.includes(needle)) leaks.push(`${path}: ${needle}`);
  }
  if (leaks.length) throw new Error(`Corpus contains machine-identifying data:\n${leaks.join("\n")}`);
}

async function record(tag: string): Promise<void> {
  if (!RELEASE.test(tag)) throw new Error(`Record released tags only (ios-vX.Y.Z), got ${tag}`);
  const expectationPath = join(CORPUS, `${tag}.json`);
  if (await Bun.file(expectationPath).exists()) throw new Error(`${tag} is already recorded; corpus entries are immutable`);
  const commit = await output(["git", "rev-parse", `${tag}^{commit}`]);
  const work = await mkdtemp(join(await realpath(tmpdir()), "openox-compat-record-"));
  const source = join(work, "source");
  const identity = newIdentity();
  console.log(`record ${tag} ${commit.slice(0, 8)} work=${work}`);
  await run(["git", "worktree", "add", "--detach", source, commit], { capture: true });
  try {
    await run(["bun", "--no-env-file", "install", "--frozen-lockfile", "--ignore-scripts"], { cwd: source, capture: true });
    await run(["bun", "--no-env-file", "run", "build:agent"], { cwd: source, capture: true });
    await run(["bun", "--no-env-file", ".agents/skills/build/scripts/xcode-build.ts", "macos", "-derivedDataPath", join(work, "DerivedData"),
      "CODE_SIGNING_ALLOWED=NO", "OX_DEVELOPMENT_TEAM="], { cwd: source, capture: true });
    const products = join(work, "DerivedData/Build/Products/Debug");
    const built = (await readdir(products)).find(name => name.endsWith(".app"));
    if (!built) throw new Error("The tag did not produce a macOS app");
    const selector = (await readFile(join(source, "apps/cli/src/ox.ts"), "utf8")).includes("host: group(") ? "--host" : "--profile";
    const home = join(work, "home");
    await mkdir(home);
    const app = await isolate(join(products, built), work, identity);
    const memory = `Compat memory ${tag}\n`;
    const title = `compat marker ${tag}`;
    await writeFile(join(work, "memory.md"), memory);
    const session = await launch(app, home);
    let conversationId: string;
    let snapshot: { messages: Record<string, any>[] };
    let text: string;
    try {
      const ox = client(source, selector, session.endpoint);
      await ox(["profile", "update", "--memory-file", join(work, "memory.md"), "--json"]);
      conversationId = JSON.parse(await ox(["conversation", "new", "--provider", "mock", "--model", "mock", "--json"])).conversationId;
      for (const message of [title, "12", "58"]) {
        const reply = JSON.parse(await ox(["--conversation", conversationId, "conversation", "send", message, "--json"]));
        if (reply.outcome !== "completed") throw new Error(`Mock turn "${message}" ended with ${reply.outcome}`);
      }
      snapshot = JSON.parse(await ox(["--conversation", conversationId, "conversation", "inspect", "--json"]));
      text = fileText(JSON.parse(await ox(["--conversation", conversationId, "vm", "call", "ox.fs.read", "--args",
        JSON.stringify({ path: FILE, purpose: "Record compatibility corpus" }), "--json"])) as { value?: unknown }) as string;
      if (typeof text !== "string" || !text.includes(FILE_TEXT)) throw new Error(`${FILE} does not contain ${FILE_TEXT}`);
    } finally {
      await session.stop();
    }
    await run(["defaults", "export", identity, join(home, "preferences.plist")], { capture: true, allowFailure: true });
    for (const path of (await files(home)).filter(path => path.endsWith("logs.jsonl"))) await rm(join(home, path));
    await sanitize(home);
    const milestone = JSON.parse(await readFile(join(await profileRoot(home), "profile.json"), "utf8")).version;
    await mkdir(CORPUS, { recursive: true });
    const archive = join(CORPUS, `${tag}.tar.gz`);
    await run(["tar", "--no-xattrs", "--no-mac-metadata", "--uid", "0", "--gid", "0", "--uname", "", "--gname", "", "-czf", archive, "-C", home, "."]);
    const bytes = await Bun.file(archive).arrayBuffer();
    const expectation: Expectation = {
      tag, commit, build: { version: await plist(app, "CFBundleShortVersionString"), build: await plist(app, "CFBundleVersion") }, milestone,
      toolchain: { xcode: (await output(["xcodebuild", "-version"])).split("\n")[0], macOS: await output(["sw_vers", "-productVersion"]) },
      archive: { sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength },
      conversationId, title, memory, file: { path: FILE, text }, transcript: transcript(snapshot),
    };
    await writeFile(expectationPath, JSON.stringify(expectation, null, 2) + "\n");
    console.log(`PASS record ${tag} milestone=${milestone} archive=${bytes.byteLength}B`);
    await rm(work, { recursive: true, force: true });
  } finally {
    await release(identity);
    await run(["git", "worktree", "remove", "--force", source], { capture: true, allowFailure: true });
  }
}

async function builtApp(): Promise<string> {
  if (!await Bun.file(join(ROOT, "apps/macos/Ox.xcodeproj/project.pbxproj")).exists()) throw new Error("Run bun run build:macos or pass --app");
  const settings = JSON.parse(await output(["xcodebuild", "-project", "apps/macos/Ox.xcodeproj", "-scheme", "mac", "-configuration", "Debug", "-showBuildSettings", "-json"]));
  const { BUILT_PRODUCTS_DIR, FULL_PRODUCT_NAME } = settings[0].buildSettings;
  const app = join(BUILT_PRODUCTS_DIR, FULL_PRODUCT_NAME);
  if (!await Bun.file(join(app, "Contents/Info.plist")).exists()) throw new Error(`No macOS build at ${app}; run bun run build:macos or pass --app`);
  return app;
}

function currentMilestone(source: string): string {
  const list = /static let versions = \[([^\]]*)\]/.exec(source)?.[1];
  const milestone = list?.match(/"([^"]+)"/g)?.at(-1)?.slice(1, -1);
  if (!milestone) throw new Error("Could not read ProfileSchema.versions");
  return milestone;
}



async function replay(app: string, expected: Expectation, milestone: string, keep: boolean): Promise<string[]> {
  const failures: string[] = [];
  const check = (condition: boolean, message: string) => { if (!condition) failures.push(message); };
  const archive = join(CORPUS, `${expected.tag}.tar.gz`);
  const bytes = await Bun.file(archive).arrayBuffer();
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expected.archive.sha256) return [`${expected.tag}.tar.gz does not match its recorded sha256`];
  const work = await mkdtemp(join(await realpath(tmpdir()), "openox-compat-verify-"));
  const home = join(work, "home");
  const identity = newIdentity();
  try {
    await mkdir(home);
    await run(["tar", "-xzf", archive, "-C", home]);
    const preferences = join(home, "preferences.plist");
    if (await Bun.file(preferences).exists()) {
      await run(["defaults", "import", identity, preferences]);
      await rm(preferences);
    }
    const isolated = await isolate(app, work, identity);
    let firstLaunchLines = 0;
    for (const launchNumber of [1, 2]) {
      const session = await launch(isolated, home);
      try {
        const ox = client(ROOT, "--profile", session.endpoint);
        const label = `launch ${launchNumber}`;
        const version = JSON.parse(await readFile(join(await profileRoot(home), "profile.json"), "utf8")).version;
        check(version === milestone, `${label}: Profile milestone ${version}, expected ${milestone}`);
        const listed = JSON.parse(await ox(["conversation", "list", "--json"])) as { id: string; title: string }[];
        check(listed.some(item => item.id === expected.conversationId && item.title === expected.title), `${label}: conversation "${expected.title}" is missing`);
        check(await ox(["profile", "memory"]) === expected.memory.trim(), `${label}: memory changed`);
        const messages = transcript(JSON.parse(await ox(["--conversation", expected.conversationId, "conversation", "inspect", "--json"])));
        const prefix = messages.slice(0, expected.transcript.length);
        check(isDeepStrictEqual(prefix, expected.transcript), `${label}: transcript differs\nexpected ${JSON.stringify(expected.transcript)}\nactual   ${JSON.stringify(prefix)}`);
        if (launchNumber === 1) {
          check(messages.length === expected.transcript.length, `${label}: unexpected extra messages`);
          const reply = JSON.parse(await ox(["--conversation", expected.conversationId, "conversation", "send", "after upgrade", "--json"]));
          check(reply.outcome === "completed", `${label}: ordinary write ended with ${reply.outcome}`);
        } else {
          const added = messages.slice(expected.transcript.length);
          check(added.length === 2 && added[0].type === "user" && added[0].parts[0]?.text === "after upgrade", `${label}: ordinary write from launch 1 was not retained`);
        }
        const read = JSON.parse(await ox(["--conversation", expected.conversationId, "vm", "call", "ox.fs.read", "--args",
          JSON.stringify({ path: expected.file.path, purpose: "Verify compatibility corpus" }), "--json"]));
        check(fileText(read) === expected.file.text, `${label}: ${expected.file.path} changed`);
      } finally {
        await session.stop();
      }
      const lines = await logLines(home);
      const current = lines.slice(launchNumber === 1 ? 0 : firstLaunchLines);
      if (launchNumber === 1) firstLaunchLines = lines.length;
      check(current.some(line => line.msg?.startsWith("StorageMigrator.prepare done")), `launch ${launchNumber}: StorageMigrator.prepare did not complete`);
      if (launchNumber === 2) check(!current.some(line => /^StorageMigrator\.(start|pi published|portable published|visible published)/.test(line.msg ?? "")), "launch 2: Profile migration ran again");
      for (const message of new Set(current.filter(line => line.level === "error").map(line => line.msg))) failures.push(`launch ${launchNumber}: error log ${message}`);
    }
    return failures;
  } finally {
    await release(identity);
    if (failures.length || keep) console.log(`  evidence: ${work}`);
    else await rm(work, { recursive: true, force: true });
  }
}

async function recordedTags(): Promise<string[]> {
  const version = (name: string) => RELEASE.exec(name)?.[1] ?? "0.0.0";
  return (await readdir(CORPUS).catch(() => [])).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)).sort((a, b) => Bun.semver.order(version(a), version(b)));
}

async function releases(): Promise<{ tags: string[]; missing: string[] }> {
  const recorded = await recordedTags();
  const tags = (await output(["git", "tag", "--list", "ios-v*"])).split("\n").filter(tag => RELEASE.test(tag));
  if (!tags.length) throw new Error("No ios-v* tags are available; fetch tags before checking coverage");
  return { tags, missing: tags.filter(tag => !recorded.includes(tag)) };
}

async function recordMissing(): Promise<void> {
  const { missing } = await releases();
  console.log(`record missing=${missing.join(",") || "none"}`);
  for (const tag of missing) await record(tag);
}

async function coverage(): Promise<void> {
  const { tags, missing } = await releases();
  if (missing.length) throw new Error(`released but not recorded: ${missing.join(", ")}; run bun run compat record --missing`);
  console.log(`PASS storage corpus covers ${tags.length} releases`);
}

async function verify(appArgument: string | undefined, keep: boolean): Promise<void> {
  const app = appArgument ?? await builtApp();
  const milestone = currentMilestone(await readFile(join(ROOT, "apps/shared/Runtime/Storage/ProfileMigrator.swift"), "utf8"));
  const recorded = await recordedTags();
  console.log(`verify app=${app} build=${await plist(app, "CFBundleShortVersionString")} milestone=${milestone} corpus=${recorded.length}`);
  const failures: string[] = [];
  for (const tag of recorded) {
    const expected = JSON.parse(await readFile(join(CORPUS, `${tag}.json`), "utf8")) as Expectation;
    const started = Date.now();
    const result = await replay(app, expected, milestone, keep).catch((error: Error) => [error.message]);
    console.log(`${result.length ? "FAIL" : "PASS"} ${tag} from ${expected.milestone} (${Math.round((Date.now() - started) / 1000)}s)`);
    for (const failure of result) console.log(`  ${failure}`);
    failures.push(...result.map(failure => `${tag}: ${failure.split("\n")[0]}`));
  }
  if (failures.length) throw new Error(`storage upgrade compatibility failed:\n${failures.join("\n")}`);
  console.log(`PASS storage upgrade compatibility ${recorded.length} releases`);
}

const [command, ...rest] = Bun.argv.slice(2);
const option = (name: string) => { const index = rest.indexOf(name); return index < 0 ? undefined : rest[index + 1]; };
try {
  if (command === "record" && option("--tag")) await record(option("--tag")!);
  else if (command === "record" && rest.includes("--missing")) await recordMissing();
  else if (command === "verify") await verify(option("--app"), rest.includes("--keep"));
  else if (command === "coverage") await coverage();
  else { console.log(usage); process.exitCode = command === "-h" || command === "--help" ? 0 : 1; }
} catch (error) {
  console.error(`error: ${(error as Error).message}`);
  process.exitCode = 1;
}
