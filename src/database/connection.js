const SQL = require("mssql");
const { env, TABLE_RE } = require("../config/env");
const { nowMs, sleep } = require("../utils/utils");

// SQL Server / Azure SQL errors that are safe to retry once.
const TRANSIENT_SQL_ERRORS = new Set([1205, 4060, 10928, 10929, 40197, 40501, 40613, 49918, 49919, 49920]);
const TRANSIENT_NET_CODES = new Set(["ECONNRESET", "ESOCKET", "ETIMEOUT", "ECONNCLOSED", "ENOTOPEN"]);
const DUPLICATE_KEY_ERRORS = new Set([2601, 2627]);

const TABLE = TABLE_RE.test(env.table) ? env.table : "dbo.row_comments";

// Same hash SQL Server stores in the FilterHash computed column:
// CONVERT(CHAR(64), HASHBYTES('SHA2_256', FilterJSON), 2)  -> uppercase hex of SHA-256 over UTF-16LE.
const HASH_EXPR = "CONVERT(CHAR(64), HASHBYTES('SHA2_256', @FilterJSON), 2)";

// ---------------------------------------------------------------------------
// One long-lived pool for the whole process.
// ---------------------------------------------------------------------------
let poolPromise = null;

const getPool = () => {
    if (!poolPromise) {
        const pool = new SQL.ConnectionPool({
            server: env.db.server,
            database: env.db.database,
            user: env.db.user,
            password: env.db.password,
            port: env.db.port,
            connectionTimeout: env.db.connectionTimeoutMs,
            requestTimeout: env.db.requestTimeoutMs,
            pool: { max: env.db.poolMax, min: env.db.poolMin, idleTimeoutMillis: env.db.poolIdleTimeoutMs },
            options: { encrypt: env.db.encrypt, trustServerCertificate: env.db.trustServerCertificate, enableArithAbort: true },
        });
        pool.on("error", (err) => {
            console.error("[db] pool error, reconnecting on next request:", err.message);
            poolPromise = null;
        });
        poolPromise = pool.connect().catch((err) => {
            poolPromise = null;
            throw err;
        });
    }
    return poolPromise;
};

const isTransient = (err) => !!err && (TRANSIENT_SQL_ERRORS.has(err.number) || TRANSIENT_NET_CODES.has(err.code));

const errorNumber = (err) => err?.number ?? err?.originalError?.info?.number ?? err?.originalError?.number;

/** Retry with the same CommentCode hit the unique CommentCode index: the earlier attempt committed. */
const isDuplicateCommentCode = (err) =>
    DUPLICATE_KEY_ERRORS.has(errorNumber(err)) && /UX_row_comments_CommentCode|CommentCode/i.test(String(err?.message));

const withRetry = async (fn, label) => {
    try {
        return await fn();
    } catch (err) {
        if (!isTransient(err)) throw err;
        console.warn(`[db] transient error on ${label} (${err.number || err.code}), retrying once`);
        if (TRANSIENT_NET_CODES.has(err.code)) {
            const broken = poolPromise;
            poolPromise = null;
            broken?.then((p) => p.close()).catch(() => {});
        }
        await sleep(250);
        return fn();
    }
};

// Per-row lock so two saves on the same row run one after the other.
const LOCK = `
DECLARE @rn_lock INT;
EXEC @rn_lock = sp_getapplock @Resource = @RowLockKey, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = @RowLockTimeoutMs;
IF @rn_lock < 0 BEGIN; THROW 51000, 'row-comments: could not acquire row lock', 1; END;`;

const SAVE_SQL = `
SET XACT_ABORT ON;
SET NOCOUNT ON;
BEGIN TRANSACTION;${LOCK}
UPDATE ${TABLE} SET IsActive = 0
 WHERE FilterHash = ${HASH_EXPR} AND IsActive = 1 AND FilterJSON = @FilterJSON;
INSERT INTO ${TABLE} (CommentCode, ReportName, FilterJSON, Comments, UserName, KPI, IsActive)
 OUTPUT INSERTED.CommentID, INSERTED.CreatedAt
 VALUES (@CommentCode, @ReportName, @FilterJSON, @Comments, @UserName, @KPI, 1);
COMMIT TRANSACTION;`;

const DELETE_SQL = `
SET XACT_ABORT ON;
SET NOCOUNT ON;
BEGIN TRANSACTION;${LOCK}
UPDATE ${TABLE} SET IsActive = 0
 WHERE FilterHash = ${HASH_EXPR} AND IsActive = 1 AND FilterJSON = @FilterJSON;
SELECT @@ROWCOUNT AS Deactivated;
COMMIT TRANSACTION;`;

