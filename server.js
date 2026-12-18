require("dotenv").config();

const { env, validateEnv } = require("./src/config/env");
const db = require("./src/database/connection");
const { createApp } = require("./src/app");

const problems = validateEnv();
if (problems.length) {
    console.error(`[startup] configuration problems: ${problems.join("; ")}`);
}

const app = createApp();

const server = app.listen(env.port, "0.0.0.0", () => {
    console.log(`[startup] row-comments backend listening on port ${env.port}`);
});

// Open the SQL pool at boot so the first comment does not pay the connect cost.
db.ping()
    .then(({ durationMs }) => console.log(`[startup] SQL pool ready (${durationMs} ms)`))
    .catch((err) => console.error("[startup] SQL warm-up failed (will retry on first request):", err.message));

// Keep one pooled connection warm so the next save does not have to reconnect.
let keepAlive = null;
if (env.db.keepAliveIntervalMs > 0) {
    keepAlive = setInterval(() => {
        db.ping().catch((err) => console.warn("[keepalive] ping failed:", err.message));
    }, env.db.keepAliveIntervalMs);
    keepAlive.unref();
}

const shutdown = (signal) => {
    console.log(`[shutdown] ${signal} received, closing`);
    if (keepAlive) clearInterval(keepAlive);
    server.close(async () => {
        await db.close();
        process.exit(0);
    });
    setTimeout(() => process.exit(0), 10000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
