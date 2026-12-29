"use client";

/**
 * A how-to video's summary and steps, under the player (PRD 41, slice 2).
 *
 * Everyone who can see the video sees approved steps. Members also see a draft,
 * marked as one, with what to check before approving it: the words each step
 * rests on, and any code or address that was spoken. Approving sends back exactly
 * what's on the screen, so nobody approves steps they weren't shown.
 */

import { useActionState, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmButton } from "@/components/confirm-button";
import { FormStatus } from "@/components/form-status";
import {
  SUMMARY_MAX,
  TIMING_LABELS,
  TIMING_TAGS,
  spokenSecrets,
  type VideoSteps as Steps,
  type WarningKind,
} from "@/lib/videos/steps";
import {
  approveVideoSteps,
  saveVideoSteps,
  suggestVideoSteps,
  type VideoFormState,
} from "./actions";

export type VideoStepsData = {
  content: Steps;
  approved: boolean;
  warnings: Warning[];
  /** For each step that has them, the transcript's words behind it. */
  quotes: Record<string, string>;
};

const WARNING: Record<WarningKind, string> = {
  code: "This sounds like a code or password",
  address: "This sounds like an address, or where a key is kept",
  instructions: "This reads like instructions to an assistant, not part of the task",
};

type Warning = { kind: WarningKind; quote: string };

function Warnings({ warnings }: { warnings: Warning[] }) {
  if (warnings.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 border-l-2 border-destructive pl-3 text-sm text-foreground">
      {warnings.map((w, i) => (
        <p key={i}>
          {WARNING[w.kind]}: <span className="italic">“{w.quote}”</span>
        </p>
      ))}
      <p className="text-foreground-muted">
        Take it out of the steps if it&apos;s there. If it&apos;s in the
        transcript, edit that too: everyone who can see this video can read it,
        and so can their agents. The video itself may still say it.
      </p>
    </div>
  );
}

