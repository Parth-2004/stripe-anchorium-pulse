"use client";

import { Camera, ImageUp, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui";

/**
 * Reads a UPI QR with the camera or from a photo. Uses the browser's BarcodeDetector where there is one (Chrome,
 * Android) and the jsQR decoder elsewhere (Safari, Firefox), loaded only when needed. Nothing leaves the device:
 * the decoded text goes to `onResult`, the camera stops as soon as a code is read or the scanner closes.
 */

type Source = HTMLVideoElement | ImageBitmap;
type Detect = (src: Source) => Promise<string | null>;

type BarcodeDetectorLike = { detect(src: Source): Promise<{ rawValue: string }[]> };
type BarcodeDetectorCtor = { new (opts: { formats: string[] }): BarcodeDetectorLike; getSupportedFormats?: () => Promise<string[]> };

async function makeDetector(): Promise<Detect> {
  const BD = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  if (BD) {
    try {
      const formats = BD.getSupportedFormats ? await BD.getSupportedFormats() : ["qr_code"];
      if (formats.includes("qr_code")) {
        const d = new BD({ formats: ["qr_code"] });
        return async (src) => (await d.detect(src))[0]?.rawValue ?? null;
      }
    } catch {
      /* fall back to jsQR */
    }
  }
  const { default: jsQR } = await import("jsqr");
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return async (src) => {
    if (!ctx) return null;
    const w0 = src instanceof HTMLVideoElement ? src.videoWidth : src.width;
    const h0 = src instanceof HTMLVideoElement ? src.videoHeight : src.height;
    if (!w0 || !h0) return null;
    const scale = Math.min(1, 960 / Math.max(w0, h0));
    const w = Math.round(w0 * scale);
    const h = Math.round(h0 * scale);
    canvas.width = w;
    canvas.height = h;
    ctx.drawImage(src, 0, 0, w, h);
    return jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: "attemptBoth" })?.data ?? null;
  };
}

function cameraError(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Camera access was blocked. Allow it in your browser settings, or upload a photo of the QR.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No camera found. Upload a photo of the QR or type the UPI ID.";
  return "The camera couldn't start. Upload a photo of the QR or type the UPI ID.";
}

export function QrScanner({ onResult, onClose }: { onResult: (text: string) => void; onClose: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const done = useRef(onResult);
  done.current = onResult;

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer = 0;
    let stopped = false;
    void (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("This browser can't open the camera here. Upload a photo of the QR or type the UPI ID.");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      } catch (e) {
        setError(cameraError(e));
        return;
      }
      const video = videoRef.current;
      if (stopped || !video) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      video.srcObject = stream;
      try {
        await video.play();
      } catch {
        /* autoplay policies: the muted, playsInline video still renders frames */
      }
      setReady(true);
      const detect = await makeDetector();
      const tick = async () => {
        if (stopped) return;
        const text = await detect(video).catch(() => null);
        if (text && !stopped) {
          stopped = true;
          stream?.getTracks().forEach((t) => t.stop());
          done.current(text);
          return;
        }
        timer = window.setTimeout(() => void tick(), 250);
      };
      void tick();
    })();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div className="space-y-3 rounded-2xl border border-white/[0.08] bg-ink-950 p-3">
      <div className="relative aspect-square w-full overflow-hidden rounded-xl bg-black">
        <video ref={videoRef} muted playsInline className="size-full object-cover" aria-label="Camera preview for scanning the shop's UPI QR" />
        {!ready && !error ? <p className="absolute inset-0 grid place-items-center text-sm text-mist-400">Starting the camera…</p> : null}
        {ready ? <div className="pointer-events-none absolute inset-[18%] rounded-2xl border-2 border-pulse-300/80" aria-hidden /> : null}
      </div>
      {error ? <p className="text-sm text-amber-200">{error}</p> : <p className="text-xs text-mist-500">Point the camera at the shop&apos;s UPI QR. It reads it on this device.</p>}
      <div className="flex gap-2">
        <PhotoQrButton onResult={onResult} onError={setError} />
        <Button variant="ghost" size="sm" onClick={onClose}>
          <X className="size-4" aria-hidden /> Close
        </Button>
      </div>
    </div>
  );
}

/** Decode a QR from a photo (the camera roll, or a screenshot of a shop's QR). */
export function PhotoQrButton({ onResult, onError }: { onResult: (text: string) => void; onError: (msg: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          setBusy(true);
          try {
            const bitmap = await createImageBitmap(file);
            const text = await (await makeDetector())(bitmap);
            bitmap.close();
            if (text) onResult(text);
            else onError("No QR code found in that photo. Try a closer, sharper shot.");
          } catch {
            onError("That photo couldn't be read. Try another one, or type the UPI ID.");
          } finally {
            setBusy(false);
          }
        }}
      />
      <Button variant="secondary" size="sm" loading={busy} onClick={() => input.current?.click()}>
        <ImageUp className="size-4" aria-hidden /> Upload a photo
      </Button>
    </>
  );
}

export function ScanButton({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="secondary" onClick={onClick}>
      <Camera className="size-4" aria-hidden /> Scan the shop&apos;s QR
    </Button>
  );
}
