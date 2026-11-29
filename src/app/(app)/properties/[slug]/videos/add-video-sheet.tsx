"use client";

/**
 * Add a How-To Video (PRD 41, slice 1).
 *
 * Two ways in, in a side sheet like Add Photos:
 *   * Upload a Video (primary, when the family channel is connected): pick or
 *     record a clip, give it a title, and it goes from the phone straight to
 *     YouTube with a progress bar. A dropped connection resumes on its own.
 *   * Paste a Link: for a clip already on YouTube, any URL form.
 *
 * Both show the same privacy note up front, because an unlisted video is
 * viewable by anyone who has the link.
 */

import { useActionState, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FormStatus } from "@/components/form-status";
import {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_SECONDS,
  parseYouTubeId,
  youTubeThumbnailUrl,
} from "@/lib/youtube/ids";
import { UploadError, uploadToYouTube } from "@/lib/youtube/resumable-upload";
import {
  addVideoByLink,
  finishVideoUpload,
  startVideoUpload,
  type VideoFormState,
} from "./actions";

type Source = "upload" | "link";

export function AddVideoSheet({
  propertyId,
  propertySlug,
  uploadEnabled,
}: {
  propertyId: string;
  propertySlug: string;
  /** False when the family channel isn't connected on this deployment. */
  uploadEnabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Source>(uploadEnabled ? "upload" : "link");

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        // Closing mid-upload would orphan it; the Cancel button is the way out.
        if (!busy) setOpen(next);
      }}
    >
      <SheetTrigger asChild>
        <Button variant="outline" size="sm">
          Add a How-To Video
        </Button>
      </SheetTrigger>
      <SheetContent side="right" className="w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Add a How-To Video</SheetTitle>
          <SheetDescription>
            Show how something works here, like cleaning the grill or putting
            the boat away.
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 overflow-y-auto px-6 pb-6">
          <p className="mb-5 rounded-md border border-border bg-surface-sunken px-4 py-3 text-sm text-foreground-muted">
            Videos are viewable by anyone with the link. Don&rsquo;t show door
            codes, lockbox locations, alarm codes or the address.
          </p>

          {uploadEnabled ? (
            <Tabs
              value={tab}
              onValueChange={(v) => {
                if (!busy && (v === "upload" || v === "link")) setTab(v);
              }}
              className="gap-5"
            >
              <TabsList>
                <TabsTrigger value="upload" disabled={busy}>
                  Upload a Video
                </TabsTrigger>
                <TabsTrigger value="link" disabled={busy}>
                  Paste a Link
                </TabsTrigger>
              </TabsList>
              <TabsContent value="upload">
                <UploadForm
                  propertyId={propertyId}
                  propertySlug={propertySlug}
                  onBusyChange={setBusy}
                  onDone={() => setOpen(false)}
                />
              </TabsContent>
              <TabsContent value="link">
                <LinkForm
                  propertyId={propertyId}
                  propertySlug={propertySlug}
                  onDone={() => setOpen(false)}
                />
              </TabsContent>
            </Tabs>
          ) : (
            <LinkForm
              propertyId={propertyId}
              propertySlug={propertySlug}
              onDone={() => setOpen(false)}
            />
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

// ---- Shared fields -----------------------------------------------------------

function TitleAndDescription({
  idPrefix,
  disabled,
  title,
  onTitle,
  description,
  onDescription,
}: {
  idPrefix: string;
  disabled?: boolean;
  title?: string;
  onTitle?: (v: string) => void;
  description?: string;
  onDescription?: (v: string) => void;
}) {
  const controlled = onTitle !== undefined;
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-title`}>Title</Label>
        <Input
          id={`${idPrefix}-title`}
          name="title"
          required
          maxLength={200}
          disabled={disabled}
          placeholder="Cleaning the grill"
          {...(controlled
            ? { value: title, onChange: (e) => onTitle(e.target.value) }
            : {})}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-description`}>
          A few words about it (optional)
        </Label>
        <Textarea
          id={`${idPrefix}-description`}
          name="description"
          rows={3}
          maxLength={5000}
          disabled={disabled}
          placeholder="When to do it, and anything the video doesn't show."
          {...(controlled
            ? {
                value: description,
                onChange: (e) => onDescription?.(e.target.value),
              }
            : {})}
        />
      </div>
    </>
  );
}

// ---- Paste a link ------------------------------------------------------------

