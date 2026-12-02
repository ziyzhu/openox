import { chmod, cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import packageMetadata from "./package.json";
import { buildStandalone, nativePlatform } from "./standalone.ts";
import { profileFixtureReply } from "./standalone-profile-fixture.ts";

const { values } = parseArgs({ options: { out: { type: "string" } } });
const temporaryRoot = await mkdtemp(join(tmpdir(), "ox-cli-standalone-check-"));
const runtimeDirectory = join(temporaryRoot, "standalone runtime");
const repositoryDirectory = join(runtimeDirectory, "example repository");
const environment = { HOME: runtimeDirectory, PATH: "", TMPDIR: temporaryRoot };
const downloads = new Map<string, string>();
const server = Bun.serve({
  port: 0,
  fetch(request, server) {
    if (server.upgrade(request)) return;
    const path = new URL(request.url).pathname;
    if (path === "/repos/ziyzhu/openox/releases") {
      return Response.json([{ tag_name: `ox-cli-v${packageMetadata.version}`, draft: false, prerelease: false }, { tag_name: "ox-cli-v0.0.1", draft: false, prerelease: false }]);
    }
    const artifact = downloads.get(path);
    if (artifact) return new Response(Bun.file(artifact));
    return new Response("Not found", { status: 404 });
  },
  websocket: {
    message(socket, message) {
      socket.send(JSON.stringify(profileFixtureReply(JSON.parse(String(message)))));
    },
  },
});

try {
  const archive = await buildStandalone(nativePlatform, values.out ?? join(temporaryRoot, "artifacts"));
  await mkdir(runtimeDirectory);
  downloads.set(`/ox-cli-${nativePlatform}.tar.gz`, archive);
  downloads.set("/SHA256SUMS", join(resolve(values.out ?? join(temporaryRoot, "artifacts")), `SHA256SUMS-${nativePlatform}`));
  const tools = join(temporaryRoot, "tools");
  await mkdir(tools);
  for (const tool of ["uname", "curl", "tar", "gzip", "mktemp", "tr", "sed", "awk", "sort", "head", "chmod", "mv", "rm", "mkdir", "ls", "shasum", "sha256sum"]) {
    const path = Bun.which(tool);
    if (path && tool !== "curl") await symlink(path, join(tools, tool));
  }
  const curl = join(tools, "curl");
  await writeFile(curl, `#!/bin/sh
for argument do
  case "$argument" in
    https://github.com/ziyzhu/openox/releases/download/*) argument="http://127.0.0.1:${server.port}/\${argument##*/}" ;;
  esac
  set -- "$@" "$argument"
  shift
done
exec '${Bun.which("curl")!.replaceAll("'", "'\\''")}' "$@"
`);
  await chmod(curl, 0o755);
  await run(["/bin/sh", join(import.meta.dir, "install.sh")], {
    ...environment, PATH: tools, OX_INSTALL_DIR: runtimeDirectory, OX_CLI_VERSION: packageMetadata.version,
  });
  await cp(resolve(import.meta.dir, "../../examples/repository"), repositoryDirectory, { recursive: true });
  await writeFile(join(runtimeDirectory, "bunfig.toml"), 'preload = ["./does-not-exist.ts"]\n');
  await writeFile(join(runtimeDirectory, ".env"), "OX_PROFILE_ENDPOINT=ws://127.0.0.1:1\n");
  const executable = join(runtimeDirectory, "ox");
  const version = (await run([executable, "--version"])).trim();
  if (version !== packageMetadata.version) throw new Error(`Unexpected version: ${version}`);
  const help = await run([executable, "--help"]);
  if (!help.includes("vm inspect")) throw new Error("Standalone help omitted VM commands");
  if (/^\s+serve\s/m.test(help)) throw new Error("Standalone help exposed the extracted Pi MCP server command");
  const services = JSON.parse(await run([executable, "--repository", repositoryDirectory, "repository", "services", "--json"]));
  if (!services.some((service: { domain: string }) => service.domain === "example.com")) {
    throw new Error("Standalone executable could not inspect the example repository");
  }
  await run([executable, "--repository", repositoryDirectory, "repository", "validate"]);
  const candidates = JSON.parse(await run([executable, "profile", "discover", "--all", "--json"]));
  const configured = candidates.devices.find((device: { source: string }) => device.source === "configuration");
  if (configured?.endpoint !== "ws://127.0.0.1:9876") throw new Error("Standalone loaded the working directory's .env");
  const inventory = JSON.stringify({ devices: { fixture: [{ name: "Standalone fixture", udid: "standalone-fixture", state: "Booted" }] } });
  await writeFile(join(tools, "xcrun"), `#!/bin/sh\nif [ "$2" = list ]; then\n  printf '%s\\n' '${inventory}'\nelse\n  printf '%s\\n' '1234 0 UIKitApplication:ai.openox.fixture'\nfi\n`);
  await writeFile(join(tools, "lsof"), `#!/bin/sh\nprintf '%s\\n' 'p1234' 'n127.0.0.1:${server.port}'\n`);
  for (const tool of ["xcrun", "lsof"]) await chmod(join(tools, tool), 0o755);
  const discovery = JSON.parse(await run([executable, "--profile", `ws://127.0.0.1:${server.port}`, "profile", "discover", "--json"], { ...environment, PATH: tools }));
  if (process.platform === "darwin" && !discovery.devices.some((device: { source: string }) => device.source === "simctl")) {
    throw new Error("Standalone Profile discovery did not use native Simulator inventory and listeners");
  }
  if (!discovery.devices.some((device: { endpoint: string; reachable: boolean }) =>
    device.endpoint === `ws://127.0.0.1:${server.port}` && device.reachable)) {
    throw new Error("Standalone Profile discovery missed the reachable fixture");
  }
  const conversations = JSON.parse(await run([executable, "--profile", `ws://127.0.0.1:${server.port}`, "conversation", "list", "--json"]));
  if (conversations[0]?.id !== "standalone-smoke") throw new Error("Standalone Profile request failed");
  const profileArgs = [executable, "--profile", `ws://127.0.0.1:${server.port}`];
  const created = JSON.parse(await run([...profileArgs, "conversation", "new", "--temporary", "--provider", "mock", "--model", "mock", "--json"]));
  const outcome = JSON.parse(await run([...profileArgs, "--conversation", created.conversationId, "conversation", "send", "hello", "--json"]));
  if (outcome.outcome !== "completed" || outcome.text !== "Hello from the fixture.") throw new Error("Standalone conversation send failed");
  const snapshot = JSON.parse(await run([...profileArgs, "--conversation", created.conversationId, "conversation", "inspect", "--json"]));
  if (snapshot.id !== created.conversationId || snapshot.isBusy || !snapshot.messages.length) throw new Error("Standalone conversation inspection failed");
  const updated = await run([executable, "update"], { ...environment, OX_CLI_RELEASES_URL: `http://127.0.0.1:${server.port}/repos/ziyzhu/openox/releases` });
  if (!updated.includes(`Ox CLI ${packageMetadata.version} is up to date.`)) throw new Error(`Standalone update check failed: ${updated}`);
  console.log(`PASS standalone ${nativePlatform}: download, install, version, help, repository validation, discovery, conversation create/send/inspect, update check; no Bun or Node on PATH`);
} finally {
  server.stop(true);
  await rm(temporaryRoot, { recursive: true, force: true });
}

async function run(cmd: string[], env: Record<string, string | undefined> = environment): Promise<string> {
  const child = Bun.spawn({ cmd, cwd: runtimeDirectory, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(`${cmd[0]} exited ${code}\n${stderr}`);
  return stdout;
}
