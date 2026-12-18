const crypto = require("crypto");
const { env } = require("../config/env");

// Same scheme as before, so the visual's signing code does not change:
//   Authorization: HMAC <timestampMs>:<hex(HMAC_SHA256(`${ts}:${METHOD}:${JSON.stringify(body)}`))>
const verifyHmac = (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith("HMAC ")) {
            return res.status(401).json({ code: 401, msg: "Missing or invalid Authorization header" });
        }

        const parts = authHeader.slice(5).split(":");
        if (parts.length < 2) {
            return res.status(401).json({ code: 401, msg: "Malformed Authorization header" });
        }

        const ts = parts[0];
        const signature = parts.slice(1).join(":");
        const requestTime = Number(ts);

        if (isNaN(requestTime) || Math.abs(Date.now() - requestTime) > env.hmacWindowMs) {
            return res.status(401).json({ code: 401, msg: "Request expired or invalid timestamp" });
        }

        const secret = env.hmacSecret;
        if (!secret) {
            return res.status(500).json({ code: 500, msg: "Server HMAC secret not configured" });
        }

        const bodyStr = JSON.stringify(req.body);
        const message = `${ts}:${req.method}:${bodyStr}`;
        const expected = crypto.createHmac("sha256", secret).update(message).digest("hex");

        const a = Buffer.from(signature);
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            return res.status(401).json({ code: 401, msg: "Invalid signature" });
        }

        next();
    } catch {
        return res.status(401).json({ code: 401, msg: "Authorization failed" });
    }
};

module.exports = verifyHmac;
