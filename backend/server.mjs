import { createServer } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import {
  AppError,
  authenticate,
  createPhoneVerification,
  createSession,
  deleteAccount,
  destroySession,
  enforceRateLimit,
  exportUserData,
  getDatabaseMetrics,
  getOnlineUserIds,
  getPrivacyPreferences,
  getQualificationDocument,
  getSecurityOverview,
  getSession,
  listAuditLogs,
  listSessions,
  mergeState,
  readState,
  registerAccount,
  resubmitQualification,
  resetDatabase,
  resetPasswordByPhone,
  reviewRegistration,
  revokeOtherSessions,
  revokeSession,
  updatePrivacyPreferences,
  verifyPhoneCode,
} from "./database.mjs";

const root = resolve(process.cwd());
const frontendRoot = join(root, "frontend");
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || "127.0.0.1";
const cookieName = "lingshu_session";
const csrfCookieName = "lingshu_csrf";
const production = process.env.NODE_ENV === "production";
const secureCookies =
  process.env.COOKIE_SECURE === "0"
    ? false
    : process.env.COOKIE_SECURE === "1"
      ? true
      : production;
const staticCache = new Map();
const maxInFlight = Math.max(20, Number(process.env.MAX_IN_FLIGHT || 500));
const accessLogEnabled = process.env.ACCESS_LOG === "1";
const metricsStartedAt = Date.now();
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
const latencySamples = new Float64Array(10_000);
let latencyIndex = 0;
let latencyCount = 0;
const requestRateBuckets = new Uint32Array(60);
let lastRateSecond = 0;
const runtimeMetrics = {
  total: 0,
  api: 0,
  static: 0,
  inFlight: 0,
  maxInFlight: 0,
  rejected: 0,
  errors: 0,
  statuses: Object.create(null),
};
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function securityHeaders(extra = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "X-Permitted-Cross-Domain-Policies": "none",
    ...(production
      ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" }
      : {}),
    "Content-Security-Policy":
      "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; frame-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    ...extra,
  };
}

function sendJson(response, status, data, extraHeaders = {}) {
  response.writeHead(
    status,
    securityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
  );
  response.end(JSON.stringify(data));
}

function sendError(response, error) {
  const status = error instanceof AppError ? error.status : 500;
  const code = error instanceof AppError ? error.code : "INTERNAL_ERROR";
  if (!(error instanceof AppError)) console.error(error);
  sendJson(
    response,
    status,
    {
      ok: false,
      error: {
        code,
        message: status === 500 ? "服务器内部错误，请稍后重试" : error.message,
      },
    },
    error.retryAfter ? { "Retry-After": String(error.retryAfter) } : {},
  );
}

function recordLatency(durationMs) {
  const sampleIndex = latencyIndex % latencySamples.length;
  latencySamples[sampleIndex] = durationMs;
  latencyIndex += 1;
  latencyCount = Math.min(latencyCount + 1, latencySamples.length);
}

