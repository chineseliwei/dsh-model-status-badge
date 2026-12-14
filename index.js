/**
 * dsh-model-status-badge — Host half (v2.0).
 *
 * Self-contained. v2.0 removed the `dsh-model-connection-test` peer
 * dependency: the connectivity probe that v1.x delegated to that plugin's
 * HTTP route is now implemented right here, against the same Host LLM service
 * the old dependency used. Everything else (the vision/metadata route, the
 * client badge UI, the AMD forwarding) is unchanged in behaviour.
 *
 * Two exact HTTP routes are registered on the harness web server:
 *
 *   POST /model-status-badge/api/test   probe one model (self-contained)
 *   GET  /model-status-badge/api/models  provider catalog modalities
 *
 * A probe streams one minimal chat completion through the harness LLM service
 * (`ctx.llm.stream`), which resolves stored credentials inside the Host
 * process. The browser never sees, holds, or sends any credential: it only
 * names a provider route and a model id. The verdict shape is identical to the
 * one v1.x consumed from dsh-model-connection-test, so the client unchanged:
 *
 *   { ok, code, message, totalMs, firstMs, timedOut, attempts, transient }
 *
 * A verdict may span several attempts: transient failure codes (the set the
 * agent loop itself retries — RATE_LIMIT, SERVER, TRANSPORT, EMPTY_RESPONSE)
 * are re-probed with a short backoff, TIMEOUT gets one extra attempt, and a
 * configuration failure (AUTH, MISSING_CREDENTIAL, NO_ADAPTER, …) stays final
 * on the first attempt. `transient` marks a final failure that a later retry
 * may clear, so the UI can say "unstable" instead of "broken".
 *
 * Route fencing is identical for both routes and mirrors dsh-market:
 * loopback/declared-authority Host check, `sec-fetch-site` cross-site refusal,
 * Origin equality when present, the host's own request gate when the
 * `connection` service publishes one, and a size-capped JSON body reader on
 * the POST. An absent Host or Origin is allowed, because the Desktop build's
 * proxy strips both (#dsh-market #648).
 */

const ROUTE_TEST = '/model-status-badge/api/test';
const ROUTE_MODELS = '/model-status-badge/api/models';

const MAX_BODY_BYTES = 4096;
const DEFAULT_TIMEOUT_MS = 60000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120000;
const DEFAULT_MAX_TOKENS = 16;
const MAX_MAX_TOKENS = 256;
const MAX_PROMPT_CHARS = 200;
const DEFAULT_PROMPT = 'ping';
const DEFAULT_RETRIES = 2;
const MAX_RETRIES = 4;
/** Backoff sleep before retry N+1, jittered; the last entry repeats. */
const RETRY_BACKOFF_MS = [400, 900, 1500, 2200];
/** Failure codes worth another attempt: the agent loop re-runs these too. */
const RETRY_CODES = new Set([
  'RATE_LIMIT',
  'SERVER',
  'TRANSPORT',
  'EMPTY_RESPONSE',
  'PROBE_ERROR',
  'NO_TERMINAL_CHUNK',
  'LLM_ERROR',
]);
/** Codes that get at most one extra attempt: a timeout already cost a full window. */
const RETRY_ONCE_CODES = new Set(['TIMEOUT']);
/** Final failures a later attempt may clear; the UI says "unstable", not "broken". */
const TRANSIENT_CODES = new Set([...RETRY_CODES, ...RETRY_ONCE_CODES, 'PI_AI_ERROR']);

/** Write a JSON payload with no-store caching. */
function sendJson(response, status, payload) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(payload));
}

/** Whether a `Host` header names a loopback authority. */
function loopbackAuthority(host) {
  if (typeof host !== 'string') return false;
  const lower = host.toLowerCase();
  const name = lower.startsWith('[') ? lower.slice(0, lower.indexOf(']') + 1) : lower.split(':')[0];
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}

/** Parse a bare `host[:port]` authority, or null. */
function parseAuthority(value) {
  try {
    const url = new URL(`http://${value}`);
    const canonical = url.port === '' ? url.hostname : `${url.hostname}:${url.port}`;
    return canonical === String(value).toLowerCase() ? url : null;
  } catch {
    return null;
  }
}

/** Whether a request authority is one of the deployment's declared ones. */
function trustedAuthority(host, trustedHosts) {
  const hostUrl = parseAuthority(host);
  if (hostUrl === null || !Array.isArray(trustedHosts)) return false;
  return trustedHosts.some((entry) => {
    const entryUrl = parseAuthority(entry);
    if (entryUrl === null) return false;
    return entryUrl.port === '' ? entryUrl.hostname === hostUrl.hostname : entryUrl.host === hostUrl.host;
  });
}

