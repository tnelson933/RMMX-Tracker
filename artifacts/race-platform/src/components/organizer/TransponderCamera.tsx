import { useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Camera, Loader2 } from "lucide-react";

/**
 * RM TrackR registry: take photos of transponders with the computer's webcam
 * (or a phone's camera) right on the page, instead of emailing and uploading
 * them (owner, 2026-11-30). Each photo goes straight to the number reader.
 */
export function TransponderCamera({ open, onOpenChange, onPhoto }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPhoto: (file: File) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [taken, setTaken] = useState(0);
  const [flash, setFlash] = useState(false);

  const stop = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  useEffect(() => {
    if (!open) { stop(); setTaken(0); return; }
    let cancelled = false;
    (async () => {
      setStarting(true); setError(null);
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("This browser can't use a camera here. Use Chrome or Edge, or upload a photo instead.");
        setStarting(false); return;
      }
      try {
        stop();
        // As sharp as the camera allows: the IDs are small print.
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: deviceId
            ? { deviceId: { exact: deviceId }, width: { ideal: 3840 }, height: { ideal: 2160 } }
            : { facingMode: { ideal: "environment" }, width: { ideal: 3840 }, height: { ideal: 2160 } },
        });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play().catch(() => {}); }
        // Names are only listed once permission is granted.
        const all = await navigator.mediaDevices.enumerateDevices();
        if (!cancelled) setCameras(all.filter((d) => d.kind === "videoinput"));
      } catch (err: any) {
        setError(err?.name === "NotAllowedError"
          ? "The camera is blocked. Allow camera access for this site in the browser (the camera icon in the address bar), then try again."
          : err?.name === "NotFoundError"
            ? "No camera was found. Plug in a webcam, or upload a photo instead."
            : "The camera couldn't start. Close other apps using it, then try again.");
      } finally {
        if (!cancelled) setStarting(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open, deviceId]);

  useEffect(() => () => stop(), []);

  const snap = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")!.drawImage(video, 0, 0);
    canvas.toBlob((blob) => {
      if (!blob) return;
      const n = taken + 1;
      setTaken(n);
      setFlash(true); setTimeout(() => setFlash(false), 150);
      onPhoto(new File([blob], `camera-photo-${n}.jpg`, { type: "image/jpeg" }));
    }, "image/jpeg", 0.92);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="font-heading uppercase">Take photos of the transponders</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Point the camera straight down at the tray so every number is sharp and fills the picture. Avoid glare. Take as many photos as you need; each one is read while you carry on.
        </p>
        {error ? (
          <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>
        ) : (
          <div className="relative overflow-hidden rounded-lg bg-black">
            <video ref={videoRef} playsInline muted className="w-full max-h-[60vh] object-contain" />
            {starting && <div className="absolute inset-0 flex items-center justify-center text-white"><Loader2 className="animate-spin" /></div>}
            {flash && <div className="absolute inset-0 bg-white/70" />}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {cameras.length > 1 && (
            <select
              className="h-9 rounded-md border border-input bg-background px-2 text-sm"
              value={deviceId || (streamRef.current?.getVideoTracks()[0]?.getSettings().deviceId ?? "")}
              onChange={(e) => setDeviceId(e.target.value)}
              aria-label="Camera"
            >
              {cameras.map((c, i) => <option key={c.deviceId} value={c.deviceId}>{c.label || `Camera ${i + 1}`}</option>)}
            </select>
          )}
          <Button onClick={snap} disabled={!!error || starting} className="gap-1.5 font-heading uppercase"><Camera size={16} /> Take photo</Button>
          {taken > 0 && <span className="text-sm text-muted-foreground">{taken} photo{taken === 1 ? "" : "s"} taken</span>}
          <Button variant="outline" className="ml-auto" onClick={() => onOpenChange(false)}>Done</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
