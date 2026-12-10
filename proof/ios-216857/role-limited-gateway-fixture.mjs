// Fork-only proof fixture. Run from the pinned product checkout on a disposable xcode-27 runner.
import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { once } from "node:events";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const { WebSocket, WebSocketServer } = createRequire(path.resolve("package.json"))("ws");
const host = "127.0.0.1";
const proofPath = "/ios-216857/operator-hello";
const runnerTemp = process.env.RUNNER_TEMP;
if (process.env.GITHUB_REPOSITORY !== "harjothkhara/openclaw" ||
    process.env.GITHUB_REF !== "refs/heads/proof/216857-ios-baseline" || !runnerTemp) {
  throw new Error("Run only in the owned fork proof lane on its disposable runner");
}
const [rawDirectory] = process.argv.slice(2);
const scratch = await mkdtemp(path.join(runnerTemp, "ios-216857-gateway-"));
const input = path.resolve(rawDirectory ?? "");
if (!input.startsWith(path.resolve(runnerTemp) + path.sep)) {
  await rm(scratch, { recursive: true, force: true });
  throw new Error("Fixture input directory must be beneath RUNNER_TEMP");
}
let child;
let receipt;
let cleaned = false;
let ownsInput = false;
let phase = "create private input directory";
const sockets = new Set();
const relay = {
  upgradesSeen: 0,
  connectResponseObserved: false,
  helloReceiptPosted: false,
  firstHttpStatus: null,
  firstCloseCode: null,
  firstConnectError: null,
};
const httpCodes = new Set([101, 400, 401, 403, 404, 408, 426, 429, 500, 502, 503, 504]);
const closeCodes = new Set([1000, 1001, 1002, 1006, 1008, 1009, 1011, 1012, 1013]);
const connectErrors = new Map([
  ["PROTOCOL_MISMATCH", "protocol-mismatch"], ["PAIRING_REQUIRED", "pairing-required"],
  ["DEVICE_IDENTITY_REQUIRED", "device-identity-required"], ["AUTH_REQUIRED", "auth-required"],
  ["FORBIDDEN", "forbidden"], ["INVALID_REQUEST", "invalid-request"], ["UNAVAILABLE", "unavailable"],
]);
const saveRelay = () => {
  if (cleaned) return;
  try {
    const tmp = input + ".relay-counters.tmp";
    writeFileSync(tmp, JSON.stringify(relay), { mode: 0o600 });
    renameSync(tmp, input + ".relay-counters.json");
  } catch {
    // Diagnostics must not change enrollment or relay behavior.
  }
};
const observeHttp = (code) => {
  if (relay.firstHttpStatus !== null || !httpCodes.has(code)) return;
  relay.firstHttpStatus = code;
  saveRelay();
};
const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === proofPath) {
    res.writeHead(receipt ? 200 : 404, {
      "content-type": "application/json",
      "cache-control": "no-store",
    }).end(JSON.stringify(receipt?.value ?? {}));
  } else {
    res.writeHead(404).end();
  }
});
const websocket = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
const listen = async (target) => {
  target.listen(0, host);
  await once(target, "listening");
  return target.address().port;
};
const cleanup = async () => {
  if (cleaned) return;
  cleaned = true;
  for (const socket of sockets) socket.terminate();
  server.close();
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await Promise.race([exited, delay(4000)]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  }
  if (ownsInput) await rm(input, { recursive: true, force: true });
  await rm(scratch, { recursive: true, force: true });
};
const parse = (wire) => {
  try { return JSON.parse(wire.toString()); } catch { return null; }
};

