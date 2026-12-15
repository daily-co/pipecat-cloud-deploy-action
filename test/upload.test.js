// SPDX-License-Identifier: BSD 2-Clause License
// Copyright (c) 2025-2026, Daily

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "child_process";
import fs from "fs";
import http from "http";
import https from "https";
import net from "net";
import os from "os";
import path from "path";
import {
  uploadBuildContext,
  uploadToS3,
  answerWaitMs,
  backoffDelay,
  describeUploadFailure,
  parseErrorCode,
  parseRetryAfter,
  ADVICE,
  UploadStallError,
  UploadConnectionError,
  UploadHttpError,
} from "../src/upload.js";
import { PipecatCloudAPI } from "../src/api.js";

// Large enough to fill the kernel socket buffers on both ends of a loopback
// connection, so a server that stops reading blocks the sender.
const LARGE = Buffer.alloc(64 * 1024 * 1024, 7);
const SMALL = Buffer.from("fake tarball bytes");
// Small enough to fit in the loopback socket buffers: the kernel accepts all
// of it at once, and the server then reads it at its own pace.
const TAIL = Buffer.alloc(512 * 1024, 5);

// Stand-in values for what the API returns and storage sends back. None of
// them may ever appear in the action's output.
const SECRETS = {
  policy: "c2VjcmV0LXBvbGljeS1kb2N1bWVudA==",
  "x-amz-credential": "ASIASECRETCREDENTIAL/20261215/us-east-1/s3/aws4_request",
  "x-amz-security-token": "SECRET-SESSION-TOKEN-VALUE",
  "x-amz-signature": "secretsignaturehexvalue",
  key: "uploads/secret-org-id/context",
};
const BODY_SECRETS = ["secret-message-text", "internal-bucket-name", "SECRETREQUESTID", "secret-host-id"];

/** A storage XML error body carrying values that must not be logged. */
function storageError(code) {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${code}</Code>` +
    "<Message>secret-message-text</Message><BucketName>internal-bucket-name</BucketName>" +
    "<RequestId>SECRETREQUESTID</RequestId><HostId>secret-host-id</HostId></Error>"
  );
}

/**
 * A self-signed certificate for 127.0.0.1 and upload.example.invalid, made
 * with openssl when the tests run, or null when openssl is not available.
 */
let certificate;
function testCertificate() {
  if (certificate !== undefined) return certificate;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcc-upload-tls-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
        "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=upload-test",
        "-addext", "subjectAltName=IP:127.0.0.1,DNS:upload.example.invalid",
      ],
      { stdio: "ignore" }
    );
    certificate = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  } catch {
    certificate = null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return certificate;
}

/**
 * Start a stand-in for presigned POST storage, over TLS when `tls` holds a
 * key and certificate. The first path segment of each request names what the
 * server does with it:
 *   ok          read the body, answer 204
 *   error/<n>/<Code>  read the body, answer status n with an XML error
 *   html-502    read the body, answer 502 with a non-XML body
 *   error-cut   read the body, answer 403, close part way through its body
 *   error-stall read the body, answer 403, stop part way through its body
 *   no-read     never read the body, never answer
 *   no-answer   read the body, never answer
 *   reset       read some of the body, then drop the connection
 *   slow        read the body at `bytesPerMs`, answer 204
 */
async function startStorage(t, { bytesPerMs = 64 * 1024, tls } = {}) {
  const requests = [];
  const handler = (req, res) => {
    const behavior = new URL(req.url, "http://localhost").pathname.split("/")[1];
    const record = { behavior, headers: req.headers, received: 0, chunks: [] };
    requests.push(record);

    const readAll = (then) => {
      req.on("data", (chunk) => {
        record.received += chunk.length;
        if (record.chunks.length < 4096) record.chunks.push(chunk);
      });
      req.on("end", then);
    };

    if (behavior === "ok") {
      readAll(() => res.writeHead(204).end());
    } else if (behavior === "error") {
      const [, , status, code] = new URL(req.url, "http://localhost").pathname.split("/");
      readAll(() =>
        res.writeHead(Number(status), { "Content-Type": "application/xml" }).end(storageError(code))
      );
    } else if (behavior === "html-502") {
      readAll(() => res.writeHead(502, { "Content-Type": "text/html" }).end("<html>Bad Gateway</html>"));
    } else if (behavior === "error-cut" || behavior === "error-stall") {
      readAll(() => {
        res.writeHead(403, { "Content-Type": "application/xml", "Content-Length": "1000" });
        res.write("<Error><Code>Acc");
        if (behavior === "error-cut") req.socket.end();
      });
    } else if (behavior === "no-read") {
      req.pause();
    } else if (behavior === "no-answer") {
      readAll(() => {});
    } else if (behavior === "reset") {
      req.once("data", () => req.socket.destroy());
    } else if (behavior === "slow") {
      req.on("data", (chunk) => {
        record.received += chunk.length;
        req.pause();
        setTimeout(() => req.resume(), Math.ceil(chunk.length / bytesPerMs));
      });
      req.on("end", () => res.writeHead(204).end());
    } else {
      res.writeHead(404).end();
    }
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const scheme = tls ? "https" : "http";
  return { url: `${scheme}://127.0.0.1:${server.address().port}`, port: server.address().port, requests };
}

/** A TCP server that accepts connections and never sends a byte. */
async function startSilentServer(t) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return { port: server.address().port };
}

/**
 * An API that answers every upload URL request with `status` and the start of
 * a JSON error body, then closes the connection (`cut`) or sends nothing more.
 */
async function startPartialApi(t, status, { cut }) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": "1000" });
      res.write('{"error":"');
      if (cut) req.socket.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

