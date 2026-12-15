// SPDX-License-Identifier: BSD 2-Clause License
// Copyright (c) 2025-2026, Daily

import http from "http";
import https from "https";
import crypto from "crypto";
import * as core from "@actions/core";
import { formatSize } from "./build.js";

// Upload retry policy: a fixed number of attempts, each with a new presigned
// upload URL, separated by exponential backoff with full jitter.
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_CAP_MS = 10 * 1000;

// An attempt is abandoned once no data has moved for this long while it is
// connecting, sending the body, or reading the response. There is no limit on
// the total duration. A minute is the socket timeout the AWS SDKs use by
// default.
const DEFAULT_STALL_TIMEOUT_MS = 60 * 1000;

// Progress is counted when the kernel accepts the body's bytes. Once it has
// accepted the last one, up to a send buffer's worth can still be crossing the
// link, with nothing to show for it. Node can't see how much, so the wait for
// the response is this long plus an estimate of the time that queued tail
// needs (answerWaitMs), and the estimate is capped: after the body is handed
// over, the wait is at most 2 minutes.
const DEFAULT_RESPONSE_TIMEOUT_MS = 60 * 1000;
const DEFAULT_MAX_DRAIN_MS = 60 * 1000;
// The kernel send buffer assumed (Node can't ask the socket): the default
// ceiling of the buffer's automatic sizing on Linux and macOS.
const DEFAULT_SEND_BUFFER_BYTES = 4 * 1024 * 1024;
// The link speed assumed, in bytes per second, when the upload was too short
// to measure it: 128 kbit/s.
const DEFAULT_MIN_DRAIN_RATE = 16 * 1024;

// The longest an attempt waits for the API to issue an upload URL.
const DEFAULT_URL_REQUEST_TIMEOUT_MS = 30 * 1000;

// What the final error tells the user to do, by the kind of the last failure.
const ADVICE = {
  network: "Check the runner's network connection and re-run the job.",
  // A connection dropped while sending can also be storage refusing the
  // upload before reading all of it, which a re-run won't fix.
  networkOrRefused:
    "Check the runner's network connection and re-run the job. If it fails the same way, contact support.",
  busy: "The service is busy or briefly unavailable; wait a minute and re-run the job.",
  refused: "Re-run the job. If it fails the same way, contact support.",
};

// The body is handed to the socket in chunks of this size, and each chunk the
// socket accepts counts as progress.
const WRITE_CHUNK_SIZE = 64 * 1024;

// Only this much of an error response is kept, to read its error code.
const MAX_ERROR_BODY_BYTES = 64 * 1024;

// Storage error codes worth retrying even when the HTTP status is a 4xx.
const RETRYABLE_ERROR_CODES = new Set([
  "RequestTimeout",
  "SlowDown",
  "InternalError",
  "ServiceUnavailable",
  "ExpiredToken",
]);

const PHASE_CONNECTING = "connecting";
const PHASE_SENDING = "sending";
const PHASE_WAITING = "waiting for a response";
const PHASE_RESPONSE = "reading the response";

// Error codes and class names are logged only when they match these, so
// nothing else from an error can reach the log.
const SAFE_CODE = /^[A-Z][A-Z0-9_]*$/;
const SAFE_NAME = /^[A-Za-z]+$/;

/** Where an attempt was, for log lines: the phase, plus bytes while sending. */
function describePhase(phase, sentBytes, totalBytes) {
  return phase === PHASE_SENDING
    ? `${phase} (${formatSize(sentBytes)} of ${formatSize(totalBytes)} sent)`
    : phase;
}

/** The upload made no progress in time. */
class UploadStallError extends Error {
  constructor(phase, waitedMs, sentBytes, totalBytes) {
    const waited = formatSeconds(waitedMs);
    let message;
    if (phase === PHASE_WAITING) {
      message = `stalled while waiting for a response (no answer within ${waited} after the body was sent)`;
    } else if (phase === PHASE_SENDING) {
      message = `stalled while sending (no data moved for ${waited}, ${formatSize(sentBytes)} of ${formatSize(totalBytes)} sent)`;
    } else {
      message = `stalled while ${phase} (no data moved for ${waited})`;
    }
    super(message);
    this.name = "UploadStallError";
  }
}

/** The connection failed before a response arrived. Only the error code is kept. */
class UploadConnectionError extends Error {
  constructor(code, phase, sentBytes, totalBytes) {
    super(`connection error ${code} while ${describePhase(phase, sentBytes, totalBytes)}`);
    this.name = "UploadConnectionError";
    this.code = code;
    this.phase = phase;
  }
}