/** Same-origin fence. A cross-site page is refused, as is a rebinding page. */
function sameOrigin(request, trustedHosts) {
  const host = request.headers.host;
  if (host !== undefined && !loopbackAuthority(host) && !trustedAuthority(host, trustedHosts)) return false;
  if (request.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Read and parse a JSON request body, rejecting anything over `maxBytes`. */
async function readJsonBody(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error('request body too large');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Validate one probe request; returns { ok: true, value } or { ok: false, error }. */
function validateTarget(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const { provider, model } = body;
  if (typeof provider !== 'string' || provider.length === 0 || provider.length > 120) {
    return { ok: false, error: 'provider must be a non-empty string (<= 120 chars)' };
  }
  if (typeof model !== 'string' || model.length === 0 || model.length > 200) {
    return { ok: false, error: 'model must be a non-empty string (<= 200 chars)' };
  }
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (body.timeoutMs !== undefined) {
    if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs)) {
      return { ok: false, error: 'timeoutMs must be a number' };
    }
    timeoutMs = Math.min(Math.max(Math.round(body.timeoutMs), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
  }
  let maxTokens = DEFAULT_MAX_TOKENS;
  if (body.maxTokens !== undefined) {
    if (typeof body.maxTokens !== 'number' || !Number.isInteger(body.maxTokens) || body.maxTokens < 1) {
      return { ok: false, error: 'maxTokens must be a positive integer' };
    }
    maxTokens = Math.min(body.maxTokens, MAX_MAX_TOKENS);
  }
  let prompt = DEFAULT_PROMPT;
  if (body.prompt !== undefined) {
    if (typeof body.prompt !== 'string') return { ok: false, error: 'prompt must be a string' };
    prompt = body.prompt.slice(0, MAX_PROMPT_CHARS);
    if (prompt.length === 0) prompt = DEFAULT_PROMPT;
  }
  let retries = DEFAULT_RETRIES;
  if (body.retries !== undefined) {
    if (typeof body.retries !== 'number' || !Number.isInteger(body.retries) || body.retries < 0) {
      return { ok: false, error: 'retries must be a non-negative integer' };
    }
    retries = Math.min(body.retries, MAX_RETRIES);
  }
  return { ok: true, value: { provider, model, timeoutMs, maxTokens, prompt, retries } };
}

/**
 * One probe attempt: stream one minimal completion through the LLM service
 * and reduce it to a verdict. Only the terminal `type: 'finish'` chunk and its
 * `reason.kind`/`reason.failure` shape are read, so chunk-kind changes
 * upstream cannot break the probe.
 */
async function probeAttempt(llm, target) {
  const { provider, model, timeoutMs, maxTokens, prompt } = target;
  const started = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let firstMs;
  let chunks = 0;
  try {
    const stream = llm.stream({
      provider,
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal: controller.signal,
      maxTokens,
    });
    for await (const chunk of stream) {
      chunks += 1;
      if (
        firstMs === undefined
        && chunk
        && ['text-delta', 'reasoning-delta', 'tool-call-delta'].includes(chunk.type)
      ) firstMs = Date.now() - started;
      if (chunk && chunk.type === 'finish') {
        const reason = chunk.reason;
        const totalMs = Date.now() - started;
        if (reason && ['stop', 'max-tokens', 'tool-calls'].includes(reason.kind)) {
          return {
            ok: true,
            code: null,
            message: `stream completed with ${reason.kind} after ${chunks} chunk(s)`,
            finishReason: reason.kind,
            totalMs,
            firstMs,
            timedOut: false,
          };
        }
        const failure = reason && reason.failure;
        const code = timedOut
          ? 'TIMEOUT'
          : typeof (failure && failure.code) === 'string'
            ? failure.code
            : reason && reason.kind === 'aborted'
              ? 'ABORTED'
              : reason && reason.kind === 'error'
                ? 'LLM_ERROR'
                : 'UNEXPECTED_FINISH_REASON';
        const message =
          typeof (failure && failure.message) === 'string' && failure.message
            ? failure.message
            : reason && typeof reason.kind === 'string'
              ? `stream ended with ${reason.kind}`
              : `stream returned an invalid finish reason: ${JSON.stringify(reason)}`;
        return { ok: false, code, message, finishReason: reason && reason.kind, totalMs, firstMs, timedOut };
      }
    }
    return {
      ok: false,
      code: 'NO_TERMINAL_CHUNK',
      message: 'the model stream ended without its terminal finish chunk',
      totalMs: Date.now() - started,
      firstMs,
      timedOut: false,
    };
  } catch (error) {
    const code = timedOut
      ? 'TIMEOUT'
      : typeof (error && error.code) === 'string'
        ? error.code
        : 'PROBE_ERROR';
    const message = (error && typeof error.message === 'string' && error.message) || String(error);
    return { ok: false, code, message, totalMs: Date.now() - started, firstMs, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/** Wait out one jittered backoff step. */
function backoffDelay(attemptIndex) {
  const base = RETRY_BACKOFF_MS[Math.min(attemptIndex, RETRY_BACKOFF_MS.length - 1)];
  return new Promise((resolve) => setTimeout(resolve, base + Math.round(Math.random() * 200)));
}

/**
 * Probe one model with bounded retries. A configuration failure is final on
 * the first attempt; a transient failure is re-probed because the agent loop
 * retries those too, so one busy second on a relay must not read as an
 * unreachable model. The verdict adds `attempts` and `transient` on top of
 * one attempt's shape.
 */
async function probeModel(llm, target) {
  const attemptLimit = 1 + target.retries;
  const codes = [];
  let verdict;
  for (let attempt = 1; attempt <= attemptLimit; attempt += 1) {
    verdict = await probeAttempt(llm, target);
    if (verdict.ok) break;
    codes.push(verdict.code);
    const canRetry =
      RETRY_CODES.has(verdict.code) || (RETRY_ONCE_CODES.has(verdict.code) && attempt === 1);
    if (!canRetry || attempt >= attemptLimit) break;
    await backoffDelay(attempt - 1);
  }
  return {
    ...verdict,
    attempts: verdict.ok ? codes.length + 1 : codes.length,
    transient: verdict.ok !== true && TRANSIENT_CODES.has(verdict.code),
  };
}

/** Normalize one adapter model entry to the public shape. */
function toPublicModel(model) {
  return {
    id: typeof model?.id === 'string' ? model.id : '',
    inputModalities:
      Array.isArray(model?.inputModalities) && model.inputModalities.length > 0
        ? model.inputModalities.filter((m) => m === 'text' || m === 'image')
        : null,
  };
}

/**
 * Bundle entry. The routes are registered only once both `webServer` and
 * `llm` are available, and their disposers own route withdrawal.
 */
export function apply(ctx) {
  ctx.inject(['webServer', 'llm'], (hostCtx) => {
    hostCtx.effect(() => {
      const webServer = hostCtx.get('webServer');
      const llm = hostCtx.get('llm');
      // Read per request, not at mount: the connection service starts after
      // its own async init, so a mount-time read would freeze an empty fence.
      const readConnection = () => {
        try {
          return ctx.get('connection');
        } catch {
          return undefined;
        }
      };
      /** Shared fence: 403 on untrusted origin, 401/403 on host gate. */
      const guard = (request) => {
        const connection = readConnection();
        const trustedHosts =
          Array.isArray(connection && connection.trustedHosts) ? connection.trustedHosts : [];
        if (!sameOrigin(request, trustedHosts)) {
          return { status: 403, error: 'untrusted origin' };
        }
        const gate =
          connection && typeof connection.requestRejection === 'function'
            ? connection.requestRejection
            : undefined;
        if (gate !== undefined) {
          let status;
          try {
            status = gate.call(connection, request);
          } catch {
            status = 403;
          }
          if (status !== undefined) {
            return {
              status,
              error:
                status === 401
                  ? 'DSH login required: reopen the URL dsh printed at startup'
                  : 'request refused by the host',
            };
          }
        }
        return null;
      };
      const testHandler = async (request, response) => {
        try {
          const denied = guard(request);
          if (denied !== null) {
            sendJson(response, denied.status, { ok: false, error: denied.error });
            return;
          }
          if (request.method !== 'POST') {
            response.writeHead(405, { allow: 'POST' });
            response.end();
            return;
          }
          let body;
          try {
            body = await readJsonBody(request, MAX_BODY_BYTES);
          } catch {
            sendJson(response, 400, { ok: false, error: 'invalid JSON body' });
            return;
          }
          const validated = validateTarget(body);
          if (!validated.ok) {
            sendJson(response, 400, { ok: false, error: validated.error });
            return;
          }
          sendJson(response, 200, await probeModel(llm, validated.value));
        } catch (error) {
          sendJson(response, 500, {
            ok: false,
            error: (error && typeof error.message === 'string' && error.message) || 'internal error',
          });
        }
      };
      const modelsHandler = async (request, response) => {
        try {
          const denied = guard(request);
          if (denied !== null) {
            sendJson(response, denied.status, { ok: false, error: denied.error });
            return;
          }
          if (request.method !== 'GET') {
            response.writeHead(405, { allow: 'GET' });
            response.end();
            return;
          }
          const url = new URL(request.url || '/', 'http://localhost');
          const provider = url.searchParams.get('provider');
          if (typeof provider !== 'string' || provider.length === 0 || provider.length > 120) {
            sendJson(response, 400, { ok: false, error: 'provider must be 1..120 characters' });
            return;
          }
          const models = await llm.listModels(provider);
          sendJson(response, 200, {
            ok: true,
            provider,
            models: (Array.isArray(models) ? models : []).map(toPublicModel),
          });
        } catch (error) {
          sendJson(response, 502, {
            ok: false,
            error: (error && typeof error.message === 'string' && error.message) || 'model metadata unavailable',
          });
        }
      };
      const disposers = [
        webServer.register({ kind: 'exact', path: ROUTE_TEST, handler: testHandler }),
        webServer.register({ kind: 'exact', path: ROUTE_MODELS, handler: modelsHandler }),
      ];
      return () => {
        for (const dispose of disposers) {
          try {
            if (typeof dispose === 'function') dispose();
          } catch {
            // Route withdrawal must never mask the original teardown reason.
          }
        }
      };
    }, 'model-status-badge: http routes');
  });
}