function recordRequestTimestamp() {
  const now = Date.now();
  const currentSecond = Math.floor(now / 1000);
  if (lastRateSecond && currentSecond > lastRateSecond) {
    const elapsed = currentSecond - lastRateSecond;
    if (elapsed >= requestRateBuckets.length) requestRateBuckets.fill(0);
    else {
      for (let offset = 1; offset <= elapsed; offset += 1) {
        requestRateBuckets[(lastRateSecond + offset) % requestRateBuckets.length] = 0;
      }
    }
  }
  lastRateSecond = currentSecond;
  requestRateBuckets[currentSecond % requestRateBuckets.length] += 1;
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

function metricsSnapshot() {
  const uptimeSeconds = Math.max(0.001, (Date.now() - metricsStartedAt) / 1000);
  const cpu = process.cpuUsage();
  const memory = process.memoryUsage();
  const recentLatencies = Array.from(
    latencySamples.subarray(0, latencyCount),
  );
  return {
    service: "lingshu-medical-platform",
    pid: process.pid,
    workerId: process.env.NODE_UNIQUE_ID || "primary",
    uptimeSeconds: Number(uptimeSeconds.toFixed(3)),
    requests: {
      ...runtimeMetrics,
      qps: Number((runtimeMetrics.total / uptimeSeconds).toFixed(3)),
      recentQps: Number(
        (
          requestRateBuckets.reduce((total, count) => total + count, 0) /
          Math.min(60, uptimeSeconds)
        ).toFixed(3),
      ),
    },
    latencyMs: {
      p50: Number(percentile(recentLatencies, 0.5).toFixed(3)),
      p95: Number(percentile(recentLatencies, 0.95).toFixed(3)),
      p99: Number(percentile(recentLatencies, 0.99).toFixed(3)),
      max: Number(Math.max(0, ...recentLatencies).toFixed(3)),
    },
    eventLoopDelayMs: {
      p50: Number((loopDelay.percentile(50) / 1e6).toFixed(3)),
      p95: Number((loopDelay.percentile(95) / 1e6).toFixed(3)),
      p99: Number((loopDelay.percentile(99) / 1e6).toFixed(3)),
      max: Number((loopDelay.max / 1e6).toFixed(3)),
    },
    memoryBytes: {
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      heapTotal: memory.heapTotal,
      external: memory.external,
    },
    cpuPercent: Number(
      (((cpu.user + cpu.system) / 1000 / uptimeSeconds) * 100).toFixed(3),
    ),
    database: getDatabaseMetrics(),
    timestamp: new Date().toISOString(),
  };
}

function sendMetrics(response, format) {
  const snapshot = metricsSnapshot();
  if (format === "prometheus") {
    const lines = [
      "# HELP lingshu_requests_total Total HTTP requests handled",
      "# TYPE lingshu_requests_total counter",
      `lingshu_requests_total ${snapshot.requests.total}`,
      "# HELP lingshu_requests_per_second_1m Requests per second over the last 60 seconds",
      "# TYPE lingshu_requests_per_second_1m gauge",
      `lingshu_requests_per_second_1m ${snapshot.requests.recentQps}`,
      "# HELP lingshu_http_responses_total HTTP responses by status code",
      "# TYPE lingshu_http_responses_total counter",
      ...Object.entries(snapshot.requests.statuses).map(
        ([status, count]) => `lingshu_http_responses_total{status="${status}"} ${count}`,
      ),
      "# HELP lingshu_requests_in_flight Current HTTP requests in flight",
      "# TYPE lingshu_requests_in_flight gauge",
      `lingshu_requests_in_flight ${snapshot.requests.inFlight}`,
      "# HELP lingshu_request_duration_ms Request duration percentiles",
      "# TYPE lingshu_request_duration_ms gauge",
      `lingshu_request_duration_ms{quantile="0.5"} ${snapshot.latencyMs.p50}`,
      `lingshu_request_duration_ms{quantile="0.95"} ${snapshot.latencyMs.p95}`,
      `lingshu_request_duration_ms{quantile="0.99"} ${snapshot.latencyMs.p99}`,
      "# HELP lingshu_event_loop_delay_ms Event loop delay percentiles",
      "# TYPE lingshu_event_loop_delay_ms gauge",
      `lingshu_event_loop_delay_ms{quantile="0.95"} ${snapshot.eventLoopDelayMs.p95}`,
      `lingshu_event_loop_delay_ms{quantile="0.99"} ${snapshot.eventLoopDelayMs.p99}`,
      "# HELP lingshu_memory_rss_bytes Resident memory",
      "# TYPE lingshu_memory_rss_bytes gauge",
      `lingshu_memory_rss_bytes ${snapshot.memoryBytes.rss}`,
      "# HELP lingshu_database_bytes SQLite database size",
      "# TYPE lingshu_database_bytes gauge",
      `lingshu_database_bytes ${snapshot.database.sizeBytes}`,
      `lingshu_active_sessions ${snapshot.database.sessions}`,
      "",
    ];
    response.writeHead(
      200,
      securityHeaders({
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
        "Cache-Control": "no-store",
      }),
    );
    response.end(lines.join("\n"));
    return;
  }
  sendJson(response, 200, { ok: true, metrics: snapshot });
}

async function readJson(request) {
  const declaredSize = Number(request.headers["content-length"] || 0);
  if (declaredSize > 4 * 1024 * 1024) {
    throw new AppError("请求数据过大", 413, "PAYLOAD_TOO_LARGE");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new AppError("请求数据过大", 413, "PAYLOAD_TOO_LARGE");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError("JSON 请求格式不正确", 400, "INVALID_JSON");
  }
}

function parseCookies(request) {
  return Object.fromEntries(
    String(request.headers.cookie || "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        if (index < 0) return [part, ""];
        try {
          return [
            decodeURIComponent(part.slice(0, index)),
            decodeURIComponent(part.slice(index + 1)),
          ];
        } catch {
          return [part.slice(0, index), ""];
        }
      }),
  );
}

