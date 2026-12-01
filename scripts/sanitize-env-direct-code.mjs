import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const envPaths = String(process.env.CLEAN_ENV_PATHS || "")
  .split(";")
  .map((value) => value.trim())
  .filter(Boolean)
  .map((value) => resolve(value));
if (!envPaths.length) throw new Error("CLEAN_ENV_PATHS 不能为空");

for (const envPath of envPaths) {
  const source = readFileSync(envPath, "utf8");
  const values = Object.fromEntries(
    source
      .split(/\r?\n/)
      .map((line) => line.match(/^([^#=]+)=(.*)$/))
      .filter(Boolean)
      .map((match) => [match[1].trim(), match[2].trim()]),
  );
  if (!values.DATA_ENCRYPTION_KEY) {
    throw new Error(`${envPath} 缺少 DATA_ENCRYPTION_KEY，未修改`);
  }
  const phoneCodeSecret =
    values.PHONE_CODE_SECRET ||
    randomBytes(48).toString("base64url");
  const metricsToken =
    values.METRICS_TOKEN || randomBytes(48).toString("base64url");
  const content = [
    "NODE_ENV=development",
    "HOST=127.0.0.1",
    "PORT=4173",
    "COOKIE_SECURE=0",
    `DATA_ENCRYPTION_KEY=${values.DATA_ENCRYPTION_KEY}`,
    `PRIVACY_HASH_SECRET=${
      values.PRIVACY_HASH_SECRET ||
      "lingshu-local-privacy_hash_secret"
    }`,
    `PHONE_CODE_SECRET=${phoneCodeSecret}`,
    `METRICS_TOKEN=${metricsToken}`,
    "HTTP_PORT=8080",
    "WEB_CONCURRENCY=2",
    "",
  ].join("\n");
  writeFileSync(envPath, content, { encoding: "utf8", mode: 0o600 });
}

console.log(JSON.stringify({ ok: true, files: envPaths.length }));