/** The API did not issue an upload URL in time. */
class UrlRequestTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`upload URL request failed: no answer within ${formatSeconds(timeoutMs)}`);
    this.name = "UrlRequestTimeoutError";
  }
}

/** Storage answered with a non-2xx status. Only the error code is kept. */
class UploadHttpError extends Error {
  constructor(status, code) {
    super(`HTTP ${status}${code ? ` ${code}` : ""}`);
    this.name = "UploadHttpError";
    this.status = status;
    this.code = code;
  }
}

/** The upload URL from the API is not an http(s) URL. */
class UploadUrlError extends Error {
  constructor() {
    super("invalid upload URL");
    this.name = "UploadUrlError";
  }
}

/**
 * Upload the build context, retrying transient failures.
 *
 * Every attempt asks `requestUploadTarget` for a new presigned upload, since a
 * presigned URL can stop working before its stated expiry. When that request
 * gets no answer within `urlRequestTimeoutMs`, a 5xx, or a 429, the attempt
 * fails and is retried like any other (after at least the 429's Retry-After).
 * Any other 4xx (bad key, unknown region), or a 429 asking for a longer wait
 * than the backoff cap or with a Retry-After that can't be read, is rethrown
 * as is.
 *
 * Log lines and errors name the failure (stall phase, HTTP status and error
 * code, or connection error code) and never include the upload URL, the
 * presigned fields, or the response body.
 *
 * @param {Buffer} tarball - Compressed build context
 * @param {(signal: AbortSignal) => Promise<{uploadId: string, uploadUrl: string, uploadFields: object}>} requestUploadTarget
 *   Throws an error with `status` set when the API answered with an error.
 *   `signal` is aborted when the request runs past its deadline; the request
 *   should then close its connection.
 * @param {object} [options] - Overrides for tests
 * @returns {Promise<object>} The upload target of the attempt that succeeded
 */
async function uploadBuildContext(tarball, requestUploadTarget, options = {}) {
  const {
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
    backoffCapMs = DEFAULT_BACKOFF_CAP_MS,
    random = Math.random,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    urlRequestTimeoutMs = DEFAULT_URL_REQUEST_TIMEOUT_MS,
    ...uploadOptions
  } = options;

  for (let attempt = 1; ; attempt++) {
    const startedAt = Date.now();
    let failure;
    let target;
    try {
      target = await withDeadline(requestUploadTarget, urlRequestTimeoutMs);
    } catch (error) {
      failure = describeUrlRequestFailure(error, backoffCapMs);
      if (!failure) throw error;
    }

    if (target) {
      const size = formatSize(tarball.length);
      core.info(
        attempt === 1
          ? `Uploading build context (${size})...`
          : `Uploading build context (${size}), attempt ${attempt} of ${maxAttempts}...`
      );
      try {
        await uploadToS3(tarball, target.uploadUrl, target.uploadFields, uploadOptions);
        return target;
      } catch (error) {
        failure = describeUploadFailure(error);
      }
    }

    const { label, retryable, advice } = failure;
    const failed = `Build context upload attempt ${attempt} of ${maxAttempts} failed after ${formatSeconds(Date.now() - startedAt)}: ${label}`;

    if (!retryable) {
      core.warning(`${failed} (not retryable)`);
      throw new Error(`Build context upload failed: ${label}. ${advice}`);
    }
    if (attempt >= maxAttempts) {
      core.warning(failed);
      throw new Error(`Build context upload failed after ${maxAttempts} attempts (last error: ${label}). ${advice}`);
    }

    const delayMs = Math.max(failure.retryAfterMs ?? 0, backoffDelay(attempt, { backoffBaseMs, backoffCapMs, random }));
    core.warning(`${failed}. Retrying in ${formatSeconds(delayMs)} with a new upload URL.`);
    await sleep(delayMs);
  }
}

/**
 * Delay before the attempt after `failedAttempt`: exponential backoff with
 * full jitter, so a uniform pick in [0, min(cap, base * 2^(n-1))).
 */
function backoffDelay(failedAttempt, { backoffBaseMs, backoffCapMs, random }) {
  const ceiling = Math.min(backoffCapMs, backoffBaseMs * 2 ** (failedAttempt - 1));
  return Math.floor(random() * ceiling);
}

/**
 * How long to wait for the response once the kernel has accepted the whole
 * body, `sendingMs` into the attempt: the response timeout plus an estimate of
 * the time the queued tail needs to go out, capped at `maxDrainMs`.
 *
 * At most `queued` bytes of the body can still be on this machine, and at most
 * that many can have gone straight into the buffers when the upload began. The
 * rest crossed the link during `sendingMs`. When that measured part is at least
 * as large as the tail, (total - queued) / sendingMs is a fair floor for the
 * link's speed, and the tail gets twice the time it needs at that speed (the
 * far end's buffers can take an early burst too, which flatters the measure);
 * that is at most 2 x sendingMs. With less to measure, `minDrainRate` stands in.
 */
