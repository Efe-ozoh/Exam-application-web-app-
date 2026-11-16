import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "You're offline",
  description: "Tutorial Bot needs an internet connection for its online features.",
  robots: { index: false, follow: false },
};

/**
 * Offline fallback. The service worker precaches this page and shows it when a
 * navigation fails, so it must stay self-contained: no auth, no API calls, no
 * database access and no client-side data fetching.
 */
export default function OfflinePage() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-blue-50 px-4 py-12">
      <section className="w-full max-w-lg rounded-2xl border border-blue-100 bg-white p-8 text-center shadow-sm">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/assets/tutorial-bot-logo.png"
          alt="Tutorial Bot logo"
          width={80}
          height={80}
          className="mx-auto h-20 w-20 rounded-2xl bg-white object-contain"
        />

        <h1 className="mt-6 text-2xl font-bold text-blue-700">
          You&apos;re offline
        </h1>

        <p className="mt-3 text-slate-600">
          Tutorial Bot needs an internet connection. Signing in, taking exams, AI
          tutoring and submitting results all happen online, so they cannot run
          while you are offline.
        </p>

        <ul className="mt-5 space-y-2 rounded-xl bg-blue-50 p-4 text-left text-sm text-slate-700">
          <li>• Check your mobile data or Wi-Fi connection.</li>
          <li>• Turn off airplane mode if it is enabled.</li>
          <li>• Your saved results stay safe; reconnect to view them.</li>
        </ul>

        <p className="mt-5 text-sm text-slate-500">
          When your connection is back, reload this page to continue studying.
        </p>

        <Link
          href="/"
          className="mt-6 inline-flex items-center justify-center rounded-full bg-blue-700 px-6 py-3 text-sm font-semibold text-white transition hover:bg-blue-800 focus:outline-none focus:ring-2 focus:ring-blue-700 focus:ring-offset-2"
        >
          Try again
        </Link>
      </section>
    </main>
  );
}