function LinkForm({
  propertyId,
  propertySlug,
  onDone,
}: {
  propertyId: string;
  propertySlug: string;
  onDone: () => void;
}) {
  const router = useRouter();
  const [link, setLink] = useState("");
  const parsedId = useMemo(() => parseYouTubeId(link), [link]);
  const [state, action, pending] = useActionState<VideoFormState, FormData>(
    async (prev, formData) => {
      const result = await addVideoByLink(propertyId, propertySlug, prev, formData);
      if (result.status === "saved") {
        toast.success(result.message);
        router.refresh();
        onDone();
      }
      return result;
    },
    { status: "idle" },
  );

  return (
    <form action={action} className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="video-link">YouTube link</Label>
        <Input
          id="video-link"
          name="link"
          required
          inputMode="url"
          autoComplete="off"
          placeholder="https://youtu.be/…"
          value={link}
          onChange={(e) => setLink(e.target.value)}
          aria-describedby="video-link-hint"
        />
        <p id="video-link-hint" className="text-xs text-foreground-subtle">
          {link && !parsedId
            ? "That doesn't look like a link to one YouTube video yet."
            : "On YouTube, press Share and copy the link."}
        </p>
      </div>

      {parsedId && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={youTubeThumbnailUrl(parsedId)}
          alt="Preview of the linked video"
          className="aspect-video w-full rounded-md object-cover ring-1 ring-border"
        />
      )}

      <TitleAndDescription idPrefix="video-link" disabled={pending} />

      <FormStatus tone={state.status === "error" ? "error" : null}>
        {state.status === "error" ? state.message : null}
      </FormStatus>

      <Button type="submit" disabled={pending || !parsedId}>
        {pending ? "Adding…" : "Add Video"}
      </Button>
    </form>
  );
}

// ---- Upload a video ------------------------------------------------------------

type UploadStage =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "uploading"; sent: number; total: number; reconnecting: boolean }
  | { kind: "stalled"; message: string; sent: number; total: number }
  | { kind: "finishing" }
  | { kind: "error"; message: string };

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

/** Read a clip's length from the file itself, before any upload starts. */
function readDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.preload = "metadata";
    const done = (value: number | null) => {
      URL.revokeObjectURL(url);
      resolve(value);
    };
    video.onloadedmetadata = () =>
      done(Number.isFinite(video.duration) ? video.duration : null);
    // Some formats (e.g. HEVC on desktop Firefox) can't be read here; YouTube
    // still can, so an unreadable duration is allowed through.
    video.onerror = () => done(null);
    setTimeout(() => done(null), 8000);
    video.src = url;
  });
}

