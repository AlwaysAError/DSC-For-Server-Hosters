// @ts-nocheck
// Tiny PostgreSQL client (startup, MD5, SCRAM-SHA-256, simple query). No npm packages.
function sqlLiteral(value) {
    if (value == null) return "NULL";
    return "'" + String(value).replace(/\u0000/g, "").replace(/'/g, "''") + "'";
}
function sqlInt(value) {
    const n = Math.trunc(Number(value) || 0);
    if (!Number.isFinite(n)) return "0";
    return String(n);
}
function parsePgUrl(raw, sslDefault) {
    const text = String(raw || "").trim();
    if (!text) throw new Error("Database URL is empty");
    const normalized = text.replace(/^postgres(ql)?:\/\//i, "http://");
    const url = new URL(normalized);
    const sslmode = (url.searchParams.get("sslmode") || "").toLowerCase();
    let ssl = !!sslDefault;
    if (sslmode === "disable" || sslmode === "allow" || sslmode === "prefer") ssl = false;
    if (sslmode === "require" || sslmode === "verify-ca" || sslmode === "verify-full") ssl = true;
    const database = decodeURIComponent((url.pathname || "/postgres").replace(/^\//, "") || "postgres");
    return {
        host: url.hostname,
        port: Number(url.port) || 5432,
        user: decodeURIComponent(url.username || "postgres"),
        password: decodeURIComponent(url.password || ""),
        database: database,
        ssl: ssl,
    };
}
function scramClient(user, password, nonceIn) {
    const crypto = require("crypto");
    const nonce = nonceIn || crypto.randomBytes(18).toString("base64");
    const bare = "n=" + saslName(user) + ",r=" + nonce;
    const clientFirst = "n,," + bare;
    function xor(a, b) {
        const out = Buffer.alloc(a.length);
        for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i];
        return out;
    }
    return {
        clientFirst: clientFirst,
        clientFinal: function (serverFirst) {
            const parts = {};
            String(serverFirst || "").split(",").forEach(function (part) {
                const i = part.indexOf("=");
                if (i > 0) parts[part.slice(0, i)] = part.slice(i + 1);
            });
            if (!parts.r || parts.r.indexOf(nonce) !== 0 || !parts.s || !parts.i) throw new Error("Bad SCRAM server data");
            const salt = Buffer.from(parts.s, "base64");
            const iter = Number(parts.i);
            const salted = crypto.pbkdf2Sync(Buffer.from(String(password), "utf8"), salt, iter, 32, "sha256");
            const clientKey = crypto.createHmac("sha256", salted).update("Client Key").digest();
            const storedKey = crypto.createHash("sha256").update(clientKey).digest();
            const without = "c=biws,r=" + parts.r;
            const auth = bare + "," + serverFirst + "," + without;
            const proof = xor(clientKey, crypto.createHmac("sha256", storedKey).update(auth).digest());
            const serverKey = crypto.createHmac("sha256", salted).update("Server Key").digest();
            const serverSig = crypto.createHmac("sha256", serverKey).update(auth).digest("base64");
            return { message: without + ",p=" + proof.toString("base64"), serverSig: serverSig };
        },
    };
}
function saslName(user) {
    return String(user || "").replace(/=/g, "=3D").replace(/,/g, "=2C");
}
function md5Password(user, password, salt) {
    const crypto = require("crypto");
    const inner = crypto.createHash("md5").update(String(password) + String(user)).digest("hex");
    return "md5" + crypto.createHash("md5").update(Buffer.concat([Buffer.from(inner), salt])).digest("hex");
}
function errText(body) {
    let out = "";
    let i = 0;
    while (i < body.length) {
        const field = body[i];
        if (!field) break;
        const end = body.indexOf(0, i + 1);
        if (end < 0) break;
        const text = body.slice(i + 1, end).toString("utf8");
        if (field === 77 || field === 67) out += (out ? " " : "") + text;
        i = end + 1;
    }
    return out || "database error";
}
function createPgClient(connectionString, options) {
    const net = require("net");
    const tls = require("tls");
    const cfg = parsePgUrl(connectionString, options && options.ssl);
    let socket = null;
    let buf = Buffer.alloc(0);
    const consumers = [];
    let chain = Promise.resolve();
    let opened = null;
    function drain() {
        while (consumers.length) {
            const c = consumers[0];
            if (c.n === "msg") {
                if (buf.length < 5) return;
                const len = buf.readInt32BE(1);
                if (len < 4 || buf.length < 1 + len) return;
                const type = String.fromCharCode(buf[0]);
                const body = buf.slice(5, 1 + len);
                buf = buf.slice(1 + len);
                consumers.shift();
                c.resolve({ type: type, body: body });
                continue;
            }
            if (buf.length < c.n) return;
            const out = buf.slice(0, c.n);
            buf = buf.slice(c.n);
            consumers.shift();
            c.resolve(out);
        }
    }
    function next(n) {
        return new Promise(function (resolve, reject) {
            consumers.push({ n: n, resolve: resolve, reject: reject });
            drain();
        });
    }
    function fail(err) {
        const error = err instanceof Error ? err : new Error(String(err || "database connection lost"));
        while (consumers.length) {
            const c = consumers.shift();
            if (c.reject) c.reject(error);
        }
        buf = Buffer.alloc(0);
        if (socket) {
            const dead = socket;
            socket = null;
            dead.destroy();
        }
        opened = null;
    }
    function writeMsg(type, payload) {
        const body = payload || Buffer.alloc(0);
        const head = Buffer.alloc(5);
        head[0] = type.charCodeAt(0);
        head.writeInt32BE(4 + body.length, 1);
        socket.write(Buffer.concat([head, body]));
    }
    function startupBuffer() {
        const body = Buffer.concat([
            Buffer.from([0, 3, 0, 0]),
            Buffer.from("user\0" + cfg.user + "\0database\0" + cfg.database + "\0client_encoding\0UTF8\0\0"),
        ]);
        const head = Buffer.alloc(4);
        head.writeInt32BE(4 + body.length, 0);
        return Buffer.concat([head, body]);
    }
    function attach(sock) {
        socket = sock;
        buf = Buffer.alloc(0);
        sock.on("data", function (chunk) {
            buf = Buffer.concat([buf, chunk]);
            drain();
        });
        sock.on("error", fail);
        sock.on("close", function () { if (socket === sock) fail(new Error("database connection closed")); });
    }
    function connect() {
        if (socket && !socket.destroyed) return Promise.resolve();
        if (opened) return opened;
        opened = new Promise(function (resolve, reject) {
            const handshake = function (sock) {
                attach(sock);
                sock.write(startupBuffer());
                authenticate().then(resolve).catch(function (err) { fail(err); reject(err); });
            };
            if (!cfg.ssl) {
                const sock = net.connect(cfg.port, cfg.host, function () { handshake(sock); });
                sock.once("error", reject);
                return;
            }
            const plain = net.connect(cfg.port, cfg.host, function () {
                plain.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]));
                plain.once("data", function (first) {
                    if (first[0] !== 83) {
                        plain.destroy();
                        reject(new Error("PostgreSQL refused SSL"));
                        return;
                    }
                    if (first.length > 1) plain.unshift(first.slice(1));
                    const secure = tls.connect({ socket: plain, servername: cfg.host, rejectUnauthorized: false }, function () {
                        handshake(secure);
                    });
                    secure.once("error", reject);
                });
            });
            plain.once("error", reject);
        }).catch(function (err) { opened = null; throw err; });
        return opened;
    }
    async function authenticate() {
        while (true) {
            const msg = await next("msg");
            if (msg.type === "E") throw new Error(errText(msg.body));
            if (msg.type === "Z") return;
            if (msg.type !== "R") continue;
            const code = msg.body.readInt32BE(0);
            if (code === 0 || code === 12) {
                if (code === 12) {
                    const final = msg.body.slice(4).toString("utf8");
                    const got = (final.match(/v=([^,\0]+)/) || [])[1] || "";
                    if (authenticate.serverSig && got && got !== authenticate.serverSig) throw new Error("SCRAM server signature mismatch");
                }
                continue;
            }
            if (code === 3) {
                writeMsg("p", Buffer.from(String(cfg.password) + "\0"));
                continue;
            }
            if (code === 5) {
                writeMsg("p", Buffer.from(md5Password(cfg.user, cfg.password, msg.body.slice(4, 8)) + "\0"));
                continue;
            }
            if (code === 10) {
                const scram = scramClient(cfg.user, cfg.password);
                authenticate.scram = scram;
                const mech = Buffer.from("SCRAM-SHA-256\0");
                const first = Buffer.from(scram.clientFirst);
                const len = Buffer.alloc(4);
                len.writeInt32BE(first.length, 0);
                writeMsg("p", Buffer.concat([mech, len, first]));
                continue;
            }
            if (code === 11) {
                const done = authenticate.scram.clientFinal(msg.body.slice(4).toString("utf8"));
                authenticate.serverSig = done.serverSig;
                writeMsg("p", Buffer.from(done.message));
                continue;
            }
            throw new Error("Unsupported PostgreSQL authentication (" + code + ")");
        }
    }
    function parseFields(body) {
        const count = body.readInt16BE(0);
        const names = [];
        let i = 2;
        for (let n = 0; n < count; n++) {
            const end = body.indexOf(0, i);
            names.push(body.slice(i, end).toString("utf8"));
            i = end + 1 + 4 + 2 + 4 + 2 + 4 + 2;
        }
        return names;
    }
    function parseRow(fields, body) {
        const count = body.readInt16BE(0);
        const row = {};
        let i = 2;
        for (let n = 0; n < count; n++) {
            const len = body.readInt32BE(i);
            i += 4;
            const name = fields[n] || String(n);
            if (len < 0) row[name] = null;
            else {
                row[name] = body.slice(i, i + len).toString("utf8");
                i += len;
            }
        }
        return row;
    }
    async function run(sql) {
        await connect();
        writeMsg("Q", Buffer.from(String(sql) + "\0"));
        const rows = [];
        let fields = [];
        while (true) {
            const msg = await next("msg");
            if (msg.type === "T") fields = parseFields(msg.body);
            else if (msg.type === "D") rows.push(parseRow(fields, msg.body));
            else if (msg.type === "Z") return rows;
            else if (msg.type === "E") {
                const error = new Error(errText(msg.body));
                await next("msg").catch(function () {});
                throw error;
            }
        }
    }
    function query(sql) {
        const job = chain.then(function () { return run(sql); });
        chain = job.then(function () {}, function () {});
        return job;
    }
    return { query: query, config: { host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, ssl: cfg.ssl } };
}
