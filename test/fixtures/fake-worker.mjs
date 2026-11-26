// SPDX-License-Identifier: AGPL-3.0-only
// Stand-in worker for pool tests: "spin" loops forever, "boom" crashes the
// thread, anything else echoes back.
import { parentPort } from "node:worker_threads";

parentPort.on("message", ({ id, job }) => {
  const source = job.payload.source;
  if (source === "spin") {
    for (;;) {
      // A synchronous runaway script: only terminating the thread stops it.
    }
  }
  if (source === "boom") {
    process.exit(3);
  }
  parentPort.postMessage({ id, ok: true, result: { echo: source } });
});
