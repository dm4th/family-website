"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

import { isFinancePath } from "@/lib/security/finance-csp";

// A browser applies the CSP of the page it LOADED, and in-app links don't load
// a page. So walking into My Finances from the home page would keep the loose
// site-wide policy, and walking out would carry the strict one along and break
// things like videos. This makes both crossings a real page load.

/** Where this document was loaded. The module runs once per page load. */
const loadedInFinance =
  typeof window !== "undefined" && isFinancePath(window.location.pathname);

export function FinanceDocumentBoundary() {
  const pathname = usePathname();

  // Links: turn the click into a full load before Next's router sees it.
  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (
        e.defaultPrevented ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey
      ) {
        return;
      }
      const link = (e.target as Element | null)?.closest?.("a[href]");
      if (!(link instanceof HTMLAnchorElement)) return;
      if ((link.target && link.target !== "_self") || link.hasAttribute("download")) {
        return;
      }
      const url = new URL(link.href);
      if (url.origin !== window.location.origin) return;
      if (isFinancePath(url.pathname) === loadedInFinance) return;
      e.preventDefault();
      window.location.assign(url.href);
    }
    window.addEventListener("click", onClick, true);
    return () => window.removeEventListener("click", onClick, true);
  }, []);

  // Everything else (a redirect, the back button): reload where we landed.
  useEffect(() => {
    if (isFinancePath(pathname) !== loadedInFinance) window.location.reload();
  }, [pathname]);

  return null;
}
