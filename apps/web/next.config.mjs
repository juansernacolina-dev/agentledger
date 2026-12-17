import process from "node:process";
import { URL, fileURLToPath } from "node:url";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The release image (Dockerfile target `web`) sets this to ship Next.js's
  // standalone server instead of the whole workspace. Tracing starts at the
  // workspace root so the shared packages are copied too.
  ...(process.env.AGENTLEDGER_WEB_STANDALONE === "1"
    ? { output: "standalone", outputFileTracingRoot: fileURLToPath(new URL("../../", import.meta.url)) }
    : {}),
};

export default nextConfig;
