import { run } from "../../../lib.ts";

const lockfile = /(?:^|\/)(?:bun\.lockb?|package-lock\.json)$/;
const allowed = ["1", "true", "yes"].includes(Bun.env.OX_ALLOW_LOCKFILE_CHANGE ?? "");
const { stdout } = await run(["git", "diff", "--cached", "--name-only"], { capture: true });
const staged = stdout.trim().split("\n").filter(path => lockfile.test(path));

if (staged.length && !allowed) {
  console.error(`FAIL staged lockfile changes:\n${staged.join("\n")}\nReview the dependency diff, then commit with OX_ALLOW_LOCKFILE_CHANGE=1.`);
  process.exit(1);
}
console.log(staged.length ? `PASS lockfile changes allowed: ${staged.join(", ")}` : "PASS no lockfile changes");
