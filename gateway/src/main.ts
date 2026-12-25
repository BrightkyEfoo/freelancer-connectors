// Entry point. Env defaults must be set before the connector packages are imported (they read them at load time).
const base = (process.env.PUBLIC_URL ?? "").replace(/\/+$/, "");
process.env.LINKEDIN_RECONNECT_HINT ??= `Open ${base}/admin and click "Reconnecter LinkedIn"`;
process.env.FACEBOOK_RECONNECT_HINT ??= `Open ${base}/admin and click "Reconnecter Facebook"`;
process.env.WHATSAPP_START_HINT ??= `Check the whatsapp-bridge container (docker compose ps) and ${base}/admin/whatsapp`;

const { loadConfig } = await import("./config.js");
const { createApp, VERSION } = await import("./server.js");

const cfg = loadConfig();
const { app, init, close } = createApp(cfg);
await init();
const server = app.listen(cfg.port, cfg.host, () => {
  console.log(`Brightky Connectors gateway ${VERSION} on ${cfg.host}:${cfg.port}, public URL ${cfg.publicUrl.origin}`);
  console.log(`MCP endpoint: ${cfg.mcpUrl.href}`);
  if (!cfg.linkedin) console.warn("LinkedIn: LINKEDIN_CLIENT_ID/SECRET not set, reconnect page disabled.");
  if (!cfg.facebook) console.warn("Facebook: FACEBOOK_APP_ID/SECRET not set, Facebook tools disabled.");
  if (!cfg.bridge) console.warn("WhatsApp: BRIDGE_TOKEN not set, WhatsApp tools disabled.");
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    console.log(`${sig} received, shutting down`);
    server.close(() => {
      close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
