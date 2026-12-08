"use client";

import { useEffect, useRef, useState } from "react";
import type { IScannerControls } from "@zxing/browser";

const ticketCode = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export default function TicketQrScanner({ onTicket, reloadHref }: {
  onTicket: (code: string) => void;
  reloadHref: string;
}) {
  const preview = useRef<HTMLVideoElement>(null);
  const submit = useRef(onTicket);
  const [status, setStatus] = useState("Starting camera…");
  const [cameraError, setCameraError] = useState(false);

  useEffect(() => { submit.current = onTicket; }, [onTicket]);

  useEffect(() => {
    const video = preview.current;
    if (!video) return;
    let cancelled = false;
    let scanned = false;
    let controls: IScannerControls | undefined;
    let stream: MediaStream | undefined;

    function release() {
      controls?.stop();
      controls = undefined;
      stream?.getTracks().forEach((track) => track.stop());
      stream = undefined;
      if (video) video.srcObject = null;
    }

    async function start() {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("Camera unavailable");
        const { BrowserQRCodeReader } = await import("@zxing/browser");
        if (cancelled) return;
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" } } });
        if (cancelled) { release(); return; }

        const started = await new BrowserQRCodeReader().decodeFromStream(stream, video!, (result, _error, activeControls) => {
          if (cancelled || scanned || !result) return;
          const code = result.getText().trim();
          if (!ticketCode.test(code)) {
            setStatus("That QR code is not a Burton Pride ticket. Try the QR code from the ticket email.");
            return;
          }
          scanned = true;
          controls = activeControls;
          release();
          submit.current(code.toLowerCase());
        });
        if (!scanned) {
          controls = started;
          if (cancelled) release();
          else setStatus("Position one ticket QR code in the camera view.");
        }
      } catch {
        release();
        if (!cancelled && !scanned) {
          setCameraError(true);
          setStatus("Camera unavailable. Allow camera access for this page or enter the ticket code below.");
        }
      }
    }

    void start();
    return () => { cancelled = true; release(); };
  }, []);

  return (
    <div className="mt-3 space-y-2">
      <video
        ref={preview}
        aria-label="Ticket QR scanner camera preview"
        muted
        playsInline
        className={cameraError ? "hidden" : "aspect-video w-full rounded-xl border border-white/15 bg-black object-contain"}
      />
      <p role={cameraError ? "alert" : "status"} className={cameraError ? "text-sm text-amber-200" : "text-sm text-slate-300"}>{status}</p>
      {cameraError && <a href={reloadHref} className="text-sm text-violet-200 underline">Reload Ticket Hub</a>}
    </div>
  );
}
