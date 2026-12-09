import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The client talks only to our own server (port 8790); Vite proxies both REST and WebSocket in dev.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:8790",
      "/ws": { target: "ws://localhost:8790", ws: true },
      "/auth": "http://localhost:8790",
    },
  },
});
