const express = require("express");
const verifyHmac = require("../middleware/verifyHmac");
const { env } = require("../config/env");
const { nowMs } = require("../utils/utils");
const { processSingle, processBatch, lookup, classifyError } = require("../services/commentService");

const router = express.Router();

const setTiming = (res, started, dbMs) => {
    const total = nowMs() - started;
    const parts = [];
    if (Number.isFinite(dbMs)) parts.push(`db;dur=${dbMs}`);
    parts.push(`total;dur=${total}`);
    res.set("Server-Timing", parts.join(", "));
    return total;
};

const fail = (res, started, err, label) => {
    const c = classifyError(err);
    const totalMs = setTiming(res, started);
    if (c.status >= 500 || c.status === 409) console.error(`[comments] ${label} failed after ${totalMs}ms:`, err.message);
    return res.status(c.status).json({ code: c.status, msg: c.msg, retryable: c.retryable });
};

/**
 * POST /api/comments
 * { action: "save" | "delete", CommentCode, FilterJSON, Comments, ReportName, Username, KPI, timestamp }
 */
router.post("/", verifyHmac, async (req, res) => {
    const started = nowMs();
    try {
        const result = await processSingle(req.body);
        const totalMs = setTiming(res, started, result.dbMs);
        console.log(
            `[comments] ${result.action} ok id=${result.CommentID ?? "-"} row=${result.rowKey.slice(0, 12)} db=${result.dbMs}ms total=${totalMs}ms${result.replayed ? " (replayed)" : ""}${result.duplicate ? " (duplicate)" : ""}`
        );
        return res.json({
            code: 200,
            msg: result.action === "save" ? "Comment saved successfully" : "Comment deleted successfully",
            data: result,
        });
    } catch (err) {
        return fail(res, started, err, req.body?.action || "request");
    }
});

/**
 * POST /api/comments/batch
 * { items: [ ...same shape as POST /api/comments... ] }  (max MAX_BATCH_ITEMS)
 * 200 with per-item results in data.results (same order as items).
 */
router.post("/batch", verifyHmac, async (req, res) => {
    const started = nowMs();
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ code: 400, msg: "Bad request: items must be a non-empty array" });
    }
    if (items.length > env.maxBatchItems) {
        return res.status(400).json({ code: 400, msg: `Bad request: at most ${env.maxBatchItems} items per batch` });
    }
    try {
        const results = await processBatch(items);
        const failed = results.filter((r) => !r.ok).length;
        const totalMs = setTiming(res, started);
        console.log(`[comments] batch items=${items.length} failed=${failed} total=${totalMs}ms`);
        return res.json({
            code: 200,
            msg: failed === 0 ? "All comments synced" : `${failed} of ${items.length} comments failed`,
            data: { allSucceeded: failed === 0, results },
        });
    } catch (err) {
        return fail(res, started, err, "batch");
    }
});

/**
 * POST /api/comments/lookup
 * { keys: ["<FilterJSON of row 1>", ...], ReportName?: "..." }
 * Returns the active comment for every row that has one.
 */
router.post("/lookup", verifyHmac, async (req, res) => {
    const started = nowMs();
    try {
        const result = await lookup(req.body);
        const totalMs = setTiming(res, started, result.dbMs);
        console.log(`[comments] lookup keys=${result.requested} found=${result.found} db=${result.dbMs}ms total=${totalMs}ms`);
        return res.json({ code: 200, msg: "OK", data: result });
    } catch (err) {
        return fail(res, started, err, "lookup");
    }
});

module.exports = router;