function answerWaitMs({
  totalBytes,
  sendingMs,
  responseTimeoutMs = DEFAULT_RESPONSE_TIMEOUT_MS,
  sendBufferBytes = DEFAULT_SEND_BUFFER_BYTES,
  minDrainRate = DEFAULT_MIN_DRAIN_RATE,
  maxDrainMs = DEFAULT_MAX_DRAIN_MS,
}) {
  // Node calls a write's callback once the kernel has the bytes, so only the
  // kernel send buffer can still hold part of the body.
  const queued = Math.min(totalBytes, sendBufferBytes);
  const measured = totalBytes - queued;
  let drainMs;
  if (measured > 0 && measured >= queued && sendingMs > 0) {
    drainMs = (2 * queued) / (measured / sendingMs);
  } else {
    drainMs = (queued / minDrainRate) * 1000;
  }
  return responseTimeoutMs + Math.min(drainMs, maxDrainMs);
}

/**
 * Classify an upload failure. The label is safe to log: it is built from the
 * HTTP status, the storage error code, the attempt's phase, or a Node error
 * code or class name, and never from an error message. The advice is what the
 * final error tells the user to do when this is the last failure.
 *
 * @returns {{ label: string, retryable: boolean, advice: string }}
 */
function describeUploadFailure(error) {
  if (error instanceof UploadStallError) {
    return { label: error.message, retryable: true, advice: ADVICE.network };
  }
  if (error instanceof UploadConnectionError) {
    const advice = error.phase === PHASE_SENDING ? ADVICE.networkOrRefused : ADVICE.network;
    return { label: error.message, retryable: true, advice };
  }
  if (error instanceof UploadHttpError) {
    // A 3xx is not followed. Presigned URLs are regional and virtual-hosted,
    // which storage does not redirect, so a redirect means something is wrong
    // and it fails like any other 4xx.
    const retryable = error.status >= 500 || RETRYABLE_ERROR_CODES.has(error.code);
    let advice = ADVICE.refused;
    if (error.code === "RequestTimeout") advice = ADVICE.network; // storage saw the connection go quiet
    else if (retryable) advice = ADVICE.busy;
    return { label: error.message, retryable, advice };
  }
  if (error instanceof UploadUrlError) {
    return { label: error.message, retryable: false, advice: ADVICE.refused };
  }
  // Not a network error: a bug or something unforeseen. Retried, as the
  // attempt may still succeed, but not passed off as a connection problem.
  return { label: `unexpected error ${safeName(error)}`, retryable: true, advice: ADVICE.refused };
}

/**
 * Classify a failed upload URL request, or return null when it must end the
 * upload as is: a 4xx other than 429, or a 429 whose Retry-After is longer
 * than the backoff cap or can't be read.
 *
 * @returns {{ label: string, retryable: true, advice: string, retryAfterMs?: number } | null}
 */
function describeUrlRequestFailure(error, backoffCapMs) {
  if (error instanceof UrlRequestTimeoutError) {
    return { label: error.message, retryable: true, advice: ADVICE.network };
  }
  const status = error?.status;
  if (status === undefined) {
    const code = typeof error?.code === "string" && SAFE_CODE.test(error.code) ? error.code : safeName(error);
    return { label: `upload URL request failed: no answer (${code})`, retryable: true, advice: ADVICE.network };
  }
  const label = `upload URL request failed: HTTP ${status}`;
  if (status >= 500) {
    return { label, retryable: true, advice: ADVICE.busy };
  }
  if (status === 429) {
    const retryAfterSeconds = parseRetryAfter(error.retryAfter);
    if (retryAfterSeconds === undefined) return { label, retryable: true, advice: ADVICE.busy };
    const retryAfterMs = Math.ceil(retryAfterSeconds * 1000);
    if (retryAfterMs > backoffCapMs) return null;
    return { label, retryable: true, advice: ADVICE.busy, retryAfterMs };
  }
  return null;
}

/**
 * How long a Retry-After header asks to wait, in seconds, as a number of
 * seconds or as an HTTP-date. Undefined when there is no header, and Infinity
 * when there is one that can't be read: it could be asking for any wait.
 */
