/**
 * dsh-model-status-badge — Client half (Web).
 *
 * Adds two indicators to every row of the composer's model dropdown:
 * connectivity (from `dsh-model-connection-test`'s probe route) and vision
 * capability (from this plugin's Host metadata route).
 *
 * ## Why this shadows the slot instead of composing with it
 * `conversation.input.model.label` is a `single` slot: the renderer renders
 * only the lowest-priority registration, and the owner's `fallback` applies
 * only when nothing registered at all. So a second contributor necessarily
 * replaces the first one's output — there is no additive mode.
 *
 * `dsh-amd-model-load` already sits there at priority -1 drawing the AMD load
 * chip. The user's hard constraint is that its chip keeps working exactly as
 * before. Re-implementing it here would fork its behaviour (withdrawn hint,
 * 1017 re-render, tooltip, polling) and drift as soon as either plugin
 * updates.
 *
 * So this plugin registers at priority -2 and acts as a pure FORWARDER: it
 * finds the sibling registration it displaced and renders that plugin's own
 * component with the props the renderer would have passed it. The displaced
 * component keeps total ownership of its markup; we only append our badges
 * after it.
 *
 * Lookup uses `slots.entriesOf` (the raw full view), NOT `entriesOfSlot` —
 * the latter returns only the winner of each cell, which for a `single` slot
 * is this entry itself.
 *
 * If the lookup fails for any reason — sibling absent, entry shape changed,
 * its inject() throwing — we degrade to `model.name`, which is what the
 * owner's fallback shows. A badge must never blank a row.
 *
 * ## Why modality data comes from the Host
 * The client catalog (`ModelCatalogModel`) carries no input modalities, so
 * "is this a vision model" cannot be answered in the browser. The Host route
 * `GET /model-status-badge/api/models` returns `inputModalities` per model
 * from `llm.listModels()`. Results are cached per provider with a TTL and
 * never fetched during render: the row can re-render over a hundred times a
 * second while the menu is open.
 */

