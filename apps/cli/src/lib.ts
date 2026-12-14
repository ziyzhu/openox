
export const C = {
  bold: "\x1b[1m",
  harvest: "\x1b[38;2;242;148;26m",
  sky: "\x1b[38;2;126;157;156m",
  moon: "\x1b[38;2;196;211;214m",
  dim: "\x1b[2m",
  reset: "\x1b[0m",
};

export const CLI_LOGO = "■     ■\n■ ■ ■ ■  Ox CLI\n  ■ ■\n  ■ ■";

type TerminalStream = { isTTY?: boolean };
type Environment = Record<string, string | undefined>;

export function terminalText(
  text: string,
  styles: string[],
  stream: TerminalStream = process.stdout,
  environment: Environment = process.env,
): string {
  if (!stream.isTTY || environment.NO_COLOR !== undefined || environment.TERM === "dumb") return text;
  return `${C.reset}${styles.join("")}${text}${C.reset}`;
}

function writeError(message: string): void {
  process.stderr.write(`${terminalText(message, [C.bold, C.moon], process.stderr)}\n`);
}

export const fail = (message: string): never => {
  writeError(`error: ${message}`);
  process.exit(1);
};

export type CliContext = { endpoint?: string; profile?: string; conversation?: string; repository?: string };
export type SubCommand = { fn: (args: string[], context: CliContext) => Promise<void>; desc: string };
export type CommandGroup = {
  fn: (args: string[], context: CliContext) => Promise<void> | void;
  desc: string;
  subs?: Record<string, { desc: string }>;
};

function printUsage(program: string, description: string, groups: Record<string, CommandGroup>): void {
  console.log(terminalText(CLI_LOGO, [C.bold, C.harvest]));
  console.log(`${description}\n`);
  console.log(`Usage: ${program} [--profile <ws-url-or-path>] [--conversation <conversation-id>] [--repository <path-or-url>] <command> [...flags] [...args]\n`);
  console.log("Commands:");
  const rows = Object.entries(groups).flatMap(([name, group]) => {
    const subs = Object.entries(group.subs ?? {});
    return subs.length
      ? subs.map(([sub, command]) => ({ command: `${name} ${sub}`, description: command.desc }))
      : [{ command: name, description: group.desc }];
  });
  const width = Math.max(...rows.map((row) => row.command.length));
  for (const row of rows) {
    const padding = " ".repeat(width + 4 - row.command.length);
    console.log(`  ${terminalText(row.command, [C.sky])}${padding}${terminalText(row.description, [C.dim])}`);
  }
  console.log("\nFlags:");
  const flags = [
    ["--profile <ws-url-or-path>", "A Profile open in Ox (ws://device:9876, or OX_PROFILE_ENDPOINT), or a Profile folder on disk"],
    ["--conversation <conversation-id>", "Conversation-bound VM in the Profile"],
    ["--repository <origin>", "Repository path or Git URL"],
    ["-v, --version", "Display the installed version and exit"],
    ["-h, --help", "Display this menu and exit"],
  ];
  const flagWidth = Math.max(...flags.map(([flag]) => flag!.length));
  for (const [flag, detail] of flags) {
    console.log(`  ${terminalText(flag!, [C.sky])}${" ".repeat(flagWidth + 4 - flag!.length)}${terminalText(detail!, [C.dim])}`);
  }
  console.log("");
}

export function parseGlobalOptions(args: string[]): { context: CliContext; rest: string[] } {
  const options = new Map<string, { key: keyof CliContext; requirement: string }>([
    ["--profile", { key: "profile", requirement: "a WebSocket URL or a Profile path" }],
    ["--conversation", { key: "conversation", requirement: "a conversation id" }],
    ["--repository", { key: "repository", requirement: "a path or URL" }],
  ]);
  const removedOptions = new Map([
    ["--runtime", "--runtime was removed; Ox owns service page implementation"],
    ["--vm-session", "--vm-session was renamed to --conversation"],
    ["--root", "--root was renamed to --profile"],
  ]);
  const context: CliContext = process.env.OX_REPOSITORY ? { repository: process.env.OX_REPOSITORY } : {};
  const seen = new Set<string>();
  const rest: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    const assignment = argument.indexOf("=");
    const flag = assignment === -1 ? argument : argument.slice(0, assignment);
    const removed = removedOptions.get(flag);
    if (removed) throw new Error(removed);
    const option = options.get(flag);
    if (!option) {
      rest.push(argument);
      continue;
    }
    if (seen.has(option.key)) throw new Error(`${flag} may only be specified once`);
    const value = assignment === -1 ? args[++index] : argument.slice(assignment + 1);
    if (!value || (assignment === -1 && value.startsWith("-"))) {
      throw new Error(`${flag} requires ${option.requirement}`);
    }
    const key = option.key === "profile" && /^wss?:\/\//i.test(value) ? "endpoint" : option.key;
    seen.add(option.key);
    context[key] = value;
  }
  return { context, rest };
}