function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  // Date.parse takes almost anything that starts with a digit for a date, and
  // every HTTP-date starts with the day's name. It is always in GMT, and its
  // oldest form, which ends with the year, doesn't say so.
  let date = NaN;
  if (/^[A-Za-z]{3}/.test(text)) date = Date.parse(/\d{4}$/.test(text) ? `${text} GMT` : text);
  if (Number.isNaN(date)) return Infinity;
  return Math.max(0, (date - now) / 1000);
}

/**
 * Run `fn(signal)` and settle with its result, or abort `signal` and reject
 * with UrlRequestTimeoutError after `timeoutMs`. A result that arrives later
 * is dropped, but an error with an HTTP status that `fn` rejects with on the
 * abort is kept: the answer had begun, and its status decides.
 */
function withDeadline(fn, timeoutMs) {
  const controller = new AbortController();
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      // After whatever `fn` settles with on the abort itself.
      setImmediate(() => reject(new UrlRequestTimeoutError(timeoutMs)));
    }, timeoutMs);
    Promise.resolve()
      .then(() => fn(controller.signal))
      .then(
        (result) => {
          clearTimeout(timer);
          if (!timedOut) resolve(result);
        },
        (error) => {
          clearTimeout(timer);
          if (!timedOut || error?.status !== undefined) reject(error);
        }
      );
  });
}

function safeName(error) {
  return typeof error?.name === "string" && SAFE_NAME.test(error.name) ? error.name : "Error";
}

/**
 * Extract the error code from a storage XML error body
 * (`<Error><Code>SlowDown</Code>...`). Nothing else from the body is used.
 */
function parseErrorCode(body) {
  const match = /<Code>(\w{1,64})<\/Code>/.exec(body.toString("utf-8"));
  return match ? match[1] : undefined;
}

/**
 * Encode presigned fields and the tarball as multipart/form-data with a known
 * length. Storage rejects a presigned POST without Content-Length (411
 * MissingContentLength), so the body is never sent chunked.
 */