/** A port on 127.0.0.1 that nothing listens on. */
async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * Stand in for the API's upload-url endpoint: attempt n gets upload ID up_n,
 * a URL on `paths[n - 1]`, and its own presigned fields.
 */
function uploadTargets(storage, paths) {
  const issued = [];
  const next = async () => {
    const n = issued.length + 1;
    const target = {
      uploadId: `up_${n}`,
      uploadUrl: `${storage.url}/${paths[Math.min(n, paths.length) - 1]}?X-Amz-Signature=querysecret`,
      uploadFields: { ...SECRETS, key: `${SECRETS.key}-${n}` },
    };
    issued.push(target);
    return target;
  };
  next.issued = issued;
  return next;
}

/** An error like the one the API client throws for an HTTP error answer. */
function apiError(status) {
  return Object.assign(new Error(`Failed to get upload URL: HTTP ${status}`), { status });
}

/** An error like a Node network error, with a host name in its message. */
function networkError(code) {
  return Object.assign(new Error(`getaddrinfo ${code} api.internal.example`), { code });
}

/** Fast retry settings: short timeouts, recorded instead of real sleeps. */
function fastOptions(overrides = {}) {
  const sleeps = [];
  return {
    sleeps,
    options: {
      stallTimeoutMs: 300,
      responseTimeoutMs: 300,
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      ...overrides,
    },
  };
}

/**
 * Run `fn` and capture what @actions/core prints (it writes strings to
 * stdout). Buffers still pass through: the test runner reports on stdout.
 */
async function captureOutput(fn) {
  const original = process.stdout.write;
  let output = "";
  process.stdout.write = function (chunk, ...rest) {
    if (typeof chunk === "string") {
      output += chunk;
      return true;
    }
    return original.call(this, chunk, ...rest);
  };
  try {
    return { result: await fn(), output };
  } catch (error) {
    return { error, output };
  } finally {
    process.stdout.write = original;
  }
}

const warnings = (output) => output.split("\n").filter((line) => line.startsWith("::warning::"));

/** Parse a recorded request body the way storage would. */
async function parseForm(record) {
  return new Response(Buffer.concat(record.chunks), {
    headers: { "content-type": record.headers["content-type"] },
  }).formData();
}

/** File URLs of the modules under test, for child processes to import. */
const UPLOAD_MODULE = new URL("../src/upload.js", import.meta.url).href;
const API_MODULE = new URL("../src/api.js", import.meta.url).href;

/**
 * Run `script` (ES module source) in a new Node process with only `env` and
 * PATH, and resolve with its exit code, trimmed stdout, stderr and how long it
 * ran. Asynchronous, so servers in this process keep answering it.
 */
function runChild(script, env, timeoutMs = 20000) {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script],
      { env: { PATH: process.env.PATH, ...env }, timeout: timeoutMs },
      (error, stdout, stderr) => {
        resolve({ code: error ? error.code ?? error.signal : 0, stdout: stdout.trim(), stderr, elapsedMs: Date.now() - started });
      }
    );
  });
}

