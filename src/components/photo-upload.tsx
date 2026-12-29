"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { FormStatus } from "@/components/form-status";
import { MAX_PHOTO_BYTES, isAllowedMime, mimeFromFileName } from "@/lib/photo-utils";
import { startPhotoBatch, uploadPhoto, type PhotoStep } from "@/lib/photo-upload";
import type { PhotoAttachment } from "@/app/(app)/photos/actions";

type Status =
  | { phase: "idle" }
  | { phase: "uploading"; current: number; total: number; name: string; step: PhotoStep }
  | { phase: "error"; messages: string[] }
  | { phase: "done"; count: number; messages: string[] };

const MAX_MB = Math.round(MAX_PHOTO_BYTES / 1024 / 1024);

/** Some systems don't know HEIC and give it no type, so the name says. */
const typeOf = (file: File) => file.type || mimeFromFileName(file.name) || "";

export function PhotoUpload({
  attachment,
  label = "Add Photo",
  className,
}: {
  attachment: PhotoAttachment;
  label?: string;
  className?: string;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [status, setStatus] = useState<Status>({ phase: "idle" });
  const [, startTransition] = useTransition();
  const router = useRouter();

  function chooseFile() {
    const input = inputRef.current;
    if (!input) return;
    // Windows may not count HEIC as an image, and would leave it out of the
    // list. Only there: naming it can stop a phone sending a JPEG by itself.
    if (navigator.userAgent.includes("Windows")) input.accept = "image/*,.heic,.heif";
    input.click();
  }

  async function upload(files: FileList | File[]) {
    const list = Array.from(files).filter((f) => typeOf(f).startsWith("image/"));
    if (list.length === 0) {
      setStatus({ phase: "error", messages: ["Only image files are supported."] });
      return;
    }

    startPhotoBatch();
    let succeeded = 0;
    const problems: string[] = [];

    for (const [i, file] of list.entries()) {
      const onStep = (step: PhotoStep) =>
        setStatus({ phase: "uploading", current: i + 1, total: list.length, name: file.name, step });
      onStep("uploading");

      if (file.size > MAX_PHOTO_BYTES) {
        problems.push(`${file.name}: file is larger than ${MAX_MB}MB.`);
        continue;
      }
      if (!isAllowedMime(typeOf(file))) {
        problems.push(`${file.name}: unsupported file type (${file.type}).`);
        continue;
      }
      try {
        const result = await uploadPhoto(file, { attachment }, onStep);
        if (result.ok) succeeded += 1;
        else problems.push(`${file.name}: ${result.message}`);
      } catch {
        // One photo's failure never strands the rest.
        problems.push(`${file.name}: We couldn't add that photo. Please try again.`);
      }
    }

    if (succeeded === 0) {
      setStatus({ phase: "error", messages: problems });
      return;
    }

    setStatus({ phase: "done", count: succeeded, messages: problems });
    startTransition(() => router.refresh());
  }

  function onFiles(e: React.ChangeEvent<HTMLInputElement>) {
    if (e.target.files && e.target.files.length > 0) {
      void upload(e.target.files);
      e.target.value = "";
    }
  }

  function onDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void upload(e.dataTransfer.files);
    }
  }

  const isBusy = status.phase === "uploading";

  return (
    <div
      className={[
        // Bronze-rule dropzone, not a SaaS card. Quiet by default; lifts a
        // touch on drag-over.
        "group/photo-upload relative rounded-md border border-dashed border-accent-bronze/40 bg-surface/60 transition-colors",
        isDragging
          ? "border-accent-bronze/70 bg-accent-bronze/5"
          : "hover:border-accent-bronze/60 hover:bg-surface",
        className ?? "",
      ].join(" ")}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={onDrop}
    >
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        className="sr-only"
        onChange={onFiles}
      />
      <div className="flex flex-col items-center gap-3 px-5 py-8 text-center">
        <p className="eyebrow text-accent-bronze">Add to archive</p>
        <p className="max-w-sm text-sm text-foreground-muted">
          Drop photos here, or choose from your device.
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isBusy}
          onClick={chooseFile}
        >
          {isBusy
            ? `${status.step === "converting" ? "Converting" : "Uploading"} ${status.current}/${status.total}…`
            : label}
        </Button>
        <p className="text-sm text-foreground-subtle">
          JPG, PNG, WebP, GIF, HEIC · up to {MAX_MB}MB each · large photos are
          optimized for fast loading
        </p>
        <FormStatus tone="info" className="break-words">
          {status.phase === "uploading" && status.step === "converting"
            ? `Converting ${status.name} to a JPEG. This can take a few seconds.`
            : null}
        </FormStatus>
        <FormStatus tone="success">
          {status.phase === "done"
            ? `Added ${status.count} photo${status.count === 1 ? "" : "s"}.`
            : null}
        </FormStatus>
        <FormStatus tone="error" className="flex flex-col gap-1 break-words">
          {(status.phase === "error" || status.phase === "done") && status.messages.length > 0
            ? status.messages.map((message, i) => <span key={i}>{message}</span>)
            : null}
        </FormStatus>
      </div>
    </div>
  );
}
