"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { FormStatus } from "@/components/form-status";
import { registerFinanceDevice } from "./actions";

/**
 * First visit from this browser: announce it, then show the vault. It has to
 * be a client step because only an action can set the cookie.
 */
export function RegisterDevice() {
  const router = useRouter();
  const started = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const register = useCallback(async () => {
    const result = await registerFinanceDevice().catch(() => null);
    if (result?.ok) router.refresh();
    else {
      setError(result?.message ?? "We couldn't open your finances. Please try again.");
    }
  }, [router]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void register();
  }, [register]);

  return (
    <div className="flex flex-col items-start gap-4">
      {!error && (
        <p className="text-base text-foreground-muted" role="status">
          Opening your finances…
        </p>
      )}
      <FormStatus tone="error">{error}</FormStatus>
      {error && (
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setError(null);
            void register();
          }}
        >
          Try Again
        </Button>
      )}
    </div>
  );
}