export async function runCli(
  program: string,
  version: string,
  description: string,
  groups: Record<string, CommandGroup>,
  args: string[],
): Promise<void> {
  let parsed: ReturnType<typeof parseGlobalOptions>;
  try {
    parsed = parseGlobalOptions(args);
  } catch (error) {
    writeError(`error: ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.rest.length === 1 && (parsed.rest[0] === "-v" || parsed.rest[0] === "--version")) {
    console.log(version);
    return;
  }
  const [name, ...rest] = parsed.rest;
  if (!name || name === "help" || name === "-h" || name === "--help") {
    printUsage(program, description, groups);
    return;
  }
  const group = groups[name];
  const moved = MOVED_COMMANDS[name];
  if (!group && moved) {
    writeError(`error: ox ${name} moved to ${moved}`);
    process.exitCode = 1;
    return;
  }
  if (!group) {
    writeError(`Unknown command: ${name}`);
    console.log("");
    printUsage(program, description, groups);
    process.exitCode = 1;
    return;
  }
  try {
    validateContext(name, rest[0], parsed.context);
  } catch (error) {
    writeError(`error: ${(error as Error).message}`);
    process.exitCode = 1;
    return;
  }
  try { await group.fn(rest, parsed.context); }
  catch (error) { writeError(`error: ${(error as Error).message}`); process.exitCode = 1; }
}

const MOVED_COMMANDS: Record<string, string> = {
  profiles: "ox profile list",
  memory: "ox profile memory",
  skills: "ox profile skills, ox repository skills, or ox vm skills",
  artifacts: "ox profile files",
  discover: "ox profile discover",
  logs: "ox profile logs",
  providers: "ox profile providers",
};

function validateContext(command: string, subcommand: string | undefined, context: CliContext): void {
  const fileDownload = command === "files" && subcommand === "download";
  if (context.conversation && command !== "conversation" && command !== "vm" && !fileDownload) {
    throw new Error("--conversation applies only to ox conversation, ox vm, and ox files download");
  }
  if (context.profile && fileDownload) throw new Error("--profile does not apply to ox files download; use --conversation");
  if (context.conversation && command === "conversation" && (subcommand === "list" || subcommand === "new")) {
    throw new Error(`--conversation does not apply to ox conversation ${subcommand}`);
  }
  if (context.profile && command !== "profile") throw new Error("--profile <path> applies only to ox profile; use --profile <ws-url> for a Profile open in Ox");
  const headlessService = command === "service" && (subcommand === "invoke" || subcommand === "serve");
  if (context.repository && command !== "repository" && !headlessService) throw new Error("--repository applies only to ox repository, ox service invoke --headless, and ox service serve");
  const profileRepositoryAction = command === "repository" && ["list", "connect", "disconnect"].includes(subcommand ?? "");
  const repositoryTest = command === "repository" && subcommand === "test";
  if (context.repository && profileRepositoryAction) throw new Error(`--repository does not apply to ox repository ${subcommand}; use --profile <ws-url>`);
  const usesEndpoint = ["conversation", "vm", "profile", "files", "service"].includes(command) || profileRepositoryAction || repositoryTest;
  if (context.endpoint && !usesEndpoint) throw new Error("--profile <ws-url> applies only to ox profile, ox files, ox service, ox conversation, ox vm, and ox repository list|connect|disconnect|test");
}

export function group(name: string, desc: string, subs: Record<string, SubCommand>): CommandGroup {
  return { desc, subs, fn: (args, context) => dispatch(name, desc, subs, args, context) };
}

export async function dispatch(
  name: string,
  desc: string,
  subs: Record<string, SubCommand>,
  args: string[],
  context: CliContext,
  footer?: () => void,
): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === "-h" || sub === "--help") {
    console.log(`Usage: ox ${name} <subcommand> [...flags] [...args]`);
    console.log(`       ${terminalText(desc, [C.dim])}\n`);
    console.log("Subcommands:");
    const width = Math.max(...Object.keys(subs).map((key) => key.length));
    for (const [key, command] of Object.entries(subs)) {
      const padding = " ".repeat(width + 4 - key.length);
      console.log(`  ${terminalText(key, [C.sky])}${padding}${terminalText(command.desc, [C.dim])}`);
    }
    footer?.();
    console.log("");
    return;
  }
  const command = subs[sub];
  if (!command) fail(`Unknown ${name} subcommand: ${sub}`);
  await command.fn(rest, context);
}

export function failResult(label: string, error: string): never {
  writeError(`${label} failed: ${error}`);
  process.exit(1);
}

export function printResult(result: Record<string, unknown>): void {
  console.log(JSON.stringify(result.value ?? null, null, 2));
}
