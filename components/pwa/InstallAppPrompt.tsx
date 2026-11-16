"use client";

import { useCallback, useEffect, useState } from "react";

const DISMISS_KEY = "tutorialbot-install-prompt-dismissed";
const LEGACY_DISMISS_KEY = "eduliver-install-prompt-dismissed";

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

function isStandalone() {
  if (typeof window === "undefined") return false;

  const legacyNavigator = window.navigator as Navigator & {
    standalone?: boolean;
  };

  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    legacyNavigator.standalone === true
  );
}

function isIosDevice() {
  if (typeof window === "undefined") return false;

  return (
    /iphone|ipad|ipod/i.test(window.navigator.userAgent) ||
    // iPadOS reports itself as desktop Safari.
    (window.navigator.platform === "MacIntel" &&
      window.navigator.maxTouchPoints > 1)
  );
}

/**
 * Install prompt for the Tutorial Bot PWA.
 *
 * - Chrome/Edge/Android: uses the captured `beforeinstallprompt` event.
 * - iOS Safari: the event does not exist, so it shows Add to Home Screen steps.
 * - Hidden when the app is already installed or the user dismissed it.
 */
export default function InstallAppPrompt() {
  const [installEvent, setInstallEvent] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(true);
  const [dismissed, setDismissed] = useState(true);
  const [ios, setIos] = useState(false);
  const [showIosSteps, setShowIosSteps] = useState(false);
  const [isPrompting, setIsPrompting] = useState(false);

  useEffect(() => {
    setInstalled(isStandalone());
    setIos(isIosDevice());

    try {
      const stored =
        window.localStorage.getItem(DISMISS_KEY) ??
        window.localStorage.getItem(LEGACY_DISMISS_KEY);
      setDismissed(stored === "1");
    } catch {
      setDismissed(false);
    }

    const handleBeforeInstall = (event: Event) => {
      event.preventDefault();
      setInstallEvent(event as BeforeInstallPromptEvent);
      setDismissed(false);
    };

    const handleInstalled = () => {
      setInstalled(true);
      setInstallEvent(null);
    };

    const displayMode = window.matchMedia("(display-mode: standalone)");
    const handleDisplayMode = (event: MediaQueryListEvent) => {
      if (event.matches) setInstalled(true);
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstall);
    window.addEventListener("appinstalled", handleInstalled);
    displayMode.addEventListener("change", handleDisplayMode);

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
      window.removeEventListener("appinstalled", handleInstalled);
      displayMode.removeEventListener("change", handleDisplayMode);
    };
  }, []);

  const dismiss = useCallback(() => {
    setDismissed(true);
    setShowIosSteps(false);

    try {
      window.localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // Storage can be unavailable in private browsing; hiding is enough.
    }
  }, []);

  const install = useCallback(async () => {
    if (!installEvent) {
      setShowIosSteps(true);
      return;
    }

    setIsPrompting(true);

    try {
      await installEvent.prompt();
      const choice = await installEvent.userChoice;

      if (choice.outcome === "accepted") {
        setInstalled(true);
      } else {
        dismiss();
      }
    } catch {
      dismiss();
    } finally {
      setIsPrompting(false);
      setInstallEvent(null);
    }
  }, [dismiss, installEvent]);

  const canInstall = Boolean(installEvent);
  const visible = !installed && !dismissed && (canInstall || ios);

  if (!visible) return null;

  return (
    <aside
      aria-label="Install the Tutorial Bot app"
      className="fixed inset-x-4 bottom-4 z-50 rounded-2xl border border-blue-100 bg-white p-4 shadow-xl sm:left-auto sm:right-6 sm:w-96"
    >
      <div className="flex items-start gap-3">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/assets/tutorial-bot-logo.png"
          alt=""
          width={44}
          height={44}
          className="h-11 w-11 shrink-0 rounded-xl bg-white object-contain"
        />

        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-slate-900">
            Install Tutorial Bot
          </p>
          <p className="mt-1 text-xs text-slate-600">
            Add Tutorial Bot to your home screen for faster practice and a
            full-screen exam experience.
          </p>
        </div>

        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss install prompt"
          className="-mr-1 -mt-1 rounded-lg p-1.5 text-slate-400 transition hover:bg-blue-50 hover:text-slate-600"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            className="h-4 w-4"
          >
            <path d="M5 5l10 10M15 5L5 15" strokeLinecap="round" />
          </svg>
        </button>
      </div>

      {ios && !canInstall && showIosSteps && (
        <ol className="mt-3 space-y-1 rounded-xl bg-blue-50 p-3 text-xs text-slate-700">
          <li>1. Open this page in Safari on your iPhone or iPad.</li>
          <li>
            2. Tap the Share button{" "}
            <span aria-hidden="true">(square with an arrow)</span>.
          </li>
          <li>3. Choose &quot;Add to Home Screen&quot;.</li>
          <li>4. Tap &quot;Add&quot; to finish installing Tutorial Bot.</li>
        </ol>
      )}

      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          onClick={install}
          disabled={isPrompting}
          className="flex-1 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-800 focus:outline-none focus:ring-2 focus:ring-blue-700 focus:ring-offset-2 disabled:opacity-60"
        >
          {isPrompting
            ? "Opening installer..."
            : canInstall
              ? "Install app"
              : "How to install"}
        </button>
        <button
          type="button"
          onClick={dismiss}
          className="rounded-lg px-3 py-2 text-sm font-semibold text-slate-600 transition hover:bg-blue-50 hover:text-blue-700"
        >
          Not now
        </button>
      </div>
    </aside>
  );
}