function sessionCookie(token, maxAge = 12 * 60 * 60) {
  const secure = secureCookies ? "; Secure" : "";
  return `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function csrfCookie(token, maxAge = 12 * 60 * 60) {
  const secure = secureCookies ? "; Secure" : "";
  return `${csrfCookieName}=${encodeURIComponent(token)}; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

function clearSessionCookie() {
  return [
    `${cookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookies ? "; Secure" : ""}`,
    `${csrfCookieName}=; SameSite=Strict; Path=/; Max-Age=0${secureCookies ? "; Secure" : ""}`,
  ];
}

function clientIp(request) {
  if (process.env.TRUST_PROXY === "1") {
    const forwarded = String(request.headers["x-forwarded-for"] || "")
      .split(",")[0]
      .trim();
    if (forwarded) return forwarded.slice(0, 100);
  }
  return request.socket.remoteAddress || null;
}

function isPrivateMetricsClient(value) {
  const address = String(value || "").replace(/^::ffff:/, "");
  return (
    address === "::1" ||
    address === "127.0.0.1" ||
    address.startsWith("10.") ||
    address.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address)
  );
}

function metricsAuthorized(request) {
  const configuredToken = process.env.METRICS_TOKEN;
  if (configuredToken) {
    const supplied =
      String(request.headers["x-metrics-token"] || "") ||
      String(request.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const suppliedHash = createHash("sha256").update(supplied).digest();
    const expectedHash = createHash("sha256").update(configuredToken).digest();
    return timingSafeEqual(suppliedHash, expectedHash);
  }
  return isPrivateMetricsClient(clientIp(request));
}

function requireUser(request) {
  const token = parseCookies(request)[cookieName];
  const session = getSession(token);
  if (!session) throw new AppError("登录状态已失效，请重新登录", 401, "UNAUTHENTICATED");
  return { ...session, token };
}

function requireSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) {
    if (production && request.headers["sec-fetch-site"] === "cross-site") {
      throw new AppError("跨站请求已被拒绝", 403, "CSRF_REJECTED");
    }
    return;
  }
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new AppError("请求来源无效", 403, "CSRF_REJECTED");
  }
  const forwardedHost = String(request.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const expectedHost = forwardedHost || request.headers.host;
  if (!expectedHost || parsed.host !== expectedHost) {
    throw new AppError("跨站请求已被拒绝", 403, "CSRF_REJECTED");
  }
}

function requireCsrf(request, auth) {
  const token = parseCookies(request)[csrfCookieName];
  if (!token || !auth.csrfHash) {
    throw new AppError("安全令牌缺失，请刷新页面后重试", 403, "CSRF_REJECTED");
  }
  const suppliedHash = createHash("sha256").update(token).digest("hex");
  if (suppliedHash !== auth.csrfHash) {
    throw new AppError("安全令牌无效，请刷新页面后重试", 403, "CSRF_REJECTED");
  }
}

function requireRole(user, roles) {
  if (!roles.includes(user.role)) {
    throw new AppError("当前角色无权执行此操作", 403, "FORBIDDEN");
  }
}

