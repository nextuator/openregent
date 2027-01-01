import type { NextConfig } from "next";

const dev = process.env.NODE_ENV === "development";

/* The pages are static, so Next's inline start scripts can't carry a per-request nonce: script-src keeps
   'unsafe-inline'. Everything else is closed. Generated pages live in srcdoc frames, which inherit this policy. */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https: http:",
  "connect-src 'self' data: blob: https://fonts.googleapis.com https://fonts.gstatic.com",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  // Embeddable only by ourselves and the Vibe Code Fest contest page (vibehunt.me); everyone else is blocked.
  "frame-ancestors 'self' https://vibehunt.me https://*.vibehunt.me",
].join("; ");

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=63072000" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // A policy set here replaces the one a route sets itself, so the two routes that serve foreign content are left
      // out: /p/<id> (published pages) and /api/img (images) send a stricter policy of their own.
      { source: "/((?!p/|api/img).*)", headers: [{ key: "Content-Security-Policy", value: csp }] },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
