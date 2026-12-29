import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Log, errorText } from "../../../Diagnostics/Logging";
import { bytesHash } from "../../Storage/StorageRoot";
import { powershell } from "../../../Windows/Shared/system";

type Recognition = { language: string; text: string };
type Analysis = { pixelWidth: number; pixelHeight: number; recognizedText: string; recognizedTextTruncated: boolean; classifications: { label: string; confidence: number }[] };

const maximumEntries = 32;
const maximumRecognizedTextCharacters = 20_000;

const source = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime]
$null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$task=[WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'}|Select-Object -First 1
function Wait-Result($operation,$type){$running=$task.MakeGenericMethod($type).Invoke($null,@($operation));$running.Wait();$running.Result}
$file=Wait-Result ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:OX_IMAGE)) ([Windows.Storage.StorageFile])
$stream=Wait-Result ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder=Wait-Result ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$transform=New-Object Windows.Graphics.Imaging.BitmapTransform
$longest=[Math]::Max($decoder.PixelWidth,$decoder.PixelHeight)
$limit=[Windows.Media.Ocr.OcrEngine]::MaxImageDimension
if($longest -gt $limit){$transform.ScaledWidth=[Math]::Max(1,[Math]::Floor($decoder.PixelWidth*$limit/$longest));$transform.ScaledHeight=[Math]::Max(1,[Math]::Floor($decoder.PixelHeight*$limit/$longest))}
$bitmap=Wait-Result ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,[Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied,$transform,[Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,[Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engines=@([Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages())+@([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages|ForEach-Object{[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($_)})|Where-Object{$_}
$seen=@{}
$results=@(foreach($engine in $engines){$tag=$engine.RecognizerLanguage.LanguageTag;if($seen[$tag]){continue};$seen[$tag]=$true
$read=Wait-Result ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
@{language=$tag;text=(@($read.Lines|ForEach-Object{$_.Text}) -join [string][char]10)}})
@{width=$decoder.PixelWidth;height=$decoder.PixelHeight;results=$results}|ConvertTo-Json -Compress -Depth 4`;

const otherScript = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/gu;
const joined = /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu;

function detected(results: Recognition[]) {
  const nonLatin = results.find(({ text }) => (text.match(otherScript)?.length ?? 0) * 3 > (text.match(/\p{L}/gu)?.length ?? 0));
  return (nonLatin ?? results[0])?.text.replace(joined, "") ?? "";
}

async function analyzeUncached(data: Uint8Array): Promise<Analysis> {
  const folder = await mkdtemp(join(tmpdir(), "openox-vision-"));
  try {
    const path = join(folder, "image");
    await writeFile(path, data);
    const { stdout } = await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, OX_IMAGE: path } });
    const { width, height, results } = JSON.parse(stdout) as { width: number; height: number; results: Recognition[] };
    const text = detected(results);
    const recognizedText = [...text].slice(0, maximumRecognizedTextCharacters).join("");
    return { pixelWidth: width, pixelHeight: height, recognizedText, recognizedTextTruncated: recognizedText.length < text.length, classifications: [] };
  } finally { await rm(folder, { recursive: true, force: true }); }
}

const entries = new Map<string, Promise<Analysis | undefined>>();

export const OnDeviceVisionAnalyzer = {
  analyze(data: Uint8Array) {
    const digest = bytesHash(data);
    const known = entries.get(digest);
    if (known) {
      Log.agent.info(`OnDeviceVisionAnalyzer cache-hit bytes=${data.byteLength}`);
      return known;
    }
    const started = performance.now();
    const analysis = analyzeUncached(data).then(value => {
      Log.agent.info(`OnDeviceVisionAnalyzer analyzed bytes=${data.byteLength} size=${value.pixelWidth}x${value.pixelHeight} textChars=${value.recognizedText.length} ms=${Math.round(performance.now() - started)}`);
      return value;
    }, error => {
      Log.agent.error(`OnDeviceVisionAnalyzer analysis-failed bytes=${data.byteLength} error=${errorText(error).slice(-400)}`);
      return undefined;
    });
    entries.set(digest, analysis);
    if (entries.size > maximumEntries) entries.delete(entries.keys().next().value!);
    return analysis;
  },
};
