// Every environment variable the backend reads, with defaults.

const toInt = (value, fallback) => {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
};

const toBool = (value, fallback) => {
    if (value === undefined || value === null || value === "") return fallback;
    return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
};

const TABLE_RE = /^(\[?[A-Za-z_][A-Za-z0-9_]*\]?\.)?\[?[A-Za-z_][A-Za-z0-9_]*\]?$/;

const env = {
    port: toInt(process.env.PORT, 3001),

    db: {
        server: process.env.DB_SERVER,
        database: process.env.DB_NAME,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        port: toInt(process.env.DB_PORT, 1433),
        encrypt: toBool(process.env.DB_ENCRYPT, true),
        trustServerCertificate: toBool(process.env.DB_TRUST_SERVER_CERT, false),
        poolMax: toInt(process.env.DB_POOL_MAX, 10),
        poolMin: toInt(process.env.DB_POOL_MIN, 1),
        poolIdleTimeoutMs: toInt(process.env.DB_POOL_IDLE_TIMEOUT_MS, 300000),
        connectionTimeoutMs: toInt(process.env.DB_CONNECTION_TIMEOUT_MS, 15000),
        requestTimeoutMs: toInt(process.env.DB_REQUEST_TIMEOUT_MS, 15000),
        keepAliveIntervalMs: toInt(process.env.DB_KEEPALIVE_INTERVAL_MS, 240000),
        appLockTimeoutMs: toInt(process.env.DB_APPLOCK_TIMEOUT_MS, 10000),
    },

    // Fully-qualified table name; validated so it can be placed in SQL text safely.
    table: process.env.COMMENTS_TABLE || "dbo.row_comments",

    hmacSecret: process.env.HMAC_SECRET,
    hmacWindowMs: toInt(process.env.HMAC_TIME_WINDOW_MS, 5 * 60 * 1000),

    maxCommentLength: toInt(process.env.MAX_COMMENT_LENGTH, 4000),
    maxBatchItems: toInt(process.env.MAX_BATCH_ITEMS, 50),
    maxLookupKeys: toInt(process.env.MAX_LOOKUP_KEYS, 5000),
    batchConcurrency: toInt(process.env.BATCH_CONCURRENCY, 4),
    idempotencyTtlMs: toInt(process.env.IDEMPOTENCY_TTL_MS, 15 * 60 * 1000),
    jsonBodyLimit: process.env.JSON_BODY_LIMIT || "4mb",
    corsOrigins: (process.env.CORS_ORIGINS || "*")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
};

const validateEnv = () => {
    const problems = [];
    for (const [name, value] of [
        ["DB_SERVER", env.db.server],
        ["DB_NAME", env.db.database],
        ["DB_USER", env.db.user],
        ["DB_PASSWORD", env.db.password],
        ["HMAC_SECRET", env.hmacSecret],
    ]) {
        if (!value) problems.push(`${name} is not set`);
    }
    if (!TABLE_RE.test(env.table)) problems.push(`COMMENTS_TABLE "${env.table}" is not a valid table name`);
    return problems;
};

module.exports = { env, validateEnv, TABLE_RE };
