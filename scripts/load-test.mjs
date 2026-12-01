import http from "node:http";
import https from "node:https";

const target = new URL(process.env.LOAD_TEST_URL || "http://127.0.0.1:4173/api/health");
const durationSeconds = Math.max(1, Number(process.env.LOAD_TEST_SECONDS || 10));
const concurrency = Math.max(1, Math.min(500, Number(process.env.LOAD_TEST_CONCURRENCY || 20)));
const maxP95 = Number(process.env.LOAD_TEST_MAX_P95_MS || 0);
const maxErrorRate = Number(process.env.LOAD_TEST_MAX_ERROR_RATE || 0);
const transport = target.protocol === "https:" ? https : http;
const agent = new transport.Agent({
  keepAlive: true,
  maxSockets: concurrency,
});
const endAt = Date.now() + durationSeconds * 1000;

function requestOnce() {
  const startedAt = process.hrtime.bigint();
  return new Promise((resolve) => {
    const request = transport.request(
      target,
      {
        method: "GET",
        agent,
        headers: {
          Accept: "application/json",
          Connection: "keep-alive",
        },
        timeout: 10_000,
      },
      (response) => {
        response.resume();
        response.once("end", () => {
          resolve({
            status: response.statusCode || 0,
            durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
          });
        });
      },
    );
    request.once("timeout", () => request.destroy(new Error("REQUEST_TIMEOUT")));
    request.once("error", () =>
      resolve({
        status: 0,
        durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
      }),
    );
    request.end();
  });
}

async function runWorker(samples) {
  while (Date.now() < endAt) {
    samples.push(await requestOnce());
  }
}

function percentile(sorted, ratio) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

const workers = Array.from({ length: concurrency }, () => []);
await Promise.all(workers.map((samples) => runWorker(samples)));
agent.destroy();

const samples = workers.flat();
const durations = samples.map((sample) => sample.durationMs).sort((left, right) => left - right);
const statuses = Object.fromEntries(
  [...new Set(samples.map((sample) => sample.status))]
    .sort((left, right) => left - right)
    .map((status) => [
      String(status),
      samples.filter((sample) => sample.status === status).length,
    ]),
);
const errors = samples.filter((sample) => sample.status < 200 || sample.status >= 400).length;
const result = {
  target: target.href,
  durationSeconds,
  concurrency,
  requests: samples.length,
  qps: Number((samples.length / durationSeconds).toFixed(2)),
  statuses,
  errors,
  errorRate: Number(((errors / Math.max(1, samples.length)) * 100).toFixed(3)),
  latencyMs: {
    min: Number((durations[0] || 0).toFixed(3)),
    p50: Number(percentile(durations, 0.5).toFixed(3)),
    p95: Number(percentile(durations, 0.95).toFixed(3)),
    p99: Number(percentile(durations, 0.99).toFixed(3)),
    max: Number((durations.at(-1) || 0).toFixed(3)),
  },
};
console.log(JSON.stringify(result, null, 2));

if (
  (maxP95 > 0 && result.latencyMs.p95 > maxP95) ||
  (maxErrorRate >= 0 && result.errorRate > maxErrorRate)
) {
  process.exitCode = 1;
}
