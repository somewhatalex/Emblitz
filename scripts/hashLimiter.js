// One shared budget for the POST actions that can run Argon2.
const WINDOW_MS = 10_000;
const MAX_REQUESTS = 4;
const COOLDOWN_SECONDS = [30, 60, 120, 240, 480, 900];
const FORGET_MS = 30 * 60_000;
const MAX_IPS = 10_000;
const clients = new Map();

function limitHashes(...actions) {
    return (req, res, next) => {
        if (!actions.includes(req.body?.action)) return next();

        const now = Date.now();
        const ip = req.ip;
        let state = clients.get(ip);

        if (!state || now >= state.forgetAt) {
            // Bound memory even if many different addresses arrive at once.
            if (!state && clients.size >= MAX_IPS) {
                clients.delete(clients.keys().next().value);
            }
            state = { times: [], level: 0, blockedUntil: 0, forgetAt: 0 };
        }

        if (now >= state.blockedUntil) {
            if (now >= state.blockedUntil + FORGET_MS) state.level = 0;
            state.times = state.times.filter(t => now - t < WINDOW_MS);
            // Refresh insertion order so the oldest inactive entry goes first.
            clients.delete(ip);
            clients.set(ip, state);

            if (state.times.length < MAX_REQUESTS) {
                state.times.push(now);
                // Normal clients only need to be tracked for one short window.
                state.forgetAt = Math.max(state.forgetAt, now + WINDOW_MS);
                return next();
            }

            const seconds = COOLDOWN_SECONDS[state.level];
            state.level = Math.min(state.level + 1, COOLDOWN_SECONDS.length - 1);
            state.blockedUntil = now + seconds * 1000;
            state.forgetAt = state.blockedUntil + FORGET_MS;
            state.times = [];
        }

        // A retry during a cooldown does not extend it or start a hash.
        const seconds = Math.ceil((state.blockedUntil - now) / 1000);
        res.set("Retry-After", String(seconds));
        return res.status(429).json({
            error: 429,
            message: "Too many attempts. Try again in " + seconds + " seconds."
        });
    };
}

setInterval(() => {
    const now = Date.now();
    for (const [ip, state] of clients) {
        if (now >= state.forgetAt) clients.delete(ip);
    }
}, 60_000).unref();

module.exports = limitHashes;