function encodeMultipart(fields) {
  const boundary = `----PipecatCloudBoundary${crypto.randomBytes(16).toString("hex")}`;
  // Same escaping and line break normalization as the WHATWG FormData encoder.
  const escapeName = (name) =>
    name.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
  const normalize = (value) => value.replace(/\r\n|\r|\n/g, "\r\n");

  let head = "";
  for (const [name, value] of Object.entries(fields)) {
    head +=
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${escapeName(normalize(name))}"\r\n\r\n` +
      `${normalize(String(value))}\r\n`;
  }
  // The file must be the last field of a presigned POST.
  head +=
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="context.tar.gz"\r\n` +
    `Content-Type: application/gzip\r\n\r\n`;

  return {
    boundary,
    head: Buffer.from(head, "utf-8"),
    tail: Buffer.from(`\r\n--${boundary}--\r\n`, "utf-8"),
  };
}

/**
 * Upload the tarball once with a presigned POST.
 *
 * The attempt fails with an UploadStallError when no data moves for
 * `stallTimeoutMs` while connecting, sending, or reading the response, or when
 * no response arrives within `answerWaitMs` of the kernel accepting the whole
 * body.
 *
 * @param {Buffer} tarball - Compressed tarball
 * @param {string} uploadUrl - Presigned upload URL
 * @param {object} uploadFields - Presigned form fields
 * @param {object} [options] - Timeouts (see the defaults above); `agentOptions`
 *   are passed to the connection's Agent (tests use it for a CA)
 * @returns {Promise<void>}
 */
function uploadToS3(tarball, uploadUrl, uploadFields, options = {}) {
  const {
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    responseTimeoutMs = DEFAULT_RESPONSE_TIMEOUT_MS,
    sendBufferBytes = DEFAULT_SEND_BUFFER_BYTES,
    minDrainRate = DEFAULT_MIN_DRAIN_RATE,
    maxDrainMs = DEFAULT_MAX_DRAIN_MS,
    agentOptions = {},
  } = options;

  let url;
  try {
    url = new URL(uploadUrl);
  } catch {
    return Promise.reject(new UploadUrlError());
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return Promise.reject(new UploadUrlError());
  }
  const secure = url.protocol === "https:";

  // Presigned fields first, then Content-Type if the API didn't sign one.
  const fields = { ...uploadFields };
  if (!fields["Content-Type"]) {
    fields["Content-Type"] = "application/gzip";
  }
  const { boundary, head, tail } = encodeMultipart(fields);
  const totalBytes = head.length + tarball.length + tail.length;

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let settled = false;
    let phase = PHASE_CONNECTING;
    let sentBytes = 0;
    let status;
    const responseChunks = [];
    let responseBytes = 0;

    // One timer at a time: a stall timer that progress pushes back, or, while
    // waiting for the response, a fixed deadline.
    let timerMs = stallTimeoutMs;
    let timer = setTimeout(onTimeout, timerMs);
    const arm = (ms) => {
      clearTimeout(timer);
      timerMs = ms;
      timer = setTimeout(onTimeout, ms);
    };
    const progress = () => {
      if (!settled && phase !== PHASE_WAITING) timer.refresh();
    };

    let req;
    function settle(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Close the connection whatever the outcome; a new attempt opens a new one.
      req?.destroy();
      if (error) reject(error);
      else resolve();
    }

    const httpError = () => new UploadHttpError(status, parseErrorCode(Buffer.concat(responseChunks)));

    function onTimeout() {
      // Once a status has arrived, report it rather than the stall.
      if (status !== undefined) settle(httpError());
      else settle(new UploadStallError(phase, timerMs, sentBytes, totalBytes));
    }

    // Network errors carry a Node error code; report the code and where the
    // attempt was. Anything else is passed on as an unexpected error.
    function onError(error) {
      if (status !== undefined) {
        settle(httpError());
      } else if (typeof error?.code === "string" && SAFE_CODE.test(error.code)) {
        settle(new UploadConnectionError(error.code, phase, sentBytes, totalBytes));
      } else {
        settle(error);
      }
    }

    try {
      req = (secure ? https : http).request(url, {
        method: "POST",
        // A dedicated connection per attempt, never a pooled one. proxyEnv
        // follows Node's own decision to use the proxy environment variables
        // (NODE_USE_ENV_PROXY or --use-env-proxy), as fetch does; it is
        // undefined where Node has no such support, and then ignored.
        agent: new (secure ? https : http).Agent({
          keepAlive: false,
          proxyEnv: (secure ? https : http).globalAgent.options?.proxyEnv,
          ...agentOptions,
        }),
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(totalBytes),
          "User-Agent": "pipecat-cloud-deploy-action",
        },
      });
    } catch (error) {
      settle(error);
      return;
    }

    req.on("socket", (socket) => {
      socket.once("lookup", progress);
      socket.once("connect", () => {
        progress();
        if (!secure) phase = PHASE_SENDING;
      });
      if (secure) {
        socket.once("secureConnect", () => {
          progress();
          phase = PHASE_SENDING;
        });
      }
    });

    req.on("response", (res) => {
      status = res.statusCode;
      phase = PHASE_RESPONSE;
      arm(stallTimeoutMs);
      if (status >= 200 && status < 300) {
        res.resume();
        settle();
        return;
      }
      res.on("data", (chunk) => {
        progress();
        if (responseBytes < MAX_ERROR_BODY_BYTES) {
          responseChunks.push(chunk);
          responseBytes += chunk.length;
        }
      });
      res.on("end", () => settle(httpError()));
      // A response cut short still has a status worth reporting.
      res.on("error", () => settle(httpError()));
      res.on("close", () => settle(httpError()));
    });

    req.on("error", onError);
    req.on("close", () => {
      const error = new Error("connection closed");
      error.code = "ECONNRESET";
      onError(error);
    });

    writeBody().catch((error) => settle(error));

    async function writeBody() {
      for (const part of [head, tarball, tail]) {
        for (let offset = 0; offset < part.length; offset += WRITE_CHUNK_SIZE) {
          // Stop once the attempt is over or storage has already answered.
          if (settled || req.destroyed || status !== undefined) return;
          const chunk = part.subarray(offset, offset + WRITE_CHUNK_SIZE);
          const accepted = req.write(chunk, (error) => {
            if (error || settled) return;
            sentBytes += chunk.length;
            progress();
            // Bytes went out, so the connection is up, even if its connect
            // event came before this request could listen for it.
            if (phase === PHASE_CONNECTING) phase = PHASE_SENDING;
            if (sentBytes === totalBytes && phase === PHASE_SENDING) {
              phase = PHASE_WAITING;
              const waitMs = answerWaitMs({
                totalBytes,
                sendingMs: Date.now() - startedAt,
                responseTimeoutMs,
                sendBufferBytes,
                minDrainRate,
                maxDrainMs,
              });
              arm(Math.ceil(waitMs));
            }
          });
          if (!accepted) await drained(req);
        }
      }
      if (!settled && !req.destroyed && status === undefined) req.end();
    }
  });
}

/** Resolve when the request can take more data or has closed. */
function drained(req) {
  return new Promise((resolve) => {
    const done = () => {
      req.off("drain", done);
      req.off("close", done);
      resolve();
    };
    req.on("drain", done);
    req.on("close", done);
  });
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

export {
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
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_STALL_TIMEOUT_MS,
};
