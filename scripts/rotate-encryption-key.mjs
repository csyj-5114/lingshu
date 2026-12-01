import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decryptText, encryptText, isEncryptedText } from "../backend/security.mjs";

const databasePath = resolve(process.env.ROTATE_DB_PATH || "backend/data/lingshu.sqlite");
const envPath = resolve(process.env.ROTATE_ENV_PATH || ".env");
const envText = readFileSync(envPath, "utf8");
const envValues = Object.fromEntries(
  envText
    .split(/\r?\n/)
    .map((line) => line.match(/^([^#=]+)=(.*)$/))
    .filter(Boolean)
    .map((match) => [match[1].trim(), match[2].trim()]),
);

const oldCandidates = [
  process.env.ROTATE_OLD_KEY,
  envValues.DATA_ENCRYPTION_KEY,
  "lingshu-local-data_encryption_key",
].filter(Boolean);
const newKey = randomBytes(48).toString("base64url");
const database = new DatabaseSync(databasePath);
const stateRow = database.prepare("SELECT payload FROM app_state WHERE id = 1").get();
if (!stateRow) throw new Error("app_state 尚未初始化");

let oldKey = null;
for (const candidate of new Set(oldCandidates)) {
  process.env.DATA_ENCRYPTION_KEY = candidate;
  try {
    JSON.parse(decryptText(stateRow.payload));
    oldKey = candidate;
    break;
  } catch {
    // Try the next known local key.
  }
}
if (!oldKey) throw new Error("无法识别当前数据库加密密钥，未修改任何数据");

function reencrypt(value) {
  if (value == null) return value;
  process.env.DATA_ENCRYPTION_KEY = oldKey;
  const plaintext = isEncryptedText(value) ? decryptText(value) : String(value);
  process.env.DATA_ENCRYPTION_KEY = newKey;
  return encryptText(plaintext);
}

let migratedDocuments = 0;
database.exec("BEGIN IMMEDIATE");
try {
  database
    .prepare("UPDATE app_state SET payload = ?, updated_at = ? WHERE id = 1")
    .run(reencrypt(stateRow.payload), new Date().toISOString());
  const documents = database
    .prepare("SELECT id, document_data FROM qualification_documents WHERE document_data IS NOT NULL")
    .all();
  const updateDocument = database.prepare(
    "UPDATE qualification_documents SET document_data = ? WHERE id = ?",
  );
  for (const document of documents) {
    updateDocument.run(reencrypt(document.document_data), document.id);
    migratedDocuments += 1;
  }
  database.exec("COMMIT");
} catch (error) {
  database.exec("ROLLBACK");
  throw error;
}
database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
database.close();

const replacements = new Map([
  ["DATA_ENCRYPTION_KEY", newKey],
  // Preserve existing ID/phone hashes created with the original local key.
  ["PRIVACY_HASH_SECRET", "lingshu-local-privacy_hash_secret"],
  ["PHONE_CODE_SECRET", randomBytes(48).toString("base64url")],
  ["METRICS_TOKEN", randomBytes(48).toString("base64url")],
]);
const seen = new Set();
const lines = envText.split(/\r?\n/).map((line) => {
  const match = line.match(/^([^#=]+)=(.*)$/);
  if (!match) return line;
  const key = match[1].trim();
  if (!replacements.has(key)) return line;
  seen.add(key);
  return `${key}=${replacements.get(key)}`;
});
for (const [key, value] of replacements) {
  if (!seen.has(key)) lines.push(`${key}=${value}`);
}
writeFileSync(envPath, `${lines.join("\n").replace(/\n+$/g, "")}\n`, {
  encoding: "utf8",
  mode: 0o600,
});

console.log(
  JSON.stringify({
    ok: true,
    database: databasePath,
    envFile: envPath,
    migratedDocuments,
  }),
);
