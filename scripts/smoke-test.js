/**
 * End-to-end check against a running backend (local or Azure).
 * Put BASE_URL and HMAC_SECRET in .env, then:  npm run smoke
 *   npm run smoke -- --read-only    (health check only, writes nothing)
 *
 * Writes use a FilterJSON that matches no report row
 * ({"__smoke_test__": ...}) and are deactivated at the end.
 */
require("dotenv").config();
const crypto = require("crypto");

const BASE_URL = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3001}`).replace(/\/$/, "");
const API = `${BASE_URL}/api/comments`;
const SECRET = process.env.HMAC_SECRET;
const READ_ONLY = process.argv.includes("--read-only");
const RUNS = Number(process.env.SMOKE_RUNS || 5);

const sign = (body) => {
    const ts = String(Date.now());
    return `HMAC ${ts}:${crypto.createHmac("sha256", SECRET).update(`${ts}:POST:${JSON.stringify(body)}`).digest("hex")}`;
};

const post = async (url, body) => {
    const t = Date.now();
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: sign(body) },
        body: JSON.stringify(body),
    });
    return { status: res.status, timing: res.headers.get("server-timing"), json: await res.json().catch(() => null), ms: Date.now() - t };
};

let failures = 0;
const check = (label, ok, detail = "") => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  ${detail}` : ""}`);
    if (!ok) failures++;
};
const pct = (arr, p) => [...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))];

(async () => {
    console.log(`Target: ${BASE_URL}\n`);

    const t = Date.now();
    const hRes = await fetch(`${BASE_URL}/health`);
    const health = await hRes.json().catch(() => null);
    check("GET /health", hRes.status === 200 && health?.db?.ok, `${Date.now() - t} ms, DB ping ${health?.db?.latencyMs ?? "?"} ms`);
    check(`table ${health?.table?.name ?? "row_comments"} exists`, health?.table?.exists === true);
    check("backend row hash = SQL Server FilterHash", health?.rowHashMatchesSql === true);

    if (READ_ONLY) return finish();
    if (!SECRET) {
        console.error("HMAC_SECRET is not set; cannot run write tests.");
        process.exit(1);
    }
    if (health?.table?.exists !== true) {
        console.error("\nrow_comments table not found: create it first, then run again.");
        return finish();
    }

    const FilterJSON = JSON.stringify({ __smoke_test__: "row-comments backend", at: new Date().toISOString().slice(0, 10) });
    const base = { FilterJSON, ReportName: "SMOKE TEST", Username: "smoke-test", KPI: "{}" };

    const unsigned = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "save", ...base, Comments: "x" }) });
    check("unsigned request is rejected", unsigned.status === 401);

    const totals = [];
    const dbs = [];
    let lastCode;
    let lastText;
    for (let i = 1; i <= RUNS; i++) {
        lastCode = crypto.randomUUID();
        lastText = `smoke save ${i}`;
        const r = await post(API, { action: "save", CommentCode: lastCode, ...base, Comments: lastText, timestamp: new Date().toISOString() });
        const ok = r.status === 200 && r.json?.data?.status === "saved" && Number.isInteger(r.json?.data?.CommentID);
        check(`save #${i}`, ok, `${r.ms} ms (${r.timing || "no timing"})${ok ? ` CommentID=${r.json.data.CommentID}` : ` ${r.status} ${r.json?.msg ?? ""}`}`);
        if (ok) {
            totals.push(r.ms);
            dbs.push(r.json.data.dbMs);
        }
    }

    const look = await post(`${API}/lookup`, { keys: [FilterJSON, JSON.stringify({ __smoke_test__: "no such row" })] });
    const found = look.json?.data?.comments ?? [];
    check(
        "lookup finds exactly the latest comment for the row",
        look.status === 200 && found.length === 1 && found[0].Comments === lastText && found[0].CommentCode === lastCode,
        `${look.ms} ms (${look.timing || ""})`
    );

    const replay = await post(API, { action: "save", CommentCode: lastCode, ...base, Comments: lastText });
    check("retry with same CommentCode is not written twice", replay.status === 200 && (replay.json?.data?.replayed || replay.json?.data?.duplicate), `${replay.ms} ms`);

    const concurrent = await Promise.all([1, 2, 3].map((n) => post(API, { action: "save", CommentCode: crypto.randomUUID(), ...base, Comments: `concurrent ${n}` })));
    const afterConc = await post(`${API}/lookup`, { keys: [FilterJSON] });
    check(
        "3 simultaneous saves on one row: all succeed, one active",
        concurrent.every((r) => r.status === 200) && afterConc.json?.data?.comments?.length === 1,
        concurrent.map((r) => `${r.ms}ms`).join(", ")
    );

    const longText = "x".repeat(7000);
    const longSave = await post(API, { action: "save", CommentCode: crypto.randomUUID(), ...base, Comments: longText });
    const afterLong = await post(`${API}/lookup`, { keys: [FilterJSON] });
    check(
        "7,000-character comment is saved and read back in full",
        longSave.status === 200 && afterLong.json?.data?.comments?.[0]?.Comments === longText,
        longSave.status === 200 ? `${longSave.ms} ms` : `${longSave.status} ${longSave.json?.msg ?? ""}`
    );

    const t0 = Date.now();
    const batch = await post(`${API}/batch`, {
        items: [
            { action: "save", CommentCode: crypto.randomUUID(), ...base, Comments: "batch older", timestamp: new Date(t0).toISOString() },
            { action: "save", CommentCode: crypto.randomUUID(), ...base, Comments: "batch newer", timestamp: new Date(t0 + 1).toISOString() },
        ],
    });
    const statuses = batch.json?.data?.results?.map((x) => x.status) || [];
    check("batch keeps only the latest per row", batch.status === 200 && statuses[0] === "superseded" && statuses[1] === "saved", `${batch.ms} ms [${statuses.join(", ")}]`);

    const del = await post(API, { action: "delete", CommentCode: crypto.randomUUID(), ...base });
    const afterDel = await post(`${API}/lookup`, { keys: [FilterJSON] });
    check("delete (clean up) leaves no active comment", del.status === 200 && afterDel.json?.data?.comments?.length === 0, `${del.ms} ms`);

    if (totals.length) {
        console.log(`\nSave latency over ${totals.length} runs (round trip): median ${pct(totals, 50)} ms, p95 ${pct(totals, 95)} ms`);
        console.log(`Of which SQL Server time: median ${pct(dbs, 50)} ms, p95 ${pct(dbs, 95)} ms`);
    }
    finish();
})().catch((err) => {
    console.error("Smoke test crashed:", err.message);
    process.exit(1);
});

function finish() {
    console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
    process.exit(failures === 0 ? 0 : 1);
}
