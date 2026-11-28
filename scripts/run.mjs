import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true, ws: false, hmr: false, watch: null },
  appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
});
try {
  const script = await server.ssrLoadModule(`/scripts/${process.argv[2]}.ts`);
  await script.run();
} finally {
  await server.close();
}
