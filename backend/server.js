const express = require("express");
const { openDatabase } = require("./db/connection");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const { hashUSID, generateUSID } = require("./utils");
const WebSocket = require("ws");
const dgram = require("dgram");
const http = require("http");
const rateLimit = require("express-rate-limit");

const app = express();
const server = http.createServer(app);
app.use(express.json());
app.set('trust proxy', 1);

// Security Headers & Content Security Policy (T-11)
app.use((req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.jsdelivr.net; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com; " +
    "img-src 'self' data: blob:; " +
    "media-src 'self' blob: data:; " +
    "connect-src 'self' ws: wss: https://cdn.jsdelivr.net wss://tracker.openwebtorrent.com wss://tracker.webtorrent.dev wss://tracker.files.fm:7073 wss://tracker.btorrent.xyz; " +
    "object-src 'none'; " +
    "base-uri 'self'; " +
    "form-action 'self';"
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

// Database directory. Defaults to backend/db; HALONYX_DB_DIR overrides it
// (used to point tests at a temporary directory).
const DB_DIR = process.env.HALONYX_DB_DIR
  ? path.resolve(process.env.HALONYX_DB_DIR)
  : path.join(__dirname, "db");

// Operational Database
const appDbConnection = openDatabase(path.join(DB_DIR, "app.db"));
const db = appDbConnection.db;
// Identity Database (Metadata)
const identityDbConnection = openDatabase(path.join(DB_DIR, "identity.db"));
const idDb = identityDbConnection.db;
const keyDbConnection = openDatabase(path.join(DB_DIR, "keys.db"));
const keyDb = keyDbConnection.db;
const keyBundleQueues = new Map();

function serializeKeyBundleAccess(hashedUsid, operation) {
  const previous = keyBundleQueues.get(hashedUsid) || Promise.resolve();
  const result = previous.catch(() => {}).then(operation);
  const settled = result.then(() => {}, () => {});
  keyBundleQueues.set(hashedUsid, settled);
  settled.then(() => {
    if (keyBundleQueues.get(hashedUsid) === settled) {
      keyBundleQueues.delete(hashedUsid);
    }
  });
  return result;
}

// Initialize Databases
function initDb(database, schemaPath) {
  const schema = fs.readFileSync(schemaPath, "utf8");
  return new Promise((resolve, reject) => {
    database.exec(schema, (error) => error ? reject(error) : resolve());
  });
}

async function applyProfileBioMigration() {
  const columns = await new Promise((resolve, reject) => {
    idDb.all("PRAGMA table_info(users_metadata)", (error, rows) => error ? reject(error) : resolve(rows));
  });
  if (columns.some((column) => column.name === "bio")) return;
  const migration = fs.readFileSync(path.join(__dirname, "db", "migrations", "001_profile_bio.sql"), "utf8");
  await new Promise((resolve, reject) => idDb.exec(migration, (error) => error ? reject(error) : resolve()));
}

const dbReady = Promise.all([
  appDbConnection.ready,
  identityDbConnection.ready,
  keyDbConnection.ready,
]).then(() => Promise.all([
  initDb(db, path.join(__dirname, "db", "schema.sql")),
  initDb(idDb, path.join(__dirname, "db", "identity_schema.sql")),
  initDb(keyDb, path.join(__dirname, "db", "key_schema.sql")),
])).then(applyProfileBioMigration).then(applyPasswordHashMigration);

const crypto = require("crypto");
const util = require("util");
const JWT_SECRET_FILE = path.join(DB_DIR, ".jwt_secret");

function getJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (fs.existsSync(JWT_SECRET_FILE)) {
    return fs.readFileSync(JWT_SECRET_FILE, "utf8").trim();
  }
  throw new Error("JWT_SECRET environment variable is required");
}
const JWT_SECRET = getJwtSecret();

const scrypt = util.promisify(crypto.scrypt);

// ─────────────────────────────────────────
// Password hashing (proof of possession for /signup and /connect)
// Uses crypto.scrypt (async, via promisify) with a per-password random
// 16-byte salt. Stored format: base64(salt):base64(hash)
// ─────────────────────────────────────────
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return salt.toString("base64") + ":" + hash.toString("base64");
}

async function verifyPassword(password, stored) {
  const sep = stored.lastIndexOf(":");
  if (sep <= 0) return false;
  const salt = Buffer.from(stored.substring(0, sep), "base64");
  const storedHash = Buffer.from(stored.substring(sep + 1), "base64");
  const hash = await scrypt(password, salt, 64);
  if (hash.length !== storedHash.length) return false;
  return crypto.timingSafeEqual(hash, storedHash);
}

// ─────────────────────────────────────────
// Password validation (type + length)
// ─────────────────────────────────────────
const PASSWORD_MIN_LENGTH = 8;