export function filterStateForUser(state, user) {
  const onlineUserIds = getOnlineUserIds();
  const withPresence = (item) => ({ ...item, online: onlineUserIds.has(item.id) });
  if (user.role === "ADMIN") {
    return { ...state, users: state.users.map(withPresence) };
  }
  if (user.role === "PATIENT") {
    return {
      ...state,
      registrations: [],
      consultations: state.consultations.filter((item) => item.patientId === user.id),
      prescriptions: state.prescriptions.filter((item) => item.patientId === user.id),
      triageSessions: state.triageSessions.filter((item) => item.patientId === user.id),
      appointments: state.appointments.filter((item) => item.patientId === user.id),
      notifications: state.notifications.filter((item) => item.role === user.role),
      users: state.users.map((item) => {
        if (item.id === user.id) return withPresence(item);
        return withPresence({
          id: item.id,
          realName: item.realName,
          role: item.role,
          doctorNo: item.doctorNo,
          title: item.title,
          department: item.department,
          specialty: item.specialty,
          rating: item.rating,
          consultCount: item.consultCount,
          online: item.online,
          status: item.status,
          approvalStatus: item.approvalStatus,
          mapLocation: item.mapLocation || null,
        });
      }),
    };
  }
  if (user.role === "DOCTOR") {
    const visibleConsultations = state.consultations.filter(
      (item) => item.doctorId === user.id && item.paymentStatus === "paid",
    );
    const patientIds = new Set(visibleConsultations.map((item) => item.patientId));
    return {
      ...state,
      registrations: [],
      consultations: visibleConsultations,
      triageSessions: [],
      prescriptions: state.prescriptions.filter((item) => item.doctorId === user.id),
      notifications: state.notifications.filter((item) => item.role === user.role),
      appointments: state.appointments.filter((item) => item.doctorId === user.id),
      users: state.users.map((item) => {
        if (item.id === user.id || (item.role === "PATIENT" && patientIds.has(item.id))) {
          return withPresence(item);
        }
        return withPresence({
          id: item.id,
          realName: item.realName,
          role: item.role,
          department: item.department,
          specialty: item.specialty,
          title: item.title,
          status: item.status,
          approvalStatus: item.approvalStatus,
        });
      }),
    };
  }
  if (user.role === "PHARMACIST") {
    const visiblePrescriptions = state.prescriptions.filter(
      (item) => item.pharmacyId === user.pharmacyId,
    );
    const relevantConsultationIds = new Set(
      visiblePrescriptions.map((item) => item.consultationId),
    );
    const patientIds = new Set(visiblePrescriptions.map((item) => item.patientId));
    const doctorIds = new Set(visiblePrescriptions.map((item) => item.doctorId));
    return {
      ...state,
      registrations: [],
      consultations: state.consultations.filter((item) =>
        relevantConsultationIds.has(item.id),
      ),
      prescriptions: visiblePrescriptions,
      triageSessions: [],
      appointments: [],
      users: state.users.map((item) => {
        if (
          item.id === user.id ||
          (item.role === "PATIENT" && patientIds.has(item.id)) ||
          (item.role === "DOCTOR" && doctorIds.has(item.id))
        ) {
          return withPresence(item);
        }
        return withPresence({
          id: item.id,
          realName: item.realName,
          role: item.role,
          title: item.title,
          department: item.department,
          status: item.status,
        });
      }),
      notifications: state.notifications.filter(
        (item) =>
          item.role === "PHARMACIST" &&
          (!item.targetPharmacyId || item.targetPharmacyId === user.pharmacyId),
      ),
    };
  }
  return {
    ...state,
    users: state.users.map(withPresence),
    notifications: state.notifications.filter((item) => item.role === user.role),
  };
}

