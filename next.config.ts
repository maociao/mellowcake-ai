import type { NextConfig } from "next";
const withPWA = require("@ducanh2912/next-pwa").default({
  dest: "public",
  cacheOnFrontEndNav: false,
  aggressiveFrontEndNavCaching: false,
  reloadOnOnline: false,
  swcMinify: true,
  disable: process.env.NODE_ENV === "development" || process.env.DISABLE_PWA === "true",
  workboxOptions: {
    disableDevLogs: true,
    skipWaiting: true,
    clientsClaim: true,
  },
});

const nextConfig: NextConfig = {
  /* config options here */
  // Lets a second instance (tests) build somewhere other than the live .next directory.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  reactCompiler: true,
  serverExternalPackages: ["better-sqlite3"],
};

export default withPWA(nextConfig);
