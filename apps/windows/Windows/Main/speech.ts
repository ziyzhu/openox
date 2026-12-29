import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { Log } from "../../Diagnostics/Logging";
import { powershell } from "../Shared/system";

const source = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false
Add-Type -AssemblyName System.Speech
Add-Type -ReferencedAssemblies System.Speech -TypeDefinition @'
using System;using System.Collections.Generic;using System.Globalization;using System.Linq;using System.Text;using System.Threading;using System.Speech.Recognition;using Microsoft.Win32;
public static class OxSpeech{
static readonly object Gate=new object();
static string Decode(string value){return Encoding.UTF8.GetString(Convert.FromBase64String(value));}
public static void Wait(){var line=Console.In.ReadLine();if(line==null)return;var parts=line.Split(' ');Run(Decode(parts[0]),parts.Length>1?Decode(parts[1]):"");}
static void Write(string type,string value){lock(Gate){Console.Out.WriteLine(type+" "+Convert.ToBase64String(Encoding.UTF8.GetBytes(value)));Console.Out.Flush();}}
public static void Run(string language,string wave){
const string consent="HKEY_CURRENT_USER\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\CapabilityAccessManager\\\\ConsentStore\\\\microphone";
if(wave==""&&new[]{consent,consent+"\\\\NonPackaged"}.Any(key=>(Registry.GetValue(key,"Value","") as string)=="Deny")){Write("error","microphonePermission");return;}
var installed=SpeechRecognitionEngine.InstalledRecognizers();
var wanted=language==""?CultureInfo.CurrentUICulture.Name:language;
var chosen=installed.FirstOrDefault(item=>item.Culture.Name.Equals(wanted,StringComparison.OrdinalIgnoreCase))??installed.FirstOrDefault(item=>item.Culture.TwoLetterISOLanguageName==wanted.Split('-')[0].ToLowerInvariant());
if(chosen==null){Write("error","unsupportedLanguage");return;}
using(var engine=new SpeechRecognitionEngine(chosen)){
var words=new List<string>();var partial="";var done=new ManualResetEvent(false);
engine.LoadGrammar(new DictationGrammar());
engine.AudioLevelUpdated+=(s,e)=>Write("level",e.AudioLevel.ToString());
engine.SpeechHypothesized+=(s,e)=>{lock(words){partial=e.Result.Text;Write("text",string.Join(" ",words.Concat(new[]{partial})));}};
engine.SpeechRecognized+=(s,e)=>{lock(words){partial="";if(e.Result.Text!="")words.Add(e.Result.Text);Write("text",string.Join(" ",words));}};
engine.RecognizeCompleted+=(s,e)=>done.Set();
try{if(wave=="")engine.SetInputToDefaultAudioDevice();else engine.SetInputToWaveFile(wave);engine.RecognizeAsync(RecognizeMode.Multiple);}
catch(InvalidOperationException){Write("error","microphoneUnavailable");return;}
Write("ready",chosen.Culture.Name);
if(Console.In.ReadLine()==null)return;
if(wave==""){engine.RecognizeAsyncStop();}
done.WaitOne(8000);
lock(words){if(partial!="")words.Add(partial);Write("done",string.Join(" ",words));}
}}}
'@
[OxSpeech]::Wait()`;

const messages: Record<string, string> = {
  microphonePermission: "Allow microphone access to use voice input.",
  unsupportedLanguage: "On-device speech recognition is unavailable for this language.",
  microphoneUnavailable: "Couldn't start the microphone. Please try again.",
  unavailable: "Speech recognition is unavailable. Please try again.",
};

export type SpeechUpdate = { transcript?: string; level?: number; failure?: string };
type Session = { id: string; child: ChildProcessWithoutNullStreams; finished: Promise<string>; stopped: boolean; abandon: () => void };
const encoded = (value: string) => Buffer.from(value, "utf8").toString("base64");

export class SpeechRecording {
  private session?: Session;
  private standby?: ChildProcessWithoutNullStreams;
  private closed = false;

  constructor(private readonly emit: (id: string, update: SpeechUpdate) => void) {
    setTimeout(() => this.warm(), 3000).unref();
  }

  warm() {
    if (this.closed || this.standby && this.standby.exitCode === null && !this.standby.killed) return;
    const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")], { windowsHide: true });
    child.stdin.on("error", () => {});
    child.stderr.resume();
    child.on("error", () => {});
    child.on("close", () => { if (this.standby === child) this.standby = undefined; });
    this.standby = child;
  }

  close() {
    this.closed = true;
    this.cancel();
    this.standby?.kill();
    this.standby = undefined;
  }

  async start(id: string, language: string, file = "") {
    this.cancel();
    const started = performance.now();
    this.warm();
    const child = this.standby;
    this.standby = undefined;
    if (!child) throw new Error(messages.unavailable);
    child.stdin.write(`${encoded(language)} ${encoded(file)}\n`);
    const ready = Promise.withResolvers<void>(), finished = Promise.withResolvers<string>();
    finished.promise.catch(() => {});
    const session: Session = { id, child, finished: finished.promise, stopped: false, abandon: () => { const error = new Error(messages.unavailable); ready.reject(error); finished.reject(error); } };
    ready.promise.catch(() => {});
    this.session = session;
    let capturing = false;
    const fail = (code: string) => {
      const error = new Error(messages[code] ?? messages.unavailable);
      if (!session.stopped) Log.ui.error(`SpeechInput.failed session=${id} code=${code} capturing=${capturing}`);
      if (capturing && !session.stopped) this.emit(id, { failure: error.message });
      session.stopped = true;
      ready.reject(error);
      finished.reject(error);
    };
    createInterface({ input: child.stdout }).on("line", line => {
      const [type, encoded = ""] = line.split(" ");
      const value = Buffer.from(encoded, "base64").toString("utf8");
      if (session.stopped) return;
      if (type === "ready") {
        capturing = true;
        Log.ui.info(`SpeechInput.capture started session=${id} locale=${value} ms=${Math.round(performance.now() - started)}`);
        ready.resolve();
      } else if (type === "level") this.emit(id, { level: Math.min(1, Number(value) / 100) });
      else if (type === "text") this.emit(id, { transcript: value });
      else if (type === "error") fail(value);
      else if (type === "done") {
        session.stopped = true;
        Log.ui.info(`SpeechInput.completed session=${id} chars=${value.length}`);
        finished.resolve(value.trim());
      }
    });
    child.on("error", () => fail("unavailable"));
    child.on("close", () => { if (!session.stopped) fail("unavailable"); if (this.session === session) this.session = undefined; this.warm(); });
    await ready.promise;
  }

  finish(id: string) {
    const session = this.session;
    if (session?.id !== id) throw new Error(messages.unavailable);
    session.child.stdin.write("finish\n");
    return session.finished;
  }

  cancel(id = this.session?.id) {
    const session = this.session;
    if (!session || session.id !== id) return;
    this.session = undefined;
    session.stopped = true;
    session.abandon();
    session.child.kill();
    Log.ui.info(`SpeechInput.capture stopped session=${id}`);
  }
}
