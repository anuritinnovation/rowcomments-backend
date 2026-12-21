const crypto = require("crypto");
const db = require("../database/connection");
const { env } = require("../config/env");
const { isEmpty, isGuid, isJsonString, rowKey, KeyedMutex, IdempotencyCache, mapWithConcurrency } = require("../utils/utils");

const rowMutex = new KeyedMutex();
const idempotency = new IdempotencyCache(env.idempotencyTtlMs);

class ValidationError extends Error {
    constructor(msg) {
        super(msg);
        this.status = 400;
    }
}

/**
 * Validates one save/delete request. Field names follow the RowNote payload:
 * { action, CommentCode, FilterJSON, Comments, ReportName, Username, KPI, timestamp }
 */
const normalizeItem = (body) => {
    if (!body || typeof body !== "object") throw new ValidationError("Bad request: body must be an object");

    const { action, FilterJSON, Comments } = body;
    let { CommentCode } = body;

    if (action !== "save" && action !== "delete") throw new ValidationError("Bad request: action must be 'save' or 'delete'");
    if (isEmpty(FilterJSON)) throw new ValidationError("Bad request: FilterJSON is required");
    if (!isJsonString(FilterJSON)) throw new ValidationError("Bad request: FilterJSON must be a JSON string");

    if (isEmpty(CommentCode)) CommentCode = crypto.randomUUID();
    else if (!isGuid(CommentCode)) throw new ValidationError("Bad request: CommentCode must be a GUID");

    let comments = "";
    if (action === "save") {
        if (isEmpty(Comments)) throw new ValidationError("Bad request: Comments is required for save");
        comments = String(Comments).trim();
        if (comments.length > env.maxCommentLength) {
            throw new ValidationError(`Bad request: Comments exceeds ${env.maxCommentLength} characters`);
        }
    }

    const reportName = body.ReportName == null ? "" : String(body.ReportName);
    if (reportName.length > 200) throw new ValidationError("Bad request: ReportName exceeds 200 characters");
    const username = body.Username == null ? "" : String(body.Username).slice(0, 256);
    const ts = Date.parse(body.timestamp);

    return {
        action,
        CommentCode: CommentCode.toLowerCase(),
        FilterJSON,
        Comments: comments,
        ReportName: reportName,
        Username: username,
        KPI: isEmpty(body.KPI) ? "{}" : String(body.KPI),
        clientTimestamp: Number.isFinite(ts) ? ts : null,
        rowKey: rowKey(FilterJSON),
    };
};

const classifyError = (err) => {
    if (err instanceof ValidationError) return { status: 400, msg: err.message, retryable: false };
    const text = String(err?.message || "");
    if (text.includes("could not acquire row lock")) {
        return { status: 409, msg: "Another save for this row is in progress, retry", retryable: true };
    }
    if (/Invalid object name/i.test(text)) {
        return { status: 500, msg: "Comments table not found (check COMMENTS_TABLE / that row_comments exists)", retryable: false };
    }
    if (err?.number === 2628 || err?.number === 8152) {
        return { status: 500, msg: "Comment is longer than the database allows (the Comments column needs to be NVARCHAR(MAX))", retryable: false };
    }
    if (["ETIMEOUT", "ESOCKET", "ECONNCLOSED", "ELOGIN"].includes(err?.code)) {
        return { status: 503, msg: "Database temporarily unavailable, retry", retryable: true };
    }
    return { status: 500, msg: "Failed to process comment", retryable: true };
};

/**
 * Executes one validated item. Same-row requests are serialised on this
 * instance and in SQL Server (sp_getapplock); retries with the same
 * CommentCode are answered from the idempotency cache.
 */
