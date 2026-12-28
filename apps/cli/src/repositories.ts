import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { C, fail, terminalText, type CliContext, type SubCommand } from "./lib.ts";
import { verifyRepository } from "./repository-verify.ts";
import { validateServiceManifest } from "@openox/protocol/manifest";

import { validateRepositoryPackage, type RepositoryPackage } from "@openox/protocol/repository";
import { runRepositoryChecks, type RepositoryCheck, type RepositoryCheckService } from "@openox/protocol/repository-checks";
import type { ServiceManifest } from "@openox/protocol/manifest";
import { pathToFileURL } from "node:url";
import { readServiceSpecs, runServiceSpecs } from "./service-behavior.ts";
import { isReadOnlyAction } from "@openox/protocol/service-behavior";
import { readSkills } from "@openox/protocol/skill-files";

type RepositoryCheckout = {
  root: string;
  dispose: () => Promise<void>;
};

type Snapshot = {
  root: string;
  gitDir: string;
  head: string;
  repository: RepositoryPackage;
  dispose: () => Promise<void>;
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const REPOSITORY_COMMANDS: Record<string, SubCommand> = {
  inspect: { desc: "Inspect a local, localhost, or HTTPS repository", fn: inspectRepository },
  validate: { desc: "Validate a local, localhost, or HTTPS repository", fn: validateRepository },
  test: { desc: "Run each service's specs.json on a Profile (--profile, --install, --service, --action, --spec, --json)", fn: testRepository },
  verify: { desc: "Verify that a Git URL conforms to the Ox Server IR", fn: verifyRepository },
  serve: { desc: "Serve a local or remote repository on localhost", fn: serveRepository },
};


function servicePath(id: string): string {
  const separator = id.indexOf(":");
  return `${id.slice(0, separator)}/${id.slice(separator + 1)}`;
}

function repositoryOrigin(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username || url.password || url.hash) fail("repository URLs cannot contain credentials or fragments");
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    fail("HTTP repository URLs must use localhost or a loopback address");
  }
  return url;
}

async function git(args: string[], cwd?: string, environment: Record<string, string> = {}): Promise<string> {
  const process = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...Bun.env, ...environment },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `git exited ${code}`);
  return stdout.trim();
}

async function checkout(origin: string): Promise<RepositoryCheckout> {
  const url = repositoryOrigin(origin);
  if (!url) {
    const root = resolve(origin);
    if (!existsSync(root)) fail(`repository does not exist: ${root}`);
    return { root, dispose: async () => {} };
  }
  const temporary = await mkdtemp(join(tmpdir(), "ox-repository-clone-"));
  const root = join(temporary, "checkout");
  try {
    await git(["clone", "--depth", "1", "--single-branch", url.href, root]);
    return { root, dispose: () => rm(temporary, { recursive: true, force: true }) };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

export function requireRepository(context: CliContext): string {
  return context.repository ?? fail("this command requires --repository <path-or-url>");
}

export async function withRepository<T>(
  origin: string,
  operation: (root: string, repository: RepositoryPackage) => Promise<T>,
): Promise<T> {
  const selected = await checkout(origin);
  try {
    return await operation(selected.root, await readRepository(selected.root, "built-in"));
  } finally {
    await selected.dispose();
  }
}

async function regularFile(path: string, maximumSize: number): Promise<void> {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > maximumSize) {
    throw new Error(`invalid repository file: ${path}`);
  }
}

async function validateServiceTree(path: string): Promise<void> {
  const root = await lstat(path);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error(`invalid service directory: ${path}`);
  let total = 0;
  const pending = [path];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const child = join(directory, entry.name);
      const metadata = await lstat(child);
      if (metadata.isSymbolicLink()) throw new Error(`symbolic links are unsupported: ${child}`);
      if (metadata.isDirectory()) pending.push(child);
      else if (metadata.isFile()) total += metadata.size;
      else throw new Error(`unsupported repository entry: ${child}`);
      if (total > 4_000_000) throw new Error(`service directory exceeds 4000000 bytes: ${path}`);
    }
  }
}

export async function readRepository(root: string, source: "built-in" | "external" = "external"): Promise<RepositoryPackage> {
  const packagePath = existsSync(join(root, "repository.json"))
    ? join(root, "repository.json")
    : join(root, "ox.json");
  await regularFile(packagePath, 512_000);
  const raw = JSON.parse(await readFile(packagePath, "utf8")) as Record<string, unknown>;
  const repository = validateRepositoryPackage(raw, source);
  if ("error" in repository) throw new Error(repository.error);
  const skillResult = readSkills(root, repository.skills, source);
  if (!skillResult.ok) throw new Error(skillResult.error);
  const identities = new Set<string>();
  const problems: string[] = [];
  for (const service of repository.services) {
    const identity = service.slice(service.indexOf(":") + 1);
    if (identities.has(identity)) throw new Error(`duplicate service identity: ${identity}`);
    identities.add(identity);
    const path = join(root, servicePath(service));
    await validateServiceTree(path);
    const manifestPath = join(path, "service.json");
    if (!existsSync(manifestPath) && existsSync(join(path, "manifest.json"))) {
      throw new Error(`${service} uses the unsupported manifest.json; rename it to service.json`);
    }
    await regularFile(manifestPath, 512_000);
    if (!service.startsWith("web:") && !service.startsWith("api:")) continue;
    const actionsPath = join(path, "actions.js");
    await regularFile(actionsPath, 1_000_000);
    problems.push(...(await serviceProblems(service, manifestPath)).map(problem => `${service}: ${problem}`));
  }
  if (problems.length) throw new Error(`repository has ${problems.length} invalid service ${problems.length === 1 ? "entry" : "entries"}:\n  ${problems.join("\n  ")}`);
  return repository;
}