// Active comments for a list of row keys, found through the FilterHash index.
const LOOKUP_SQL = `
SET NOCOUNT ON;
SELECT c.CommentID, c.CommentCode, c.FilterJSON, c.Comments, c.UserName, c.ReportName, c.CreatedAt
FROM OPENJSON(@Hashes) WITH (h CHAR(64) '$') AS j
JOIN ${TABLE} AS c ON c.FilterHash = j.h
WHERE c.IsActive = 1 AND (@ReportName IS NULL OR c.ReportName = @ReportName);`;

const db = {
    getPool,

    /** @returns {Promise<{ durationMs: number, CommentID: number|null, CreatedAt: Date|null }>} */
    saveComment: async ({ CommentCode, FilterJSON, Comments, ReportName, Username, KPI, RowLockKey }) => {
        const started = nowMs();
        try {
            const result = await withRetry(async () => {
                const pool = await getPool();
                return pool
                    .request()
                    .input("CommentCode", SQL.UniqueIdentifier, CommentCode)
                    .input("FilterJSON", SQL.NVarChar(SQL.MAX), FilterJSON)
                    .input("Comments", SQL.NVarChar(SQL.MAX), Comments)
                    .input("ReportName", SQL.NVarChar(200), ReportName)
                    .input("UserName", SQL.NVarChar(256), Username)
                    .input("KPI", SQL.NVarChar(SQL.MAX), KPI)
                    .input("RowLockKey", SQL.NVarChar(255), RowLockKey)
                    .input("RowLockTimeoutMs", SQL.Int, env.db.appLockTimeoutMs)
                    .query(SAVE_SQL);
            }, "save");
            const row = result.recordset?.[0] ?? {};
            return { durationMs: nowMs() - started, CommentID: row.CommentID ?? null, CreatedAt: row.CreatedAt ?? null };
        } catch (err) {
            if (isDuplicateCommentCode(err)) err.isDuplicate = true;
            throw err;
        }
    },

    /** @returns {Promise<{ durationMs: number, deactivated: number }>} */
    deleteComment: async ({ FilterJSON, RowLockKey }) => {
        const started = nowMs();
        const result = await withRetry(async () => {
            const pool = await getPool();
            return pool
                .request()
                .input("FilterJSON", SQL.NVarChar(SQL.MAX), FilterJSON)
                .input("RowLockKey", SQL.NVarChar(255), RowLockKey)
                .input("RowLockTimeoutMs", SQL.Int, env.db.appLockTimeoutMs)
                .query(DELETE_SQL);
        }, "delete");
        return { durationMs: nowMs() - started, deactivated: result.recordset?.[0]?.Deactivated ?? 0 };
    },

    /** @param {string[]} hashes uppercase hex row hashes */
    lookupComments: async ({ hashes, ReportName }) => {
        const started = nowMs();
        const result = await withRetry(async () => {
            const pool = await getPool();
            return pool
                .request()
                .input("Hashes", SQL.NVarChar(SQL.MAX), JSON.stringify(hashes))
                .input("ReportName", SQL.NVarChar(200), ReportName ?? null)
                .query(LOOKUP_SQL);
        }, "lookup");
        return { durationMs: nowMs() - started, rows: result.recordset ?? [] };
    },

    /**
     * Deployment self-check: table present, and SQL Server's FilterHash equals
     * the hash this backend computes (so lookups find what saves wrote).
     */
    selfCheck: async (sampleFilterJSON) => {
        const pool = await getPool();
        const r = await pool
            .request()
            .input("FilterJSON", SQL.NVarChar(SQL.MAX), sampleFilterJSON)
            .input("Table", SQL.NVarChar(300), TABLE)
            .query(`SELECT ${HASH_EXPR} AS SqlHash, CASE WHEN OBJECT_ID(@Table, 'U') IS NULL THEN 0 ELSE 1 END AS TableExists;`);
        return r.recordset[0];
    },

    ping: async () => {
        const started = nowMs();
        const pool = await getPool();
        await pool.request().query("SELECT 1 AS ok;");
        return { durationMs: nowMs() - started };
    },

    close: async () => {
        if (!poolPromise) return;
        try {
            const pool = await poolPromise;
            await pool.close();
        } catch {
            /* ignore */
        } finally {
            poolPromise = null;
        }
    },

    _internals: { SAVE_SQL, DELETE_SQL, LOOKUP_SQL, TABLE, isTransient, isDuplicateCommentCode },
};

module.exports = db;