describe("uploadToS3", () => {
  it("POSTs presigned fields first and the file last as multipart form data", async (t) => {
    const storage = await startStorage(t);

    await uploadToS3(SMALL, `${storage.url}/ok`, { key: "uploads/abc", policy: "p" });

    assert.equal(storage.requests.length, 1);
    const form = await parseForm(storage.requests[0]);
    assert.deepEqual([...form.keys()], ["key", "policy", "Content-Type", "file"]);
    assert.equal(form.get("key"), "uploads/abc");
    assert.equal(form.get("Content-Type"), "application/gzip");
    const file = form.get("file");
    assert.equal(file.name, "context.tar.gz");
    assert.equal(file.type, "application/gzip");
    assert.ok(Buffer.from(await file.arrayBuffer()).equals(SMALL));
  });

  it("sends a Content-Length that matches the body and never chunks it", async (t) => {
    const storage = await startStorage(t);
    const tarball = LARGE.subarray(0, 3 * 1024 * 1024 + 17);

    await uploadToS3(tarball, `${storage.url}/ok`, { key: "k" });

    const { headers, received } = storage.requests[0];
    assert.equal(headers["transfer-encoding"], undefined);
    assert.equal(Number(headers["content-length"]), received);
    assert.ok(received > tarball.length);
    assert.match(headers["content-type"], /^multipart\/form-data; boundary=/);
  });

  it("does not duplicate a presigned Content-Type field", async (t) => {
    const storage = await startStorage(t);

    await uploadToS3(Buffer.from("x"), `${storage.url}/ok`, { "Content-Type": "application/x-gzip" });

    const form = await parseForm(storage.requests[0]);
    assert.deepEqual(form.getAll("Content-Type"), ["application/x-gzip"]);
  });

  it("reports only the HTTP status and error code from an error response", async (t) => {
    const storage = await startStorage(t);

    const error = await uploadToS3(SMALL, `${storage.url}/error/403/AccessDenied`, {}).catch((e) => e);

    assert.ok(error instanceof UploadHttpError);
    assert.equal(error.message, "HTTP 403 AccessDenied");
    assert.equal(error.status, 403);
    assert.equal(error.code, "AccessDenied");
  });

  for (const [behavior, how] of [
    ["error-cut", "is cut short"],
    ["error-stall", "stops"],
  ]) {
    it(`keeps the status of an error response whose body ${how}`, async (t) => {
      const storage = await startStorage(t);

      const error = await uploadToS3(SMALL, `${storage.url}/${behavior}`, {}, { stallTimeoutMs: 500 }).catch(
        (e) => e
      );

      assert.ok(error instanceof UploadHttpError, String(error));
      assert.equal(error.message, "HTTP 403");
      assert.equal(describeUploadFailure(error).retryable, false);
    });
  }

  it("reports a connection error by its code and where the attempt was", async () => {
    const port = await closedPort();

    const error = await uploadToS3(SMALL, `http://127.0.0.1:${port}/`, {}).catch((e) => e);

    assert.ok(error instanceof UploadConnectionError, String(error));
    assert.equal(error.message, "connection error ECONNREFUSED while connecting");
  });

  it("reports an early rejection as the status, or as a connection error with the bytes sent", async () => {
    // Storage answers 403 after 1 MB of a 64 MB body and closes the
    // connection. Whether the client parses the answer before its next write
    // fails is a race; either way the label says enough to diagnose it.
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      let received = 0;
      socket.on("data", (chunk) => {
        received += chunk.length;
        if (received >= 1024 * 1024 && !socket.answered) {
          socket.answered = true;
          const body = storageError("AccessDenied");
          socket.write(
            `HTTP/1.1 403 Forbidden\r\nContent-Type: application/xml\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
          );
          socket.destroy();
        }
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const error = await uploadToS3(LARGE, `http://127.0.0.1:${server.address().port}/`, {}, {
        stallTimeoutMs: 2000,
      }).catch((e) => e);

      assert.match(
        error.message,
        /^(HTTP 403 AccessDenied|connection error (EPIPE|ECONNRESET) while sending \([\d.]+ (KB|MB) of 64\.0 MB sent\))$/
      );
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("fails an attempt that stalls while sending the body", async (t) => {
    const storage = await startStorage(t);

    const started = Date.now();
    const error = await uploadToS3(LARGE, `${storage.url}/no-read`, {}, { stallTimeoutMs: 300 }).catch((e) => e);

    assert.ok(error instanceof UploadStallError, String(error));
    assert.match(error.message, /^stalled while sending \(no data moved for 0\.3s, [\d.]+ (B|KB|MB) of 64\.0 MB sent\)$/);
    assert.ok(Date.now() - started < 5000);
  });

  it("fails an attempt whose response does not come within the allowance", async (t) => {
    const storage = await startStorage(t);

    const error = await uploadToS3(SMALL, `${storage.url}/no-answer`, {}, {
      responseTimeoutMs: 300,
    }).catch((e) => e);

    assert.ok(error instanceof UploadStallError, String(error));
    assert.match(
      error.message,
      /^stalled while waiting for a response \(no answer within 0\.3s after the body was sent\)$/
    );
  });

  it("fails an attempt that stalls while connecting", async (t) => {
    // TLS to a server that never answers: the handshake never completes.
    const { port } = await startSilentServer(t);

    const error = await uploadToS3(SMALL, `https://127.0.0.1:${port}/`, {}, { stallTimeoutMs: 300 }).catch(
      (e) => e
    );

    assert.ok(error instanceof UploadStallError, String(error));
    assert.equal(error.message, "stalled while connecting (no data moved for 0.3s)");
  });

  it("does not abort a slow upload that keeps making progress", async (t) => {
    // Storage reads at about 64 MB/s at most, so the 64 MB upload takes more
    // than twice the stall timeout, but data never stops moving for that long.
    const storage = await startStorage(t, { bytesPerMs: 64 * 1024 });
    const stallTimeoutMs = 400;

    const started = Date.now();
    await uploadToS3(LARGE, `${storage.url}/slow`, {}, { stallTimeoutMs });
    const elapsed = Date.now() - started;

    assert.equal(storage.requests.length, 1);
    assert.ok(storage.requests[0].received > LARGE.length);
    assert.ok(elapsed > 2 * stallTimeoutMs, `upload took ${elapsed}ms`);
  });

  describe("after the kernel has accepted the whole body", () => {
    // Scaled down: a 100 ms response timeout, and an assumed rate of 1 B/s
    // whose drain estimate is always cut to the cap, as a slow estimate is
    // with the real 60 s cap. The 512 KB body goes into the socket buffers at
    // once; storage then takes about a second to read it.
    const slowTail = { bytesPerMs: 512 };
    const timeouts = { stallTimeoutMs: 1000, responseTimeoutMs: 100, minDrainRate: 1 };

    it("waits for a slow tail to drain within the cap", async (t) => {
      const storage = await startStorage(t, slowTail);

      const started = Date.now();
      await uploadToS3(TAIL, `${storage.url}/slow`, {}, { ...timeouts, maxDrainMs: 2000 });
      const elapsed = Date.now() - started;

      assert.ok(storage.requests[0].received > TAIL.length);
      // Far longer than the response timeout alone would have allowed.
      assert.ok(elapsed > 3 * timeouts.responseTimeoutMs, `upload took ${elapsed}ms`);
    });

    it("gives up once the tail's allowance has passed", async (t) => {
      const storage = await startStorage(t, slowTail);

      // No drain allowance: the response timeout alone ends the attempt
      // while the tail is still draining.
      const error = await uploadToS3(TAIL, `${storage.url}/slow`, {}, { ...timeouts, maxDrainMs: 0 }).catch(
        (e) => e
      );

      assert.ok(error instanceof UploadStallError, String(error));
      assert.match(error.message, /^stalled while waiting for a response \(no answer within 0\.1s/);
    });

    it("fails at the response timeout plus the cap when no answer comes", async (t) => {
      const storage = await startStorage(t);

      const started = Date.now();
      const error = await uploadToS3(SMALL, `${storage.url}/no-answer`, {}, { ...timeouts, maxDrainMs: 300 }).catch(
        (e) => e
      );
      const elapsed = Date.now() - started;

      assert.ok(error instanceof UploadStallError, String(error));
      assert.equal(error.message, "stalled while waiting for a response (no answer within 0.4s after the body was sent)");
      assert.ok(elapsed < 1500, `failed after ${elapsed}ms`);
    });
  });

  it("rejects an upload URL that is not http(s)", async () => {
    await assert.rejects(uploadToS3(SMALL, "ftp://example.invalid/x", {}), /invalid upload URL/);
    await assert.rejects(uploadToS3(SMALL, "not a url", {}), /invalid upload URL/);
  });

  describe("over HTTPS", () => {
    it("uploads once the TLS handshake completes", async (t) => {
      const tls = testCertificate();
      if (!tls) return t.skip("openssl is not available");
      const storage = await startStorage(t, { tls });
      const tarball = LARGE.subarray(0, 3 * 1024 * 1024);

      await uploadToS3(tarball, `${storage.url}/ok`, { key: "k" }, { agentOptions: { ca: tls.cert } });

      assert.equal(storage.requests.length, 1);
      assert.equal(Number(storage.requests[0].headers["content-length"]), storage.requests[0].received);
    });

    it("reports a stall while sending once the handshake is done", async (t) => {
      const tls = testCertificate();
      if (!tls) return t.skip("openssl is not available");
      const storage = await startStorage(t, { tls });

      const error = await uploadToS3(LARGE, `${storage.url}/no-read`, {}, {
        stallTimeoutMs: 300,
        agentOptions: { ca: tls.cert },
      }).catch((e) => e);

      assert.ok(error instanceof UploadStallError, String(error));
      assert.match(error.message, /^stalled while sending \(no data moved for 0\.3s, /);
    });
  });

  describe("through a proxy", () => {
    /**
     * Start a forward proxy: it answers plain HTTP requests itself (204) and
     * tunnels CONNECT requests to `tunnelPort` on 127.0.0.1.
     */
    async function startProxy(t, tunnelPort) {
      const seen = [];
      const sockets = new Set();
      const proxy = http.createServer((req, res) => {
        seen.push(`${req.method} ${req.url}`);
        req.resume();
        req.on("end", () => res.writeHead(204).end());
      });
      proxy.on("connect", (req, client, head) => {
        seen.push(`CONNECT ${req.url}`);
        sockets.add(client);
        const upstream = net.connect(tunnelPort, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        sockets.add(upstream);
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
      });
      await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      t.after(() => {
        for (const socket of sockets) socket.destroy();
        proxy.closeAllConnections();
        return new Promise((resolve) => proxy.close(resolve));
      });
      return { url: `http://127.0.0.1:${proxy.address().port}`, seen };
    }

    // Node decides at startup whether to use the proxy variables, so each
    // case runs the upload in a new process started with them. It prints
    // "unsupported" when Node was asked to use the proxy but does not.
    const PROXY_CHILD = `
      import fs from "fs";
      import http from "http";
      import https from "https";
      const { uploadToS3 } = await import(process.env.UPLOAD_MODULE);
      const url = new URL(process.env.UPLOAD_TARGET);
      const globalAgent = url.protocol === "https:" ? https.globalAgent : http.globalAgent;
      if (process.env.EXPECT_PROXY && !globalAgent.options?.proxyEnv) {
        console.log("unsupported");
        process.exit(0);
      }
      const options = { stallTimeoutMs: 2000 };
      if (process.env.UPLOAD_CA) options.agentOptions = { ca: fs.readFileSync(process.env.UPLOAD_CA) };
      try {
        await uploadToS3(Buffer.from("x"), url.href, {}, options);
        console.log("ok");
      } catch (error) {
        console.log("error " + error.message);
      }
    `;

    const proxyVars = (proxyUrl, vars) => ({ HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, UPLOAD_MODULE, ...vars });
    const unsupported = (child) =>
      child.stdout === "unsupported" || /bad option|not allowed in NODE_OPTIONS/.test(child.stderr);

    const ways = [
      ["NODE_USE_ENV_PROXY=1", { NODE_USE_ENV_PROXY: "1" }],
      ["NODE_OPTIONS=--use-env-proxy", { NODE_OPTIONS: "--use-env-proxy" }],
    ];
    for (const [how, vars] of ways) {
      it(`sends an http upload through the proxy when Node uses it (${how})`, async (t) => {
        const proxy = await startProxy(t, 0);

        const child = await runChild(PROXY_CHILD, {
          ...proxyVars(proxy.url, vars),
          EXPECT_PROXY: "1",
          UPLOAD_TARGET: "http://upload.example.invalid/ok",
        });

        if (unsupported(child)) return t.skip(`this Node version does not support ${how}`);
        assert.equal(child.stdout, "ok", child.stderr);
        assert.deepEqual(proxy.seen, ["POST http://upload.example.invalid/ok"]);
      });
    }

    it("tunnels an https upload through the proxy", async (t) => {
      const tls = testCertificate();
      if (!tls) return t.skip("openssl is not available");
      const storage = await startStorage(t, { tls });
      const proxy = await startProxy(t, storage.port);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pcc-upload-ca-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      fs.writeFileSync(path.join(dir, "ca.pem"), tls.cert);

      const child = await runChild(PROXY_CHILD, {
        ...proxyVars(proxy.url, { NODE_USE_ENV_PROXY: "1" }),
        EXPECT_PROXY: "1",
        UPLOAD_TARGET: `https://upload.example.invalid:${storage.port}/ok`,
        UPLOAD_CA: path.join(dir, "ca.pem"),
      });

      if (unsupported(child)) return t.skip("this Node version does not support NODE_USE_ENV_PROXY");
      assert.equal(child.stdout, "ok", child.stderr);
      assert.deepEqual(proxy.seen, [`CONNECT upload.example.invalid:${storage.port}`]);
      assert.equal(storage.requests.length, 1);
    });

    it("goes direct when Node does not use the proxy (NODE_USE_ENV_PROXY=0)", async (t) => {
      const storage = await startStorage(t);
      const proxy = await startProxy(t, 0);

      const child = await runChild(PROXY_CHILD, {
        ...proxyVars(proxy.url, { NODE_USE_ENV_PROXY: "0" }),
        UPLOAD_TARGET: `${storage.url}/ok`,
      });

      assert.equal(child.stdout, "ok", child.stderr);
      assert.deepEqual(proxy.seen, []);
      assert.equal(storage.requests.length, 1);
    });
  });
});

describe("uploadBuildContext", () => {
  it("uploads once and returns the upload target", async (t) => {
    const storage = await startStorage(t);
    const next = uploadTargets(storage, ["ok"]);
    const { options, sleeps } = fastOptions();

    const { result, output, error } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

    assert.equal(error, undefined);
    assert.equal(result.uploadId, "up_1");
    assert.equal(next.issued.length, 1);
    assert.equal(storage.requests.length, 1);
    assert.deepEqual(warnings(output), []);
    assert.deepEqual(sleeps, []);
    assert.match(output, /Uploading build context \(18 B\)\.\.\./);
  });

  const retried = [
    [
      "a response that never comes",
      "no-answer",
      /stalled while waiting for a response \(no answer within \d+\.\ds after the body was sent\)/,
    ],
    ["503 SlowDown", "error/503/SlowDown", /: HTTP 503 SlowDown\. Retrying/],
    ["500 InternalError", "error/500/InternalError", /: HTTP 500 InternalError\. Retrying/],
    ["503 ServiceUnavailable", "error/503/ServiceUnavailable", /: HTTP 503 ServiceUnavailable\. Retrying/],
    ["a 5xx without an error code", "html-502", /: HTTP 502\. Retrying/],
    ["400 RequestTimeout", "error/400/RequestTimeout", /: HTTP 400 RequestTimeout\. Retrying/],
    ["400 ExpiredToken", "error/400/ExpiredToken", /: HTTP 400 ExpiredToken\. Retrying/],
    [
      "a dropped connection",
      "reset",
      /: connection error (ECONNRESET|EPIPE) while (sending \(.* sent\)|waiting for a response)\. Retrying/,
    ],
  ];

  for (const [name, firstPath, expectedWarning] of retried) {
    it(`retries ${name} with a new upload URL`, async (t) => {
      const storage = await startStorage(t);
      const next = uploadTargets(storage, [firstPath, "ok"]);
      const { options, sleeps } = fastOptions();

      const { result, output, error } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

      assert.equal(error, undefined, String(error));
      // The second attempt used the second upload URL and its own fields.
      assert.equal(result.uploadId, "up_2");
      assert.equal(next.issued.length, 2);
      assert.deepEqual(
        storage.requests.map((r) => r.behavior),
        [firstPath.split("/")[0], "ok"]
      );
      const form = await parseForm(storage.requests[1]);
      assert.equal(form.get("key"), `${SECRETS.key}-2`);

      const [warning, ...rest] = warnings(output);
      assert.deepEqual(rest, []);
      assert.match(warning, /^::warning::Build context upload attempt 1 of 3 failed after \d+\.\ds: /);
      assert.match(warning, expectedWarning);
      assert.match(warning, /Retrying in 0\.5s with a new upload URL\.$/);
      assert.deepEqual(sleeps, [500]);
      assert.match(output, /Uploading build context \(18 B\), attempt 2 of 3\.\.\./);
    });
  }

  const notRetried = [
    ["403 AccessDenied", "error/403/AccessDenied", "HTTP 403 AccessDenied"],
    ["400 EntityTooLarge", "error/400/EntityTooLarge", "HTTP 400 EntityTooLarge"],
    ["400 InvalidPolicyDocument", "error/400/InvalidPolicyDocument", "HTTP 400 InvalidPolicyDocument"],
  ];

  for (const [name, path, label] of notRetried) {
    it(`does not retry ${name}`, async (t) => {
      const storage = await startStorage(t);
      const next = uploadTargets(storage, [path, "ok"]);
      const { options, sleeps } = fastOptions();

      const { error, output } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

      assert.equal(error.message, `Build context upload failed: ${label}. ${ADVICE.refused}`);
      assert.equal(next.issued.length, 1);
      assert.equal(storage.requests.length, 1);
      assert.deepEqual(sleeps, []);
      const lines = warnings(output);
      assert.equal(lines.length, 1);
      assert.match(lines[0], new RegExp(`attempt 1 of 3 failed after \\d+\\.\\ds: ${label} \\(not retryable\\)$`));
    });
  }

  it("fails after every attempt fails, warning once per attempt", async (t) => {
    const storage = await startStorage(t);
    const next = uploadTargets(storage, ["error/503/SlowDown"]);
    const { options, sleeps } = fastOptions();

    const { error, output } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

    assert.equal(
      error.message,
      "Build context upload failed after 3 attempts (last error: HTTP 503 SlowDown). " +
        "The service is busy or briefly unavailable; wait a minute and re-run the job."
    );
    assert.equal(next.issued.length, 3);
    assert.equal(storage.requests.length, 3);
    // Full jitter with random() = 0.5: half of 1s, then half of 2s.
    assert.deepEqual(sleeps, [500, 1000]);
    const lines = warnings(output);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /attempt 1 of 3 failed .*Retrying in 0\.5s/);
    assert.match(lines[1], /attempt 2 of 3 failed .*Retrying in 1\.0s/);
    assert.match(lines[2], /attempt 3 of 3 failed after \d+\.\ds: HTTP 503 SlowDown$/);
  });

  it("fails after repeated stalls in bounded time", async (t) => {
    const storage = await startStorage(t);
    const next = uploadTargets(storage, ["no-read"]);
    const { options } = fastOptions();

    const started = Date.now();
    const { error } = await captureOutput(() => uploadBuildContext(LARGE, next, options));

    assert.match(error.message, /^Build context upload failed after 3 attempts \(last error: stalled while sending/);
    assert.ok(error.message.endsWith(`). ${ADVICE.network}`), error.message);
    assert.equal(next.issued.length, 3);
    assert.ok(Date.now() - started < 10000);
  });

  it("retries an upload URL request that got no answer or a 5xx", async (t) => {
    const storage = await startStorage(t);
    const targets = uploadTargets(storage, ["ok"]);
    const failures = [networkError("ENOTFOUND"), apiError(502)];
    let calls = 0;
    const next = async () => {
      calls++;
      if (failures.length) throw failures.shift();
      return targets();
    };
    const { options, sleeps } = fastOptions();

    const { result, error, output } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

    assert.equal(error, undefined, String(error));
    assert.equal(result.uploadId, "up_1");
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [500, 1000]);
    const lines = warnings(output);
    assert.match(lines[0], /attempt 1 of 3 failed after \d+\.\ds: upload URL request failed: no answer \(ENOTFOUND\)\. Retrying/);
    assert.match(lines[1], /attempt 2 of 3 failed after \d+\.\ds: upload URL request failed: HTTP 502\. Retrying/);
    assert.ok(!output.includes("api.internal.example"), "network error message printed");
  });

  it("fails after the last upload URL request fails", async () => {
    const next = async () => {
      throw apiError(503);
    };
    const { options } = fastOptions();

    const { error } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

    assert.equal(
      error.message,
      `Build context upload failed after 3 attempts (last error: upload URL request failed: HTTP 503). ${ADVICE.busy}`
    );
  });

  it("gives up on an upload URL request after the deadline and retries", async (t) => {
    const storage = await startStorage(t);
    const targets = uploadTargets(storage, ["ok"]);
    let calls = 0;
    const next = () => {
      calls++;
      // The first request never settles.
      return calls === 1 ? new Promise(() => {}) : targets();
    };
    const { options } = fastOptions({ urlRequestTimeoutMs: 200 });

    const started = Date.now();
    const { result, error, output } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

    assert.equal(error, undefined, String(error));
    assert.equal(result.uploadId, "up_1");
    assert.equal(calls, 2);
    assert.ok(Date.now() - started < 2000);
    assert.match(
      warnings(output)[0],
      /attempt 1 of 3 failed after \d+\.\ds: upload URL request failed: no answer within 0\.2s\. Retrying/
    );
  });

  // Cut short, the body ends at once; stalled, it is cut off at the deadline.
  // Either way the status the API sent decides.
  for (const cut of [true, false]) {
    const how = cut ? "is cut short" : "stalls";
    const urlRequestTimeoutMs = cut ? 5000 : 300;

    it(`ends the upload at an upload URL 4xx whose body ${how}`, async (t) => {
      const api = new PipecatCloudAPI(await startPartialApi(t, 403, { cut }), "pk_test");
      let calls = 0;
      const next = (signal) => {
        calls++;
        return api.buildUploadUrl(undefined, { signal });
      };
      const { options } = fastOptions({ urlRequestTimeoutMs });

      const started = Date.now();
      const { error, output } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

      assert.equal(error?.status, 403, String(error));
      assert.equal(error.message, "Failed to get upload URL: HTTP 403");
      assert.equal(calls, 1);
      assert.deepEqual(warnings(output), []);
      assert.ok(Date.now() - started < 2000);
    });

    it(`retries an upload URL 5xx whose body ${how}, as a 5xx`, async (t) => {
      const api = new PipecatCloudAPI(await startPartialApi(t, 503, { cut }), "pk_test");
      const next = (signal) => api.buildUploadUrl(undefined, { signal });
      const { options } = fastOptions({ urlRequestTimeoutMs });

      const { error, output } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

      assert.match(String(error), /failed after 3 attempts \(last error: upload URL request failed: HTTP 503\)/);
      assert.equal(warnings(output).length, 3);
    });
  }

  it("closes an upload URL request abandoned at the deadline, so the process can exit", async (t) => {
    // The API accepts the connection and never answers.
    const { port } = await startSilentServer(t);
    const script = `
      const { uploadBuildContext } = await import(process.env.UPLOAD_MODULE);
      const { PipecatCloudAPI } = await import(process.env.API_MODULE);
      const api = new PipecatCloudAPI(process.env.API_URL, "pk_test");
      try {
        await uploadBuildContext(Buffer.from("x"), (signal) => api.buildUploadUrl(undefined, { signal }), {
          maxAttempts: 1,
          urlRequestTimeoutMs: 300,
        });
      } catch (error) {
        console.log("failed: " + error.message);
      }
    `;

    const child = await runChild(script, { UPLOAD_MODULE, API_MODULE, API_URL: `http://127.0.0.1:${port}` }, 15000);

    assert.match(child.stdout, /failed: .*upload URL request failed: no answer within 0\.3s/, child.stderr);
    assert.equal(child.code, 0);
    // Left open, the connection would hold the process for the API client's
    // 30 s socket timeout.
    assert.ok(child.elapsedMs < 5000, `process exited after ${child.elapsedMs}ms`);
  });

  describe("a 429 from the upload URL request", () => {
    const rateLimited = (retryAfter) => Object.assign(apiError(429), { retryAfter });

    it("is retried after its Retry-After when that is within the backoff cap", async (t) => {
      const storage = await startStorage(t);
      const targets = uploadTargets(storage, ["ok"]);
      let calls = 0;
      const next = async () => {
        calls++;
        if (calls === 1) throw rateLimited("3");
        return targets();
      };
      const { options, sleeps } = fastOptions();

      const { error, output } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

      assert.equal(error, undefined, String(error));
      assert.deepEqual(sleeps, [3000]);
      assert.match(warnings(output)[0], /upload URL request failed: HTTP 429\. Retrying in 3\.0s/);
    });

    it("is retried at the time an HTTP-date Retry-After names, when that is within the cap", async (t) => {
      const storage = await startStorage(t);
      const targets = uploadTargets(storage, ["ok"]);
      const failures = [rateLimited(new Date(Date.now() + 5000).toUTCString())];
      const next = async () => {
        if (failures.length) throw failures.shift();
        return targets();
      };
      const { options, sleeps } = fastOptions();

      const { error } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

      assert.equal(error, undefined, String(error));
      // The date is to the second.
      assert.equal(sleeps.length, 1);
      assert.ok(sleeps[0] > 3000 && sleeps[0] <= 5000, String(sleeps[0]));
    });

    it("is retried with the usual backoff when it has no Retry-After, or one already past", async (t) => {
      const storage = await startStorage(t);
      const targets = uploadTargets(storage, ["ok"]);
      const failures = [rateLimited(undefined), rateLimited("Wed, 21 Oct 2015 07:28:00 GMT")];
      const next = async () => {
        if (failures.length) throw failures.shift();
        return targets();
      };
      const { options, sleeps } = fastOptions();

      const { error } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

      assert.equal(error, undefined, String(error));
      assert.deepEqual(sleeps, [500, 1000]);
    });

    const tooLong = [
      ["longer than the cap", () => "30"],
      ["an HTTP-date beyond the cap", () => new Date(Date.now() + 30000).toUTCString()],
      // It could be asking for any wait.
      ["unreadable", () => "soon"],
      ["not a whole number", () => "1.5"],
    ];
    for (const [name, header] of tooLong) {
      it(`ends the upload with the API's error when Retry-After is ${name}`, async () => {
        const refused = rateLimited(header());
        let calls = 0;
        const next = async () => {
          calls++;
          throw refused;
        };
        const { options } = fastOptions();

        const { error, output } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

        assert.equal(error, refused);
        assert.equal(calls, 1);
        assert.deepEqual(warnings(output), []);
      });
    }
  });

  it("does not retry a 4xx from the upload URL request", async (t) => {
    const storage = await startStorage(t);

    // On the first attempt.
    const refused = apiError(400);
    let calls = 0;
    const first = async () => {
      calls++;
      throw refused;
    };
    const { options } = fastOptions();
    const firstRun = await captureOutput(() => uploadBuildContext(SMALL, first, options));
    assert.equal(firstRun.error, refused, "the API's error is passed on unchanged");
    assert.equal(calls, 1);
    assert.deepEqual(warnings(firstRun.output), []);

    // After a failed upload.
    const targets = uploadTargets(storage, ["error/503/SlowDown"]);
    const later = async () => {
      if (targets.issued.length === 1) throw refused;
      return targets();
    };
    const laterRun = await captureOutput(() => uploadBuildContext(SMALL, later, fastOptions().options));
    assert.equal(laterRun.error, refused);
    assert.equal(storage.requests.length, 1);
  });

  it("never prints presigned fields, the URL, or the response body", async (t) => {
    const storage = await startStorage(t);
    const next = uploadTargets(storage, ["error/503/SlowDown", "reset", "error/403/AccessDenied"]);
    const { options } = fastOptions();

    const { error, output } = await captureOutput(() => uploadBuildContext(SMALL, next, options));

    assert.match(error.message, /HTTP 403 AccessDenied/);
    assert.equal(warnings(output).length, 3);
    const printed = `${output}\n${error.message}`;
    const forbidden = [
      ...Object.values(SECRETS),
      ...BODY_SECRETS,
      "querysecret",
      "X-Amz-Signature",
      storage.url,
      "/error/",
    ];
    for (const value of forbidden) {
      assert.ok(!printed.includes(value), `output contains ${value}`);
    }
  });
});

describe("describeUploadFailure", () => {
  it("labels a connection error with its code and where the attempt was", () => {
    assert.deepEqual(describeUploadFailure(new UploadConnectionError("ENOTFOUND", "connecting", 0, 100)), {
      label: "connection error ENOTFOUND while connecting",
      retryable: true,
      advice: ADVICE.network,
    });
    // Dropped while sending can be an early refusal: say so in the advice.
    assert.deepEqual(
      describeUploadFailure(new UploadConnectionError("EPIPE", "sending", 1024 * 1024, 64 * 1024 * 1024)),
      {
        label: "connection error EPIPE while sending (1.0 MB of 64.0 MB sent)",
        retryable: true,
        advice: ADVICE.networkOrRefused,
      }
    );
  });

  it("labels anything else as unexpected, by class name only, and still retries it", () => {
    assert.deepEqual(describeUploadFailure(new TypeError("secret detail")), {
      label: "unexpected error TypeError",
      retryable: true,
      advice: ADVICE.refused,
    });
    assert.equal(describeUploadFailure(Object.assign(new Error("x"), { name: "bad name!" })).label, "unexpected error Error");
  });

  it("retries 5xx and the retryable storage codes only, with advice to match", () => {
    const cases = [
      [500, undefined, true, ADVICE.busy],
      [503, "SlowDown", true, ADVICE.busy],
      [400, "ExpiredToken", true, ADVICE.busy],
      [400, "RequestTimeout", true, ADVICE.network],
      [403, "AccessDenied", false, ADVICE.refused],
      [400, "EntityTooLarge", false, ADVICE.refused],
      [404, "NoSuchBucket", false, ADVICE.refused],
      [400, undefined, false, ADVICE.refused],
      [307, undefined, false, ADVICE.refused],
    ];
    for (const [status, code, retryable, advice] of cases) {
      const failure = describeUploadFailure(new UploadHttpError(status, code));
      assert.equal(failure.retryable, retryable, `${status} ${code}`);
      assert.equal(failure.advice, advice, `${status} ${code}`);
    }
  });

  it("advises on a network problem only for stalls and connection errors", () => {
    const stall = new UploadStallError("waiting for a response", 60000, 0, 0);
    assert.equal(describeUploadFailure(stall).advice, ADVICE.network);
    assert.notEqual(describeUploadFailure(new UploadHttpError(503, "SlowDown")).advice, ADVICE.network);
  });
});

describe("answerWaitMs", () => {
  const MiB = 1024 * 1024;

  it("gives a small body its size at the assumed rate, up to the cap", () => {
    // 512 KiB at 16 KiB/s is 32 s, on top of the 60 s response timeout.
    assert.equal(answerWaitMs({ totalBytes: 512 * 1024, sendingMs: 50 }), 92000);
    // 1 MiB would need 64 s; the drain is capped at 60 s.
    assert.equal(answerWaitMs({ totalBytes: MiB, sendingMs: 50 }), 120000);
    assert.equal(answerWaitMs({ totalBytes: MiB, sendingMs: 0, minDrainRate: MiB }), 61000);
  });

  it("uses the measured rate once the measured part is at least the queued tail", () => {
    // 36 MiB crossed the link in 10 s; the 4 MiB tail gets 2 x 4 / 3.6 s.
    const wait = answerWaitMs({ totalBytes: 40 * MiB, sendingMs: 10000 });
    assert.ok(Math.abs(wait - (60000 + (2 * 4 * 10000) / 36)) < 1e-6, String(wait));
    // Just above the queued bound there is too little to measure: the assumed
    // rate and the cap apply, not a near-zero measured rate.
    assert.equal(answerWaitMs({ totalBytes: 5.01 * MiB, sendingMs: 1000 }), 120000);
  });

  it("is never more than 120 s and never less than 60 s, whatever the size", () => {
    for (const sendingMs of [1, 1000, 100000, 1e7]) {
      let previousBelowBoundary;
      for (let size = 0; size <= 20 * MiB; size += 0.01 * MiB) {
        const wait = answerWaitMs({ totalBytes: Math.round(size), sendingMs });
        assert.ok(wait >= 60000 && wait <= 120000, `${size} B after ${sendingMs} ms: ${wait}`);
        if (Math.abs(size - 7.99 * MiB) < 1) previousBelowBoundary = wait;
        if (Math.abs(size - 8.01 * MiB) < 1) {
          // No spike where the measured rate takes over.
          assert.ok(wait <= previousBelowBoundary, `${wait} > ${previousBelowBoundary}`);
        }
      }
    }
  });
});

describe("parseErrorCode", () => {
  it("reads the Code element and nothing else", () => {
    assert.equal(parseErrorCode(Buffer.from(storageError("SlowDown"))), "SlowDown");
    assert.equal(parseErrorCode(Buffer.from("<html>Bad Gateway</html>")), undefined);
    assert.equal(parseErrorCode(Buffer.from("<Code>not a code</Code>")), undefined);
  });

  it("reads at most 64 word characters", () => {
    assert.equal(parseErrorCode(Buffer.from(`<Code>${"A".repeat(64)}</Code>`)), "A".repeat(64));
    assert.equal(parseErrorCode(Buffer.from(`<Code>${"A".repeat(65)}</Code>`)), undefined);
  });
});

describe("backoffDelay", () => {
  const policy = { backoffBaseMs: 1000, backoffCapMs: 10000 };

  it("doubles the jitter ceiling per attempt up to the cap", () => {
    const ceilings = [1, 2, 3, 4, 5, 6].map((n) => backoffDelay(n, { ...policy, random: () => 0.999999 }));
    assert.deepEqual(ceilings, [999, 1999, 3999, 7999, 9999, 9999]);
  });

  it("can pick any delay down to zero (full jitter)", () => {
    assert.equal(backoffDelay(3, { ...policy, random: () => 0 }), 0);
    assert.equal(backoffDelay(2, { ...policy, random: () => 0.25 }), 500);
  });
});

describe("parseRetryAfter", () => {
  const now = Date.parse("Sun, 06 Nov 1994 08:49:07 GMT");

  it("reads a number of seconds or an HTTP-date, in any of its forms", () => {
    assert.equal(parseRetryAfter(undefined, now), undefined);
    assert.equal(parseRetryAfter("0", now), 0);
    assert.equal(parseRetryAfter(" 30 ", now), 30);
    for (const date of ["Sun, 06 Nov 1994 08:49:37 GMT", "Sunday, 06-Nov-94 08:49:37 GMT", "Sun Nov  6 08:49:37 1994"]) {
      assert.equal(parseRetryAfter(date, now), 30, date);
    }
    assert.equal(parseRetryAfter("Sun, 06 Nov 1994 08:48:07 GMT", now), 0);
  });

  it("takes a header it can't read for an unbounded wait", () => {
    for (const value of ["soon", "1.5", "-1", ""]) {
      assert.equal(parseRetryAfter(value, now), Infinity, JSON.stringify(value));
    }
  });
});