const executeItem = (item) =>
    idempotency.once(`${item.action}:${item.CommentCode}`, () =>
        rowMutex.run(item.rowKey, async () => {
            const lockKey = `rowcomments:${item.rowKey}`;
            if (item.action === "save") {
                let res = { durationMs: 0, CommentID: null, CreatedAt: null };
                let duplicate = false;
                try {
                    res = await db.saveComment({ ...item, RowLockKey: lockKey });
                } catch (err) {
                    if (!err.isDuplicate) throw err;
                    duplicate = true; // an earlier attempt with this CommentCode already committed
                }
                return {
                    ok: true,
                    status: "saved",
                    duplicate,
                    action: "save",
                    CommentID: res.CommentID,
                    CommentCode: item.CommentCode,
                    rowKey: item.rowKey,
                    Comments: item.Comments,
                    persistedAt: (res.CreatedAt ? new Date(res.CreatedAt) : new Date()).toISOString(),
                    dbMs: res.durationMs,
                };
            }

            const res = await db.deleteComment({ ...item, RowLockKey: lockKey });
            return {
                ok: true,
                status: "deleted",
                action: "delete",
                CommentCode: item.CommentCode,
                rowKey: item.rowKey,
                deactivated: res.deactivated,
                persistedAt: new Date().toISOString(),
                dbMs: res.durationMs,
            };
        })
    );

const processSingle = async (body) => executeItem(normalizeItem(body));

/** Flush of several unsent changes: only the latest change per row is written. */
const processBatch = async (items) => {
    const prepared = items.map((raw, index) => {
        try {
            return { index, item: normalizeItem(raw) };
        } catch (err) {
            const c = classifyError(err);
            return {
                index,
                error: { ok: false, status: "failed", code: c.status, msg: c.msg, retryable: c.retryable, CommentCode: raw?.CommentCode ?? null },
            };
        }
    });

    const latestPerRow = new Map();
    for (const p of prepared) {
        if (!p.item) continue;
        const current = latestPerRow.get(p.item.rowKey);
        if (!current || (p.item.clientTimestamp ?? p.index) >= (current.item.clientTimestamp ?? current.index)) {
            latestPerRow.set(p.item.rowKey, p);
        }
    }

    const results = new Array(items.length);
    for (const p of prepared) {
        if (p.error) results[p.index] = p.error;
        else if (latestPerRow.get(p.item.rowKey) !== p) {
            results[p.index] = { ok: true, status: "superseded", action: p.item.action, CommentCode: p.item.CommentCode, rowKey: p.item.rowKey };
        }
    }

    await mapWithConcurrency([...latestPerRow.values()], env.batchConcurrency, async (p) => {
        try {
            results[p.index] = await executeItem(p.item);
        } catch (err) {
            const c = classifyError(err);
            console.error(`[comments] batch item ${p.item.CommentCode} failed:`, err.message);
            results[p.index] = {
                ok: false,
                status: "failed",
                code: c.status,
                msg: c.msg,
                retryable: c.retryable,
                action: p.item.action,
                CommentCode: p.item.CommentCode,
                rowKey: p.item.rowKey,
            };
        }
    });

    return results;
};

/**
 * Active comments for the rows the visual is showing.
 * keys = the FilterJSON strings of those rows (exact strings, as the visual builds them).
 */
const lookup = async (body) => {
    const keys = body?.keys;
    if (!Array.isArray(keys) || keys.length === 0) throw new ValidationError("Bad request: keys must be a non-empty array");
    if (keys.length > env.maxLookupKeys) throw new ValidationError(`Bad request: at most ${env.maxLookupKeys} keys per call`);
    if (keys.some((k) => typeof k !== "string" || k.length === 0)) throw new ValidationError("Bad request: every key must be a FilterJSON string");

    const unique = [...new Set(keys)];
    const wanted = new Set(unique);
    const hashes = [...new Set(unique.map(rowKey))];
    const reportName = isEmpty(body.ReportName) ? null : String(body.ReportName);

    const { rows, durationMs } = await db.lookupComments({ hashes, ReportName: reportName });

    // Exact-string check guards against (theoretical) hash collisions.
    const comments = rows
        .filter((r) => wanted.has(r.FilterJSON))
        .map((r) => ({
            FilterJSON: r.FilterJSON,
            rowKey: rowKey(r.FilterJSON),
            CommentID: r.CommentID,
            CommentCode: String(r.CommentCode).toLowerCase(),
            Comments: r.Comments,
            UserName: r.UserName,
            ReportName: r.ReportName,
            CreatedAt: r.CreatedAt ? new Date(r.CreatedAt).toISOString() : null,
        }));

    return { comments, requested: unique.length, found: comments.length, dbMs: durationMs };
};

module.exports = {
    ValidationError,
    normalizeItem,
    processSingle,
    processBatch,
    lookup,
    classifyError,
    _internals: { rowMutex, idempotency },
};
