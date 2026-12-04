import { fileURLToPath, URL } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const target = env.WEMIND_UI_URL || "http://127.0.0.1:4310";
  const token = env.WEMIND_UI_TOKEN;

  return {
    plugins: [vue()],
    resolve: {
      alias: {
        "@wemind/ui-contract": fileURLToPath(
          new URL("../../packages/ui-contract/src/index.ts", import.meta.url),
        ),
      },
    },
    server: {
      port: 4311,
      proxy: {
        "/api": {
          target,
          changeOrigin: true,
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        },
      },
    },
    build: {
      outDir: "dist",
      sourcemap: true,
    },
  };
});
