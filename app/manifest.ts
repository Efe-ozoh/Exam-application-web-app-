import type { MetadataRoute } from "next";

/**
 * PWA manifest, served automatically at /manifest.webmanifest by Next.js.
 * Icons are generated from the Tutorial Bot brand mark
 * (public/assets/tutorial-bot-logo.png), not from placeholder artwork.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Tutorial Bot",
    short_name: "Tutorial Bot",
    description:
      "Practise UTME past questions, sit timed mock exams, review your results and study with an AI tutor.",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#ffffff",
    theme_color: "#0D57B8",
    categories: ["education", "productivity"],
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
