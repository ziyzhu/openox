import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { Log, errorText } from "../../Diagnostics/Logging";
import type { DurableRuntime, JSONObject } from "../Durable/DurableRuntime";
import { fileBytes } from "../Storage/StorageRoot";
import { powershell } from "../../Windows/Shared/system";

export type TransmittedFile = { path: string; name: string; source: { kind: "original" } | { kind: "compressed"; directory: string } };

const videoExtensions = new Set([".mp4", ".m4v", ".mov", ".mpeg", ".mpg", ".avi", ".webm", ".mkv", ".wmv", ".3gp"]);
const isMovie = (name: string) => videoExtensions.has(extname(name).toLowerCase());
const baseName = (name: string) => basename(name, extname(name));

const exporter = `$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
try{
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Windows.Media.Transcoding.MediaTranscoder,Windows.Media.Transcoding,ContentType=WindowsRuntime]
$null=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$methods=[System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1}
$operation=($methods|Where-Object{$_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'})[0]
$progress=($methods|Where-Object{$_.GetParameters()[0].ParameterType.Name -eq 'IAsyncActionWithProgress\`1'})[0].MakeGenericMethod([double])
function Await($task,$type){$t=$operation.MakeGenericMethod($type).Invoke($null,@($task));$t.Wait();$t.Result}
$source=Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:OX_VIDEO_INPUT)) ([Windows.Storage.StorageFile])
[IO.File]::WriteAllBytes($env:OX_VIDEO_OUTPUT,[byte[]]@())
$target=Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:OX_VIDEO_OUTPUT)) ([Windows.Storage.StorageFile])
$profile=[Windows.Media.MediaProperties.MediaEncodingProfile]::CreateMp4([Windows.Media.MediaProperties.VideoEncodingQuality]::HD720p)
$profile.Video.Bitrate=4000000
$transcoder=New-Object Windows.Media.Transcoding.MediaTranscoder
$prepared=Await ($transcoder.PrepareFileTranscodeAsync($source,$target,$profile)) ([Windows.Media.Transcoding.PrepareTranscodeResult])
if(-not $prepared.CanTranscode){throw "Cannot transcode: $($prepared.FailureReason)"}
$task=$progress.Invoke($null,@($prepared.TranscodeAsync()));$task.Wait()
}catch{[Console]::Error.WriteLine($_.Exception.GetBaseException().Message);exit 1}`;

function export720p(input: string, output: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(exporter, "utf16le").toString("base64")],
      { windowsHide: true, env: { ...process.env, OX_VIDEO_INPUT: input, OX_VIDEO_OUTPUT: output } });
    let failure = "";
    child.stdout.resume();
    child.stderr.on("data", chunk => { failure += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(failure.trim().slice(0, 400) || `Video export exited with code ${code}`)));
  });
}

async function stagingDirectory() {
  const parent = join(tmpdir(), "OpenOx", "temporary");
  await mkdir(parent, { recursive: true });
  return mkdtemp(join(parent, ".video-transmission-"));
}

async function cleanup(directory: string, operation: string) {
  await rm(directory, { recursive: true, force: true }).catch(error => Log.session.error(`FileStaging.cleanup failed operation=${operation} error=${errorText(error)}`));
}

export const VideoTransmission = {
  async prepare(path: string, name: string): Promise<TransmittedFile> {
    const original: TransmittedFile = { path, name, source: { kind: "original" } };
    if (!isMovie(path)) return original;
    const startedAt = performance.now();
    let directory: string | undefined;
    try {
      const staging = directory = await stagingDirectory();
      const output = join(staging, baseName(name) + ".mp4");
      await export720p(path, output);
      const before = (await stat(path)).size, after = (await stat(output)).size;
      const durationMs = Math.round(performance.now() - startedAt);
      if (after >= before) {
        Log.session.info(`VideoTransmission.original bytes=${before} compressedBytes=${after} durationMs=${durationMs}`);
        await cleanup(staging, "video-transmission");
        return original;
      }
      Log.session.info(`VideoTransmission.compressed bytes=${before} compressedBytes=${after} durationMs=${durationMs}`);
      return { path: output, name: basename(output), source: { kind: "compressed", directory: staging } };
    } catch (error) {
      Log.session.error(`VideoTransmission.failed error=${errorText(error)}`);
      if (directory) await cleanup(directory, "video-transmission");
      return original;
    }
  },

  async discard(file: TransmittedFile) {
    if (file.source.kind === "compressed") await cleanup(file.source.directory, "video-transmission");
  },

  async modelInput(descriptor: JSONObject, runtime: DurableRuntime, name: string): Promise<{ data: Uint8Array; name: string } | undefined> {
    const digest = descriptor.sha256;
    if (!isMovie(name) || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return undefined;
    const cache = join(tmpdir(), "OpenOx", "ModelVideoInputs");
    const cached = join(cache, digest + ".mp4");
    const outputName = baseName(name) + ".mp4";
    const known = await readFile(cached).catch(() => undefined);
    if (known && known.length <= fileBytes) return { data: known, name: outputName };
    let staging: string | undefined;
    try {
      const directory = staging = await stagingDirectory();
      const source = join(directory, basename(name));
      await writeFile(source, await runtime.readFile(descriptor));
      const transmitted = await VideoTransmission.prepare(source, name);
      try {
        if (transmitted.source.kind !== "compressed" || (await stat(transmitted.path)).size > fileBytes) {
          Log.session.info(`VideoTransmission.modelInput tooLarge digest=${digest.slice(0, 12)}`);
          return undefined;
        }
        await mkdir(cache, { recursive: true });
        await copyFile(transmitted.path, cached);
        return { data: await readFile(cached), name: outputName };
      } finally { await VideoTransmission.discard(transmitted); }
    } catch (error) {
      Log.session.error(`VideoTransmission.modelInput failed error=${errorText(error)}`);
      return undefined;
    } finally { if (staging) await cleanup(staging, "model-video"); }
  },
};
