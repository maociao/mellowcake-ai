import type { NextConfig } from "next";
const withPWA = require("@ducanh2912/next-pwa").default({
  dest: "public",
  cacheOnFrontEndNav: false,
  aggressiveFrontEndNavCaching: false,
  reloadOnOnline: false,
  swcMinify: true,
  disable: process.env.NODE_ENV === "development" || process.env.DISABLE_PWA === "true",
  // The app sits behind a login, so the service worker must not keep copies of anything private.
  // Left to its defaults it downloaded every picture, clip and audio file at install and cached
  // API answers; fetched while signed out, the login page got stored in place of those files.
  publicExcludes: [
    "!audio-cache/**/*",
    "!imagen-cache/**/*",
    "!videos/**/*",
    "!characters/**/*",
    "!personas/**/*",
    "!temp/**/*",
  ],
  workboxOptions: {
    disableDevLogs: true,
    skipWaiting: true,
    clientsClaim: true,
    // Notifications: the generated worker loads this small hand-written file (public/push-sw.js).
    importScripts: ["/push-sw.js"],
    // Replaces the default list: only Next's own build files (named by content hash, no user
    // data) are cached. Pages, API calls and media always go to the server.
    runtimeCaching: [
      {
        urlPattern: /\/_next\/static\/.+/i,
        handler: "CacheFirst",
        options: {
          cacheName: "next-static-assets",
          expiration: { maxEntries: 128, maxAgeSeconds: 30 * 24 * 60 * 60 },
        },
      },
    ],
  },
});

const nextConfig: NextConfig = {
  /* config options here */
  // Lets a second instance (tests) build somewhere other than the live .next directory.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  reactCompiler: true,
  serverExternalPackages: ["better-sqlite3"],
  // Every image is a local file shown as it is. Turning the optimizer off also closes
  // /_next/image, which the app never used but which would fetch pictures on a visitor's behalf.
  images: { unoptimized: true },
};

export default withPWA(nextConfig);
