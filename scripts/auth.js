const app = require("../app.js");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { promisify } = require("node:util");

const rawArgon2 = promisify(crypto.argon2);

const MAX_CONCURRENT_HASHES = Number(process.env.MAX_CONCURRENT_HASHES ?? 2);
const MAX_QUEUED_HASHES = Number(process.env.MAX_QUEUED_HASHES ?? 4);

if (!Number.isSafeInteger(MAX_CONCURRENT_HASHES) || MAX_CONCURRENT_HASHES < 1)
    throw new Error("Invalid MAX_CONCURRENT_HASHES");

if (!Number.isSafeInteger(MAX_QUEUED_HASHES) || MAX_QUEUED_HASHES < 0)
    throw new Error("Invalid MAX_QUEUED_HASHES");

let activeHashes = 0;
const hashQueue = [];

async function argon2(algorithm, options) {
    if (activeHashes >= MAX_CONCURRENT_HASHES) {
        if (hashQueue.length >= MAX_QUEUED_HASHES) {
            const err = new Error("Password system busy");
            err.code = "ARGON2_BUSY";
            throw err;
        }

        await new Promise(resolve => hashQueue.push(resolve));
    } else {
        activeHashes++;
    }

    try {
        return await rawArgon2(algorithm, options);
    } finally {
        // Transfer the available slot to the next queued operation
        if (hashQueue.length > 0) {
            hashQueue.shift()();
        } else {
            activeHashes--;
        }
    }
}

//--NOT FOR SECURITY PURPOSES! Use crypto.randomInt(min, max) instead!--
function randomnumber(min, max) {
    min = Math.ceil(min);
    max = Math.floor(max);
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function validateAccountKeys() {
    const names = [
        "PASSWORD_PEPPER",
        "EMAIL_AES_CRYPT_KEY",
        "EMAIL_LOOKUP_KEY"
    ];

    const keys = names.map(name => {
        const value = process.env[name];

        if (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value)) {
            throw new Error(`Invalid ${name}`);
        }

        return value.toLowerCase();
    });

    if (new Set(keys).size !== keys.length) {
        throw new Error("Cryptographic keys must be unique");
    }

    if (!process.env.AUTHSECRET?.trim()) {
        throw new Error("Missing AUTHSECRET");
    }
}

async function initDB() {
    validateAccountKeys();

    await app.db.query(`
        CREATE TABLE IF NOT EXISTS users (
            token VARCHAR(255) NOT NULL,
            wins INT,
            losses INT,
            medals INT,
            badges VARCHAR(15000),
            pfp VARCHAR(10000),
            tournamentprogress VARCHAR(1000),
            verified VARCHAR(5),
            timecreated VARCHAR(255),
            username VARCHAR(255) NOT NULL,
            account_version INT NOT NULL DEFAULT 3,
            password VARCHAR(1500) NOT NULL,
            password_salt VARCHAR(64) NOT NULL,
            email_encrypted VARCHAR(1000) NOT NULL,
            email_lookup_hash VARCHAR(100) NOT NULL,
            publickey VARCHAR(255) NOT NULL,
            playercolor VARCHAR(100),
            playersettings VARCHAR(10000),
            metadata VARCHAR(10000),
            xp INT,
            playerstats VARCHAR(10000)
        );

        CREATE TABLE IF NOT EXISTS devinfo (
            title VARCHAR(255),
            image VARCHAR(1000),
            content VARCHAR(10000),
            submittedtime VARCHAR(255),
            timestamp VARCHAR(255),
            id VARCHAR(255)
        );

        CREATE TABLE IF NOT EXISTS password_reset_tickets (
            publickey VARCHAR(255) NOT NULL,
            tokenhash VARCHAR(127) NOT NULL UNIQUE,
            timeexpires BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS account_deletion_tickets (
            publickey VARCHAR(255) NOT NULL UNIQUE,
            activate_token_hash VARCHAR(127) NOT NULL UNIQUE,
            activate_expires_at BIGINT NOT NULL,
            delete_account_at BIGINT
        );

        CREATE UNIQUE INDEX IF NOT EXISTS users_username_ci_uq
            ON users (LOWER(username));

        CREATE UNIQUE INDEX IF NOT EXISTS users_email_lookup_uq
            ON users (email_lookup_hash);

        CREATE UNIQUE INDEX IF NOT EXISTS users_publickey_uq
            ON users (publickey);

        CREATE UNIQUE INDEX IF NOT EXISTS users_token_uq
            ON users (token);
    `);

    console.log("Database initialized successfully");
    return "ok";
}