export function VideoSteps({
  videoId,
  title,
  data,
  propertySlug,
  hasTranscript,
  canEdit,
  canSuggest,
}: {
  videoId: string;
  title: string;
  data: VideoStepsData;
  propertySlug: string;
  hasTranscript: boolean;
  canEdit: boolean;
  canSuggest: boolean;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState<"suggest" | "approve" | null>(null);
  const [pending, start] = useTransition();

  const { content, approved } = data;
  const any = Boolean(content.summary) || content.steps.length > 0;

  function run(what: "suggest" | "approve") {
    setError(null);
    setWorking(what);
    start(async () => {
      try {
        const result =
          what === "suggest"
            ? await suggestVideoSteps(videoId, propertySlug)
            : await approveVideoSteps(videoId, propertySlug, content);
        if (result.ok) {
          toast.success(what === "suggest" ? "Draft ready to check." : "Steps approved.");
          router.refresh();
        } else {
          setError(result.message);
        }
      } catch {
        setError("That didn't go through. Please try again.");
      } finally {
        setWorking(null);
      }
    });
  }

  if (editing) {
    return (
      <StepsForm
        videoId={videoId}
        content={content}
        warnings={data.warnings}
        propertySlug={propertySlug}
        onDone={() => setEditing(false)}
      />
    );
  }

  if (!any) {
    if (!canEdit) return null;
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {canSuggest && hasTranscript && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => run("suggest")}>
              {pending ? "Reading the Transcript…" : "Suggest Steps"}
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setEditing(true)}>
            Write the Steps
          </Button>
        </div>
        <p className="text-sm text-foreground-subtle">
          {canSuggest && hasTranscript
            ? "Claude can draft the steps from the transcript. You check them before anyone else sees them."
            : canSuggest
              ? "Add the transcript below and Claude can draft the steps for you to check."
              : "Written steps show under the video, for people who'd rather read."}
        </p>
        <FormStatus tone={error ? "error" : null}>{error}</FormStatus>
      </div>
    );
  }

  const body = (
    <div className="flex flex-col gap-3">
      {content.summary && (
        <p className="text-base leading-relaxed text-foreground">{content.summary}</p>
      )}
      {content.steps.length > 0 && (
        <ol className="flex list-decimal flex-col gap-2 pl-6 text-base leading-relaxed text-foreground">
          {content.steps.map((step, i) => (
            <li key={i}>
              {step}
              {!approved && hasTranscript && (
                <span className="block text-sm text-foreground-subtle">
                  {data.quotes[step]
                    ? `Heard: “${data.quotes[step].replace(/\s+/g, " ")}”`
                    : "Check this one. We couldn't match it to the transcript."}
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
      {(content.timing_tags.length > 0 || content.equipment.length > 0) && (
        <dl className="flex flex-col gap-1 text-sm text-foreground-muted">
          {content.timing_tags.length > 0 && (
            <div className="flex flex-wrap gap-x-2">
              <dt>When:</dt>
              <dd>{content.timing_tags.map((t) => TIMING_LABELS[t]).join(", ")}</dd>
            </div>
          )}
          {content.equipment.length > 0 && (
            <div className="flex flex-wrap gap-x-2">
              <dt>Equipment:</dt>
              <dd>{content.equipment.join(", ")}</dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );

  if (approved) {
    return (
      <section aria-label={`Steps for ${title}`} className="flex flex-col gap-3">
        {body}
        {canEdit && (
          <div className="flex flex-wrap gap-1">
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
              Edit Steps
            </Button>
            {canSuggest && hasTranscript && (
              <ConfirmButton
                title="Suggest new steps?"
                description="Claude writes a new draft from the transcript, in place of these steps. Nothing shows to guests or agents until someone approves it."
                confirmLabel="Suggest New Steps"
                pendingLabel="Reading the transcript…"
                successMessage="Draft ready to check."
                errorTitle="Couldn't suggest new steps"
                onConfirm={async () => {
                  const result = await suggestVideoSteps(videoId, propertySlug);
                  if (!result.ok) throw new Error(result.message);
                  router.refresh();
                }}
              >
                Suggest New Steps
              </ConfirmButton>
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label={`Draft steps for ${title}`}
      className="flex flex-col gap-4 rounded-md border border-border bg-surface-sunken px-4 py-4"
    >
      <div className="flex flex-col gap-1">
        <h4 className="font-sans text-base font-medium text-foreground">Draft steps to check</h4>
        <p className="text-sm text-foreground-muted">
          Only family members see this. Guests and agents get the steps once
          someone approves them.
        </p>
      </div>
      <Warnings warnings={data.warnings} />
      {body}
      <FormStatus tone={error ? "error" : null}>{error}</FormStatus>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={pending} onClick={() => run("approve")}>
          {working === "approve" ? "Approving…" : "Approve Steps"}
        </Button>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => setEditing(true)}>
          Edit
        </Button>
        {canSuggest && hasTranscript && (
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => run("suggest")}>
            {working === "suggest" ? "Reading the Transcript…" : "Suggest Again"}
          </Button>
        )}
      </div>
    </section>
  );
}

function StepsForm({
  videoId,
  content,
  warnings,
  propertySlug,
  onDone,
}: {
  videoId: string;
  content: Steps;
  /** What the draft view warned about, still worth seeing while editing. */
  warnings: Warning[];
  propertySlug: string;
  onDone: () => void;
}) {
  const router = useRouter();
  // What this person started from. If the page refreshes underneath with someone
  // else's change, saving is refused rather than writing over it.
  const [was] = useState(content);
  // Kept here so a refused save doesn't clear what was typed.
  const [summary, setSummary] = useState(content.summary ?? "");
  const [steps, setSteps] = useState(content.steps.join("\n"));
  const [equipment, setEquipment] = useState(content.equipment.join(", "));
  const [timing, setTiming] = useState<string[]>(content.timing_tags);
  const [state, action, pending] = useActionState<VideoFormState, FormData>(
    async (prev, formData) => {
      const result = await saveVideoSteps(videoId, propertySlug, was, prev, formData);
      if (result.status === "saved") {
        toast.success(result.message);
        router.refresh();
        onDone();
      }
      return result;
    },
    { status: "idle" },
  );
  const typed = spokenSecrets([summary, steps, equipment].join("\n"));
  const field = (name: string) => `video-${videoId}-${name}`;

  return (
    <form action={action} className="flex flex-col gap-4 rounded-md border border-border px-4 py-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={field("summary")}>What it shows</Label>
        <Textarea
          id={field("summary")}
          name="summary"
          rows={3}
          maxLength={SUMMARY_MAX}
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          disabled={pending}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={field("steps")}>Steps</Label>
        <p id={field("steps-help")} className="text-sm text-foreground-subtle">
          One step on each line. They&apos;re numbered for you.
        </p>
        <Textarea
          id={field("steps")}
          name="steps"
          rows={8}
          value={steps}
          onChange={(e) => setSteps(e.target.value)}
          aria-describedby={field("steps-help")}
          disabled={pending}
        />
      </div>
      <fieldset className="flex flex-col gap-1.5" disabled={pending}>
        <legend className="mb-1.5 text-sm font-medium text-foreground">When it matters</legend>
        <div className="grid gap-x-4 sm:grid-cols-2">
          {TIMING_TAGS.map((t) => (
            <label key={t} className="flex min-h-10 items-center gap-3 text-sm text-foreground">
              <input
                type="checkbox"
                name="timing"
                value={t}
                checked={timing.includes(t)}
                onChange={(e) =>
                  setTiming((now) => (e.target.checked ? [...now, t] : now.filter((x) => x !== t)))
                }
                className="h-5 w-5 accent-accent-operations"
              />
              {TIMING_LABELS[t]}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={field("equipment")}>Equipment, separated by commas (optional)</Label>
        <Input
          id={field("equipment")}
          name="equipment"
          value={equipment}
          onChange={(e) => setEquipment(e.target.value)}
          disabled={pending}
        />
      </div>
      <p className="text-sm text-foreground-subtle">
        Approved steps show to everyone who can see this video, guests included,
        and to their agents. Leave out door codes, alarm codes and addresses.
      </p>
      <Warnings
        warnings={[...warnings, ...typed.filter((t) => !warnings.some((w) => w.quote === t.quote))]}
      />
      <FormStatus tone={state.status === "error" ? "error" : null}>
        {state.status === "error" ? state.message : null}
      </FormStatus>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" name="then" value="approve" size="sm" disabled={pending}>
          {pending ? "Saving…" : "Save and Approve"}
        </Button>
        <Button type="submit" name="then" value="draft" size="sm" variant="outline" disabled={pending}>
          Save as Draft
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone} disabled={pending}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