async function handleApi(request, response, url) {
  const pathname = url.pathname;
  const method = request.method || "GET";

  if (
    ["/api/metrics", "/api/metrics.json"].includes(pathname) &&
    ["GET", "HEAD"].includes(method)
  ) {
    if (!metricsAuthorized(request)) {
      throw new AppError("指标接口仅允许受信任网络访问", 403, "METRICS_FORBIDDEN");
    }
    sendMetrics(
      response,
      pathname.endsWith(".json") || url.searchParams.get("format") !== "prometheus"
        ? "json"
        : "prometheus",
    );
    return true;
  }

  if (pathname === "/api/health" && method === "GET") {
    sendJson(response, 200, {
      ok: true,
      service: "lingshu-medical-platform",
      database: "sqlite",
      status: "ok",
      pid: process.pid,
      inFlight: runtimeMetrics.inFlight,
      uptimeSeconds: Math.round((Date.now() - metricsStartedAt) / 1000),
      timestamp: new Date().toISOString(),
    });
    return true;
  }

  if (pathname === "/api/auth/login" && method === "POST") {
    requireSameOrigin(request);
    const body = await readJson(request);
    const identifier = body.identifier || body.username;
    if (!identifier || !body.password) {
      throw new AppError("请输入账号或手机号和密码", 400, "MISSING_CREDENTIALS");
    }
    const ip = clientIp(request);
    enforceRateLimit("login-ip", ip, 60, 10 * 60 * 1000);
    enforceRateLimit("login-identity", String(identifier).trim().toLowerCase(), 10, 10 * 60 * 1000);
    const user = await authenticate(identifier, body.password, ip);
    destroySession(parseCookies(request)[cookieName]);
    const session = createSession(user, {
      ip,
      userAgent: request.headers["user-agent"],
    });
    sendJson(
      response,
      200,
      { ok: true, user, expiresAt: session.expiresAt },
      {
        "Set-Cookie": [
          sessionCookie(session.token),
          csrfCookie(session.csrfToken),
        ],
      },
    );
    return true;
  }

  if (pathname === "/api/auth/register" && method === "POST") {
    requireSameOrigin(request);
    const ip = clientIp(request);
    enforceRateLimit("register-ip", ip, 10, 60 * 60 * 1000);
    const body = await readJson(request);
    const result = await registerAccount(body, ip);
    sendJson(response, 201, {
      ok: true,
      user: result.user,
      registration: result.registration,
      requiresApproval: result.user.approvalStatus === "pending",
    });
    return true;
  }

  if (pathname === "/api/auth/phone/send-code" && method === "POST") {
    requireSameOrigin(request);
    enforceRateLimit("phone-code-ip", clientIp(request), 8, 10 * 60 * 1000);
    const body = await readJson(request);
    const challenge = createPhoneVerification(body.phone, body.purpose);
    sendJson(response, 200, {
      ok: true,
      verificationId: challenge.verificationId,
      expiresAt: challenge.expiresAt,
      expiresIn: 300,
      verificationCode: challenge.code,
    });
    return true;
  }

  if (pathname === "/api/auth/phone/verify" && method === "POST") {
    requireSameOrigin(request);
    enforceRateLimit("phone-verify-ip", clientIp(request), 30, 10 * 60 * 1000);
    const body = await readJson(request);
    const result = verifyPhoneCode(body.phone, body.purpose, body.code, false);
    sendJson(response, 200, { ok: true, ...result });
    return true;
  }

  if (pathname === "/api/auth/password/reset" && method === "POST") {
    requireSameOrigin(request);
    enforceRateLimit("password-reset-ip", clientIp(request), 8, 60 * 60 * 1000);
    const body = await readJson(request);
    if (!body.newPassword || body.newPassword !== body.confirmPassword) {
      throw new AppError("两次输入的新密码不一致", 400, "PASSWORD_MISMATCH");
    }
    const result = await resetPasswordByPhone(
      body.phone,
      body.code,
      body.newPassword,
      clientIp(request),
    );
    sendJson(response, 200, { ok: true, account: result });
    return true;
  }

  if (pathname === "/api/auth/session" && method === "GET") {
    try {
      const { user, expiresAt } = requireUser(request);
      sendJson(response, 200, { ok: true, user, expiresAt });
    } catch (error) {
      if (error.status === 401) sendJson(response, 401, { ok: false, authenticated: false });
      else throw error;
    }
    return true;
  }

  if (pathname === "/api/auth/logout" && method === "POST") {
    requireSameOrigin(request);
    const token = parseCookies(request)[cookieName];
    const existing = getSession(token);
    if (existing) requireCsrf(request, existing);
    destroySession(token);
    sendJson(response, 200, { ok: true }, { "Set-Cookie": clearSessionCookie() });
    return true;
  }

  const auth = requireUser(request);
  const { user } = auth;
  if (!["GET", "HEAD"].includes(method)) {
    requireSameOrigin(request);
    requireCsrf(request, auth);
  }

  if (pathname === "/api/presence" && method === "GET") {
    sendJson(response, 200, {
      ok: true,
      online: true,
      lastSeenAt: auth.lastSeenAt,
    });
    return true;
  }

  if (pathname === "/api/security" && method === "GET") {
    sendJson(response, 200, {
      ok: true,
      data: getSecurityOverview(user.id, auth.sessionId),
    });
    return true;
  }

  if (pathname === "/api/security/sessions" && method === "GET") {
    sendJson(response, 200, {
      ok: true,
      data: listSessions(user.id, auth.sessionId),
    });
    return true;
  }

  if (pathname === "/api/security/sessions/revoke-others" && method === "POST") {
    const revoked = revokeOtherSessions(user.id, auth.sessionId);
    sendJson(response, 200, { ok: true, revoked });
    return true;
  }

  const sessionMatch = pathname.match(/^\/api\/security\/sessions\/([^/]+)$/);
  if (sessionMatch && method === "DELETE") {
    revokeSession(
      user.id,
      decodeURIComponent(sessionMatch[1]),
      auth.sessionId,
    );
    sendJson(response, 200, { ok: true });
    return true;
  }

  if (pathname === "/api/privacy/preferences" && method === "GET") {
    sendJson(response, 200, {
      ok: true,
      data: getPrivacyPreferences(user.id),
    });
    return true;
  }

  if (pathname === "/api/privacy/preferences" && method === "PATCH") {
    const body = await readJson(request);
    sendJson(response, 200, {
      ok: true,
      data: updatePrivacyPreferences(
        user.id,
        body,
        clientIp(request),
      ),
    });
    return true;
  }

  if (pathname === "/api/privacy/export" && method === "GET") {
    const data = exportUserData(user.id);
    sendJson(
      response,
      200,
      { ok: true, data },
      {
        "Content-Disposition":
          `attachment; filename="lingshu-data-${new Date().toISOString().slice(0, 10)}.json"`,
      },
    );
    return true;
  }

  if (pathname === "/api/account" && method === "DELETE") {
    const body = await readJson(request);
    await deleteAccount(
      user.id,
      body.password,
      body.confirmation,
      clientIp(request),
    );
    sendJson(
      response,
      200,
      { ok: true },
      { "Set-Cookie": clearSessionCookie() },
    );
    return true;
  }

  if (pathname === "/api/auth/resubmit-qualification" && method === "POST") {
    requireRole(user, ["DOCTOR", "PHARMACIST"]);
    const body = await readJson(request);
    const result = resubmitQualification(
      user.id,
      body,
      clientIp(request),
    );
    sendJson(
      response,
      200,
      { ok: true, user: result.user, registration: result.registration },
      { "Set-Cookie": clearSessionCookie() },
    );
    return true;
  }

  if (pathname === "/api/state" && method === "GET") {
    const state = filterStateForUser(readState(), user);
    sendJson(response, 200, { ok: true, state });
    return true;
  }

  if (pathname === "/api/state" && method === "PUT") {
    const body = await readJson(request);
    const state = mergeState(
      user,
      body.state,
      clientIp(request),
    );
    sendJson(response, 200, {
      ok: true,
      state: filterStateForUser(state, user),
      savedAt: new Date().toISOString(),
    });
    return true;
  }

  if (pathname === "/api/users" && method === "GET") {
    const state = readState();
    sendJson(response, 200, {
      ok: true,
      data: filterStateForUser(state, user).users,
    });
    return true;
  }

  if (pathname === "/api/consultations" && method === "GET") {
    const state = filterStateForUser(readState(), user);
    sendJson(response, 200, { ok: true, data: state.consultations });
    return true;
  }

  if (pathname === "/api/prescriptions" && method === "GET") {
    const state = filterStateForUser(readState(), user);
    sendJson(response, 200, { ok: true, data: state.prescriptions });
    return true;
  }

  if (pathname === "/api/drugs" && method === "GET") {
    sendJson(response, 200, { ok: true, data: readState().drugs });
    return true;
  }

  if (pathname === "/api/pharmacies" && method === "GET") {
    sendJson(response, 200, { ok: true, data: readState().pharmacies });
    return true;
  }

  if (pathname === "/api/audit" && method === "GET") {
    requireRole(user, ["ADMIN"]);
    sendJson(response, 200, {
      ok: true,
      data: listAuditLogs(url.searchParams.get("limit")),
    });
    return true;
  }

  const qualificationMatch = pathname.match(/^\/api\/qualifications\/([^/]+)$/);
  if (qualificationMatch && method === "GET") {
    sendJson(response, 200, {
      ok: true,
      data: getQualificationDocument(decodeURIComponent(qualificationMatch[1]), user),
    });
    return true;
  }

  const reviewMatch = pathname.match(/^\/api\/admin\/registrations\/([^/]+)\/review$/);
  if (reviewMatch && method === "POST") {
    requireRole(user, ["ADMIN"]);
    const body = await readJson(request);
    const result = reviewRegistration(
      user.id,
      decodeURIComponent(reviewMatch[1]),
      body.decision,
      body.reason,
      clientIp(request),
    );
    sendJson(response, 200, {
      ok: true,
      user: result.user,
      state: result.state,
    });
    return true;
  }

  if (pathname === "/api/reset" && method === "POST") {
    requireRole(user, ["ADMIN"]);
    const state = resetDatabase(user.id, clientIp(request));
    sendJson(
      response,
      200,
      { ok: true, state: filterStateForUser(state, user) },
      { "Set-Cookie": clearSessionCookie() },
    );
    return true;
  }

  return false;
}

