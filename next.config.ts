import type { NextConfig } from "next";
const config: NextConfig = {
  // A page seen in the last minutes shows at once; app/components/keep-warm.tsx refreshes it behind.
  experimental: { staleTimes: { dynamic: 300 } },
  output: "standalone",
  outputFileTracingRoot: process.cwd(),
  serverExternalPackages: ["@aws-sdk/client-scheduler"],
};
export default config;