function runSQLQuery(query) {
    return new Promise((resolve) => {
        app.db.query(query, function (err, result) {
            if(err) {
                resolve(err);
            }

            resolve(result);
        });
    });
}

async function getUserInfo(token) {
    const user = await getUserInfoNoReject(token);
    if (user) return user;

    const error = new Error("guest user");
    error.code = "NO_SESSION";
    throw error;
}

// Legacy password hash functions
function legacyV1Hash(password, salt) {
    // Extract the original 8-byte legacy salt
    const old_salt = Buffer.from(salt.slice(0, 16), "hex").toString("latin1");

    if (!/^[a-zA-Z0-9]{8}$/.test(old_salt)) {
        throw new Error("Invalid legacy salt");
    }

    const hash = crypto.createHmac("sha1", old_salt).update(password, "utf8").digest("hex");

    return `sha1$${old_salt}$1$${hash}`;
}

async function getPublicUserInfo(username) {
    const { rows } = await app.db.query(`
        SELECT username, wins, losses, medals, badges,
               pfp, tournamentprogress, timecreated,
               playercolor, xp
        FROM users
        WHERE lower(username) = lower($1)
        LIMIT 2
    `, [username]);

    if (rows.length !== 1)
        throw new Error("User not found");

    return rows[0];
}

async function getUserInfoNoReject(token) {
    if (typeof token !== "string" || !token || token.startsWith("guest-"))
        return;

    const { rows } = await app.db.query(`
        SELECT *
        FROM users
        WHERE token = $1
        LIMIT 2
    `, [token]);

    if (rows.length !== 1)
        return;

    const { email_encrypted, email_lookup_hash, ...user } = rows[0];

    return {
        ...user,
        email: getDecryptedEmail(rows[0])
    };
}

function encryptEmail(email, publickey, key) {
    if (!publickey) throw new Error("Missing account ID");

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

    cipher.setAAD(Buffer.from("emblitz:email:v2:" + publickey));

    const data = Buffer.concat([
        cipher.update(email.trim(), "utf8"),
        cipher.final()
    ]);

    return Buffer.concat([iv, cipher.getAuthTag(), data]);
}

function decryptEmail(encrypted, publickey, key) {
    if (!Buffer.isBuffer(encrypted) || encrypted.length <= 28)
        throw new Error("Invalid encrypted email");

    if (typeof publickey !== "string" || !publickey)
        throw new Error("Missing account ID");

    if (!Buffer.isBuffer(key) || key.length !== 32)
        throw new Error("Invalid AES key");

    const iv = encrypted.subarray(0, 12);
    const tag = encrypted.subarray(12, 28);
    const data = encrypted.subarray(28);

    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, {
        authTagLength: 16
    });

    decipher.setAAD(Buffer.from("emblitz:email:v2:" + publickey));
    decipher.setAuthTag(tag);

    return Buffer.concat([
        decipher.update(data),
        decipher.final()
    ]).toString("utf8");
}

function decryptEmailFromHex(encryptedHex, publickey, keyHex) {
    return decryptEmail(Buffer.from(encryptedHex, "hex"), publickey, Buffer.from(keyHex, "hex"));
}

// Get the decrypted email from a user who has their public key and email address
function getDecryptedEmail(user) {
    if (typeof user.email_encrypted !== "string" ||
        !/^(?:[0-9a-f]{2}){29,500}$/i.test(user.email_encrypted))
        throw new Error("Invalid encrypted email");

    const email = decryptEmailFromHex(user.email_encrypted, user.publickey, process.env.EMAIL_AES_CRYPT_KEY);

    const hash = getEmailHashStr(email, process.env.EMAIL_LOOKUP_KEY);

    if (hash !== user.email_lookup_hash)
        throw new Error("Email lookup hash mismatch");

    return email;
}

function getEmailHashStr(email, email_pepper) {
    if (typeof email !== "string" || !email.trim() || /[\r\n\0]/.test(email))
        throw new Error("Invalid email");

    if (typeof email_pepper !== "string" || !/^[0-9a-f]{64}$/i.test(email_pepper))
        throw new Error("Invalid email lookup key");

    const hash = crypto.createHmac("sha256", Buffer.from(email_pepper, "hex")).update(email.trim().toLowerCase(), "utf8").digest();

    return hash.toString("hex");
}

