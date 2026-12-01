import cluster from "node:cluster";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

const requestedWorkers = Number(process.env.WEB_CONCURRENCY || 1);
const workerCount = Math.max(
  1,
  Math.min(32, Number.isFinite(requestedWorkers) ? Math.floor(requestedWorkers) : 1),
);
const serverEntry = fileURLToPath(new URL("./server.mjs", import.meta.url));

if (workerCount === 1 || !cluster.isPrimary) {
  await import("./server.mjs");
} else {
  const { db } = await import("./database.mjs");

  cluster.setupPrimary({ exec: serverEntry });
  let shuttingDown = false;
  const forkWorker = () => {
    cluster.fork({
      HOST: process.env.HOST || "127.0.0.1",
      PORT: process.env.PORT || "4173",
    });
  };

  console.log(
    `灵枢主进程启动 ${workerCount} 个 Web worker（CPU 可用并行度：${availableParallelism()}）`,
  );
  let spawnedWorkers = 0;
  try {
    for (let index = 0; index < workerCount; index += 1) {
      forkWorker();
      spawnedWorkers += 1;
    }
  } catch (error) {
    console.error(`无法创建全部 Web worker：${error.message}`);
  }

  if (spawnedWorkers === 0) {
    console.warn("当前环境禁止创建 worker 子进程，回退为单进程运行");
    await import("./server.mjs");
  } else {
    db.close();
    cluster.on("exit", (worker, code, signal) => {
      console.error(
        `Web worker ${worker.process.pid} 退出（code=${code ?? "null"}, signal=${signal ?? "null"}）`,
      );
      if (!shuttingDown) forkWorker();
    });

    const shutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`主进程收到 ${signal}，正在停止 worker…`);
      for (const worker of Object.values(cluster.workers || {})) {
        worker?.kill(signal);
      }
      setTimeout(() => process.exit(0), 5_000).unref();
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  }
}
