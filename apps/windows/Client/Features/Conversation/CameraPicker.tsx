import { useEffect, useRef, useState } from "react";
import { Camera } from "lucide-react";
import type { Failure } from "../../UI/SettingsComponents";
import { Button } from "../../UI/Surfaces";
import { t } from "../../../Windows/Renderer/L10n";

export function CameraPanel({ capture, onError }: { capture: (file: File) => void; onError: Failure }) {
  const video = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let media: MediaStream | undefined;
    if (!navigator.mediaDevices?.getUserMedia) { onError(new Error(t("Camera is unavailable on this device"))); return; }
    void navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }).then(stream => {
      if (cancelled) { stream.getTracks().forEach(track => track.stop()); return; }
      media = stream;
      if (video.current) video.current.srcObject = stream;
    }, onError);
    return () => { cancelled = true; media?.getTracks().forEach(track => track.stop()); };
  }, [onError]);
  return <div className="camera-panel"><video ref={video} autoPlay playsInline muted onCanPlay={() => setReady(true)} aria-label={t("Camera preview")} />
    <Button tone="primary" disabled={!ready} onClick={() => {
      const view = video.current;
      if (!view || !view.videoWidth) return;
      const image = document.createElement("canvas");
      image.width = view.videoWidth; image.height = view.videoHeight;
      image.getContext("2d")?.drawImage(view, 0, 0);
      image.toBlob(bytes => { if (bytes && video.current === view) capture(new File([bytes], "Photo.jpg", { type: "image/jpeg" })); }, "image/jpeg", .9);
    }}><Camera size={17} />{t("Take Photo")}</Button></div>;
}
