import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { encryptText } from "../backend/security.mjs";

const statePath = resolve(process.env.RECOVERY_STATE_PATH || "");
const qualificationPath = resolve(
  process.env.RECOVERY_QUALIFICATIONS_PATH || "",
);
const databasePath = resolve(
  process.env.RECOVERY_DB_PATH || "backend/data/lingshu.sqlite",
);
const envPath = resolve(process.env.RECOVERY_ENV_PATH || ".env");
const state = JSON.parse(readFileSync(statePath, "utf8"));
const qualifications = JSON.parse(readFileSync(qualificationPath, "utf8"));
const existingEnv = Object.fromEntries(
  (existsSync(envPath) ? readFileSync(envPath, "utf8") : "")
    .split(/\r?\n/)
    .map((line) => line.match(/^([^#=]+)=(.*)$/))
    .filter(Boolean)
    .map((match) => [match[1].trim(), match[2].trim()]),
);
const dataEncryptionKey = randomBytes(48).toString("base64url");
const phoneCodeSecret = randomBytes(48).toString("base64url");
const metricsToken = randomBytes(48).toString("base64url");
process.env.DATA_ENCRYPTION_KEY = dataEncryptionKey;

const {
  serverRevision,
  serverUpdatedAt,
  ...storedState
} = state;
storedState.users = (storedState.users || []).map((user) => {
  const { online, ...storedUser } = user;
  return storedUser;
});

const database = new DatabaseSync(databasePath);
const now = new Date().toISOString();
database.exec("BEGIN IMMEDIATE");
try {
  database
    .prepare(
      `UPDATE app_state
       SET payload = ?, revision = revision + 1, updated_at = ?
       WHERE id = 1`,
    )
    .run(encryptText(JSON.stringify(storedState)), now);
  const updateDocument = database.prepare(
    "UPDATE qualification_documents SET document_data = ? WHERE id = ?",
  );
  for (const qualification of qualifications) {
    if (qualification.id && qualification.documentData) {
      updateDocument.run(
        encryptText(qualification.documentData),
        qualification.id,
      );
    }
  }
  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
  throw error;
}
database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
database.close();

const env = [
  `NODE_ENV=${existingEnv.NODE_ENV || "development"}`,
  `DATA_ENCRYPTION_KEY=${dataEncryptionKey}`,
  "PRIVACY_HASH_SECRET=lingshu-local-privacy_hash_secret",
  `PHONE_CODE_SECRET=${phoneCodeSecret}`,
  `METRICS_TOKEN=${metricsToken}`,
  "HTTP_PORT=8080",
  "WEB_CONCURRENCY=2",
  "",
].join("\n");
writeFileSync(envPath, env, { encoding: "utf8", mode: 0o600 });

console.log(
  JSON.stringify({
    ok: true,
    users: storedState.users.length,
    qualifications: qualifications.length,
    envFile: envPath,
  }),
);