async function getPasswordHashStr(password, salt, pepper, account_version) {
    if (typeof password !== "string" || !password)
        throw new TypeError("Password must be a nonempty string");

    if (typeof salt !== "string" || !/^[0-9a-f]{64}$/i.test(salt))
        throw new TypeError("Salt must be 64 hex characters");

    if (typeof pepper !== "string" || !/^[0-9a-f]{64}$/i.test(pepper))
        throw new TypeError("Pepper must be 64 hex characters");

    if (account_version !== 2 && account_version !== 3)
        throw new TypeError("Account version must be 2 or 3");

    const hash = await argon2("argon2id", {
        message: Buffer.from(password, "utf8"),
        nonce: Buffer.from(salt, "hex"),
        secret: Buffer.from(pepper, "hex"),
        associatedData: Buffer.from("Emblitz/password/v" + account_version),
        memory: 65536,
        passes: 3,
        parallelism: 4,
        tagLength: 32
    });

    return hash.toString("hex");
}

async function migrateRows(client) {
    while (true) {
        const { rows } = await client.query(`
            SELECT publickey, username, password, email, account_version
            FROM users
            WHERE account_version < 2 OR account_version IS NULL
        `);

        if (rows.length === 0) break;

        let upgraded = 0;

        // Password is the old sha1 hash
        for (const { publickey, username, password, email, account_version } of rows) {
            const match = /^sha1\$([a-zA-Z0-9]{8})\$(?:1\$)?([a-f0-9]{40})$/.exec(password);

            if (!match || !publickey || !email?.trim()) {
                throw new Error("Invalid legacy row");
            }

            const [, old_salt, old_hex] = match;

            const salt = crypto.randomBytes(32);
            salt.write(old_salt, 0, 8, "ascii");

            const stored_salt = salt.toString("hex");

            // Ensure both legacy hash formats match legacyV1Hash()
            const legacy_password = ["sha1", old_salt, "1", old_hex].join("$");

            let new_password_hash = await getPasswordHashStr(legacy_password, stored_salt, process.env.PASSWORD_PEPPER, 2);

            let new_publickey = await createPublicKey();

            // Encrypt the email using the NEW public key
            let encrypted_email = encryptEmail(email, new_publickey, Buffer.from(process.env.EMAIL_AES_CRYPT_KEY, "hex")).toString("hex");

            let email_hash = getEmailHashStr(email, process.env.EMAIL_LOOKUP_KEY).toLowerCase();

            // Update the account and all associated tickets together
            const result = await client.query(`
                WITH updated_user AS (
                    UPDATE users
                    SET publickey = $1,
                        password = $2,
                        password_salt = $3,
                        email_encrypted = $4,
                        email_lookup_hash = $5,
                        account_version = 2
                    WHERE publickey = $6
                        AND password = $7
                        AND email = $8
                        AND (account_version < 2 OR account_version IS NULL)
                    RETURNING publickey
                ),
                updated_reset_tickets AS (
                    UPDATE password_reset_tickets
                    SET publickey = uu.publickey
                    FROM updated_user uu
                    WHERE password_reset_tickets.publickey = $6
                ),
                updated_deletion_tickets AS (
                    UPDATE account_deletion_tickets
                    SET publickey = uu.publickey
                    FROM updated_user uu
                    WHERE account_deletion_tickets.publickey = $6
                )
                SELECT publickey FROM updated_user
            `, [
                new_publickey,
                new_password_hash,
                stored_salt,
                encrypted_email,
                email_hash,
                publickey,
                password,
                email
            ]);

            upgraded += result.rowCount;
        }

        console.log(`Successfully upgraded ${upgraded} accounts to V2.`);

        // Log to the console if there was an issue upgrading any accounts
        if (upgraded === 0) {
            const { rows: remaining } = await client.query(`
                SELECT 1 FROM users
                WHERE account_version < 2 OR account_version IS NULL
                LIMIT 1
            `);

            if (remaining.length > 0) {
                throw new Error("Account migration stalled. Some accounts could not be upgraded.");
            }

            break;
        }
    }

    console.log("All accounts have been upgraded to V2 or higher.");
}

async function upgradeLegacyAccountsToV2() {
    const client = await app.db.connect();
    let discard = false;

    try {
        await client.query("BEGIN");

        await client.query(`
            LOCK TABLE users,
                password_reset_tickets,
                account_deletion_tickets
            IN SHARE ROW EXCLUSIVE MODE
        `);

        const pending = await client.query(`
            SELECT 1 FROM users
            WHERE account_version IS NULL
                OR account_version < 2
            LIMIT 1
        `);

        if (pending.rowCount) {
            await migrateRows(client);
        }

        await client.query("COMMIT");

        console.log("All accounts have been upgraded to V2 or higher.");
    } catch (err) {
        try {
            await client.query("ROLLBACK");
        } catch {
            discard = true;
        }

        throw err;
    } finally {
        client.release(discard);
    }
}

