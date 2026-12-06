import { defineConfig } from "vite";

const proxy = {
  "/api": {
    target: process.env.CANDIDATE_API_URL ?? "http://127.0.0.1:3001",
    changeOrigin: true,
  },
};

export default defineConfig({
  server: { proxy },
  preview: { proxy },
});
