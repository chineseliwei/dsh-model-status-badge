/**
 * dsh-model-status-badge — Host half.
 *
 * Registers one read-only exact HTTP route:
 *
 *   GET /model-status-badge/api/models?provider=<id>
 *     -> { ok, provider, models: [{ id, inputModalities: ['text','image'] | null }] }
 *
 * Why this route exists: the client-visible model catalog
 * (`ModelCatalogModel` in dsh-api-session-controller) carries id/name/
 * description/reasoning/badge but NOT input modalities, so the browser cannot
 * tell an image-capable model from a text-only one. `llm.listModels()` does
 * expose `inputModalities`, but `llm` is a Host service. This route bridges
 * the two without copying credentials anywhere: it names a provider route the
 * browser already knows, and returns only public catalog metadata.
 *
 * Absent `inputModalities` means "unknown" (the adapter disclosed nothing);
 * an explicit array is authoritative, so `['text']` is a real negative.
 *
 * Route fencing is copied from dsh-model-connection-test so the two plugins
 * behave identically: loopback/declared-authority Host check, `sec-fetch-site`
 * cross-site refusal, Origin equality when present, the host's own request
 * gate when `connection` publishes one, and `no-store` JSON responses. An
 * absent Host or Origin is allowed because the Desktop build's proxy strips
 * both (#dsh-market #648).
 */

const ROUTE_MODELS = '/model-status-badge/api/models';
const MAX_PROVIDER_CHARS = 120;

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

/** Same-origin fence for the read route. */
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
 * Bundle entry. The route is registered only once both `webServer` and `llm`
 * are available, and its disposer owns route withdrawal.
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
      const modelsHandler = async (request, response) => {
        try {
          const connection = readConnection();
          const trustedHosts =
            Array.isArray(connection && connection.trustedHosts) ? connection.trustedHosts : [];
          if (!sameOrigin(request, trustedHosts)) {
            sendJson(response, 403, { ok: false, error: 'untrusted origin' });
            return;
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
              // A gate that throws has not admitted anything; fail closed.
              status = 403;
            }
            if (status !== undefined) {
              sendJson(response, status, {
                ok: false,
                error:
                  status === 401
                    ? 'DSH login required: reopen the URL dsh printed at startup'
                    : 'request refused by the host',
              });
              return;
            }
          }
          if (request.method !== 'GET') {
            response.writeHead(405, { allow: 'GET' });
            response.end();
            return;
          }
          const url = new URL(request.url || '/', 'http://localhost');
          const provider = url.searchParams.get('provider');
          if (typeof provider !== 'string' || provider.length === 0 || provider.length > MAX_PROVIDER_CHARS) {
            sendJson(response, 400, { ok: false, error: `provider must be 1..${MAX_PROVIDER_CHARS} characters` });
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
      const disposers = [webServer.register({ kind: 'exact', path: ROUTE_MODELS, handler: modelsHandler })];
      return () => {
        for (const dispose of disposers) {
          try {
            if (typeof dispose === 'function') dispose();
          } catch {
            // Route withdrawal must never mask the original teardown reason.
          }
        }
      };
    }, 'model-status-badge: model metadata route');
  });
}