async function serveStatic(request, response, url) {
  if (!["GET", "HEAD"].includes(request.method || "GET")) {
    response.writeHead(405, securityHeaders({ Allow: "GET, HEAD" }));
    response.end("Method Not Allowed");
    return;
  }
  const pathname = decodeURIComponent(url.pathname);
  const relative = normalize(pathname === "/" ? "index.html" : pathname).replace(/^([/\\])+/, "");
  let filePath = join(frontendRoot, relative || "index.html");
  if (!filePath.startsWith(frontendRoot)) {
    response.writeHead(403, securityHeaders());
    response.end("Forbidden");
    return;
  }
  const fileStat = await stat(filePath).catch(() => null);
  if (!fileStat || fileStat.isDirectory()) filePath = join(frontendRoot, "index.html");
  const finalStat = fileStat && !fileStat.isDirectory() ? fileStat : await stat(filePath);
  const extension = extname(filePath).toLowerCase();
  const cacheKey = filePath;
  let cached = staticCache.get(cacheKey);
  if (!cached || cached.mtimeMs !== finalStat.mtimeMs || cached.size !== finalStat.size) {
    const content = await readFile(filePath);
    cached = {
      mtimeMs: finalStat.mtimeMs,
      size: finalStat.size,
      content,
      contentType: mimeTypes[extension] || "application/octet-stream",
      etag: `"${finalStat.size.toString(16)}-${Math.floor(finalStat.mtimeMs).toString(16)}"`,
    };
    staticCache.set(cacheKey, cached);
  }
  const acceptsGzip = /\bgzip\b/.test(String(request.headers["accept-encoding"] || ""));
  const compressible = /^(text\/|application\/(javascript|json)|image\/svg)/.test(
    cached.contentType,
  );
  const useGzip = acceptsGzip && compressible && cached.content.length > 1024;
  if (request.headers["if-none-match"] === cached.etag) {
    response.writeHead(
      304,
      securityHeaders({
        ETag: cached.etag,
        "Cache-Control": [".html", ".js", ".css"].includes(extension)
          ? "no-cache"
          : "public, max-age=3600",
      }),
    );
    response.end();
    return;
  }
  if (useGzip && !cached.gzip) cached.gzip = gzipSync(cached.content, { level: 6 });
  const body = useGzip ? cached.gzip : cached.content;
  response.writeHead(
    200,
    securityHeaders({
      "Content-Type": cached.contentType,
      "Content-Length": String(body.length),
      ETag: cached.etag,
      Vary: "Accept-Encoding",
      ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
      "Cache-Control": [".html", ".js", ".css"].includes(extension)
        ? "no-cache"
        : "public, max-age=3600",
    }),
  );
  response.end(request.method === "HEAD" ? undefined : body);
}

