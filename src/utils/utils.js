const crypto = require("crypto");

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isEmpty = (value) =>
    value === undefined ||
    value === null ||
    (typeof value === "object" && Object.keys(value).length === 0) ||
    (typeof value === "string" && value.trim().length === 0);

const isGuid = (value) => typeof value === "string" && GUID_RE.test(value);

const isJsonString = (value) => {
    if (typeof value !== "string") return false;
    try {
        JSON.parse(value);
        return true;
    } catch {
        return false;
    }
};

// Row key = the same value SQL Server stores in row_comments.FilterHash:
// CONVERT(CHAR(64), HASHBYTES('SHA2_256', FilterJSON), 2)
// i.e. uppercase hex SHA-256 of the exact FilterJSON string as UTF-16LE (NVARCHAR bytes).
const rowKey = (filterJSON) =>
    crypto.createHash("sha256").update(Buffer.from(String(filterJSON), "utf16le")).digest("hex").toUpperCase();

const nowMs = () => Number(process.hrtime.bigint() / 1000000n);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Per-key async mutex. Requests for the same row on this instance run one
 * after another, in arrival order; different rows run in parallel.
 */
class KeyedMutex {
    constructor() {
        this.tails = new Map();
    }

    async run(key, fn) {
        const previous = this.tails.get(key) || Promise.resolve();
        let release;
        const current = new Promise((resolve) => {
            release = resolve;
        });
        const tail = previous.then(() => current);
        this.tails.set(key, tail);

        await previous;
        try {
            return await fn();
        } finally {
            release();
            if (this.tails.get(key) === tail) this.tails.delete(key);
        }
    }

    get size() {
        return this.tails.size;
    }
}

/**
 * Small TTL cache of results keyed by CommentCode. Lets the visual retry a
 * request with the same CommentCode (e.g. after a timeout) without writing twice.
 */
class IdempotencyCache {
    constructor(ttlMs, maxEntries = 5000) {
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
        this.map = new Map();
        this.inFlight = new Map();
    }

    get(key) {
        const hit = this.map.get(key);
        if (!hit) return undefined;
        if (Date.now() > hit.expiresAt) {
            this.map.delete(key);
            return undefined;
        }
        return hit.value;
    }

    set(key, value) {
        if (this.map.size >= this.maxEntries) {
            const oldest = this.map.keys().next().value;
            this.map.delete(oldest);
        }
        this.map.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    }

    /**
     * Runs fn once per key. Concurrent duplicates share the same promise,
     * later duplicates get the cached result. Failures are not cached.
     */
    async once(key, fn) {
        const cached = this.get(key);
        if (cached) return { ...cached, replayed: true };
        if (this.inFlight.has(key)) {
            const shared = await this.inFlight.get(key);
            return { ...shared, replayed: true };
        }
        const p = (async () => fn())();
        this.inFlight.set(key, p);
        try {
            const value = await p;
            this.set(key, value);
            return value;
        } finally {
            this.inFlight.delete(key);
        }
    }

    clear() {
        this.map.clear();
        this.inFlight.clear();
    }
}

/** Run async tasks with a concurrency limit, preserving result order. */
const mapWithConcurrency = async (items, limit, fn) => {
    const results = new Array(items.length);
    let index = 0;
    const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
        while (index < items.length) {
            const i = index++;
            results[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return results;
};

module.exports = {
    isEmpty,
    isGuid,
    isJsonString,
    rowKey,
    nowMs,
    sleep,
    KeyedMutex,
    IdempotencyCache,
    mapWithConcurrency,
};
