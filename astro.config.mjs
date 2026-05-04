import { defineConfig } from "astro/config";
import react from "@astrojs/react";

export default defineConfig({
  output: "static",
  site: "https://fdo.app",
  integrations: [react()],
  i18n: {
    defaultLocale: "es",
    locales: ["es", "en"],
    routing: {
      prefixDefaultLocale: true,
      redirectToDefaultLocale: false
    }
  },
  build: {
    inlineStylesheets: "auto"
  },
  vite: {
    optimizeDeps: {
      // pdfjs-dist ships its own worker that Vite can't analyse.
      exclude: ["pdfjs-dist"]
    },
    build: {
      // Disable source maps in production: they would expose local paths
      // (e.g. C:\Users\isabe\...) to anyone who pops the dev tools.
      sourcemap: false,
      rollupOptions: {
        output: {
          // Split the heaviest dependencies into long-lived chunks so a
          // signature panel patch doesn't bust the cached pdf-lib bundle.
          manualChunks: (id) => {
            if (id.includes("node_modules/pdf-lib")) return "pdf-lib";
            if (id.includes("node_modules/pdfjs-dist")) return "pdfjs";
            if (id.includes("node_modules/jszip")) return "jszip";
            if (id.includes("node_modules/react-zoom-pan-pinch"))
              return "zoom-pan-pinch";
            return undefined;
          }
        }
      }
    }
  }
});