async function verifyUserPassword(user, password, pepper) {
    if (!user || typeof password !== "string" || !password)
        return false;

    const version = user.account_version ?? 1;

    // V1 accounts should no longer exist
    if (version !== 2 && version !== 3)
        return false;

    const salt = user.password_salt;

    // Ensure that the salt is 32 bytes of hexadecimal
    if (typeof salt !== "string" || !/^[a-f0-9]{64}$/i.test(salt))
        return false;

    // Ensure that the password hash is stored as hexadecimal
    if (typeof user.password !== "string" || !/^[a-f0-9]{64}$/i.test(user.password))
        return false;

    let message = password;

    // V2: Recreate the original SHA-1 digest
    if (version === 2)
        message = legacyV1Hash(password, salt);

    // Allow queue errors to propagate to the login handler
    const hash = await getPasswordHashStr(message, salt, pepper, version);

    if (!crypto.timingSafeEqual(
        Buffer.from(hash, "hex"),
        Buffer.from(user.password, "hex")
    )) {
        return false;
    }

    if (version === 3)
        return true;

    // Automatically upgrade V2 accounts to V3
    const new_salt = crypto.randomBytes(32).toString("hex");

    let new_hash;

    // Postpone the account upgrade if the hashing system was busy
    try {
        new_hash = await getPasswordHashStr(password, new_salt, pepper, 3);
    } catch (err) {
        // Password was already verified, postpone the upgrade
        if (err?.code === "ARGON2_BUSY")
            return true;

        throw err;
    }

    const result = await app.db.query(`
        UPDATE users
        SET password = $1,
            password_salt = $2,
            account_version = 3
        WHERE publickey = $3
            AND account_version = 2
            AND password = $4
            AND password_salt = $5
    `, [new_hash, new_salt, user.publickey, user.password, salt]);

    return result.rowCount === 1;
}

async function userLogin(username, password) {
    const { rows } = await app.db.query(`
        SELECT publickey, token, password, password_salt, account_version
        FROM users
        WHERE lower(username) = lower($1)
        LIMIT 2
    `, [username]);

    if (rows.length !== 1)
        throw "password is incorrect";

    const user = rows[0];

    const valid = await verifyUserPassword(user, password, process.env.PASSWORD_PEPPER);

    if (!valid)
        throw "password is incorrect";

    let current = await getUserInfoNoReject(user.token);

    if (!current || current.publickey !== user.publickey)
        throw "password is incorrect";

    return [current];
}

async function checkUserConflicts(username, email) {
    const email_hash = getEmailHashStr(email, process.env.EMAIL_LOOKUP_KEY);

    const { rows } = await app.db.query(`
        SELECT
            EXISTS (
                SELECT 1 FROM users
                WHERE LOWER(username) = LOWER($1)
            ) AS username_taken,

            EXISTS (
                SELECT 1 FROM users
                WHERE email_lookup_hash = $2
            ) AS email_taken
    `, [username, email_hash]);

    const conflicts = [];

    if (rows[0].username_taken)
        conflicts.push("u3");

    if (rows[0].email_taken)
        conflicts.push("e3");

    return conflicts;
}

// Ensure that the given username matches the given email
function verifyUsernameEmailMatch(username, email) {
    email = String(email).toLowerCase();
    let email_hash = getEmailHashStr(email, process.env.EMAIL_LOOKUP_KEY).toLowerCase();

    return new Promise((resolve, reject) => {
        app.db.query(
            `SELECT email_lookup_hash FROM users WHERE LOWER(username)=LOWER($1)`,
            [username],
            function (err, result) {
                if (err) {
                    reject(err);
                    return;
                }

                if (!result || result.rows.length === 0) {
                    resolve("u3"); // username does not exist
                    return;
                }

                if (String(result.rows[0].email_lookup_hash).toLowerCase() !== email_hash) {
                    resolve("e3"); // email does not match username
                    return;
                }

                resolve(""); // no issue
            }
        );
    });
}

function getPublicKeyFromUsernameEmail(username, email) {
    let email_hash = getEmailHashStr(email, process.env.EMAIL_LOOKUP_KEY).toLowerCase();

    return new Promise((resolve, reject) => {
        app.db.query(
            `SELECT publickey
             FROM users
             WHERE LOWER(username)=LOWER($1)
             AND LOWER(email_lookup_hash)=LOWER($2)`,
            [username, email_hash],
            function (err, result) {
                if (err) {
                    reject(err);
                    return;
                }

                if (!result || result.rows.length === 0) {
                    resolve(null);
                    return;
                }

                resolve(result.rows[0].publickey);
            }
        );
    });
}

