const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const { env } = require("./config/env");
const db = require("./database/connection");
const { rowKey } = require("./utils/utils");
const comments = require("./api/comments");

const createApp = () => {
    const app = express();

    app.disable("x-powered-by");
    app.use(helmet());
    app.use(bodyParser.json({ limit: env.jsonBodyLimit }));

    // Power BI custom visuals run in a sandboxed iframe (Origin: null), so the
    // default stays "*" like before. Restrict with CORS_ORIGINS if needed.
    const allowAll = env.corsOrigins.includes("*");
    app.use(
        cors({
            origin: allowAll ? "*" : env.corsOrigins,
            exposedHeaders: ["Server-Timing"],
            maxAge: 86400, // cache the preflight for a day: one less round trip per save
        })
    );
    app.use((req, res, next) => {
        res.set("Timing-Allow-Origin", "*");
        next();
    });

    app.use(morgan(":method :url :status :res[content-length] - :response-time ms"));

    app.use("/api/comments", comments);

    app.get("/", (req, res) => {
        res.send("This is row-comments backend.");
    });

    // Unauthenticated liveness + DB round-trip check (no data returned).
    app.get("/health", async (req, res) => {
        try {
            const { durationMs } = await db.ping();
            const sample = JSON.stringify({ MY: "Nov-26", "Level 1": "TOTAL ADJ GROSS POTENTIAL RENT", "GL Description": "Résumé ✓ 测试" });
            const check = await db.selfCheck(sample);
            const hashMatches = check.SqlHash === rowKey(sample);
            const tableOk = check.TableExists === 1;
            res.status(hashMatches && tableOk ? 200 : 503).json({
                status: hashMatches && tableOk ? "ok" : "degraded",
                db: { ok: true, latencyMs: durationMs },
                table: { name: db._internals.TABLE, exists: tableOk },
                rowHashMatchesSql: hashMatches,
                uptimeS: Math.round(process.uptime()),
            });
        } catch (err) {
            console.error("[health] db ping failed:", err.message);
            res.status(503).json({ status: "degraded", db: { ok: false }, uptimeS: Math.round(process.uptime()) });
        }
    });

    // JSON parse errors etc.
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        if (err.type === "entity.parse.failed") {
            return res.status(400).json({ code: 400, msg: "Bad request: invalid JSON" });
        }
        if (err.type === "entity.too.large") {
            return res.status(413).json({ code: 413, msg: "Payload too large" });
        }
        console.error("[app] unhandled error:", err);
        return res.status(500).json({ code: 500, msg: "Internal server error" });
    });

    return app;
};

module.exports = { createApp };
