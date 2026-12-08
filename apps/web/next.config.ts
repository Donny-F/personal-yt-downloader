import type { NextConfig } from "next";

const extraDevOrigins = (process.env.ALLOWED_DEV_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  allowedDevOrigins: [
    "192.168.1.6",
    "localhost",
    "127.0.0.1",
    ...extraDevOrigins,
  ],
  transpilePackages: ["@yt-downloader/shared"],
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