function validatePassword(password) {
  if (password === undefined)
    return "Password is required";
  if (typeof password !== "string")
    return "Password must be a string";
  if (password.length < PASSWORD_MIN_LENGTH)
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters`;
  return null;
}

// ─────────────────────────────────────────
// Migration: add password_hash column to users_metadata
// ─────────────────────────────────────────
async function applyPasswordHashMigration() {
  const columns = await new Promise((resolve, reject) => {
    idDb.all("PRAGMA table_info(users_metadata)", (error, rows) => error ? reject(error) : resolve(rows));
  });
  if (columns.some((column) => column.name === "password_hash")) return;
  const migration = fs.readFileSync(path.join(__dirname, "db", "migrations", "002_password_hash.sql"), "utf8");
  await new Promise((resolve, reject) => idDb.exec(migration, (error) => error ? reject(error) : resolve()));
}

const signupLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: "Too many accounts created from this IP, please try again after 5 minutes" },
  validate: { trustProxy: false, xForwardedForHeader: false },
});

const connectLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: "Too many connection attempts from this IP, please try again after 5 minutes" },
  validate: { trustProxy: false, xForwardedForHeader: false },
});

const uploadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: "Too many key uploads from this IP, please try again later" },
  validate: { trustProxy: false, xForwardedForHeader: false },
});

// Routes
app.post("/signup", signupLimiter, async (req, res) => {
  const { name, email, publicKey, password } = req.body;
  if (!name || name.trim() === "")
    return res.status(400).json({ error: "Name is required" });
  if (!email || !email.includes("@"))
    return res.status(400).json({ error: "Valid email is required" });

  const passwordError = validatePassword(password);
  if (passwordError)
    return res.status(400).json({ error: passwordError });

  const emailValue = email.trim();
  const usid = generateUSID();
  const hashed = hashUSID(usid);
  // Use submitted public key if provided, otherwise fall back to placeholder
  const publicKeyBundle = JSON.stringify({
    identityKey: publicKey || null,
  });
  let passwordHash;
  try {
    passwordHash = await hashPassword(password);
  } catch {
    return res.status(500).json({ error: "Password hashing failed" });
  }

  // Identity Registry Check
  idDb.get(
    "SELECT id, hashed_usid, password_hash FROM users_metadata WHERE email = ?",
    [emailValue],
    async (err, row) => {
      if (err)
        return res.status(500).json({ error: "Identity DB lookup failed" });

      if (row) {
        console.log(`[Signup] Identity RE-ENTRY: ${emailValue}`);
        const existingHashedUsid = row.hashed_usid;
        // An account with no password hash cannot be claimed via signup.
        if (!row.password_hash)
          return res.status(401).json({ error: "Account has no password set; cannot claim" });
        // If a password hash already exists, verify the provided password.
        let valid;
        try {
          valid = await verifyPassword(password, row.password_hash);
        } catch {
          return res.status(500).json({ error: "Password verification failed" });
        }
        if (!valid)
          return res.status(401).json({ error: "Invalid password" });
        idDb.run(
          "UPDATE users_metadata SET name = ?, password_hash = ? WHERE id = ?",
          [name.trim(), passwordHash, row.id],
          (updateErr) => {
            if (updateErr)
              return res.status(500).json({ error: "Identity update failed" });
            db.run(
              "INSERT OR IGNORE INTO users (hashed_usid, public_key_bundle) VALUES (?, ?)",
              [existingHashedUsid, publicKeyBundle],
              () => {
                const jwtToken = jwt.sign(
                  { userId: row.id, hashedUsid: existingHashedUsid },
                  JWT_SECRET,
                  { expiresIn: "24h" }
                );
                res.json({
                  message: "Identity re-verified",
                  usid: existingHashedUsid,
                  token: jwtToken,
                });
              },
            );
          },
        );
      } else {
        console.log(`[Signup] New Identity: ${emailValue}`);
        idDb.run(
          "INSERT INTO users_metadata (name, email, hashed_usid, password_hash) VALUES (?, ?, ?, ?)",
          [name.trim(), emailValue, hashed, passwordHash],
          function (err) {
            if (err)
              return res
                .status(500)
                .json({ error: "Identity creation failed" });
            const userId = this.lastID;
            db.run(
              "INSERT INTO users (hashed_usid, public_key_bundle) VALUES (?, ?)",
              [hashed, publicKeyBundle],
              function () {
                const jwtToken = jwt.sign(
                  { userId, hashedUsid: hashed },
                  JWT_SECRET,
                  { expiresIn: "24h" }
                );
                res.json({ message: "Account created", usid: hashed, token: jwtToken });
              },
            );
          },
        );
      }
    },
  );
});

app.post("/connect", connectLimiter, (req, res) => {
  const { usid, email } = req.body;
  if ((!usid || !usid.trim()) && (!email || !email.includes("@"))) {
    return res.status(400).json({ error: "USID or valid Email is required to connect" });
  }

  if (usid && usid.trim()) {
    // Try both the value as-is (new hashed format) and SHA-256 of it (old raw format).
    // Both raw and hashed USIDs are 64-char hex, so length alone cannot distinguish them.
    const cleanUsid = usid.trim();
    const hashed = hashUSID(cleanUsid);

    idDb.get(
      "SELECT id, name, email, hashed_usid, password_hash FROM users_metadata WHERE hashed_usid = ? OR hashed_usid = ?",
      [cleanUsid, hashed],
      async (err, row) => {
        if (err) return res.status(500).json({ error: "Identity DB lookup failed" });
        if (!row) return res.status(404).json({ error: "Identity not found. Please sign up first." });

        // USID-based connect also requires proof of possession (issue #32).
        const { password } = req.body;
        const token = req.headers.authorization?.split(" ")[1];

        if (password) {
          const passwordError = validatePassword(password);
          if (passwordError)
            return res.status(400).json({ error: passwordError });
        }

        if (!password && !token) {
          return res.status(401).json({ error: "Authentication required: provide password or session token" });
        }

        if (password) {
          if (!row.password_hash)
            return res.status(401).json({ error: "Account has no password set; cannot claim" });
          let valid;
          try {
            valid = await verifyPassword(password, row.password_hash);
          } catch {
            return res.status(500).json({ error: "Password verification failed" });
          }
          if (!valid)
            return res.status(401).json({ error: "Invalid password" });
          const jwtToken = jwt.sign(
            { userId: row.id, hashedUsid: row.hashed_usid },
            JWT_SECRET,
            { expiresIn: "24h" }
          );
          return res.json({
            message: "Connected successfully",
            usid: row.hashed_usid,
            name: row.name,
            email: row.email,
            token: jwtToken,
          });
        }

        jwt.verify(token, JWT_SECRET, (err, decoded) => {
          if (err) return res.status(401).json({ error: "Invalid token" });
          if (decoded.hashedUsid !== row.hashed_usid)
            return res.status(403).json({ error: "Token does not match this account" });
          const jwtToken = jwt.sign(
            { userId: row.id, hashedUsid: row.hashed_usid },
            JWT_SECRET,
            { expiresIn: "24h" }
          );
          res.json({
            message: "Connected successfully",
            usid: row.hashed_usid,
            name: row.name,
            email: row.email,
            token: jwtToken,
          });
        });
      }
    );
  } else {
    // Email-based connect requires proof of possession: a password or an
    // existing session token. This prevents an attacker who merely knows a
    // target's email from obtaining a JWT for that account (issue #32).
    const { password } = req.body;
    const token = req.headers.authorization?.split(" ")[1];

    if (password) {
      const passwordError = validatePassword(password);
      if (passwordError)
        return res.status(400).json({ error: passwordError });
    }

    idDb.get(
      "SELECT id, name, email, hashed_usid, password_hash FROM users_metadata WHERE email = ?",
      [email.trim()],
      async (err, row) => {
        if (err) return res.status(500).json({ error: "Identity DB lookup failed" });
        if (!row) return res.status(404).json({ error: "Identity not found. Please sign up first." });

        if (!password && !token) {
          return res.status(401).json({ error: "Authentication required: provide password or session token" });
        }

        if (password) {
          if (!row.password_hash)
            return res.status(401).json({ error: "Account has no password set; cannot claim" });
          let valid;
          try {
            valid = await verifyPassword(password, row.password_hash);
          } catch {
            return res.status(500).json({ error: "Password verification failed" });
          }
          if (!valid)
            return res.status(401).json({ error: "Invalid password" });
          const jwtToken = jwt.sign(
            { userId: row.id, hashedUsid: row.hashed_usid },
            JWT_SECRET,
            { expiresIn: "24h" }
          );
          return res.json({
            message: "Connected successfully",
            usid: row.hashed_usid,
            name: row.name,
            email: row.email,
            token: jwtToken,
          });
        }

        // Token-based proof of possession: verify the token binds to this account.
        jwt.verify(token, JWT_SECRET, (err, decoded) => {
          if (err) return res.status(401).json({ error: "Invalid token" });
          if (decoded.hashedUsid !== row.hashed_usid)
            return res.status(403).json({ error: "Token does not match this account" });
          const jwtToken = jwt.sign(
            { userId: row.id, hashedUsid: row.hashed_usid },
            JWT_SECRET,
            { expiresIn: "24h" }
          );
          res.json({
            message: "Connected successfully",
            usid: row.hashed_usid,
            name: row.name,
            email: row.email,
            token: jwtToken,
          });
        });
      }
    );
  }
});

function authenticate(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ error: "No token" });
  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) return res.status(401).json({ error: "Invalid token" });
    req.user = decoded;
    next();
  });
}

app.get("/profile/:hashedUsid", authenticate, (req, res) => {
  const hashedUsid = String(req.params.hashedUsid || "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hashedUsid)) return res.status(400).json({ error: "Invalid USID" });
  const isSelf = hashedUsid === req.user.hashedUsid;
  const lookupProfile = () => idDb.get(
    "SELECT id, name, hashed_usid, bio FROM users_metadata WHERE hashed_usid = ?",
    [hashedUsid],
    (err, profile) => {
    if (err) return res.status(500).json({ error: "Profile lookup failed" });
    if (!profile) return res.status(404).json({ error: "Profile not found" });
    res.json({ usid: profile.hashed_usid, name: profile.name, bio: profile.bio || "" });
  });
  if (isSelf) return lookupProfile();
  db.get("SELECT id FROM contacts WHERE user_id = ? AND contact_hashed_usid = ?",
    [req.user.userId, hashedUsid],
    (err, contact) => {
      if (err) return res.status(500).json({ error: "Profile access check failed" });
      if (!contact) return res.status(404).json({ error: "Profile not found" });
      lookupProfile();
    });
});

app.put("/profile", authenticate, (req, res) => {
  if (typeof req.body?.bio !== "string" || req.body.bio.length > 280) {
    return res.status(400).json({ error: "Bio must be text up to 280 characters" });
  }
  const bio = req.body.bio.trim();
  idDb.run("UPDATE users_metadata SET bio = ? WHERE id = ? AND hashed_usid = ?",
    [bio, req.user.userId, req.user.hashedUsid],
    function (err) {
      if (err) return res.status(500).json({ error: "Profile update failed" });
      if (this.changes === 0) return res.status(404).json({ error: "Profile not found" });
      res.json({ bio });
    });
});

app.post("/add-contact", authenticate, (req, res) => {
  const { usid } = req.body;

  if (!usid || usid.trim() === "") {
    return res.status(400).json({ error: "USID is required" });
  }

  // Current clients share the canonical hashed USID returned by signup/connect.
  // Older clients may still share the original raw USID, so try both forms.
  // Stripping an optional 0x prefix keeps the API consistent with the UI's input
  // validation and avoids hashing a presentation-only prefix.
  const cleanUsid = usid.trim().toLowerCase().replace(/^0x/, "");
  const hashedCandidates = [...new Set([cleanUsid, hashUSID(cleanUsid)])];
  const userHashedUsid = req.user.hashedUsid;

  // Check if trying to add themselves in either supported input format.
  if (hashedCandidates.includes(userHashedUsid)) {
    return res
      .status(400)
      .json({ error: "You cannot add yourself as a contact" });
  }

  // Verify contact exists in Identity DB
  idDb.get(
    "SELECT name, hashed_usid FROM users_metadata WHERE hashed_usid IN (?, ?)",
    hashedCandidates,
    (err, row) => {
      if (err || !row) {
        return res
          .status(404)
          .json({ error: "USID not found in identity registry" });
      }

      // Always store the registry's canonical identifier, never the raw input.
      const hashed = row.hashed_usid;

      // Check if contact already exists
      db.get(
        "SELECT id FROM contacts WHERE user_id = ? AND contact_hashed_usid = ?",
        [req.user.userId, hashed],
        (err, existing) => {
          if (err) {
            return res.status(500).json({ error: "Database error" });
          }

          // If duplicate exists, remove it first, then add fresh entry
          const addContactFresh = () => {
            db.run(
              "INSERT INTO contacts (user_id, contact_hashed_usid) VALUES (?, ?)",
              [req.user.userId, hashed],
              function (err) {
                if (err) {
                  console.error("[Add Contact] Insert error");
                  return res.status(400).json({
                    error: "Failed to add contact. Please try again.",
                  });
                }
                const message = existing
                  ? `Contact ${row.name} refreshed`
                  : `Contact ${row.name} added successfully`;
                res.json({
                  message,
                  name: row.name,
                  refreshed: !!existing,
                });
              },
            );
          };

          if (existing) {
            // Remove the duplicate first
            console.log(
              `[Add Contact] Duplicate detected for user ${req.user.userId}, contact ${hashed.substring(0, 8)}... Removing old entry.`,
            );
            db.run(
              "DELETE FROM contacts WHERE user_id = ? AND contact_hashed_usid = ?",
              [req.user.userId, hashed],
              (err) => {
                if (err) {
                  console.error("[Add Contact] Error removing duplicate");
                  return res.status(500).json({
                    error: "Failed to process duplicate contact",
                  });
                }
                // Now add the fresh entry
                addContactFresh();
              },
            );
          } else {
            // No duplicate, just add normally
            addContactFresh();
          }
        },
      );
    },
  );
});

app.get("/contacts", authenticate, (req, res) => {
  db.all(
    "SELECT contact_hashed_usid FROM contacts WHERE user_id = ?",
    [req.user.userId],
    (err, rows) => {
      if (err) return res.status(500).json({ error: "DB error" });
      res.json(rows.map((r) => r.contact_hashed_usid));
    },
  );
});

// Delete contact route — the frontend sends the already-hashed USID (from GET /contacts),
// so we use it directly without hashing again to avoid a double-hash mismatch.
app.delete("/contacts", authenticate, (req, res) => {
  const { usid } = req.body;
  if (!usid) return res.status(400).json({ error: "USID is required" });

  // usid here is already a hashed_usid — do NOT call hashUSID() again
  const hashedUsid = usid;

  db.run(
    "DELETE FROM contacts WHERE user_id = ? AND contact_hashed_usid = ?",
    [req.user.userId, hashedUsid],
    function (err) {
      if (err) return res.status(500).json({ error: "DB error" });
      if (this.changes === 0)
        return res.status(404).json({ error: "Contact not found" });
      console.log(
        `[Contacts] Removed contact ${hashedUsid.substring(0, 8)}... for user ${req.user.userId}`,
      );
      res.json({ message: "Contact removed" });
    },
  );
});

/*
  POST /cleanup-duplicates
  Removes duplicate contacts for all users, keeping only the most recent one.
  This is useful if duplicates somehow exist from earlier versions.
*/
app.post("/cleanup-duplicates", authenticate, (req, res) => {
  // Get all contacts for this user
  db.all(
    "SELECT id, contact_hashed_usid FROM contacts WHERE user_id = ? ORDER BY id ASC",
    [req.user.userId],
    (err, rows) => {
      if (err) {
        return res.status(500).json({ error: "Database error" });
      }

      if (!rows || rows.length === 0) {
        return res.json({
          message: "No contacts to clean up",
          duplicatesRemoved: 0,
          contactsKept: 0,
        });
      }

      // Group by contact_hashed_usid to find duplicates
      const contactMap = {};
      const toDelete = [];

      rows.forEach((row) => {
        if (!contactMap[row.contact_hashed_usid]) {
          // First occurrence - keep this one
          contactMap[row.contact_hashed_usid] = row.id;
        } else {
          // Duplicate - mark for deletion
          toDelete.push(row.id);
        }
      });

      if (toDelete.length === 0) {
        return res.json({
          message: "No duplicates found",
          duplicatesRemoved: 0,
          contactsKept: Object.keys(contactMap).length,
        });
      }

      // Delete all duplicate entries
      const placeholders = toDelete.map(() => "?").join(",");
      db.run(
        `DELETE FROM contacts WHERE user_id = ? AND id IN (${placeholders})`,
        [req.user.userId, ...toDelete],
        function (err) {
          if (err) {
            console.error("[Cleanup Duplicates] Delete error");
            return res.status(500).json({
              error: "Failed to clean up duplicates",
            });
          }

          console.log(
            `[Cleanup] Removed ${toDelete.length} duplicates for user ${req.user.userId}`,
          );
          res.json({
            message: `Cleaned up ${toDelete.length} duplicate contact(s)`,
            duplicatesRemoved: toDelete.length,
            contactsKept: Object.keys(contactMap).length,
          });
        },
      );
    },
  );
});

/*
  POST /cleanup-all-duplicates
  Admin endpoint to clean up duplicates for ALL users in the system.
  Requires authentication.
*/
app.post("/cleanup-all-duplicates", authenticate, (req, res) => {
  // Get all contacts grouped by user
  db.all(
    "SELECT user_id, id, contact_hashed_usid FROM contacts ORDER BY user_id ASC, id ASC",
    (err, rows) => {
      if (err) {
        return res.status(500).json({ error: "Database error" });
      }

      if (!rows || rows.length === 0) {
        return res.json({
          message: "No contacts to clean up",
          totalDuplicatesRemoved: 0,
          usersAffected: 0,
        });
      }

      // Group by user and then by contact
      const userContactMap = {};
      const toDelete = [];

      rows.forEach((row) => {
        if (!userContactMap[row.user_id]) {
          userContactMap[row.user_id] = {};
        }

        const contactKey = row.contact_hashed_usid;
        if (!userContactMap[row.user_id][contactKey]) {
          userContactMap[row.user_id][contactKey] = row.id;
        } else {
          toDelete.push(row.id);
        }
      });

      if (toDelete.length === 0) {
        return res.json({
          message: "No duplicates found",
          totalDuplicatesRemoved: 0,
          usersAffected: 0,
        });
      }

      // Delete all duplicate entries
      const placeholders = toDelete.map(() => "?").join(",");
      db.run(
        `DELETE FROM contacts WHERE id IN (${placeholders})`,
        toDelete,
        function (err) {
          if (err) {
            console.error("[Cleanup All Duplicates] Delete error");
            return res.status(500).json({
              error: "Failed to clean up duplicates",
            });
          }

          const usersAffected = Object.keys(userContactMap).length;
          console.log(
            `[Cleanup All] Removed ${toDelete.length} duplicates across ${usersAffected} users`,
          );
          res.json({
            message: `Cleaned up ${toDelete.length} duplicate contact(s) across ${usersAffected} user(s)`,
            totalDuplicatesRemoved: toDelete.length,
            usersAffected,
          });
        },
      );
    },
  );
});

// ── Key Bundle Endpoints (for X3DH) ─────────────────────────────────────────

// POST /keys/upload — store caller's public key bundle
app.post("/keys/upload", authenticate, uploadLimiter, (req, res) => {
  const { bundle } = req.body;
  if (!bundle) return res.status(400).json({ error: "Missing bundle" });

  // hashedUsid comes from the verified JWT
  const hashed = req.user.hashedUsid;
  const now = Date.now();
  serializeKeyBundleAccess(hashed, () => new Promise((resolve, reject) => {
    keyDb.get("SELECT bundle FROM key_bundles WHERE hashed_usid = ?", [hashed], (readErr, row) => {
      if (readErr) return reject(readErr);
      try {
        const nextBundle = { ...bundle };
        if (row) {
          const existingBundle = JSON.parse(row.bundle);
          if (existingBundle.identityKey === bundle.identityKey && Array.isArray(existingBundle.preKeys)) {
            nextBundle.preKeys = existingBundle.preKeys;
          }
        }
        keyDb.run(
          "INSERT INTO key_bundles (hashed_usid, bundle, updated_at) VALUES (?, ?, ?)" +
          " ON CONFLICT(hashed_usid) DO UPDATE SET bundle=excluded.bundle, updated_at=excluded.updated_at",
          [hashed, JSON.stringify(nextBundle), now],
          (err) => err ? reject(err) : resolve(),
        );
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  })).then(() => res.json({ message: "Key bundle stored" })).catch((err) => {
    console.error("[Keys] Failed to store key bundle");
    res.status(500).json({ error: "Failed to store key bundle" });
  });
});

// POST /keys/replenish — append one-time pre-keys to the user's bundle
app.post("/keys/replenish", authenticate, uploadLimiter, (req, res) => {
  const { preKeys } = req.body;
  if (!preKeys || !Array.isArray(preKeys)) return res.status(400).json({ error: "Missing preKeys array" });

  const hashed = req.user.hashedUsid;
  serializeKeyBundleAccess(hashed, () => new Promise((resolve, reject) => {
    keyDb.get("SELECT bundle FROM key_bundles WHERE hashed_usid = ?", [hashed], (err, row) => {
      if (err) return reject(err);
      if (!row) return resolve({ missing: true });
      try {
        const bundle = JSON.parse(row.bundle);
        bundle.preKeys = (bundle.preKeys || []).concat(preKeys);
        const now = Date.now();
        keyDb.run("UPDATE key_bundles SET bundle = ?, updated_at = ? WHERE hashed_usid = ?",
          [JSON.stringify(bundle), now, hashed],
          (updateErr) => updateErr ? reject(updateErr) : resolve({ count: bundle.preKeys.length }),
        );
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  })).then((result) => {
    if (result.missing) return res.status(404).json({ error: "Key bundle not found" });
    res.json({ message: "Pre-keys replenished", count: result.count });
  }).catch((err) => {
    console.error("[Keys] Failed to update key bundle");
    res.status(500).json({ error: "Failed to update key bundle" });
  });
});

// GET /keys/:hashedUsid - fetch a peer's public key bundle (and dispense one OPK if available)
app.get("/keys/:hashedUsid", authenticate, (req, res) => {
  const rawParam = req.params.hashedUsid || "";
  const clean = rawParam.trim().toLowerCase().replace(/^0x/, "");
  const candidates = [...new Set([clean, hashUSID(clean)])];
  serializeKeyBundleAccess(clean, () => new Promise((resolve, reject) => {
    keyDb.get(
      "SELECT bundle, hashed_usid FROM key_bundles WHERE hashed_usid IN (?, ?)",
      candidates,
      (err, row) => {
        if (err) return reject(err);
        if (!row) return resolve({ missing: true });
        try {
          const bundle = JSON.parse(row.bundle);
          let opk = null;
          if (Array.isArray(bundle.preKeys) && bundle.preKeys.length > 0) {
            opk = bundle.preKeys.shift();
            const now = Date.now();
            return keyDb.run(
              "UPDATE key_bundles SET bundle = ?, updated_at = ? WHERE hashed_usid = ?",
              [JSON.stringify(bundle), now, row.hashed_usid],
              (updateErr) => {
                if (updateErr) return reject(updateErr);
                resolve({ bundle, opk });
              }
            );
          }
          resolve({ bundle, opk });
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  })).then((result) => {
    if (result.missing) return res.status(404).json({ error: "Key bundle not found" });
    res.json(result);
  }).catch((err) => {
    console.error("[Keys] Failed to fetch key bundle");
    res.status(500).json({ error: "Failed to fetch key bundle" });
  });
});

// ── Safety Number / Identity Verification Endpoints ─────────────────────────

// GET /public-key/:hashedUsid — return only the identity public key (hex) for
// safety-number computation. Authenticated so random crawlers can't harvest keys.
app.get("/public-key/:hashedUsid", authenticate, (req, res) => {
  const { hashedUsid } = req.params;

  // First try the key_bundles table (users who have uploaded a full bundle)
  keyDb.get(
    "SELECT bundle FROM key_bundles WHERE hashed_usid = ?",
    [hashedUsid],
    (err, row) => {
      if (!err && row) {
        try {
          const bundle = JSON.parse(row.bundle);
          // bundle.identityKey is the hex public key stored during signup/upload
          if (
            bundle.identityKey &&
            bundle.identityKey !== null
          ) {
            return res.json({
              publicKey: bundle.identityKey,
              source: "bundle",
            });
          }
        } catch (_) {
          /* fall through */
        }
      }

      // Fall back to the users table (public_key_bundle column in app.db)
      db.get(
        "SELECT public_key_bundle FROM users WHERE hashed_usid = ?",
        [hashedUsid],
        (err2, row2) => {
          if (err2 || !row2)
            return res.status(404).json({ error: "Public key not found" });
          try {
            const pkb = JSON.parse(row2.public_key_bundle);
            if (
              !pkb.identityKey ||
              pkb.identityKey === null
            ) {
              return res
                .status(404)
                .json({ error: "No real public key registered yet" });
            }
            res.json({ publicKey: pkb.identityKey, source: "users" });
          } catch (_) {
            res.status(500).json({ error: "Failed to parse key bundle" });
          }
        },
      );
    },
  );
});

// POST /update-pubkey — lets existing users push their P-256 identity public key
// without re-registering. Called automatically on reconnect by app.js.
app.post("/update-pubkey", authenticate, (req, res) => {
  const { publicKey } = req.body;
  if (!publicKey || typeof publicKey !== "string" || publicKey.length < 10) {
    return res.status(400).json({ error: "Invalid publicKey" });
  }

  const hashed = req.user.hashedUsid;
  const publicKeyBundle = JSON.stringify({ identityKey: publicKey });

  // Update app.db users table
  db.run(
    "UPDATE users SET public_key_bundle = ? WHERE hashed_usid = ?",
    [publicKeyBundle, hashed],
    function (err) {
      if (err) return res.status(500).json({ error: "DB update failed" });
      if (this.changes === 0) {
        // User row might not exist yet (edge case) — insert it
        db.run(
          "INSERT OR IGNORE INTO users (hashed_usid, public_key_bundle) VALUES (?, ?)",
          [hashed, publicKeyBundle],
          (err2) => {
            if (err2)
              return res.status(500).json({ error: "DB insert failed" });
            console.log(
              `[PubKey] Inserted public key for ${hashed.substring(0, 8)}...`,
            );
            res.json({ message: "Public key stored" });
          },
        );
      } else {
        console.log(
          `[PubKey] Updated public key for ${hashed.substring(0, 8)}...`,
        );
        res.json({ message: "Public key updated" });
      }
    },
  );
});

// --- UDP Anti-Spam Rate Limiter ---
class RateBucket {
  constructor({ windowMs = 60000, maxHits = 5, banAfter = 5, banDurationMs = 300000 } = {}) {
    this.windowMs = windowMs;
    this.maxHits = maxHits;
    this.banAfter = banAfter;          // ban after this many violations
    this.banDurationMs = banDurationMs; // ban duration (default 5 min)
    this.hits = new Map();              // key -> [timestamps]
    this.violations = new Map();        // key -> violation count
    this.bans = new Map();              // key -> ban expiry timestamp
  }

  /** Returns true if the request is allowed, false if rate-limited or banned. */
  allow(key) {
    const now = Date.now();

    // Check ban
    const banExpiry = this.bans.get(key);
    if (banExpiry && now < banExpiry) return false;
    if (banExpiry && now >= banExpiry) {
      this.bans.delete(key);
      this.violations.delete(key);
    }

    // Sliding window
    let timestamps = this.hits.get(key) || [];
    timestamps = timestamps.filter(t => now - t < this.windowMs);

    if (timestamps.length >= this.maxHits) {
      // Record violation
      const v = (this.violations.get(key) || 0) + 1;
      this.violations.set(key, v);
      if (v >= this.banAfter) {
        this.bans.set(key, now + this.banDurationMs);
        console.warn(`[RateBucket] BANNED key="${key}" for ${this.banDurationMs / 1000}s (${v} violations)`);
      }
      this.hits.set(key, timestamps);
      return false;
    }

    timestamps.push(now);
    this.hits.set(key, timestamps);
    return true;
  }

  isBanned(key) {
    const banExpiry = this.bans.get(key);
    if (!banExpiry) return false;
    if (Date.now() >= banExpiry) {
      this.bans.delete(key);
      this.violations.delete(key);
      return false;
    }
    return true;
  }
}

// --- UDP Constants (used by both WS bridge and UDP listener) ---
const UDP_PORT = 9000;
// Max UDP payload size in bytes
const UDP_MAX_PAYLOAD = 512;
// Max content string length inside the JSON payload
const UDP_MAX_CONTENT_LEN = 200;

// WebSocket for messaging
const wss = new WebSocket.Server({ server });
const clients = new Map(); // hashed_usid -> WebSocket

// WS emergency rate limit: 1 emergency broadcast per 60s per user, ban after 3 violations
const wsEmergencyLimiter = new RateBucket({ windowMs: 60000, maxHits: 1, banAfter: 3, banDurationMs: 300000 });

// Helper: Normalize identifier to 64-character canonical SHA-256 hashed USID
function resolveCanonicalUsid(targetUsid) {
  if (!targetUsid || typeof targetUsid !== "string") return "";
  const clean = targetUsid.trim().toLowerCase().replace(/^0x/, "");
  if (clean.length === 64) return clean;
  return hashUSID(clean);
}

// Helper: Resilient lookup of active WebSocket connection by direct, normalized, or hashed USID
function resolveRecipientWs(targetUsid) {
  if (!targetUsid || typeof targetUsid !== "string") return null;
  const clean = targetUsid.trim().toLowerCase().replace(/^0x/, "");
  if (!clean) return null;

  // 1. Direct clean lookup
  let targetWs = clients.get(clean);
  if (targetWs && targetWs.readyState === WebSocket.OPEN) return targetWs;

  // 2. Hash lookup (in case sender routed via unhashed raw USID)
  const hashed = hashUSID(clean);
  targetWs = clients.get(hashed);
  if (targetWs && targetWs.readyState === WebSocket.OPEN) return targetWs;

  // 3. Scan active clients for case-insensitive / prefixed match
  for (const [key, clientSocket] of clients.entries()) {
    if (clientSocket && clientSocket.readyState === WebSocket.OPEN) {
      const cleanKey = key.trim().toLowerCase().replace(/^0x/, "");
      if (cleanKey === clean || cleanKey === hashed) {
        return clientSocket;
      }
    }
  }

  return null;
}

// Keep-Alive Heartbeat: send periodic WebSocket protocol ping to prevent cloud reverse proxy idle drop
const PING_INTERVAL_MS = 25000;
const pingInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      console.log("[WS] Terminating inactive socket (heartbeat timeout)");
      return ws.terminate();
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {
      ws.terminate();
    }
  });
}, PING_INTERVAL_MS);

if (pingInterval.unref) pingInterval.unref();

wss.on("connection", (ws) => {
  let userHashedUsid = null;
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  console.log("[WS] New raw connection established");

  ws.on("message", (message) => {
    try {
      const data = JSON.parse(message.toString());

      // Application-level keepalive heartbeat
      if (data.type === "ping") {
        ws.isAlive = true;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong", timestamp: Date.now() }));
        }
        return;
      }
      if (data.type === "pong") {
        ws.isAlive = true;
        return;
      }

      if (data.type === "register") {
        const { token } = data;
        if (!token) {
          console.log("[WS] Registration REJECTED: Missing authentication token");
          ws.send(JSON.stringify({ type: "error", message: "Authentication token required" }));
          return;
        }

        jwt.verify(token, JWT_SECRET, (jwtErr, decoded) => {
          if (jwtErr || !decoded || !decoded.hashedUsid) {
            console.log("[WS] Registration REJECTED: Invalid or expired JWT token");
            ws.send(JSON.stringify({ type: "error", message: "Authentication failed: invalid token" }));
            return;
          }

          const tokenHashedUsid = decoded.hashedUsid;

          // Helper that completes registration once JWT is verified
          function finaliseRegistration(row, canonicalHashedUsid) {
            userHashedUsid = canonicalHashedUsid;

            // Gracefully supersede any existing connection for this identity to prevent split-brain
            const prevWs = clients.get(userHashedUsid);
            if (prevWs && prevWs !== ws && prevWs.readyState === WebSocket.OPEN) {
              try { prevWs.close(1000, "Superseded by new session"); } catch (_) {}
            }

            clients.set(userHashedUsid, ws);
            console.log(`[WS] User Registered: ${row.name} (${userHashedUsid.substring(0, 8)}...)`);

            const registeredMsg = { type: "registered", success: true };
            ws.send(JSON.stringify(registeredMsg));

            // ── Offline Mailbox Flush (T-14: with TTL expiry) ──────────
            const MAILBOX_TTL_DAYS = 7;
            db.all(
              "SELECT * FROM mailbox WHERE recipient_hashed_usid = ? AND timestamp >= datetime('now', '-7 days') ORDER BY timestamp ASC",
              [canonicalHashedUsid],
              (mbErr, pending) => {
                if (mbErr || !pending || pending.length === 0) return;
                console.log(`[Mailbox] Flushing ${pending.length} queued message(s) to ${canonicalHashedUsid.substring(0, 8)}...`);
                pending.forEach((m) => {
                  let parsed = null;
                  try { parsed = JSON.parse(m.content); } catch (e) { }
                  if (parsed && parsed.type === "x3dh_init") {
                    ws.send(JSON.stringify({
                      ...parsed,
                      from: m.sender_hashed_usid,
                    }));
                  } else {
                    ws.send(JSON.stringify({
                      type: "message",
                      from: m.sender_hashed_usid,
                      encrypted: parsed !== null ? parsed : m.content,
                      timestamp: m.timestamp,
                    }));
                  }
                });
                db.run(
                  "DELETE FROM mailbox WHERE recipient_hashed_usid = ?",
                  [canonicalHashedUsid],
                  (delErr) => {
                    if (delErr) console.error("[Mailbox] Failed to purge mailbox");
                    else console.log(`[Mailbox] Purged ${pending.length} message(s) for ${canonicalHashedUsid.substring(0, 8)}...`);
                  }
                );
              }
            );

            // Clean expired mailbox messages beyond TTL
            db.run("DELETE FROM mailbox WHERE timestamp < datetime('now', '-7 days')");
            // ──────────────────────────────────────────────────────────
          }

          idDb.get(
            "SELECT name, hashed_usid FROM users_metadata WHERE hashed_usid = ?",
            [tokenHashedUsid],
            (dbErr, row) => {
              if (!dbErr && row) {
                return finaliseRegistration(row, row.hashed_usid);
              }

              console.log(`[WS] Registration REJECTED: ${tokenHashedUsid.substring(0, 8)}... (Not in Identity DB)`);
              ws.send(JSON.stringify({ type: "error", message: "Identity not verified" }));
            }
          );
        });
        return;
      }

      if (data.type === "message") {
        const { to, content, encrypted } = data;
        if (!userHashedUsid || !to) return;

        // Plaintext content is strictly rejected on the relay (T-08 / E2EE enforcement)
        if (content !== undefined && content !== null) {
          ws.send(JSON.stringify({ type: "error", message: "Plaintext content is not permitted" }));
          return;
        }

        if (!encrypted) {
          ws.send(JSON.stringify({ type: "error", message: "Only encrypted messages are permitted" }));
          return;
        }

        const canonicalTo = resolveCanonicalUsid(to);
        if (canonicalTo === userHashedUsid) return; // Prevent self-loopback

        console.log(
          `[WS] Message: ${userHashedUsid.substring(0, 8)} → ${to ? to.substring(0, 8) : "?"}`,
        );

        const recipientWs = clients.get(to) && clients.get(to).readyState === WebSocket.OPEN
          ? clients.get(to)
          : resolveRecipientWs(to);

        if (recipientWs && recipientWs.readyState === WebSocket.OPEN) {
          recipientWs.send(
            JSON.stringify({
              type: "message",
              from: userHashedUsid,
              encrypted: encrypted,
              timestamp: new Date().toISOString(),
            }),
          );
          console.log(`[WS] Message delivered to ${to.substring(0, 8)}`);
        } else {
          // Offline mailbox — enforce per-recipient cap and TTL (T-14)
          const MAILBOX_CAP = parseInt(process.env.MAILBOX_CAP || "200", 10);

          // Clean expired messages
          db.run("DELETE FROM mailbox WHERE timestamp < datetime('now', '-7 days')");

          // Check recipient mailbox capacity
          db.get(
            "SELECT COUNT(*) AS count FROM mailbox WHERE recipient_hashed_usid = ?",
            [canonicalTo],
            (countErr, countRow) => {
              if (countErr) {
                ws.send(JSON.stringify({ type: "error", message: "Mailbox store check failed" }));
                return;
              }

              if (countRow && countRow.count >= MAILBOX_CAP) {
                console.log(`[Mailbox] Cap exceeded for recipient ${canonicalTo.substring(0, 8)} (${countRow.count}/${MAILBOX_CAP})`);
                ws.send(JSON.stringify({ type: "error", message: "Recipient mailbox is full (cap reached)" }));
                return;
              }

              const storeContent = typeof encrypted === 'string' ? encrypted : JSON.stringify(encrypted);
              db.run(
                "INSERT INTO mailbox (recipient_hashed_usid, sender_hashed_usid, content) VALUES (?, ?, ?)",
                [canonicalTo, userHashedUsid, storeContent],
                (mbErr) => {
                  if (mbErr) {
                    ws.send(
                      JSON.stringify({
                        type: "error",
                        message: "Mailbox store failed",
                      }),
                    );
                  } else {
                    ws.send(
                      JSON.stringify({
                        type: "queued",
                        recipient: to,
                        message: "Recipient offline — message queued",
                      }),
                    );
                  }
                },
              );
            }
          );
        }
      }

      // X3DH handshake relay — forward to recipient so they can set up E2EE
      if (data.type === "x3dh_init") {
        const { to } = data;
        if (!userHashedUsid || !to) return;
        const recipientWs = clients.get(to) && clients.get(to).readyState === WebSocket.OPEN
          ? clients.get(to)
          : resolveRecipientWs(to);
        if (recipientWs && recipientWs.readyState === WebSocket.OPEN) {
          recipientWs.send(JSON.stringify({ ...data, from: userHashedUsid }));
          console.log(
            `[WS] X3DH init relayed: ${userHashedUsid.substring(0, 8)} → ${to.substring(0, 8)}`,
          );
        } else {
          // Recipient offline — queue x3dh_init in mailbox so peer can establish session upon reconnecting
          const canonicalTo = resolveCanonicalUsid(to);
          const storeContent = JSON.stringify({ ...data, from: userHashedUsid });
          db.run(
            "INSERT INTO mailbox (recipient_hashed_usid, sender_hashed_usid, content) VALUES (?, ?, ?)",
            [canonicalTo, userHashedUsid, storeContent],
            (mbErr) => {
              if (mbErr) console.error("[Mailbox] Failed to queue x3dh_init");
              else console.log(`[Mailbox] Queued x3dh_init for offline recipient ${canonicalTo.substring(0, 8)}`);
            }
          );
        }
      }

      if (data.type === "emergency_broadcast") {
        if (!userHashedUsid) {
          ws.send(JSON.stringify({ type: "error", message: "Not registered — cannot send emergency" }));
          return;
        }

        // --- WS→UDP rate limit: 1 emergency per 60s per user ---
        if (!wsEmergencyLimiter.allow(userHashedUsid)) {
          console.warn(`[WS->UDP] RATE-LIMITED emergency from ${userHashedUsid.substring(0, 8)}`);
          ws.send(JSON.stringify({ type: "error", message: "Emergency cooldown active — please wait before sending another" }));
          return;
        }

        // Sanitize content
        const emergencyContent = data.content && typeof data.content === "string"
          ? data.content.substring(0, UDP_MAX_CONTENT_LEN)
          : "EMERGENCY: Immediate assistance required!";

        console.log(
          `[WS->UDP] Emergency from ${userHashedUsid.substring(0, 8)}`,
        );
        const udpMessage = Buffer.from(
          JSON.stringify({
            content: emergencyContent,
            from: userHashedUsid,
            token: process.env.UDP_SECRET
          }),
        );
        udpServer.send(udpMessage, UDP_PORT, "localhost", (err) => {
          if (err) console.error("[UDP] Bridge Error");
        });
      }
    } catch (e) {
      console.error("[WS] Message Error");
    }
  });

  ws.on("close", () => {
    if (userHashedUsid) {
      if (clients.get(userHashedUsid) === ws) {
        clients.delete(userHashedUsid);
        console.log(
          `[WS] User Disconnected: ${userHashedUsid.substring(0, 8)}...`,
        );
      } else {
        console.log(
          `[WS] Stale socket closed for: ${userHashedUsid.substring(0, 8)}... (active socket retained)`,
        );
      }
    }
  });
});

// --- UDP Group Messaging Bridge ---
const udpServer = dgram.createSocket("udp4");

// UDP limits: 1 message per 30s per source IP, auto-ban after 5 violations (5 min ban)
const udpPerIpLimiter = new RateBucket({ windowMs: 30000, maxHits: 1, banAfter: 5, banDurationMs: 300000 });
// Global UDP limit: max 5 messages per minute across ALL sources
const udpGlobalLimiter = new RateBucket({ windowMs: 60000, maxHits: 5, banAfter: 999, banDurationMs: 0 });

udpServer.on("message", (msg, rinfo) => {
  const srcKey = `${rinfo.address}:${rinfo.port}`;

  // --- Guard 1: Payload size ---
  if (msg.length > UDP_MAX_PAYLOAD) {
    console.warn(`[UDP] REJECTED oversized packet (${msg.length}B) from ${srcKey}`);
    return;
  }

  // --- Guard 2: Per-IP rate limit ---
  if (!udpPerIpLimiter.allow(rinfo.address)) {
    console.warn(`[UDP] RATE-LIMITED ${srcKey} (per-IP)`);
    return;
  }

  // --- Guard 3: Global rate limit ---
  if (!udpGlobalLimiter.allow("__global__")) {
    console.warn(`[UDP] RATE-LIMITED (global cap reached)`);
    return;
  }

  try {
    const data = JSON.parse(msg.toString());

    // --- Guard 4: Token validation ---
    if (data.token !== process.env.UDP_SECRET) {
      console.warn(`[UDP] Unauthorized broadcast attempt from ${srcKey}`);
      return;
    }

    // --- Guard 5: Content validation ---
    if (!data.content || typeof data.content !== "string" || data.content.trim().length === 0) {
      console.warn(`[UDP] REJECTED empty/invalid content from ${srcKey}`);
      return;
    }
    if (data.content.length > UDP_MAX_CONTENT_LEN) {
      console.warn(`[UDP] REJECTED oversized content (${data.content.length} chars) from ${srcKey}`);
      return;
    }

    const broadcastData = JSON.stringify({
      type: "emergency_broadcast",
      content: data.content.substring(0, UDP_MAX_CONTENT_LEN),
      from: data.from ? String(data.from).substring(0, 64) : "unknown",
      timestamp: new Date().toISOString(),
    });

    let delivered = 0;
    clients.forEach((clientWs) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(broadcastData);
        delivered++;
      }
    });
    console.log(`[UDP] Broadcast delivered to ${delivered} client(s) from ${srcKey}`);
  } catch (e) {
    console.error("[UDP] Malformed packet from peer");
  }
});

udpServer.on("listening", () => {
  const address = udpServer.address();
  console.log(`[UDP] Server listening ${address.address}:${address.port}`);
});

// Bind only when started directly (node backend/server.js); importing this
// module must not open any ports.

// Disable all caching — must come BEFORE static middleware so browsers
// never serve stale JS/protocol files from cache.
app.use((req, res, next) => {
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate",
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  next();
});

// Serve protocol/ files at /protocol/*
app.use(
  "/protocol",
  express.static(path.join(__dirname, "..", "protocol"), { etag: false, lastModified: false }),
);

// Serve assets/ files at /assets/*
app.use(
  "/assets",
  express.static(path.join(__dirname, "..", "assets"), { etag: false, lastModified: false }),
);

// Serve only YARA-X's browser runtime assets, not all of node_modules.
app.use(
  "/vendor/yara-x",
  express.static(path.join(__dirname, "..", "node_modules", "@virustotal", "yara-x", "pkg"), { etag: false, lastModified: false }),
);

app.use(express.static(path.join(__dirname, "..", "frontend"), { etag: false, lastModified: false }));
// Error middleware — must be LAST. Returns a generic JSON response and logs
// only a category, never error details, stack traces, or request content.
app.use((err, req, res, next) => {
  console.error("[SERVER] Internal error");
  const status = err.status || err.statusCode || 500;
  let code = "UNKNOWN";
  let message = "Internal server error";
  if (status === 400 && err.type === "entity.parse.failed") {
    code = "MALFORMED_JSON";
    message = "Invalid request body";
  } else if (status >= 400 && status < 500) {
    code = "INVALID_REQUEST";
    message = "Invalid request";
  }
  res.status(status).json({ code, error: message });
});
const PORT = process.env.PORT || 3000;
if (require.main === module) {
  dbReady.then(() => {
    udpServer.bind(UDP_PORT, "127.0.0.1");
    server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  }).catch(async (error) => {
    console.error("[DB] Initialization failed");
    await Promise.all([db, idDb, keyDb].map((database) => new Promise((resolve) => database.close(() => resolve()))));
    process.exitCode = 1;
  });
}

module.exports = { app, server, wss, udpServer, db, idDb, keyDb, dbReady };