try {
  // Reject an existing input directory so a stale setup result can never be reused.
  await mkdir(input, { mode: 0o700 });
  ownsInput = true;
  saveRelay();
  phase = "start isolated Gateway";
  const frontPort = await listen(server);
  const portReservation = createServer();
  const gatewayPort = await listen(portReservation);
  await new Promise((resolve) => portReservation.close(resolve));
  const config = path.join(scratch, "openclaw.json");
  const identity = "ios-216857@example.test";
  const assertion = "x-openclaw-proof-" + randomUUID();
  const scopes = ["operator.read", "operator.write"];
  await writeFile(config, JSON.stringify({
    gateway: {
      mode: "local",
      bind: "loopback",
      port: gatewayPort,
      controlUi: { enabled: false },
      trustedProxies: [host],
      auth: {
        mode: "trusted-proxy",
        trustedProxy: {
          userHeader: "x-forwarded-user",
          requiredHeaders: ["x-forwarded-proto", assertion],
          allowUsers: [identity],
          allowLoopback: true,
        },
      },
      roles: {
        default: "ios-proof-reader-writer",
        definitions: {
          "ios-proof-reader-writer": { sessions: { others: "none" }, agents: ["main"], scopes },
        },
      },
    },
  }), { mode: 0o600 });
  const env = {
    PATH: process.env.PATH,
    HOME: scratch,
    TMPDIR: scratch,
    OPENCLAW_HOME: scratch,
    OPENCLAW_CONFIG_PATH: config,
    OPENCLAW_STATE_DIR: scratch,
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_PROVIDERS: "1",
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
    OPENCLAW_SKIP_CANVAS_HOST: "1",
  };
  // Match the smoke run: keep the child output in private scratch, never print it.
  const log = path.join(scratch, "gateway.private.log");
  const classify = () => {
    let fd;
    try {
      fd = openSync(log, "r");
      const size = fstatSync(fd).size;
      const tail = Buffer.alloc(Math.min(size, 64 * 1024));
      const length = readSync(fd, tail, 0, tail.length, size - tail.length);
      const raw = tail.toString("utf8", 0, length);
      return [
        [/EADDRINUSE/i, "bind-address-in-use"],
        [/EACCES|EPERM|permission denied/i, "permission-denied"],
        [/invalid config|config validation failed|unrecognized key/i, "configuration-rejected"],
        [/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|cannot find module|cannot find package/i, "runtime-module-missing"],
        [/requires Node|unsupported Node/i, "node-version-rejected"],
        [/sqlite.*(error|failed)|SQLITE_[A-Z]+/i, "sqlite-error"],
        [/trusted.proxy.*(requires|must|invalid)/i, "trusted-proxy-config-reference"],
        [/heap out of memory|allocation failed/i, "memory-exhaustion"],
      ].filter(([pattern]) => pattern.test(raw)).map(([, label]) => label);
    } catch {
      return [];
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
  const allowedErrors = new Set([
    "EADDRINUSE", "EACCES", "EPERM", "ENOENT", "EAGAIN", "ECONNREFUSED",
    "ECONNRESET", "ETIMEDOUT", "TimeoutError", "AbortError",
  ]);
  const allowedSignals = new Set(["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV", "SIGINT"]);
  const started = performance.now();
  const diagnostic = (event, fields = {}) => console.log(JSON.stringify({
    event: "ios-216857-gateway-" + event,
    elapsedMs: Math.round(performance.now() - started),
    ...fields,
  }));
  const logFD = openSync(log, "wx", 0o600);
  try {
    child = spawn(process.execPath, ["openclaw.mjs", "gateway", "--bind", "loopback"], {
      env, stdio: ["ignore", logFD, logFD],
    });
  } finally {
    closeSync(logFD);
  }
  let startupFailure;
  child.once("spawn", () => diagnostic("spawn"));
  child.once("error", (error) => {
    startupFailure = "spawn-error";
    diagnostic("spawn-error", { code: allowedErrors.has(error.code) ? error.code : "other" });
    process.exitCode = 1;
    void cleanup();
  });
  child.once("exit", (code, signal) => {
    diagnostic("exit", {
      code: Number.isInteger(code) ? code : null,
      signal: signal === null || allowedSignals.has(signal) ? signal : "other",
      duringCleanup: cleaned,
      classifications: cleaned ? [] : classify(),
    });
    if (!cleaned) { startupFailure = "child-exit"; process.exitCode = 1; void cleanup(); }
  });
  process.once("SIGTERM", () => { void cleanup(); });
  process.once("SIGINT", () => { void cleanup(); });
  let ready = false;
  let lastProbe = "not-probed";
  const probes = {};
  for (let attempt = 0; attempt < 240 && !cleaned; attempt++) {
    const response = await fetch("http://" + host + ":" + gatewayPort + "/readyz", {
      signal: AbortSignal.timeout(750),
    }).catch((error) => {
      const code = error.cause?.code ?? error.name;
      lastProbe = allowedErrors.has(code) ? code : "transport-other";
      return null;
    });
    if (response) lastProbe = "http-" + response.status;
    probes[lastProbe] = (probes[lastProbe] ?? 0) + 1;
    if (response?.ok) { ready = true; break; }
    await delay(1000);
  }
  diagnostic("readiness", {
    ready: ready && !cleaned,
    reason: startupFailure ?? (ready && !cleaned ? "ready" : cleaned ? "stopped" : "budget-exhausted"),
    lastProbe,
    probes,
    classifications: cleaned ? [] : classify(),
  });
  if (!ready || cleaned) throw new Error("Isolated Gateway did not become ready");

  // Follow the same dedicated loopback proxy attribution pattern as browserProxyAuth.
  // Never forward any caller-supplied headers or grant authority at this relay.
  server.on("upgrade", (req, socket, head) => {
    relay.upgradesSeen += 1;
    saveRelay();
    if (req.url !== "/" || req.socket.remoteAddress !== host) return socket.destroy();
    websocket.handleUpgrade(req, socket, head, (front) => {
      const back = new WebSocket("ws://" + host + ":" + gatewayPort, {
        maxPayload: 8 * 1024 * 1024,
        finishRequest(request) {
          request.prependOnceListener("response", (response) => observeHttp(response.statusCode));
          request.end();
        },
        headers: {
          "x-forwarded-user": identity,
          "x-forwarded-for": "203.0.113.50",
          "x-forwarded-proto": "http",
          [assertion]: "runner-assertion",
        },
      });
      sockets.add(front);
      sockets.add(back);
      back.once("upgrade", (response) => observeHttp(response.statusCode));
      let requestId;
      let connectId;
      const close = (code) => {
        if (relay.firstCloseCode === null && closeCodes.has(code)) {
          relay.firstCloseCode = code;
          saveRelay();
        }
        if (receipt?.front === front) receipt = undefined;
        sockets.delete(front);
        sockets.delete(back);
        front.terminate();
        back.terminate();
      };
      front.on("close", close).on("error", close);
      back.on("close", close).on("error", close);
      front.on("message", (wire, binary) => {
        if (back.readyState !== WebSocket.OPEN) return close();
        const frame = parse(wire);
        if (frame?.type === "req" && frame.method === "connect" && typeof frame.id === "string") {
          requestId = frame.id;
        }
        if (frame?.type === "req" && frame.method === "connect" &&
            frame.params?.role === "operator" && frame.params?.client?.id === "openclaw-ios") {
          connectId = frame.id;
        }
        back.send(wire, { binary });
      });
      back.on("message", (wire, binary) => {
        if (front.readyState !== WebSocket.OPEN) return close();
        const frame = requestId === undefined && connectId === undefined ? null : parse(wire);
        if (requestId !== undefined && frame?.type === "res" && frame.id === requestId) {
          requestId = undefined;
          relay.connectResponseObserved = true;
          if (frame.ok === false && relay.firstConnectError === null) {
            relay.firstConnectError = connectErrors.get(frame.error?.details?.code) ??
              connectErrors.get(frame.error?.code) ?? "other";
          }
          saveRelay();
        }
        const hello = frame?.type === "res" && frame.id === connectId && frame.ok === true &&
          frame.payload?.type === "hello-ok" ? frame.payload : undefined;
        front.send(wire, { binary }, (error) => {
          if (error) return close();
          if (hello?.auth?.role === "operator" && typeof hello.auth.roleAllowsAdmin === "boolean" &&
              Array.isArray(hello.auth.scopes) && hello.auth.scopes.every((scope) => typeof scope === "string")) {
            connectId = undefined;
            receipt = { front, value: {
              clientId: "openclaw-ios",
              role: hello.auth.role,
              roleAllowsAdmin: hello.auth.roleAllowsAdmin,
              scopes: hello.auth.scopes,
            } };
            relay.helloReceiptPosted = true;
            saveRelay();
          }
        });
      });
    });
  });
  phase = "mint and retain the real setup code";
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)(process.execPath, [
      "openclaw.mjs", "qr", "--setup-code-only", "--url", "ws://" + host + ":" + frontPort,
    ], { env, timeout: 120_000 }));
  } catch (error) {
    const { code, killed, signal } = error ?? {};
    console.error(JSON.stringify({
      event: "ios-216857-setup-code-failed",
      code: allowedErrors.has(code) || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? code : null,
      killed: killed === true,
      signal: allowedSignals.has(signal) ? signal : null,
      exitStatus: Number.isInteger(code) ? code : null,
    }));
    throw new Error("Gateway CLI setup-code command failed");
  }
  const setup = stdout.trim();
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(setup) || setup.length < 32) {
    console.error(JSON.stringify({
      event: "ios-216857-setup-code-failed",
      code: "INVALID_SETUP_CODE_OUTPUT",
      killed: false,
      signal: null,
      exitStatus: 0,
    }));
    throw new Error("Gateway CLI did not emit one setup code");
  }
  await writeFile(path.join(input, "setup-code"), setup + "\n", { mode: 0o600 });
  await writeFile(path.join(input, "receipt-url"), "http://" + host + ":" + frontPort + proofPath + "\n",
    { mode: 0o600 });
} catch {
  console.error(`Isolated iOS fixture failed at: ${phase}. No credentials were logged.`);
  process.exitCode = 1;
  await cleanup();
}