function getEmailUsername(email) {
    email = String(email).toLowerCase();
    let email_hash = getEmailHashStr(email, process.env.EMAIL_LOOKUP_KEY).toLowerCase();

    return new Promise((resolve, reject) => {
        app.db.query(
            `SELECT username FROM users WHERE LOWER(email_lookup_hash) = LOWER($1) LIMIT 1`,
            [email_hash],
            function (err, result) {
                if (err) {
                    reject(err);
                    return;
                }

                if (result.rows.length === 0) {
                    resolve(null); // No account with that email
                    return;
                }

                resolve(result.rows[0].username); // Return the username
            }
        );
    });
}

// Create the token itself for the reset token entry
// Also avoids duplicate token hashes
async function createPasswordResetRawToken() {
    return new Promise((resolve, reject) => {
        const tryGenerate = function() {
            const rawToken = crypto.randomBytes(32).toString("hex");
            const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

            app.db.query(
                `SELECT 1 FROM password_reset_tickets WHERE tokenhash=$1 LIMIT 1`,
                [tokenHash],
                function(err, result) {
                    if (err) {
                        reject(err);
                        return;
                    }

                    if (result.rows.length === 0) {
                        resolve(rawToken);
                    } else {
                        tryGenerate();
                    }
                }
            );
        };

        tryGenerate();
    });
}

async function createPasswordResetTicket(username, email) {
    email = String(email).toLowerCase();

    const pubKey = await getPublicKeyFromUsernameEmail(username, email);
    if (!pubKey) return null;

    const rawToken = await createPasswordResetRawToken();
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const expiresAt = Date.now() + (10 * 60 * 1000); // Expires 10 minutes after creation time

    // Add the password reset token to the database
    await app.db.query(
        `INSERT INTO password_reset_tickets (publickey, tokenhash, timeexpires)
         VALUES ($1, $2, $3)`,
        [pubKey, tokenHash, expiresAt]
    );

    return rawToken;
}

async function isPasswordResetTicketValid(rawToken) {
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

    const result = await app.db.query(
        `SELECT publickey
         FROM password_reset_tickets
         WHERE tokenhash=$1 AND timeexpires>$2
         LIMIT 1`,
        [tokenHash, Date.now()]
    );

    return result.rows.length > 0;
}

async function finishPasswordReset(rawToken, newPassword) {
    const salt = crypto.randomBytes(32).toString("hex");
    const account_version = 3;
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const newPasswordHash = await getPasswordHashStr(newPassword, salt, process.env.PASSWORD_PEPPER, account_version);
    const newLoginToken = await createSessionToken();
    const now = Date.now();

    // Conumes the reset ticket
    // Updates the user password hash to the new password, and sets the new salt
    // Delete all other tickets which apply to this user once the password reset has succeeded
    const result = await app.db.query(
        `
        WITH consumed_ticket AS (
            DELETE FROM password_reset_tickets
            WHERE tokenhash = $1
            RETURNING publickey, timeexpires
        ),
        updated_user AS (
            UPDATE users u
            SET password = $2,
                token = $3,
                password_salt = $4,
                account_version = $5
            FROM consumed_ticket ct
            WHERE u.publickey = ct.publickey
              AND ct.timeexpires > $6
            RETURNING u.publickey
        ),
        deleted_other_tickets AS (
            DELETE FROM password_reset_tickets
            WHERE publickey IN (SELECT publickey FROM updated_user)
                AND tokenhash <> $1
            RETURNING publickey
        )
        SELECT EXISTS (
            SELECT 1 FROM updated_user
        ) AS success;
        `,
        [tokenHash, newPasswordHash, newLoginToken, salt, account_version, now]
    );

    return result.rows[0].success;
}

async function getPasswordResetTicketUserInfo(rawToken) {
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

    const result = await app.db.query(
        `SELECT u.username, u.email_encrypted, u.publickey
         FROM password_reset_tickets prt
         INNER JOIN users u
         ON prt.publickey = u.publickey
         WHERE prt.tokenhash = $1
            AND prt.timeexpires > $2
        LIMIT 1`,
        [tokenHash, Date.now()]
    );

    if (result.rows.length === 0) {
        return null;
    }

    return {
        username: result.rows[0].username,
        email: decryptEmailFromHex(result.rows[0].email_encrypted, result.rows[0].publickey, process.env.EMAIL_AES_CRYPT_KEY)
    };
}

async function createAccountDeletionTicket(publicKey) {
    const rawToken = await createRawAccountDeletionToken();
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const expiresAt = Date.now() + (10 * 60 * 1000);

    // One live account deletion ticket per account
    await app.db.query(
        `DELETE FROM account_deletion_tickets WHERE publickey = $1`,
        [publicKey]
    );

    // Add the password reset token to the database
    await app.db.query(
        `INSERT INTO account_deletion_tickets (publickey, activate_token_hash, activate_expires_at, delete_account_at)
         VALUES ($1, $2, $3, $4)`,
        [publicKey, tokenHash, expiresAt, null]
    );

    return rawToken;
}