function UploadForm({
  propertyId,
  propertySlug,
  onBusyChange,
  onDone,
}: {
  propertyId: string;
  propertySlug: string;
  onBusyChange: (busy: boolean) => void;
  onDone: () => void;
}) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [stage, setStage] = useState<UploadStage>({ kind: "idle" });

  // In memory only: the one-time session for this upload (never stored).
  const session = useRef<{ uploadId: string; sessionUri: string } | null>(null);
  const abort = useRef<AbortController | null>(null);

  const busy =
    stage.kind === "starting" ||
    stage.kind === "uploading" ||
    stage.kind === "finishing";

  useEffect(() => {
    onBusyChange(busy || stage.kind === "stalled");
  }, [busy, stage.kind, onBusyChange]);

  // Leaving the page mid-upload loses it; ask first.
  useEffect(() => {
    if (!busy && stage.kind !== "stalled") return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy, stage.kind]);

  async function onPick(picked: File | null) {
    setFile(null);
    setFileProblem(null);
    setStage({ kind: "idle" });
    session.current = null;
    if (!picked) return;
    if (!picked.type.startsWith("video/")) {
      setFileProblem("That file isn't a video.");
      return;
    }
    if (picked.size > MAX_UPLOAD_BYTES) {
      setFileProblem(
        "That file is over 4 GB. Record at 1080p instead of 4K, or keep the clip shorter.",
      );
      return;
    }
    const seconds = await readDuration(picked);
    if (seconds !== null && seconds > MAX_UPLOAD_SECONDS) {
      setFileProblem(
        "That clip is longer than 15 minutes, which is YouTube's limit for this channel. How-to videos work best at a few minutes.",
      );
      return;
    }
    setFile(picked);
    if (!title) {
      // A friendly starting title from the file name, if it has one.
      const base = picked.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
      if (base && !/^(IMG|VID|MOV|PXL)\s?\d/i.test(base)) setTitle(base);
    }
  }

  async function runUpload(resume: boolean) {
    if (!file) return;
    const controller = new AbortController();
    abort.current = controller;

    try {
      if (!session.current) {
        setStage({ kind: "starting" });
        const started = await startVideoUpload(propertyId, {
          title,
          description: description || null,
          fileSize: file.size,
          mimeType: file.type,
        });
        if (!started.ok) {
          setStage({ kind: "error", message: started.message });
          return;
        }
        session.current = { uploadId: started.uploadId, sessionUri: started.sessionUri };
      }

      setStage({ kind: "uploading", sent: 0, total: file.size, reconnecting: false });
      const youtubeId = await uploadToYouTube(
        session.current.sessionUri,
        file,
        {
          onProgress: (sent, total) =>
            setStage((s) =>
              s.kind === "uploading"
                ? { ...s, sent, total }
                : { kind: "uploading", sent, total, reconnecting: false },
            ),
          onPhase: (phase) =>
            setStage((s) =>
              s.kind === "uploading"
                ? { ...s, reconnecting: phase === "reconnecting" }
                : s,
            ),
        },
        controller.signal,
        { resume },
      );

      setStage({ kind: "finishing" });
      const finished = await finishVideoUpload(propertyId, propertySlug, {
        uploadId: session.current.uploadId,
        youtubeId,
        title,
        description: description || null,
      });
      if (finished.status === "error") {
        setStage({ kind: "error", message: finished.message });
        return;
      }
      session.current = null;
      toast.success(finished.status === "saved" ? finished.message : "Uploaded.");
      router.refresh();
      setStage({ kind: "idle" });
      setFile(null);
      setTitle("");
      setDescription("");
      onDone();
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        session.current = null;
        setStage({ kind: "idle" });
        return;
      }
      if (err instanceof UploadError && err.retryable) {
        setStage((s) => ({
          kind: "stalled",
          message: err.message,
          sent: s.kind === "uploading" ? s.sent : 0,
          total: file.size,
        }));
        return;
      }
      session.current = null;
      setStage({
        kind: "error",
        message: err instanceof Error ? err.message : "The upload didn't finish.",
      });
    } finally {
      abort.current = null;
    }
  }

  function cancel() {
    if (abort.current) abort.current.abort();
    else {
      session.current = null;
      setStage({ kind: "idle" });
    }
  }

  const pct =
    stage.kind === "uploading" || stage.kind === "stalled"
      ? Math.floor((stage.sent / Math.max(stage.total, 1)) * 100)
      : 0;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void runUpload(false);
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="video-file">Video</Label>
        <input
          id="video-file"
          type="file"
          accept="video/*"
          disabled={busy || stage.kind === "stalled"}
          onChange={(e) => void onPick(e.target.files?.[0] ?? null)}
          className="block w-full text-sm text-foreground file:mr-3 file:h-10 file:rounded-md file:border file:border-input file:bg-transparent file:px-4 file:text-sm file:text-foreground"
          aria-describedby="video-file-hint"
        />
        <p id="video-file-hint" className="text-xs text-foreground-subtle">
          {file
            ? `${file.name} · ${formatBytes(file.size)}`
            : "Choose a clip, or record one on your phone. Up to 15 minutes."}
        </p>
        <FormStatus tone="error">{fileProblem}</FormStatus>
      </div>

      <TitleAndDescription
        idPrefix="video-upload"
        disabled={busy || stage.kind === "stalled"}
        title={title}
        onTitle={setTitle}
        description={description}
        onDescription={setDescription}
      />

      {(stage.kind === "uploading" || stage.kind === "stalled") && (
        <div className="flex flex-col gap-2">
          <div
            role="progressbar"
            aria-label="Upload progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="h-2 w-full overflow-hidden rounded-full bg-surface-sunken ring-1 ring-border"
          >
            <div
              className="h-full bg-accent-operations transition-[width] duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="text-sm text-foreground-muted">
            {stage.kind === "uploading" && stage.reconnecting
              ? `Connection lost. Waiting to pick up where it left off (${pct}%)…`
              : `${pct}% · ${formatBytes(stage.sent)} of ${formatBytes(stage.total)}`}
          </p>
        </div>
      )}

      <FormStatus
        tone={
          stage.kind === "error" || stage.kind === "stalled"
            ? "error"
            : stage.kind === "starting" || stage.kind === "finishing"
              ? "info"
              : null
        }
      >
        {stage.kind === "error" || stage.kind === "stalled"
          ? stage.message
          : stage.kind === "starting"
            ? "Getting YouTube ready…"
            : stage.kind === "finishing"
              ? "Uploaded. Adding it to the page…"
              : null}
      </FormStatus>

      {busy && stage.kind === "uploading" && (
        <p className="text-xs text-foreground-subtle">
          Keep this page open until it finishes. If your signal drops, it will
          carry on from where it stopped.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        {stage.kind === "stalled" ? (
          <Button type="button" onClick={() => void runUpload(true)}>
            Try Again
          </Button>
        ) : (
          <Button type="submit" disabled={!file || !title.trim() || busy}>
            {busy ? "Uploading…" : "Upload Video"}
          </Button>
        )}
        {(stage.kind === "uploading" || stage.kind === "stalled") && (
          <Button type="button" variant="outline" onClick={cancel}>
            Cancel Upload
          </Button>
        )}
      </div>
    </form>
  );
}
