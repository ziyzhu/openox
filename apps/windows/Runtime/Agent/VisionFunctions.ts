import { Log } from "../../Diagnostics/Logging";
import type { OxFunctionHandler, OxFunctionHost } from "../VM/OxFunctionBridge";
import { OnDeviceVisionAnalyzer } from "./ModelAdapters/OnDeviceVisionAnalyzer";

export function visionFunctions(host: OxFunctionHost): Record<string, OxFunctionHandler> {
  return {
    "ox.vision.analyze": async (options, call) => {
      const source = String(options.source).replace(/^\/+/, "");
      const path = source.includes("/") || call.temporary ? source : `conversations/${call.reference.conversationID}/${source}`;
      await host.approveBuiltIn("ox.vision.analyze", call, String(options.purpose), { source });
      const media = await call.files.media(path, call.signal);
      if (media.kind !== "image") throw new Error(`ox.vision.analyze: file is not an image: ${path}`);
      const analysis = await OnDeviceVisionAnalyzer.analyze(media.data);
      call.signal.throwIfAborted();
      if (!analysis) throw new Error(`ox.vision.analyze: image could not be analyzed: ${path}`);
      Log.session.info(`bridge.vision.analyze path=${path} bytes=${media.data.byteLength} size=${analysis.pixelWidth}x${analysis.pixelHeight} textChars=${analysis.recognizedText.length} labels=0`);
      return { filename: media.displayName, mimeType: media.mimeType, ...analysis, processing: "on-device" };
    },
  };
}