async function serviceProblems(service: string, manifestPath: string): Promise<string[]> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(manifestPath, "utf8")); }
  catch (error) { return [`service.json is not valid JSON: ${(error as Error).message}`]; }
  const result = validateServiceManifest(raw, "repository");
  if (!result.ok) return result.errors;
  const identity = service.slice(service.indexOf(":") + 1);
  if (result.manifest.domain !== identity) return [`service.json domain "${result.manifest.domain}" does not match ${identity}`];
  if ((result.manifest.kind === "api") !== service.startsWith("api:")) return ["service.json kind does not match its directory"];
  return [];
}

export async function createSnapshot(sourceRoot: string): Promise<Snapshot> {
  const repository = await readRepository(sourceRoot);
  const temporary = await mkdtemp(join(tmpdir(), "ox-repository-snapshot-"));
  const root = join(temporary, "repository");
  await mkdir(root);
  try {
    await writeFile(join(root, "repository.json"), `${JSON.stringify(repository, null, 2)}\n`);
    for (const service of repository.services) {
      const path = servicePath(service);
      const destination = join(root, path);
      await cp(join(sourceRoot, path), destination, { recursive: true, errorOnExist: true });
    }
    for (const name of repository.skills) {
      await cp(join(sourceRoot, "skills", name), join(root, "skills", name), { recursive: true, errorOnExist: true });
    }
    await git(["init", "-q", "--initial-branch=main"], root);
    await git(["add", "-A"], root);
    const dates = {
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    };
    await git([
      "-c", "user.name=Ox",
      "-c", "user.email=local@ox.invalid",
      "-c", "commit.gpgsign=false",
      "commit", "-q", "-m", "Serve repository snapshot",
    ], root, dates);
    const head = await git(["rev-parse", "HEAD"], root);
    return {
      root,
      gitDir: join(root, ".git"),
      head,
      repository,
      dispose: () => rm(temporary, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

function packetLine(payload: string): string {
  return (payload.length + 4).toString(16).padStart(4, "0") + payload;
}

async function uploadPack(gitDir: string, req: Request, url: URL): Promise<Response | undefined> {
  const prefix = "/repository.git/";
  if (url.pathname === `${prefix}info/refs` && url.searchParams.get("service") === "git-upload-pack") {
    const process = Bun.spawn(["git", "upload-pack", "--stateless-rpc", "--advertise-refs", gitDir], { stdout: "pipe" });
    const output = await new Response(process.stdout).bytes();
    if (await process.exited !== 0) return new Response("git upload-pack failed", { status: 500 });
    return new Response(new Blob([packetLine("# service=git-upload-pack\n") + "0000", output]), {
      headers: {
        "content-type": "application/x-git-upload-pack-advertisement",
        "cache-control": "no-cache",
      },
    });
  }
  if (url.pathname === `${prefix}git-upload-pack` && req.method === "POST") {
    let input = new Uint8Array(await req.arrayBuffer());
    if (req.headers.get("content-encoding")?.includes("gzip")) input = Bun.gunzipSync(input);
    const process = Bun.spawn(["git", "upload-pack", "--stateless-rpc", gitDir], {
      stdin: input,
      stdout: "pipe",
    });
    const output = await new Response(process.stdout).bytes();
    if (await process.exited !== 0) return new Response("git upload-pack failed", { status: 500 });
    return new Response(output, {
      headers: {
        "content-type": "application/x-git-upload-pack-result",
        "cache-control": "no-cache",
      },
    });
  }
}

function originArgument(args: string[], context: CliContext, usage: string): string {
  if (args.includes("-h") || args.includes("--help")) {
    console.log(usage);
    process.exit(0);
  }
  if (args.length) fail(`unexpected argument: ${args[0]}`);
  return requireRepository(context);
}

async function inspectRepository(args: string[], context: CliContext): Promise<void> {
  const origin = originArgument(args, context, "Usage: ox --repository <path-or-url> repository inspect");
  const selected = await checkout(origin);
  try {
    process.stdout.write(`${JSON.stringify(await readRepository(selected.root), null, 2)}\n`);
  } finally {
    await selected.dispose();
  }
}

async function repositoryCheckExtensions(root: string, repository: RepositoryPackage): Promise<Record<string, RepositoryCheck>> {
  const extensions: Record<string, RepositoryCheck> = {};
  for (const relative of repository.validators ?? []) {
    const path = resolve(root, relative);
    if (!path.startsWith(`${resolve(root)}/`)) throw new Error(`validator escapes the repository: ${relative}`);
    await regularFile(path, 512_000);
    const module = await import(pathToFileURL(path).href) as { checks?: Record<string, unknown> };
    if (!module.checks || typeof module.checks !== "object") throw new Error(`${relative} must export checks: Record<string, (context) => problems>`);
    for (const [name, check] of Object.entries(module.checks)) {
      if (typeof check !== "function") throw new Error(`${relative}: check ${name} is not a function`);
      extensions[`${relative}#${name}`] = check as RepositoryCheck;
    }
  }
  return extensions;
}

async function validateRepository(args: string[], context: CliContext): Promise<void> {
  const json = args.includes("--json");
  const origin = originArgument(args.filter(argument => argument !== "--json"), context, "Usage: ox --repository <path-or-url> repository validate [--json]");
  const selected = await checkout(origin);
  try {
    const manifest = await readRepository(selected.root);
    const services: RepositoryCheckService[] = [];
    for (const id of manifest.services) {
      if (!id.startsWith("web:") && !id.startsWith("api:")) continue;
      const directory = join(selected.root, servicePath(id));
      services.push({ id, directory, manifest: JSON.parse(await readFile(join(directory, "service.json"), "utf8")) as ServiceManifest });
    }
    const results = await runRepositoryChecks({ root: selected.root, repository: manifest, services }, await repositoryCheckExtensions(selected.root, manifest));
    const { specs } = await readServiceSpecs(selected.root, manifest);
    const specced = new Set(specs.map(({ service, spec }) => `${service}:${spec.action}`));
    results.push({ check: "specCoverage", problems: services.flatMap(({ id, manifest: service }) => service.kind === "api" ? [] : service.actions
      .filter(action => isReadOnlyAction(action) && action.id !== "listSessions" && !specced.has(`${id}:${action.id}`))
      .map(action => ({ service: id, path: `actions.${action.id}`, message: "read-only action has no spec in specs.json", severity: "warning" as const }))) });
    const problems = results.flatMap(result => result.problems.map(problem => ({ check: result.check, severity: problem.severity ?? "error", ...problem })));
    const errors = problems.filter(problem => problem.severity === "error");
    if (json) process.stdout.write(`${JSON.stringify({ name: manifest.name, services: manifest.services.length, skills: manifest.skills.length, checks: results.map(result => result.check), problems }, null, 2)}\n`);
    else {
      for (const problem of problems) console.log(`${problem.severity === "error" ? terminalText("error", [C.bold]) : "warning"} ${problem.check} ${problem.service ? `${problem.service} ` : ""}${problem.path}: ${problem.message}`);
      if (!errors.length) console.log(`${terminalText("valid", [C.bold, C.sky])} ${manifest.name} services=${manifest.services.length} skills=${manifest.skills.length} checks=${results.length} warnings=${problems.length}`);
    }
    if (errors.length) fail(`repository has ${errors.length} check ${errors.length === 1 ? "error" : "errors"}`);
  } finally {
    await selected.dispose();
  }
}

async function testRepository(args: string[], context: CliContext): Promise<void> {
  const origin = originArgument(args.filter(argument => argument === "-h" || argument === "--help"), context, "Usage: ox --repository <path-or-url> repository test --profile <ws-url> [--install] [--service <id>,...] [--action <id>,...] [--spec <name>,...] [--json]");
  const selected = await checkout(origin);
  try {
    await runServiceSpecs(selected.root, await readRepository(selected.root), args, context);
  } finally {
    await selected.dispose();
  }
}

async function waitForTermination(): Promise<void> {
  await new Promise(resolve => {
    const done = () => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      resolve(undefined);
    };
    process.on("SIGINT", done);
    process.on("SIGTERM", done);
  });
}

async function serveRepository(args: string[], context: CliContext): Promise<void> {
  let port = 8100;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--port") port = Number(args[++index]);
    else if (argument === "-h" || argument === "--help") {
      console.log("Usage: ox --repository <path-or-url> repository serve [--port 8100]");
      return;
    } else fail(`unexpected argument: ${argument}`);
  }
  const origin = requireRepository(context);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail("--port must be an integer from 0 through 65535");
  const selected = await checkout(origin);
  let snapshot: Snapshot | undefined;
  try {
    snapshot = await createSnapshot(selected.root);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      routes: { "/health": () => new Response("ok") },
      async fetch(req) {
        const response = await uploadPack(snapshot!.gitDir, req, new URL(req.url));
        return response ?? new Response("not found", { status: 404 });
      },
    });
    const endpoint = `http://127.0.0.1:${server.port}/repository.git`;
    console.log(`READY ${endpoint}`);
    console.log(`repository=${basename(selected.root)} services=${snapshot.repository.services.length} skills=${snapshot.repository.skills.length} head=${snapshot.head.slice(0, 12)}`);
    await waitForTermination();
    await server.stop(true);
  } finally {
    await snapshot?.dispose();
    await selected.dispose();
  }
}
