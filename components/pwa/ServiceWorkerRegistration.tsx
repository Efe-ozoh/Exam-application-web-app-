"use client";

import { useEffect } from "react";

/**
 * Registers the PWA service worker in production builds only. Development is
 * skipped so caching never interferes with hot reload, and registration is
 * deferred until the page has loaded so it cannot delay first paint.
 */
export default function ServiceWorkerRegistration() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }

    const register = () => {
      navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
        // Registration failures (private mode, unsupported browser) must never
        // break the app; the site simply works without offline support.
      });
    };

    if (document.readyState === "complete") {
      register();
      return;
    }

    window.addEventListener("load", register, { once: true });

    return () => window.removeEventListener("load", register);
  }, []);

  return null;
}