// Set an account deletion time, and also reset the user token as to sign them out of all devices
async function activateAccountDeletionTicket(rawToken) {
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const newLoginToken = await createSessionToken();

    const client = await app.db.connect();

    try {
        await client.query("BEGIN");

        const now = Date.now();
        const deleteAt = now + (14 * 24 * 60 * 60 * 1000);

        const result = await client.query(
            `
            WITH activated_ticket AS (
                UPDATE account_deletion_tickets
                SET delete_account_at = $2
                WHERE activate_token_hash = $1
                  AND activate_expires_at > $3
                  AND delete_account_at IS NULL
                RETURNING publickey, delete_account_at
            ),
            updated_user AS (
                UPDATE users u
                SET token = $4
                FROM activated_ticket at
                WHERE u.publickey = at.publickey
                RETURNING u.publickey, u.username, u.email_encrypted
            )
            SELECT
                uu.publickey,
                uu.username,
                uu.email_encrypted,
                at.delete_account_at
            FROM updated_user uu
            INNER JOIN activated_ticket at
            ON uu.publickey = at.publickey;
            `,
            [tokenHash, deleteAt, now, newLoginToken]
        );

        if (result.rows.length !== 1) {
            await client.query("ROLLBACK");
            return null;
        }

        const user = result.rows[0];

        user.email = decryptEmailFromHex(user.email_encrypted, user.publickey, process.env.EMAIL_AES_CRYPT_KEY);

        if (typeof user.email !== "string" || !user.email.trim()) {
            throw new Error("Failed to decrypt email");
        }

        await client.query("COMMIT");

        return user;

    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
}

async function processAccountDeletionTickets() {
    const now = Date.now();

    return await app.db.query(
        `
        WITH expired_unactivated_tickets AS (
            DELETE FROM account_deletion_tickets
            WHERE delete_account_at IS NULL
              AND activate_expires_at <= $1
            RETURNING publickey
        ),
        due_tickets AS (
            SELECT publickey
            FROM account_deletion_tickets
            WHERE delete_account_at IS NOT NULL
              AND delete_account_at <= $1
        ),
        deleted_users AS (
            DELETE FROM users
            WHERE publickey IN (SELECT publickey FROM due_tickets)
            RETURNING publickey
        ),
        deleted_due_tickets AS (
            DELETE FROM account_deletion_tickets
            WHERE publickey IN (SELECT publickey FROM due_tickets)
            RETURNING publickey
        )
        SELECT 1;
        `,
        [now]
    ).catch(function(error) {
        console.log("Error deleting expired/due account deletion tickets: " + error);
    });
}

// If account logged into, cancel pending account deletion
async function cancelAccountDeletionTickets(publickey) {
    const result = await app.db.query(
        `DELETE FROM account_deletion_tickets
         WHERE publickey = $1
           AND delete_account_at IS NOT NULL
         RETURNING publickey`,
        [publickey]
    );

    return result.rows.length > 0;
}

function createRawAccountDeletionToken() {
    return new Promise((resolve, reject) => {
        const tryGenerate = function() {
            const rawToken = crypto.randomBytes(32).toString("hex");
            const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

            app.db.query(
                `SELECT 1
                 FROM account_deletion_tickets
                 WHERE activate_token_hash = $1
                 LIMIT 1`,
                [tokenHash],
                function(err, result) {
                    if (err) {
                        reject(err);
                        return;
                    }

                    if (result.rows.length === 0) {
                        resolve(rawToken);
                    } else {
                        tryGenerate();
                    }
                }
            );
        };

        tryGenerate();
    });
}

function createPublicKey() {
    return crypto.randomUUID();
}

function createSessionToken() {
    return crypto.randomBytes(32).toString("hex");
}

async function registerUser(username, email, password) {
    const token = await createSessionToken();
    const publickey = await createPublicKey();

    // Generate a unique 32-byte password salt
    const salt = crypto.randomBytes(32).toString("hex");

    // Generate the V3 Argon2id password hash
    const password_hash = await getPasswordHashStr(
        password,
        salt,
        process.env.PASSWORD_PEPPER,
        3
    );

    // Encrypt the email address
    const email_encrypted = encryptEmail(email, publickey, Buffer.from(process.env.EMAIL_AES_CRYPT_KEY, "hex")).toString("hex");

    // Generate the email lookup hash
    const email_lookup_hash = getEmailHashStr(email, process.env.EMAIL_LOOKUP_KEY);

    // Generate the email verification token
    const jwttoken = await genJWT(publickey, email_lookup_hash);

    // Store the new account
    await app.db.query(`
        INSERT INTO users (
            token,
            wins,
            losses,
            medals,
            badges,
            pfp,
            tournamentprogress,
            verified,
            timecreated,
            username,
            password,
            publickey,
            playercolor,
            playersettings,
            metadata,
            xp,
            account_version,
            password_salt,
            email_encrypted,
            email_lookup_hash
        )
        VALUES (
            $1, 0, 0, 0, '{}', NULL, NULL, 'false',
            $2, $3, $4, $5, 'red', NULL, $6, 0,
            3, $7, $8, $9
        )
    `, [
        token,
        Date.now(),
        username,
        password_hash,
        publickey,
        { type: "user" },
        salt,
        email_encrypted,
        email_lookup_hash
    ]);

    return [token, jwttoken, publickey];
}

function genJWT(publickey, email_lookup_hash) {
    return jwt.sign(
        {
            publickey,
            lookup: email_lookup_hash,
            purpose: "verify-email"
        },
        process.env.AUTHSECRET,
        {
            algorithm: "HS256",
            issuer: "dr. defario's grandson samuel",
            expiresIn: "10m"
        }
    );
}

async function verifySessionToken(key) {
    const result = await app.db.query(
        `SELECT * FROM users WHERE token=$1 AND verified=$2`,
        [key, false]
    );

    const user = result.rows[0];
    if (!user) {
        throw new Error("Unverified account not found");
    }

    const token = genJWT(user.publickey, user.email_lookup_hash);

    return [getDecryptedEmail(user), user.username, token];
}

function deleteUnusedAccounts() {
    let expiredtime = Date.now() - 3600000;
    app.db.query(`DELETE FROM users WHERE timecreated<$1 AND verified=$2`, [expiredtime, false]).then(function(result) {
        console.log(`Deleted unverified accounts`);
    }).catch(function(error) {
        console.log("Error deleting accounts: " + error);
    });
}

function deleteExpiredTickets() {
    let currenttime = Date.now();

    app.db.query(
        `DELETE FROM password_reset_tickets WHERE timeexpires<$1`,
        [currenttime]
    ).then(function(result) {
        console.log(`Deleted expired tickets`);
    }).catch(function(error) {
        console.log("Error deleting tickets: " + error);
    });
}

//FUNCTION MUST USE PRIVATE KEY (token/uuid) BECAUSE IT CHANGES USER DATA
function changePlayerColor(uuid, color) {
    return new Promise((resolve, reject) => {
        if(uuid.startsWith("guest-")) {
            reject("ok");
        }

        app.db.query(`UPDATE users SET playercolor=$1 WHERE token=$2`, [color, uuid]).then(function() {
            resolve("ok");
        });
    })
}

function awardBadge(pubkey, name) {
    return new Promise((resolve) => {
        if(pubkey.startsWith("guest-")) {
            resolve("ok");
        }

        app.db.query(`SELECT * FROM users WHERE publickey=$1`, [pubkey]).then(function(result) {
            let badgedata = JSON.parse(result.rows[0].badges);

            // check if badge has already been awarded
            if(badgedata[name]) {
                resolve("ok");
            }else{
                badgedata[name] = {"awarded": Date.now()}
                app.db.query(`UPDATE users SET badges=$1 WHERE publickey=$2`, [badgedata, pubkey]).then(function() {
                    resolve("ok");
                })
            }
        });
    })
}

function checkForWinBadge(wins, pubkey) {
    if(wins >= 50) {
        awardBadge(pubkey, "50wins");
    } else if(wins >= 20) {
        awardBadge(pubkey, "20wins");
    } else if(wins >= 10) {
        awardBadge(pubkey, "10wins");
    } else if(wins >= 5) {
        awardBadge(pubkey, "5wins");
    } else if(wins >= 1) {
        awardBadge(pubkey, "firstwin");
    }
}

function editPlayerGameStats(place, totalplayers, pubkey) {
    return new Promise((resolve) => {
        if(!pubkey) {
            resolve("none");
        }

        if(pubkey.startsWith("guest-")) {
            resolve("none");
        }

        //the medal change calculation algorithm
        let medalchange = ((totalplayers-1)/2 - (place-1)) * (totalplayers+1) * 2;
        if(medalchange < 0) {
            medalchange = Math.round(medalchange*0.7);
        }

        let xpGain = (totalplayers-place+1) * (totalplayers+1) * 2;


        if(place == 1) {
            app.db.query(`UPDATE users SET wins=wins+1, medals=medals+$1, xp=xp+$3 WHERE publickey=$2`, [medalchange, pubkey, xpGain]).then(function() {
                app.db.query(`SELECT medals, wins, losses, publickey FROM users WHERE publickey=$1`, [pubkey]).then(function(result) {
                    if(result.rows.length == 0) {
                        resolve(["none", "none"]);
                    }
                    if(result.rows[0]) {
                        checkForWinBadge(result.rows[0].wins, pubkey);
                    }
                    resolve([medalchange, xpGain]);
                });
            });
        } else {
            app.db.query(`UPDATE users SET losses=losses+1, medals=medals+$1, xp=xp+$3 WHERE publickey=$2`, [medalchange, pubkey, xpGain]).then(function() {
                app.db.query(`SELECT medals, wins, losses, publickey FROM users WHERE publickey=$1`, [pubkey]).then(function(result) {
                    if(result.rows.length == 0) {
                        resolve(["none", "none"]);
                    }
                    resolve([medalchange, xpGain])
                });
            });
        }
    });
}

//--ANNOUNCEMENTS PANEL--

function postAnnouncement(title, content, submittedtime, image) {
    return new Promise((resolve, reject) => {
        let chars = "1234567890abcdef";
        app.db.query(`SELECT count(*) AS rowamount FROM devinfo;`, function (err, result) {
            if (err) console.log(err);

            let id = result.rows[0].rowamount;
            let reslength = result.rows[0].rowamount.length;
            for(let i=0; i<(15-reslength); i++) {
                id += chars.charAt(randomnumber(0, chars.length-1));
            }

            let timestamp = Date.now();
            app.db.query(`INSERT INTO devinfo(title, image, content, submittedtime, timestamp, id)
            VALUES($1, $2, $3, $4, $5, $6);`, [title, image, content, submittedtime, timestamp, id], function (err, result) {
                if (err) console.log(err);
                console.log(`An announcement was posted with id ${id}`)
                resolve("ok")
            });
        });
    });
}

function deleteAnnouncement(id) {
    return new Promise((resolve, reject) => {
        app.db.query(`DELETE FROM devinfo WHERE id=$1`, [id], function (err, result) {
            if (err) console.log(err);
            console.log("Deleted announcement " + id);
            resolve("ok")
        });
    });
}

function fetchAnnouncements(start, amount) {
    return new Promise((resolve, reject) => {
        app.db.query(`SELECT * FROM devinfo ORDER BY timestamp DESC LIMIT $1 OFFSET $2`, [Number(amount), Number(start)], function (err, result) {
            if (err) console.log(err);
            resolve(result.rows);
        });
    });
}

function fetchLeaderboard() {
    return new Promise((resolve, reject) => {
        app.db.query(`SELECT username, medals, wins, losses FROM users ORDER BY medals DESC LIMIT 10`, function (err, result) {
            if (err) console.log(err);
            resolve(result.rows);
        });
    });
}

module.exports = {
    getUserInfo: getUserInfo,
    postAnnouncement: postAnnouncement,
    deleteAnnouncement: deleteAnnouncement,
    fetchAnnouncements: fetchAnnouncements,
    registerUser: registerUser,
    checkUserConflicts: checkUserConflicts,
    verifyUsernameEmailMatch: verifyUsernameEmailMatch,
    getEmailUsername: getEmailUsername,
    createPasswordResetTicket: createPasswordResetTicket,
    isPasswordResetTicketValid: isPasswordResetTicketValid,
    finishPasswordReset: finishPasswordReset,
    getPasswordResetTicketUserInfo: getPasswordResetTicketUserInfo,
    createAccountDeletionTicket: createAccountDeletionTicket,
    activateAccountDeletionTicket: activateAccountDeletionTicket,
    processAccountDeletionTickets: processAccountDeletionTickets,
    cancelAccountDeletionTickets: cancelAccountDeletionTickets,
    verifySessionToken: verifySessionToken,
    initDB: initDB,
    userLogin: userLogin,
    upgradeLegacyAccountsToV2: upgradeLegacyAccountsToV2,
    getUserInfoNoReject: getUserInfoNoReject,
    getPublicUserInfo: getPublicUserInfo,
    deleteUnusedAccounts: deleteUnusedAccounts,
    deleteExpiredTickets: deleteExpiredTickets,
    awardBadge: awardBadge,
    editPlayerGameStats: editPlayerGameStats,
    runSQLQuery: runSQLQuery,
    changePlayerColor: changePlayerColor,
    fetchLeaderboard: fetchLeaderboard
};