const server = createServer(async (request, response) => {
  if (runtimeMetrics.inFlight >= maxInFlight) {
    runtimeMetrics.rejected += 1;
    sendJson(
      response,
      503,
      {
        ok: false,
        error: {
          code: "SERVER_BUSY",
          message: "当前请求过多，请稍后重试",
        },
      },
      { "Retry-After": "2" },
    );
    return;
  }
  runtimeMetrics.inFlight += 1;
  runtimeMetrics.total += 1;
  runtimeMetrics.maxInFlight = Math.max(
    runtimeMetrics.maxInFlight,
    runtimeMetrics.inFlight,
  );
  const isApiRequest = String(request.url || "").startsWith("/api/");
  if (isApiRequest) runtimeMetrics.api += 1;
  else runtimeMetrics.static += 1;
  const startedAt = process.hrtime.bigint();
  const requestId = request.headers["x-request-id"] || randomUUID();
  const requestPath = String(request.url || "/").split("?")[0].slice(0, 200);
  response.setHeader("X-Request-Id", requestId);
  let finalized = false;
  const finalize = () => {
    if (finalized) return;
    finalized = true;
    runtimeMetrics.inFlight = Math.max(0, runtimeMetrics.inFlight - 1);
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    recordLatency(durationMs);
    recordRequestTimestamp();
    const status = response.statusCode || 499;
    runtimeMetrics.statuses[status] = (runtimeMetrics.statuses[status] || 0) + 1;
    if (status >= 500) runtimeMetrics.errors += 1;
    if (accessLogEnabled) {
      console.log(
        JSON.stringify({
          level: "info",
          type: "access",
          requestId,
          method: request.method,
          path: requestPath,
          status,
          durationMs: Number(durationMs.toFixed(3)),
          workerId: process.env.NODE_UNIQUE_ID || "primary",
        }),
      );
    }
  };
  response.once("finish", finalize);
  response.once("close", finalize);
  try {
    const url = new URL(request.url || "/", `http://${request.headers.host || host}`);
    if (url.pathname.startsWith("/api/")) {
      const handled = await handleApi(request, response, url);
      if (!handled) {
        throw new AppError("接口不存在", 404, "API_NOT_FOUND");
      }
      return;
    }
    await serveStatic(request, response, url);
  } catch (error) {
    if (!response.headersSent) sendError(response, error);
    else response.end();
  }
});

if (process.env.SKIP_SERVER_LISTEN !== "1") {
  loopDelay.enable();
  server.listen(port, host, () => {
    const accessHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    console.log(`灵枢全栈服务已启动：http://${accessHost}:${port}`);
    console.log(`前端目录：${frontendRoot}`);
    console.log(`API 健康检查：http://${accessHost}:${port}/api/health`);
  });

  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.timeout = 30_000;
  server.maxRequestsPerSocket = 1_000;

  function shutdown(signal) {
    console.log(`收到 ${signal}，停止接收新连接…`);
    loopDelay.disable();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