window.__ModuleLoader__.load({
  id: 'dsh-model-status-badge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'dsh-model-status-badge';
    const SLOT = 'conversation.input.model.label';
    const ENTRY_ID = 'model-status-badge';
    /** Lower than dsh-amd-model-load's -1 so this entry is the one rendered. */
    const ENTRY_PRIORITY = -2;

    const AMD_PROVIDER_ID = 'amd';
    const AMD_ENTRY_ID = 'dsh-amd-model-load.modelrow';
    const PLACEMENT_OPTION = 'option';

    // v2.0: connectivity probing moved in-house. `model-status-badge/api/test`
    // is implemented by this plugin's own Host half (same verdict shape the
    // v1.x client consumed from dsh-model-connection-test), so the browser
    // needs no peer plugin any more.
    const ROUTE_TEST = 'model-status-badge/api/test';
    const ROUTE_MODELS = 'model-status-badge/api/models';

    /** Probes are slow end-to-end; run few at a time so the menu stays snappy. */
    const PROBE_CONCURRENCY = 3;
    const PROBE_TTL_MS = 5 * 60_000;
    /**
     * The probe route budgets its own work: `timeoutMs` bounds ONE attempt and
     * `retries` adds more after it, so the server's worst case is
     * `(1 + retries) * timeoutMs + backoff`. Left to its defaults that is
     * 3 * 60s ≈ 182s — far beyond any client patience, and a client that gives
     * up first can never store a verdict, so the row would sit on "checking"
     * until the next TTL expires. We therefore state the budget explicitly and
     * keep our own ceiling comfortably above the resulting server bound
     * (10s + 10s + ~1.7s backoff ≈ 22s).
     */
    const PROBE_ATTEMPT_TIMEOUT_MS = 10_000;
    const PROBE_RETRIES = 1;
    const PROBE_TIMEOUT_MS = 30_000;
    /** Catalog metadata changes only on reload; cache it far longer. */
    const MODELS_TTL_MS = 10 * 60_000;
    const MODELS_TIMEOUT_MS = 8_000;

    // #region dictionaries
    // Values must be flat strings: the locale registry indexes them by key and
    // substitutes {name} placeholders. Structured copy lives in locale/*.json.
    const zh = {
      checking: '检测中',
      ok: '已连通',
      warn: '不稳定',
      fail: '失败',
      vision: '视觉',
      visionTitle: '支持图片输入',
      okTitle: '已连通',
      warnTitle: '不稳定',
      failTitle: '失败',
      firstToken: '首字',
      total: '总耗时',
      recheckHint: '点击立即重新检测',
    };
    const en = {
      checking: 'checking',
      ok: 'connected',
      warn: 'unstable',
      fail: 'failed',
      vision: 'vision',
      visionTitle: 'Accepts image input',
      okTitle: 'Connected',
      warnTitle: 'Unstable',
      failTitle: 'Failed',
      firstToken: 'first',
      total: 'total',
      recheckHint: 'Tap to re-check now',
    };
    // #endregion

    /** Same-origin path the way the sibling plugins build it. */
    function apiPath(relative) {
      if (typeof document === 'undefined') return `/${relative}`;
      try {
        return new URL(relative, document.baseURI).pathname;
      } catch {
        return `/${relative}`;
      }
    }

    function fmtMs(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
      return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
    }

    function pairKey(providerId, modelId) {
      return `${providerId}::${modelId}`;
    }

    function str(value) {
      return typeof value === 'string' ? value : '';
    }

    // #region external store
    // One tiny observable backs every row. Readers pull from the maps
    // directly and use a monotonic revision as the change signal, so a
    // re-render compares two numbers instead of deep structures.

    const listeners = new Set();
    const connectivity = new Map(); // key -> { status, code, message, firstMs, totalMs, at }
    const modalities = new Map(); // providerId -> { byModel: Map<id, string[]|null>, at }
    const inflightProbe = new Set();
    /** Subset actually executing, used to decide who may show "checking". */
    const runningProbe = new Set();
    /** Rows with a manual re-check in flight; their badge shows "checking". */
    const rechecking = new Set();
    const attempts = new Map(); // key -> when the last probe started (success OR failure)
    const modalityAttempts = new Map(); // providerId -> when the last table fetch started
    const probeQueue = [];
    let probeRunning = 0;
    const inflightModels = new Map(); // providerId -> Promise

    let revision = 0;

    function subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }

    function getRevision() {
      return revision;
    }

    function publish() {
      revision += 1;
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          // One broken subscriber must not stop the others.
        }
      }
    }

    function readConnectivity(key) {
      return connectivity.get(key);
    }

    /** undefined = unknown (no badge); true/false = disclosed capability. */
    function readVision(providerId, modelId) {
      const entry = modalities.get(providerId);
      if (entry === undefined) return undefined;
      const list = entry.byModel.get(modelId);
      if (!Array.isArray(list)) return undefined;
      return list.includes('image');
    }

    function writeConnectivity(key, verdict) {
      const previous = connectivity.get(key);
      connectivity.set(key, verdict);
      if (previous === undefined || previous.status !== verdict.status || previous.code !== verdict.code) {
        publish();
      }
    }

    function writeModalities(providerId, byModel) {
      const previous = modalities.get(providerId);
      let same = previous !== undefined && previous.byModel.size === byModel.size;
      if (same) {
        for (const [id, list] of byModel) {
          const old = previous.byModel.get(id);
          const oldImage = Array.isArray(old) && old.includes('image');
          const newImage = Array.isArray(list) && list.includes('image');
          if (oldImage !== newImage) {
            same = false;
            break;
          }
        }
      }
      modalities.set(providerId, { byModel, at: Date.now() });
      if (!same) publish();
    }

    /** Unconditional store subscription; safe to call in every branch. */
    function useStore() {
      const useSync = React.useSyncExternalStore;
      if (typeof useSync === 'function') {
        // React 18 path: the revision primitive is the honest snapshot.
        useSync(subscribe, getRevision, getRevision);
        return;
      }
      // Older runtimes: a local tick driven by the same subscription.
      const [, bump] = React.useReducer((n) => n + 1, 0);
      React.useEffect(() => subscribe(bump), []);
    }
    // #endregion

    // #region probes

    async function fetchConnectivity(providerId, modelId) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller !== null ? setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS) : null;
      try {
        const response = await fetch(apiPath(ROUTE_TEST), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          // Bounded server work; see PROBE_ATTEMPT_TIMEOUT_MS for why the
          // defaults are unusable here.
          body: JSON.stringify({
            provider: providerId,
            model: modelId,
            timeoutMs: PROBE_ATTEMPT_TIMEOUT_MS,
            retries: PROBE_RETRIES,
          }),
          signal: controller !== null ? controller.signal : undefined,
        });
        if (!response.ok) return undefined; // endpoint missing or refused: stay silent
        const payload = await response.json();
        if (payload === null || typeof payload !== 'object') return undefined;
        if (payload.ok === true) {
          return {
            status: 'ok',
            code: '',
            message: '',
            firstMs: typeof payload.firstMs === 'number' ? payload.firstMs : undefined,
            totalMs: typeof payload.totalMs === 'number' ? payload.totalMs : undefined,
          };
        }
        return {
          status: payload.transient === true ? 'warn' : 'fail',
          code: str(payload.code),
          message: str(payload.message),
        };
      } catch {
        // Transport failure says nothing about the model, so it is not a verdict.
        return undefined;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }

    function pumpProbes() {
      while (probeRunning < PROBE_CONCURRENCY && probeQueue.length > 0) {
        const job = probeQueue.shift();
        probeRunning += 1;
        job().finally(() => {
          probeRunning -= 1;
          pumpProbes();
        });
      }
    }

    /** Probe once per model, at most once per TTL, three at a time. */
    function ensureProbe(providerId, modelId, force) {
      if (providerId === '' || modelId === '') return;
      const key = pairKey(providerId, modelId);
      if (inflightProbe.has(key)) return;
      if (!force) {
        const cached = connectivity.get(key);
        if (cached !== undefined && Date.now() - cached.at < PROBE_TTL_MS) return;
        // A transport failure leaves no verdict, so `connectivity` never suppresses
        // the retry. Rate-limit on the attempt itself, otherwise every render tick
        // (the slot re-renders on each keystroke) would fire another probe.
        const attempt = attempts.get(key);
        if (attempt !== undefined && Date.now() - attempt < PROBE_TTL_MS) return;
      }
      attempts.set(key, Date.now());
      // `inflightProbe` is the enqueue-time dedupe key; `runningProbe` is the
      // narrower "this row is being probed right now" set. Only the latter may
      // show "checking", or every queued row would claim to be probing while
      // just three of them actually are.
      inflightProbe.add(key);
      let settle;
      const promise = new Promise((resolve) => {
        settle = resolve;
      });
      const job = async () => {
        runningProbe.add(key);
        publish();
        try {
          const verdict = await fetchConnectivity(providerId, modelId);
          if (verdict !== undefined) writeConnectivity(key, { ...verdict, at: Date.now() });
        } finally {
          runningProbe.delete(key);
          inflightProbe.delete(key);
          publish();
        }
      };
      probeQueue.push(async () => {
        try {
          await job();
        } finally {
          settle();
        }
      });
      pumpProbes();
      return promise;
    }

    async function fetchModalities(providerId) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller !== null ? setTimeout(() => controller.abort(), MODELS_TIMEOUT_MS) : null;
      try {
        const target = `${apiPath(ROUTE_MODELS)}?provider=${encodeURIComponent(providerId)}`;
        const response = await fetch(target, { signal: controller !== null ? controller.signal : undefined });
        if (!response.ok) return undefined;
        const payload = await response.json();
        if (payload === null || typeof payload !== 'object' || payload.ok !== true) return undefined;
        const byModel = new Map();
        for (const model of Array.isArray(payload.models) ? payload.models : []) {
          if (model === null || typeof model !== 'object') continue;
          const id = str(model.id);
          if (id === '') continue;
          byModel.set(id, Array.isArray(model.inputModalities) ? model.inputModalities : null);
        }
        return byModel;
      } catch {
        return undefined;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }

    /** Load one provider's modality table once per TTL. */
    function ensureModalities(providerId) {
      if (providerId === '') return;
      const cached = modalities.get(providerId);
      if (cached !== undefined && Date.now() - cached.at < MODELS_TTL_MS) return;
      if (inflightModels.has(providerId)) return;
      // Same reason as ensureProbe: a failed fetch caches nothing, so without
      // an attempt stamp every render would retry the endpoint.
      const attempt = modalityAttempts.get(providerId);
      if (attempt !== undefined && Date.now() - attempt < MODELS_TTL_MS) return;
      modalityAttempts.set(providerId, Date.now());
      const job = fetchModalities(providerId)
        .then((byModel) => {
          if (byModel !== undefined) writeModalities(providerId, byModel);
        })
        .catch(() => {})
        .finally(() => {
          inflightModels.delete(providerId);
        });
      inflightModels.set(providerId, job);
    }
    // #endregion

    // #region delegation

    /**
     * Find the registration this entry displaced.
     *
     * `slots.entriesOf` is the raw full view in registration order, so it
     * still lists the shadowed siblings. We drop our own entry and pick the
     * most specific candidate: AMD's row component when present (identified by
     * its entry id, else by its -1 priority), otherwise the first other
     * contributor.
     */
    function pickDelegate(slots) {
      let entries;
      try {
        if (typeof slots.entriesOf === 'function') entries = slots.entriesOf(SLOT);
        else if (typeof slots.entries === 'function') entries = slots.entries(SLOT);
        else return undefined;
      } catch {
        return undefined;
      }
      if (!Array.isArray(entries) || entries.length === 0) return undefined;

      const usable = entries.filter((entry) => {
        if (entry === undefined || entry === null) return false;
        const component = entry.component;
        if (component === null || (typeof component !== 'function' && typeof component !== 'object')) return false;
        const id = entry.options && entry.options.id;
        return id !== ENTRY_ID;
      });
      if (usable.length === 0) return undefined;

      const amd = usable.find((entry) => {
        const options = entry.options;
        if (options === undefined || options === null) return false;
        return options.id === AMD_ENTRY_ID || options.priority === -1;
      });
      return { amd, fallback: usable[0] };
    }

    function stillLive(slots, entry) {
      try {
        return typeof slots.isLive !== 'function' || slots.isLive(entry) !== false;
      } catch {
        return true;
      }
    }

    /**
     * Render a foreign registration the way the renderer would: its own
     * component, its own injected props, then the owner props on top. A
     * throwing `inject()` degrades to owner props alone rather than blanking
     * the row.
     */
    function renderDelegate(entry, ownerProps) {
      const Component = entry.component;
      let injected;
      if (typeof entry.inject === 'function') {
        try {
          const produced = entry.inject();
          if (produced !== null && typeof produced === 'object') injected = produced;
        } catch {
          injected = undefined;
        }
      }
      const props = injected === undefined ? ownerProps : { ...injected, ...ownerProps };
      return h(Component, props);
    }
    // #endregion

    // #region badges

    const CHIP_STYLE = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      height: '18px',
      padding: '0 6px',
      borderRadius: '999px',
      lineHeight: '18px',
      verticalAlign: 'middle',
      whiteSpace: 'nowrap',
      marginLeft: '6px',
      flex: 'none',
      background: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.10))',
      boxShadow: 'inset 0 0 0 1px var(--dsw-alias-border-l2, rgba(127,127,127,0.22))',
    };

    const CHIP_TEXT_STYLE = {
      fontSize: '11px',
      fontWeight: 600,
      lineHeight: '18px',
      fontVariantNumeric: 'tabular-nums',
    };

    const ACCENT = {
      ok: '#15803d',
      warn: '#b45309',
      fail: '#dc2626',
      checking: '#6b7280',
      vision: '#2563eb',
    };

    function accentColor(accent) {
      return `color-mix(in srgb, ${accent} 70%, currentColor)`;
    }

    /** Shape carries the state even where colour is unavailable. */
    function dotShape(status) {
      if (status === 'ok') return 'circle';
      if (status === 'warn') return 'half';
      if (status === 'fail') return 'square';
      return 'dashed';
    }

    function dotStyle(accent, shape) {
      const mixed = accentColor(accent);
      const base = { flex: 'none', width: '6px', height: '6px' };
      if (shape === 'square') return { ...base, borderRadius: '2px', background: mixed };
      if (shape === 'dashed') {
        return {
          ...base,
          borderRadius: '50%',
          background: 'transparent',
          border: `1px dashed ${mixed}`,
          boxSizing: 'border-box',
        };
      }
      if (shape === 'half') {
        return {
          ...base,
          borderRadius: '50%',
          background: `linear-gradient(to top, ${mixed} 50%, transparent 50%)`,
          boxShadow: `inset 0 0 0 1px ${mixed}`,
        };
      }
      return { ...base, borderRadius: '50%', background: mixed };
    }

    function chipStyle(accent) {
      return { ...CHIP_STYLE, color: accentColor(accent) };
    }

    function titleFor(status, t, verdict) {
      if (verdict === undefined) return t('checking');
      if (status === 'ok') {
        const parts = [];
        if (typeof verdict.firstMs === 'number') parts.push(`${t('firstToken')} ${fmtMs(verdict.firstMs)}`);
        if (typeof verdict.totalMs === 'number') parts.push(`${t('total')} ${fmtMs(verdict.totalMs)}`);
        const suffix = parts.filter((part) => part !== '').join(' · ');
        return suffix === '' ? t('okTitle') : `${t('okTitle')} · ${suffix}`;
      }
      if (status === 'warn') return verdict.code === '' ? t('warnTitle') : `${t('warnTitle')} · ${verdict.code}`;
      if (status === 'fail') {
        const detail = verdict.message !== '' ? verdict.message : verdict.code;
        return detail === '' ? t('failTitle') : `${t('failTitle')} · ${detail}`;
      }
      return t('checking');
    }

    /**
     * A badge doubles as a manual re-check button. The row button underneath
     * also listens for clicks — and because React 18 attaches its synthetic
     * handlers at the root container, a stopPropagation() inside a React
     * onClick fires far too late to stop a native listener on an ancestor
     * (the row). So the tap is intercepted with a NATIVE capture-phase
     * listener on the badge itself: capture runs before the event ever
     * reaches the row button, and stopping it there means the row never
     * sees the click. Enter/Space get the same treatment through keydown,
     * which the row does not act on but we still keep off the ancestors.
     */
    function ConnectivityBadge({ status, verdict, t, onRecheck }) {
      // No status means nothing is known yet: stay silent rather than paint a
      // grey pill on every row of a 40-model menu before any probe has run.
      if (!status) return null;
      const accent = ACCENT[status] || ACCENT.checking;
      const title = titleFor(status, t, verdict);
      const interactive = typeof onRecheck === 'function';

      const hostRef = React.useRef(null);
      React.useEffect(() => {
        const el = hostRef.current;
        if (!interactive || el === null) return;
        const fire = (event) => {
          event.preventDefault();
          event.stopPropagation();
          onRecheck();
        };
        const onKey = (event) => {
          if (event.key === 'Enter' || event.key === ' ') fire(event);
        };
        // capture:true => runs on the way DOWN, before the row button's bubble
        // listener. This is the only reliable place to cut the event off.
        el.addEventListener('click', fire, true);
        el.addEventListener('keydown', onKey);
        return () => {
          // Both listeners must be removed: the component re-runs this effect
          // on every render (onRecheck is a fresh closure), so a leaked keydown
          // would pile up one handler per render.
          el.removeEventListener('click', fire, true);
          el.removeEventListener('keydown', onKey);
        };
      }, [interactive, onRecheck]);

      const props = { role: 'img', title, 'aria-label': title, style: chipStyle(accent) };
      if (interactive) {
        props.ref = hostRef;
        props.title = `${title} · ${t('recheckHint')}`;
        props['aria-label'] = `${title} · ${t('recheckHint')}`;
        props.role = 'button';
        props.tabIndex = 0;
        props.style = {
          ...props.style,
          cursor: 'pointer',
          // Mobile: a long-press on selectable text opens the copy menu and
          // eats the tap, so the badge text must be inert to selection.
          userSelect: 'none',
          WebkitUserSelect: 'none',
          WebkitTouchCallout: 'none',
        };
      }
      return h(
        'span',
        props,
        h('span', { 'aria-hidden': true, style: dotStyle(accent, dotShape(status)) }),
        h('span', { style: CHIP_TEXT_STYLE }, t(status)),
      );
    }

    function VisionBadge({ t }) {
      return h(
        'span',
        {
          role: 'img',
          title: t('visionTitle'),
          'aria-label': t('visionTitle'),
          style: chipStyle(ACCENT.vision),
        },
        h(
          'svg',
          {
            viewBox: '0 0 16 16',
            width: 10,
            height: 10,
            'aria-hidden': true,
            focusable: 'false',
            style: { flex: 'none', display: 'block' },
          },
          h('path', {
            d: 'M8 3.2c-3 0-5.3 2.2-6.2 4.8.9 2.6 3.2 4.8 6.2 4.8s5.3-2.2 6.2-4.8C13.3 5.4 11 3.2 8 3.2Z',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.2,
            strokeLinejoin: 'round',
          }),
          h('circle', { cx: 8, cy: 8, r: 2, fill: 'currentColor' }),
        ),
        h('span', { style: CHIP_TEXT_STYLE }, t('vision')),
      );
    }
    // #endregion

    /**
     * Slot component. The renderer passes the owner props
     * {provider, model, placement, selected}; `inject` adds {slots, t}.
     */
    function ModelLabel(props) {
      const provider = props.provider;
      const model = props.model;
      const isOption = props.placement === PLACEMENT_OPTION;
      const providerId = provider !== null && typeof provider === 'object' ? str(provider.id) : '';
      const modelId = model !== null && typeof model === 'object' ? str(model.id) : '';

      // Hooks run unconditionally, before any branch: the same component
      // instance flips between placements, so a conditional hook would crash.
      useStore();
      // The dependency list cannot carry the verdict: when a cached verdict
      // ages past its TTL the ids stay identical, so this effect would never
      // re-run and the row would sit on "checking" forever. Both loaders are
      // idempotent and self-throttling, so re-arming on each store bump is
      // cheap; they decide for themselves whether anything may fire.
      const revision = getRevision();
      React.useEffect(() => {
        if (!isOption) return;
        ensureProbe(providerId, modelId);
        ensureModalities(providerId);
      }, [isOption, providerId, modelId, revision]);

      // An idle row produces no store traffic, so nothing would re-arm it once
      // its verdict expires. One timeout per TTL covers that without polling.
      React.useEffect(() => {
        if (!isOption) return;
        const timer = setTimeout(() => {
          ensureProbe(providerId, modelId);
          ensureModalities(providerId);
        }, PROBE_TTL_MS + 1000);
        return () => clearTimeout(timer);
      }, [isOption, providerId, modelId, revision]);

      const t = props.t;
      const slots = props.slots;

      // Resolve the displaced registration lazily so late registration works.
      let delegate;
      try {
        delegate = pickDelegate(slots);
      } catch {
        delegate = undefined;
      }

      // AMD rows keep AMD's own renderer, whatever it does.
      let chosen;
      if (delegate !== undefined) {
        chosen =
          providerId === AMD_PROVIDER_ID && delegate.amd !== undefined && stillLive(slots, delegate.amd)
            ? delegate.amd
            : stillLive(slots, delegate.fallback)
              ? delegate.fallback
              : undefined;
      }

      const modelName = model !== null && typeof model === 'object' ? str(model.name) : '';

      // Degrade to the plain name rather than to nothing: this entry replaced
      // the owner's fallback, so rendering null would blank the row.
      let base;
      if (chosen === undefined) {
        base = modelName;
      } else {
        try {
          base = renderDelegate(chosen, props);
        } catch {
          base = modelName;
        }
      }

      if (!isOption) return base;

      const key = pairKey(providerId, modelId);
      const verdict = readConnectivity(key);
      const fresh = verdict !== undefined && Date.now() - verdict.at < PROBE_TTL_MS;
      const vision = readVision(providerId, modelId);

      // Only claim "checking" while a probe for this row is actually in flight.
      // Rows still queued behind the concurrency limit, and rows whose probe
      // produced no verdict at all, stay silent instead of advertising work
      // that is not happening.
      let status;
      if (rechecking.has(key)) {
        // A manual re-check must be visible even while the old verdict is
        // still inside its TTL, or the tap would look like it did nothing.
        status = 'checking';
      } else if (fresh) {
        status = verdict.status;
      } else if (runningProbe.has(key)) {
        status = 'checking';
      }

      // Tapping the badge forces a fresh probe for this row even while a
      // verdict is still within its TTL. The rechecking set keeps the badge on
      // "checking" until the forced probe settles; when a probe for this row
      // is already in flight, ensureProbe returns undefined and the badge
      // simply stays put (that probe will refresh the verdict anyway).
      const onRecheck = () => {
        if (rechecking.has(key)) return;
        const promise = ensureProbe(providerId, modelId, true);
        if (promise === undefined) return;
        rechecking.add(key);
        publish();
        promise.finally(() => {
          rechecking.delete(key);
          publish();
        });
      };

      return h(
        React.Fragment,
        null,
        base,
        h(ConnectivityBadge, { status, verdict: fresh ? verdict : undefined, t, onRecheck }),
        vision === true ? h(VisionBadge, { t }) : null,
      );
    }

    const LOG_PREFIX = '[model-status-badge] ';

    /** A registration failure must not surface as an unhandled rejection. */
    function safeRegister(slots, options, component) {
      try {
        return slots.register(options, component);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`${LOG_PREFIX}registration failed: ${message}`, error);
        return () => {};
      }
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'model-status-badge: dictionaries');
      const t = ctx.locale.bind(NS);
      const slots = ctx.slots;

      ctx.slots.inject(SLOT, () =>
        safeRegister(
          slots,
          {
            name: SLOT,
            id: ENTRY_ID,
            // Lower than dsh-amd-model-load's -1. Equal priority throws
            // ("already has a registration ... register at a different
            // priority to shadow it"), so shadowing needs a strictly lower
            // number, not a tie.
            priority: ENTRY_PRIORITY,
            locale: NS,
            inject: () => ({ slots, t }),
          },
          ModelLabel,
        ),
      );
    }

    return { inject: ['slots', 'locale'], apply };
  },
});
