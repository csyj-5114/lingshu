import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";

const encryptionPrefix = "enc:v1:";

function secretValue(name, fallbackName) {
  const value = process.env[name] || (fallbackName ? process.env[fallbackName] : "");
  if (value) return value;
  if (process.env.NODE_ENV === "production") {
    throw new Error(`${name} 必须在生产环境配置`);
  }
  return `lingshu-local-${name.toLowerCase()}`;
}

function encryptionKey() {
  return createHash("sha256")
    .update(`lingshu-data-key:v1:${secretValue("DATA_ENCRYPTION_KEY", "IDENTITY_HASH_SECRET")}`)
    .digest();
}

export function hmacHex(namespace, value, keyName = "PRIVACY_HASH_SECRET") {
  return createHmac("sha256", secretValue(keyName, "DATA_ENCRYPTION_KEY"))
    .update(`${namespace}:${String(value)}`)
    .digest("hex");
}

export function encryptText(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(String(value), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${encryptionPrefix}${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

export function isEncryptedText(value) {
  return String(value || "").startsWith(encryptionPrefix);
}

export function decryptText(value) {
  const text = String(value || "");
  if (!isEncryptedText(text)) return text;
  const [ivText, tagText, ciphertextText] = text.slice(encryptionPrefix.length).split(":");
  if (!ivText || !tagText || !ciphertextText) throw new Error("加密数据格式不正确");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(ivText, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagText, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextText, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}
