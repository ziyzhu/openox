import fs from "node:fs";
import { dirname } from "node:path";
import piPackage from "../node_modules/@earendil-works/pi-coding-agent/package.json" with { type: "file" };
import photonWasm from "@silvia-odwyer/photon-node/photon_rs_bg.wasm" with { type: "file" };

const readFileSync = fs.readFileSync;
fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: unknown) =>
  readFileSync(typeof path === "string" && path.endsWith("/photon_rs_bg.wasm") ? photonWasm : path, options as never)) as typeof fs.readFileSync;
process.env.PI_PACKAGE_DIR = dirname(piPackage as unknown as string);
await import("../node_modules/@earendil-works/pi-coding-agent/dist/bun/cli.js");
delete process.env.PI_PACKAGE_DIR;
