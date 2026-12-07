const { connectTarget } = require('./cdp-raw');
const fetch = require('node-fetch');
const networkRecorder = require('./network-recorder');
const consoleRecorder = require('./console-recorder');

// Build the CDP page WebSocket URL for a target, preferring the browser-supplied
// webSocketDebuggerUrl and falling back to the conventional path.
function targetWsUrl(host, port, target, targetId) {
  return (target && target.webSocketDebuggerUrl)
    || `ws://${host}:${port}/devtools/page/${targetId != null ? targetId : (target && target.id)}`;
}

const SCREENSHOT_QUALITY = (() => {
  const raw = parseInt(process.env.SCREENSHOT_QUALITY || '', 10);
  if (Number.isFinite(raw) && raw >= 10 && raw <= 100) return raw;
  return 60;
})();

// Idle CDP sessions are closed after this many ms with no use.
const SESSION_IDLE_MS = 60000;

// --- Persistent CDP session cache ---------------------------------------
// Opening a CDP WebSocket is relatively expensive (HTTP upgrade + protocol
// handshake + domain enable). Doing that on every screenshot / click / keypress
// makes interactive control feel sluggish. We keep one warm connection per
// (host, port, targetId) and reuse it, evicting connections that go idle.
const sessions = new Map();

function sessionKey(host, port, targetId) {
  return `${host}:${port}:${targetId}`;
}

// --- Device emulation ----------------------------------------------------
// Chrome ties every override to the session that set it and resets them the
// moment that session detaches (measured: reconnecting gives back the real
// width, DPR and user agent). Sessions here are deliberately disposable - they
// are evicted when idle and rebuilt after an error - so the override has to be
// re-applied each time one is built, or a tab would quietly slip back to
// desktop between frames.
const deviceEmulation = new Map();

function getEmulation(host, port, targetId) {
  return deviceEmulation.get(sessionKey(host, port, targetId)) || null;
}

function clearEmulationState(host, port, targetId) {
  const key = sessionKey(host, port, targetId);
  deviceEmulation.delete(key);
  // The panel fit is an override on the same tab and just as stale once the
  // tab is gone: left behind, its remembered width would be re-applied to
  // whatever tab inherited the id.
  viewportFit.delete(key);
}

function clearEmulationForEndpoint(host, port) {
  const prefix = `${host}:${port}:`;
  for (const key of [...deviceEmulation.keys()]) {
    if (key.startsWith(prefix)) deviceEmulation.delete(key);
  }
  for (const key of [...viewportFit.keys()]) {
    if (key.startsWith(prefix)) viewportFit.delete(key);
  }
}

async function applyEmulation(client, state) {
  if (!state) return;
  await client.Emulation.setDeviceMetricsOverride({
    width: state.width,
    height: state.height,
    deviceScaleFactor: state.device_scale_factor,
    mobile: Boolean(state.mobile),
  });

  if (state.user_agent) {
    const params = { userAgent: state.user_agent };
    // Client Hints, not the UA string, are what most modern sites actually
    // read; without them a site can serve its desktop build to a phone-sized
    // viewport. Older Chrome rejects the field outright, so fall back rather
    // than lose the override altogether.
    if (state.client_hints) params.userAgentMetadata = state.client_hints;
    try {
      await client.Emulation.setUserAgentOverride(params);
    } catch (error) {
      await client.Emulation.setUserAgentOverride({ userAgent: state.user_agent });
    }
  }

  // Touch capability only: this makes `'ontouchstart' in window` true, which is
  // what responsive sites branch on. Routing the operator's mouse through as
  // touch events as well (setEmitTouchEventsForMouse) would turn every click
  // into a tap and every drag into a swipe, which breaks ordinary control for
  // no gain in fidelity.
  try {
    await client.Emulation.setTouchEmulationEnabled({
      enabled: Boolean(state.touch),
      maxTouchPoints: state.touch ? 5 : 1,
    });
  } catch (error) { /* older Chrome without the parameter: not worth failing for */ }
}

// --- Fitting the page to the panel it is watched through -------------------
// A managed tab's window is 1920x1080 however tall the operator's panel is.
// The frame is scaled to the panel's width, so a shape that does not match
// stops short of the bottom and the rest of the panel is black - a third of it
// on an ordinary laptop, showing nothing at all.
//
// Chrome will give the page whatever viewport it is asked for, so rather than
// padding that gap we fill it with page: the panel's shape is sent down and
// the tab is made that shape. The operator sees more of the site, and clicks
// still land, because each frame reports the viewport it covers.
//
// Only the height moves. Overriding the width as well would re-flow the site
// at whatever width the panel happens to be - drag the dashboard narrow and a
// responsive site starts serving its tablet build - and the operator asked to
// watch the page, not a different rendering of it.
const viewportFit = new Map();

// A panel left with a sliver under an open drawer is still worth filling, so
// the floor is only there to stop a nonsense request; over 4000 Chrome is
// laying out and reading back pixels nobody asked to see.
const FIT_MIN_HEIGHT = 120;
const FIT_MAX_HEIGHT = 4000;

function normalizeAspect(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(6, Math.max(0.2, n));
}

async function applyViewportFit(client, fit) {
  if (!fit || !fit.aspect) return null;

  // The real width is measured once and then remembered. A second measurement
  // would read back the override's own width, and a scrollbar appearing
  // between two reads is enough to make the page creep a few pixels narrower
  // on every resize until there is nothing left of it.
  if (!fit.base_width) {
    const metrics = await client.Page.getLayoutMetrics({ timeoutMs: CAPTURE_TIMEOUT_MS });
    const vp = metrics.cssLayoutViewport || metrics.layoutViewport
      || metrics.cssVisualViewport || metrics.visualViewport;
    const width = vp ? Math.round(vp.clientWidth || 0) : 0;
    if (!width) return null;
    fit.base_width = width;
  }

  const wanted = Math.round(fit.base_width / fit.aspect);
  const height = Math.min(FIT_MAX_HEIGHT, Math.max(FIT_MIN_HEIGHT, wanted));
  await client.Emulation.setDeviceMetricsOverride({
    width: fit.base_width,
    height,
    // 0 means "leave the real one alone". Pinning it to 1 would quietly change
    // what a HiDPI page renders.
    deviceScaleFactor: 0,
    mobile: false,
  });
  fit.width = fit.base_width;
  fit.height = height;
  // Saying so matters: a shape that had to be clamped still leaves the frame
  // taller than the panel, and the viewer needs to put its scrollbar back
  // rather than quietly clip the bottom off the page.
  fit.clamped = height !== wanted;
  return { width: fit.width, height: fit.height, clamped: fit.clamped };
}

/**
 * Make the tab the shape of the panel watching it, or hand the viewport back.
 *
 * @param {number|null} aspect  the panel's width divided by its height; null
 *                              removes the override
 */
async function setViewportFit(host, port, targetId, aspect) {
  const key = sessionKey(host, port, targetId);

  // A device profile already owns the viewport, and the whole point of a phone
  // preview is that it keeps the phone's shape rather than the panel's.
  if (deviceEmulation.has(key)) {
    viewportFit.delete(key);
    return null;
  }

  const wanted = normalizeAspect(aspect);
  if (!wanted) {
    if (!viewportFit.delete(key)) return null;
    try {
      await withSession(host, port, targetId, (client) => client.Emulation.clearDeviceMetricsOverride());
    } catch (error) {
      // The tab is gone, and the override went with it.
    }
    return null;
  }

  const current = viewportFit.get(key);
  const fit = current ? Object.assign(current, { aspect: wanted }) : { aspect: wanted, base_width: 0 };
  viewportFit.set(key, fit);
  return withSession(host, port, targetId, (client) => applyViewportFit(client, fit));
}

function getViewportFit(host, port, targetId) {
  const fit = viewportFit.get(sessionKey(host, port, targetId));
  if (!fit || !fit.height) return null;
  return { width: fit.width, height: fit.height, aspect: fit.aspect, clamped: Boolean(fit.clamped) };
}


async function createSession(host, port, targetId) {
  // Resolve the target's WebSocket URL ourselves instead of letting
  // chrome-remote-interface re-list and match by id. If the tab was closed or
  // its target was swapped (e.g. a cross-process navigation), the id is simply
  // gone — surface that as a clear, catchable error rather than the cryptic
  // "Cannot read properties of undefined (reading 'webSocketDebuggerUrl')".
  let targets;
  try {
    targets = await getTabs(host, port);
  } catch (err) {
    throw new Error(`Unable to list targets on ${host}:${port}: ${err.message}`);
  }

  const target = Array.isArray(targets) ? targets.find((t) => t.id === targetId) : null;
  if (!target) {
    const err = new Error(`Tab ${targetId} is no longer available on ${host}:${port}`);
    err.code = 'TARGET_GONE';
    throw err;
  }

  const client = await connectTarget(targetWsUrl(host, port, target, targetId));
  try {
    await client.Page.enable();
    await client.Runtime.enable();
    const overrideKey = sessionKey(host, port, targetId);
    const device = deviceEmulation.get(overrideKey);
    await applyEmulation(client, device);
    // A rebuilt session comes back with the real window's shape, so the fit has
    // to go on again too, or the bottom of the panel turns black after every
    // idle disconnect. A tab that will not be resized still controls fine, so
    // this is not worth failing the session over.
    if (!device) {
      try {
        await applyViewportFit(client, viewportFit.get(overrideKey));
      } catch (error) { /* keep the session; the panel just letterboxes */ }
    }
  } catch (err) {
    try { await client.close(); } catch {}
    throw err;
  }
  return client;
}

async function getSession(host, port, targetId) {
  const key = sessionKey(host, port, targetId);
  let entry = sessions.get(key);

  if (entry) {
    entry.lastUsed = Date.now();
    return entry.connecting ? entry.connecting : entry.client;
  }

  entry = { client: null, connecting: null, lastUsed: Date.now(), key };
  entry.connecting = createSession(host, port, targetId)
    .then((client) => {
      entry.client = client;
      entry.connecting = null;

      const drop = () => {
        if (sessions.get(key) === entry) sessions.delete(key);
      };
      client.on('disconnect', drop);
      client.on('error', drop);

      return client;
    })
    .catch((err) => {
      if (sessions.get(key) === entry) sessions.delete(key);
      throw err;
    });

  sessions.set(key, entry);
  return entry.connecting;
}

function dropSession(host, port, targetId) {
  const key = sessionKey(host, port, targetId);
  const entry = sessions.get(key);
  if (!entry) return;
  sessions.delete(key);
  const close = (client) => { if (client) { client.close().catch(() => {}); } };
  if (entry.client) close(entry.client);
  else if (entry.connecting) entry.connecting.then(close).catch(() => {});
}

// Evict idle sessions periodically.
const evictionTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of sessions.entries()) {
    if (now - entry.lastUsed > SESSION_IDLE_MS) {
      sessions.delete(key);
      if (entry.client) entry.client.close().catch(() => {});
    }
  }
  // Frames are only useful for a few tens of milliseconds; anything older is
  // just holding onto a buffer for a tab nobody is watching any more.
  for (const [key, frame] of frameCache.entries()) {
    const stuck = frame.inflight && now - (frame.startedAt || 0) > CAPTURE_TIMEOUT_MS * 3;
    if (stuck || (!frame.inflight && now - frame.ts > 5000)) frameCache.delete(key);
  }
}, 30000);
if (evictionTimer.unref) evictionTimer.unref();

// Run a CDP command on a warm session, transparently rebuilding the session
// once if the connection went stale (tab navigated, target swapped, etc.).
async function withSession(host, port, targetId, fn) {
  let client = await getSession(host, port, targetId);
  try {
    return await fn(client);
  } catch (err) {
    dropSession(host, port, targetId);
    client = await getSession(host, port, targetId);
    return fn(client);
  }
}

async function assertDebugEndpointReachable(host, port) {
  try {
    const response = await fetch(`http://${host}:${port}/json/version`);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
  } catch (error) {
    const message = error.type === 'system' || error.code
      ? `CDP endpoint http://${host}:${port} is not reachable: ${error.message}`
      : `CDP endpoint http://${host}:${port} returned an invalid response: ${error.message}`;
    throw new Error(message);
  }
}

async function getTabs(host, port) {
  try {
    const response = await fetch(`http://${host}:${port}/json`);
    return await response.json();
  } catch (err) {
    console.error(`Error fetching tabs for ${host}:${port}:`, err.message);
    return [];
  }
}

async function newTab(host, port, url = 'about:blank') {
  try {
    const response = await fetch(`http://${host}:${port}/json/new?${url}`, { method: 'PUT' });
    return await response.json();
  } catch (err) {
    console.error(`Error creating new tab for ${host}:${port}:`, err.message);
    return null;
  }
}

// Page targets are the only ones that own a browser tab/window. /json also
// lists iframes, workers, extension background pages and (on desktop Chrome)
// chrome://*.top-chrome browser_ui surfaces — none of those keep the browser
// alive, so they must not be counted when deciding whether a close is "the
// last tab".
function listPageTargets(targets) {
  if (!Array.isArray(targets)) return [];
  return targets.filter((t) => t
    && (t.type === 'page' || t.type === undefined)
    && !String(t.url || '').startsWith('devtools://'));
}

// Closing a tab must never be able to take the whole instance down, but Chrome
// disagrees: any launch mode that owns a real window tears the browser down
// when its last page target goes away. Verified on Linux + real Chrome —
//
//   gui / xvfb        close last tab -> process dies, CDP port dies
//   chrome_headless   close last tab -> browser survives with 0 tabs
//   headless-shell    close last tab -> browser survives with 0 tabs
//
// which is why the old unconditional close only lost the instance for *some*
// instances and looked intermittent. When the browser then vanishes, the
// manager's health check sees a dead port and flips the row to 'stopped'.
// So: if the target being closed is the last page, open a replacement blank
// tab *first* (create-then-close — the reverse order races the shutdown that
// is already under way). The replacement is reported back so the UI can focus
// it instead of dropping to an empty control view.
async function closeTab(host, port, id, options = {}) {
  const { keepBrowserAlive = true, replacementUrl = 'about:blank' } = options;
  let replacement = null;

  if (keepBrowserAlive) {
    const pages = listPageTargets(await getTabs(host, port));
    const isLastPage = pages.length === 1 && pages[0].id === id;
    if (isLastPage) {
      replacement = await newTab(host, port, replacementUrl);
      if (!replacement || !replacement.id) {
        // Going ahead would terminate the browser — the exact failure this
        // guard exists to prevent. Refuse instead, and say why.
        const err = new Error(
          `Refusing to close the last tab on ${host}:${port}: a replacement tab could not be created, `
          + 'and closing it would shut the browser instance down. Open another tab first, '
          + 'or stop the instance explicitly.'
        );
        err.code = 'LAST_TAB_GUARD';
        throw err;
      }
    }
  }

  dropSession(host, port, id);
  clearEmulationState(host, port, id);
  networkRecorder.stop(host, port, id);
  consoleRecorder.stop(host, port, id);
  for (const key of frameCache.keys()) {
    if (key.startsWith(`${host}:${port}:${id}:`)) frameCache.delete(key);
  }
  try {
    const response = await fetch(`http://${host}:${port}/json/close/${id}`, { method: 'GET' });
    return { result: await response.text(), replacement };
  } catch (err) {
    console.error(`Error closing tab ${id} for ${host}:${port}:`, err.message);
    return { result: null, replacement };
  }
}

// `optimizeForSpeed` trades a little compression for a much cheaper encode,
// which is what the live view wants, but it only exists in newer Chrome, and
// CDP rejects unknown parameters outright rather than ignoring them. Probe once
// per endpoint and remember the answer instead of paying for a failed command
// on every frame.
const speedOptimizedScreenshots = new Map();

// Requests for the same tab that arrive within this window share one capture.
// Chrome serialises captures per target (measured: two tabs cost 113 ms back to
// back and 97 ms in parallel), so two viewers of one tab used to pay twice for
// an identical frame. Kept well under a frame period so a lone viewer never
// sees a stale image.
// `parseInt(x) || default` silently rejects a deliberate 0, which is exactly
// the value someone would set to turn sharing off.
const FRAME_SHARE_MS = (() => {
  const raw = parseInt(process.env.SCREENSHOT_SHARE_MS || '', 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 40;
})();

// A frame nobody can produce in this long is not worth waiting for; the viewer
// would rather be told so and ask again.
const CAPTURE_TIMEOUT_MS = (() => {
  const raw = parseInt(process.env.SCREENSHOT_TIMEOUT_MS || '', 10);
  return Number.isFinite(raw) && raw >= 1000 ? raw : 10000;
})();

// How long a capture already in flight may be joined instead of starting a new
// one. Captures normally take well under half a second, so anything older is a
// sign that this one is in trouble, and piling onto it would spread the trouble
// to every other viewer of the tab.
const INFLIGHT_JOIN_MS = 2000;
const frameCache = new Map();

function clampScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(1, Math.max(0.25, n));
}

async function runCapture(host, port, targetId, scale) {
  const endpoint = `${host}:${port}`;
  return withSession(host, port, targetId, async (client) => {
    const base = { format: 'jpeg', quality: SCREENSHOT_QUALITY };
    let viewport = null;

    // Downscaling is the one parameter that actually moves the needle: the cost
    // is reading back pixels, not compressing them (measured at 1920x993,
    // quality 40/60/80 all land around 80 ms, while scale 0.5 drops to 50 ms
    // and shrinks the frame from 18 KB to 6 KB). `scale` only exists inside
    // `clip`, and clip coordinates are document-relative, so the visible region
    // has to be spelled out from the current scroll offset.
    //
    // The clip is now used at every scale, including 1, so that one rule holds
    // everywhere: the frame covers exactly clip.width x clip.height CSS pixels
    // of the page. Without it the relationship between image pixels and page
    // pixels depends on the device pixel ratio and on the visual viewport's
    // zoom, both of which device emulation changes - a phone preview captured
    // full-frame is 390 image pixels wide while its layout viewport is 980, so
    // every click mapped off the image landed in the wrong place.
    try {
      const metrics = await client.Page.getLayoutMetrics({ timeoutMs: CAPTURE_TIMEOUT_MS });
      const vp = metrics.cssVisualViewport || metrics.visualViewport;
      if (vp && vp.clientWidth > 0 && vp.clientHeight > 0) {
        base.clip = {
          x: vp.pageX || 0,
          y: vp.pageY || 0,
          width: vp.clientWidth,
          height: vp.clientHeight,
          scale,
        };
        viewport = { width: vp.clientWidth, height: vp.clientHeight };
      }
    } catch (err) {
      // No metrics: fall back to a plain full-frame capture. The viewer is told
      // nothing about the frame's CSS size and keeps its old assumption.
    }

    if (speedOptimizedScreenshots.get(endpoint) !== false) {
      try {
        const { data } = await client.Page.captureScreenshot({ ...base, optimizeForSpeed: true }, { timeoutMs: CAPTURE_TIMEOUT_MS });
        speedOptimizedScreenshots.set(endpoint, true);
        return { data, viewport };
      } catch (err) {
        speedOptimizedScreenshots.set(endpoint, false);
      }
    }
    const { data } = await client.Page.captureScreenshot(base, { timeoutMs: CAPTURE_TIMEOUT_MS });
    return { data, viewport };
  });
}

// A frame plus the CSS size of the page region it covers, which is what a
// viewer needs to map a click back onto the page.
async function captureFrame(host, port, targetId, options = {}) {
  const scale = clampScale(options.scale ?? 1);
  const key = `${host}:${port}:${targetId}:${scale}`;
  const entry = frameCache.get(key);
  const now = Date.now();

  if (entry) {
    // Join a capture already in flight rather than asking Chrome for a second
    // one it would only queue behind the first - unless that capture has been
    // running far too long, in which case joining it would mean waiting on
    // something that may never answer.
    if (entry.inflight && now - (entry.startedAt || 0) < INFLIGHT_JOIN_MS) return entry.inflight;
    if (!entry.inflight && entry.frame && now - entry.ts < FRAME_SHARE_MS) return entry.frame;
  }

  const inflight = runCapture(host, port, targetId, scale)
    .then((frame) => {
      frameCache.set(key, { inflight: null, frame, ts: Date.now() });
      return frame;
    })
    .catch((err) => {
      frameCache.delete(key);
      console.error(`Error capturing screenshot for ${host}:${port} tab ${targetId}:`, err.message);
      return null;
    });

  frameCache.set(key, { inflight, frame: entry?.frame ?? null, ts: entry?.ts ?? 0, startedAt: now });
  return inflight;
}

async function captureScreenshot(host, port, targetId, options = {}) {
  const frame = await captureFrame(host, port, targetId, options);
  return frame ? frame.data : null;
}

// Run an expression in the page and hand back its value. `returnByValue` makes
// CDP serialise the result for us, so callers get plain JSON instead of remote
// object handles they would have to release.
async function evaluateInTab(host, port, targetId, expression, options = {}) {
  const { awaitPromise = true, timeoutMs = 15000 } = options;
  return withSession(host, port, targetId, async (client) => {
    const result = await client.Runtime.evaluate({
      expression,
      returnByValue: true,
      awaitPromise,
      timeout: timeoutMs,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails;
      const message = detail.exception?.description || detail.text || 'Evaluation failed';
      const err = new Error(message);
      err.code = 'EVALUATION_FAILED';
      throw err;
    }
    return result.result?.value;
  });
}

// The DOM as the browser currently holds it — after scripts have run and the
// framework has rendered — which is the whole point of dumping from a live tab
// rather than re-fetching the URL. documentElement.outerHTML drops the doctype,
// so it is rebuilt here to keep the dump reusable as a standalone file.
const PAGE_DUMP_EXPRESSION = `(() => {
  const d = document;
  let doctype = '';
  if (d.doctype) {
    const t = d.doctype;
    doctype = '<!DOCTYPE ' + t.name
      + (t.publicId ? ' PUBLIC "' + t.publicId + '"' : '')
      + (!t.publicId && t.systemId ? ' SYSTEM' : '')
      + (t.systemId ? ' "' + t.systemId + '"' : '')
      + '>\\n';
  }
  return {
    url: location.href,
    title: d.title,
    ready_state: d.readyState,
    html: doctype + (d.documentElement ? d.documentElement.outerHTML : ''),
    text: d.body ? d.body.innerText : '',
  };
})()`;

async function getPageDump(host, port, targetId) {
  const dump = await evaluateInTab(host, port, targetId, PAGE_DUMP_EXPRESSION);
  if (!dump || typeof dump.html !== 'string') {
    throw new Error(`Could not read the document of tab ${targetId} on ${host}:${port}`);
  }
  return {
    ...dump,
    html_bytes: Buffer.byteLength(dump.html, 'utf8'),
    captured_at: new Date().toISOString(),
  };
}

// --- Element inspection --------------------------------------------------
// Chrome's own context menu is browser chrome, not page content, so it can
// never appear in a screenshot. Instead the dashboard draws its own menu and
// backs it with this: point at a coordinate, get the element there.
//
// Runs entirely off backendNodeId -> objectId, which avoids DOM.getDocument and
// the node-id bookkeeping that goes stale the moment the document changes.
const INSPECT_FUNCTION = `function () {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return null;

  // A path that is short enough to read and specific enough to paste into
  // querySelector: stop at the first id, otherwise disambiguate with
  // nth-of-type, and give up after a few levels rather than emit a monster.
  const buildSelector = (node) => {
    if (node.id) return '#' + CSS.escape(node.id);
    const parts = [];
    let cur = node;
    while (cur && cur.nodeType === 1 && parts.length < 6) {
      if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      let part = cur.tagName.toLowerCase();
      const siblings = cur.parentElement
        ? [...cur.parentElement.children].filter((s) => s.tagName === cur.tagName)
        : [];
      if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  };

  const cs = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const wanted = ['display', 'position', 'width', 'height', 'margin', 'padding',
    'border', 'color', 'background-color', 'font-family', 'font-size',
    'font-weight', 'line-height', 'z-index', 'opacity'];
  const styles = {};
  for (const k of wanted) styles[k] = cs.getPropertyValue(k);

  const anchor = el.closest ? el.closest('a') : null;
  return {
    tag: el.tagName.toLowerCase(),
    id: el.id || null,
    classes: [...el.classList],
    selector: buildSelector(el),
    attributes: [...el.attributes].map((a) => ({ name: a.name, value: a.value })),
    text: (el.innerText || el.textContent || '').trim().slice(0, 2000),
    outer_html: el.outerHTML.slice(0, 50000),
    rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    link: anchor ? anchor.href : null,
    image: el.tagName === 'IMG' ? (el.currentSrc || el.src) : null,
    child_count: el.children.length,
    styles,
  };
}`;

const HIGHLIGHT_CONFIG = {
  showInfo: true,
  contentColor: { r: 111, g: 168, b: 220, a: 0.55 },
  paddingColor: { r: 147, g: 196, b: 125, a: 0.45 },
  borderColor: { r: 255, g: 229, b: 153, a: 0.55 },
  marginColor: { r: 246, g: 178, b: 107, a: 0.55 },
};

async function inspectAt(host, port, targetId, x, y, options = {}) {
  const { highlight = true } = options;

  // "Nothing is rendered there" is a normal answer, not a broken connection.
  // Throwing it from inside the callback would make withSession tear the CDP
  // session down and rebuild it, which stutters the live view for what is just
  // a click past the edge of the page. Signal it by value instead.
  const NO_NODE = Symbol('no-node');

  const result = await withSession(host, port, targetId, async (client) => {
    await client.DOM.enable();
    if (highlight) await client.Overlay.enable();

    let location;
    try {
      location = await client.DOM.getNodeForLocation({ x, y, includeUserAgentShadowDOM: false });
    } catch (err) {
      if (/no node found/i.test(err.message || '')) return NO_NODE;
      throw err;
    }
    if (!location || !location.backendNodeId) return NO_NODE;

    const resolved = await client.DOM.resolveNode({ backendNodeId: location.backendNodeId });
    const objectId = resolved?.object?.objectId;
    if (!objectId) throw new Error(`Could not resolve the element at (${x}, ${y})`);

    try {
      const call = await client.Runtime.callFunctionOn({
        objectId,
        functionDeclaration: INSPECT_FUNCTION,
        returnByValue: true,
      });
      if (call.exceptionDetails) {
        throw new Error(call.exceptionDetails.exception?.description || 'Inspection failed');
      }
      if (highlight) {
        await client.Overlay.highlightNode({ objectId, highlightConfig: HIGHLIGHT_CONFIG });
      }
      return { point: { x, y }, ...(call.result?.value || {}) };
    } finally {
      // Holding the remote handle would pin the element in memory; the
      // highlight keeps its own reference, so releasing here is safe.
      try { await client.Runtime.releaseObject({ objectId }); } catch { /* already gone */ }
    }
  });

  if (result === NO_NODE) {
    const err = new Error(`No element at (${x}, ${y})`);
    err.code = 'NO_NODE_AT_POINT';
    throw err;
  }
  return result;
}

async function hideHighlight(host, port, targetId) {
  return withSession(host, port, targetId, async (client) => {
    await client.Overlay.enable();
    await client.Overlay.hideHighlight();
  });
}

// --- Collection helpers ----------------------------------------------------
// Chrome serialises captures per browser, so firing every tab at once buys
// little and risks opening a CDP session per tab all at the same time. A small
// pool keeps the browser busy without stampeding it.
const TAB_FANOUT_CONCURRENCY = Math.max(1, parseInt(process.env.TAB_FANOUT_CONCURRENCY || '', 10) || 4);

async function mapWithLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

// Run `fn` against every page target of an instance. One tab failing must not
// sink the whole request, so failures are reported per tab instead of thrown:
// a batch over ten tabs where one has crashed is still nine useful answers.
async function forEachPageTarget(host, port, fn) {
  const targets = listPageTargets(await getTabs(host, port));
  return mapWithLimit(targets, TAB_FANOUT_CONCURRENCY, async (target) => {
    const base = { tab_id: target.id, url: target.url, title: target.title };
    try {
      return { ...base, ...(await fn(target)) };
    } catch (error) {
      return { ...base, error: error.message };
    }
  });
}

async function dumpAllPages(host, port, options = {}) {
  const { metadataOnly = false } = options;
  return forEachPageTarget(host, port, async (target) => {
    const dump = await getPageDump(host, port, target.id);
    const common = {
      url: dump.url,
      title: dump.title,
      ready_state: dump.ready_state,
      html_bytes: dump.html_bytes,
      captured_at: dump.captured_at,
    };
    return metadataOnly ? common : { ...common, html: dump.html, text: dump.text };
  });
}

async function captureAllPages(host, port, options = {}) {
  const { scale } = options;
  return forEachPageTarget(host, port, async (target) => {
    const data = await captureScreenshot(host, port, target.id, { scale });
    if (!data) throw new Error('Screenshot failed');
    return {
      format: 'jpeg',
      bytes: Buffer.byteLength(data, 'base64'),
      data,
      captured_at: new Date().toISOString(),
    };
  });
}

async function reloadTab(host, port, targetId, options = {}) {
  const { ignoreCache = false } = options;
  await withSession(host, port, targetId, (client) => client.Page.reload({ ignoreCache }));
}

// delta -1 goes back, +1 forward. Returns null when there is nothing to move to
// so callers can report that instead of failing.
async function historyGo(host, port, targetId, delta) {
  return withSession(host, port, targetId, async (client) => {
    const { currentIndex, entries } = await client.Page.getNavigationHistory();
    const target = entries[currentIndex + delta];
    if (!target) return null;
    await client.Page.navigateToHistoryEntry({ entryId: target.id });
    return { url: target.url, title: target.title };
  });
}

async function exportCookies(host, port, targetId) {
  return withSession(host, port, targetId, async (client) => {
    const { cookies } = await client.Network.getAllCookies();
    return Array.isArray(cookies) ? cookies : [];
  });
}

async function printToPdf(host, port, targetId, options = {}) {
  const { landscape = false, printBackground = true, scale = 1 } = options;
  return withSession(host, port, targetId, async (client) => {
    const { data } = await client.Page.printToPDF({ landscape, printBackground, scale });
    return data;
  });
}

async function navigateTab(host, port, targetId, url) {
  try {
    await withSession(host, port, targetId, (client) => client.Page.navigate({ url }));
  } catch (err) {
    console.error(`Error navigating tab ${targetId} for ${host}:${port} to ${url}:`, err.message);
    throw err;
  }
}

async function bringToFront(host, port, targetId) {
  try {
    await withSession(host, port, targetId, (client) => client.Page.bringToFront());
  } catch (err) {
    // Best-effort; not all targets support it.
  }
}

// The browser's own user agent, used to keep an emulated Android string on the
// same Chrome version as the instance actually runs. Cached per endpoint: it
// cannot change without the browser restarting.
const browserUserAgents = new Map();

async function getBrowserUserAgent(host, port) {
  const key = `${host}:${port}`;
  if (browserUserAgents.has(key)) return browserUserAgents.get(key);
  try {
    const response = await fetch(`http://${host}:${port}/json/version`);
    const json = await response.json();
    const userAgent = typeof json['User-Agent'] === 'string' ? json['User-Agent'] : '';
    browserUserAgents.set(key, userAgent);
    return userAgent;
  } catch (error) {
    return '';
  }
}

/**
 * Put a tab into a device profile, or hand it back to the real browser.
 *
 * @param {object|null} state  resolved overrides, or null for "back to desktop"
 */
async function setEmulation(host, port, targetId, state, options = {}) {
  const { reload = false } = options;
  const key = sessionKey(host, port, targetId);

  if (!state) {
    deviceEmulation.delete(key);
    // Whatever the panel had fitted is about to be cleared along with the
    // device metrics, and its remembered width was measured under this
    // override. The viewer re-fits from scratch on its next frame.
    viewportFit.delete(key);

    // Two steps, and both are needed. The explicit clears put the viewport,
    // user agent and touch back deterministically, without depending on when
    // Chrome gets round to processing a detach. Dropping the session then
    // restores what CDP gives no way to un-set - Client Hints above all, which
    // would otherwise keep telling the site it is talking to a phone.
    try {
      await withSession(host, port, targetId, async (client) => {
        await client.Emulation.clearDeviceMetricsOverride();
        const realUserAgent = await getBrowserUserAgent(host, port);
        if (realUserAgent) await client.Emulation.setUserAgentOverride({ userAgent: realUserAgent });
        await client.Emulation.setTouchEmulationEnabled({ enabled: false, maxTouchPoints: 1 });
      });
    } catch (error) {
      // The tab may already be gone; the drop below is still worth doing.
    }
    dropSession(host, port, targetId);

    if (reload) await reloadTab(host, port, targetId, {});
    return null;
  }

  deviceEmulation.set(key, state);
  viewportFit.delete(key);
  await withSession(host, port, targetId, (client) => applyEmulation(client, state));
  // Sites that decide their layout from the user agent only do so while
  // loading, and touch support is wired up at document creation, so a reload is
  // what turns a resized desktop page into the real mobile build.
  if (reload) await reloadTab(host, port, targetId, {});
  return state;
}

// What the page has selected right now. A selection inside a text field is not
// reported by window.getSelection() in Chrome, so the focused field is checked
// separately - otherwise copying from a search box would always come back empty.
const SELECTION_EXPRESSION = `(() => {
  const selection = window.getSelection ? window.getSelection() : null;
  const text = selection ? selection.toString() : '';
  let html = '';
  if (selection && selection.rangeCount && text) {
    const holder = document.createElement('div');
    for (let i = 0; i < selection.rangeCount; i += 1) {
      holder.appendChild(selection.getRangeAt(i).cloneContents());
    }
    html = holder.innerHTML;
  }
  const active = document.activeElement;
  let field = '';
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
      && typeof active.selectionStart === 'number' && active.selectionEnd > active.selectionStart) {
    field = String(active.value || '').slice(active.selectionStart, active.selectionEnd);
  }
  const chosen = field || text;
  return {
    text: chosen,
    html: field ? '' : html,
    from_field: Boolean(field),
    has_selection: chosen.length > 0,
  };
})()`;

async function getSelection(host, port, targetId) {
  const result = await evaluateInTab(host, port, targetId, SELECTION_EXPRESSION, { awaitPromise: false });
  return result || { text: '', html: '', from_field: false, has_selection: false };
}

// Paste. Input.insertText puts the text in as if it had been typed in one go,
// which is what a paste looks like to a page: no per-character key events, and
// frameworks still see the input event they listen for.
async function insertText(host, port, targetId, text) {
  await sendInput(host, port, targetId, 'Input.insertText', { text: String(text) });
  return { inserted: String(text).length };
}

async function sendInput(host, port, targetId, method, params) {
  try {
    await withSession(host, port, targetId, (client) => client.send(method, params));
  } catch (err) {
    console.error(`Error sending input to ${host}:${port} tab ${targetId}:`, err.message);
    throw err;
  }
}

async function importCookies(host, port, cookies) {
  if (!Array.isArray(cookies) || cookies.length === 0) {
    return { imported: 0, failed: 0, failures: [] };
  }

  let client;
  let temporaryTabId = null;

  try {
    await assertDebugEndpointReachable(host, port);
    const tabs = await getTabs(host, port);
    let target = tabs.find((tab) => tab.type === 'page') || tabs[0] || null;

    if (!target) {
      const createdTab = await newTab(host, port, 'about:blank');
      if (!createdTab?.id) {
        throw new Error('Failed to create a temporary tab for cookie import');
      }
      temporaryTabId = createdTab.id;
      target = createdTab;
    }

    client = await connectTarget(targetWsUrl(host, port, target, target.id));
    const { Network } = client;
    await Network.enable();

    const failures = [];
    let imported = 0;

    for (const cookie of cookies) {
      try {
        const result = await Network.setCookie(cookie);
        if (result && result.success === false) {
          throw new Error('CDP rejected the cookie');
        }
        imported += 1;
      } catch (error) {
        failures.push({
          name: cookie.name,
          domain: cookie.domain || null,
          path: cookie.path || null,
          error: error.message,
        });
      }
    }

    return {
      imported,
      failed: failures.length,
      failures,
    };
  } catch (error) {
    console.error(`Error importing cookies into ${host}:${port}:`, error.message);
    throw error;
  } finally {
    if (client) {
      await client.close();
    }
    if (temporaryTabId) {
      // This tab only exists because the browser had no page targets to begin
      // with; returning it to that state is safe and must not leave a stray
      // replacement behind.
      await closeTab(host, port, temporaryTabId, { keepBrowserAlive: false });
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Write localStorage/sessionStorage into an instance, for the many apps whose
 * session is a token in storage rather than a cookie.
 *
 * Storage is partitioned per origin, so the tab has to be sitting on the target
 * origin before anything is written. Writing from about:blank silently lands
 * the data in an opaque origin that evaporates on the next navigation, and the
 * result looks exactly like a successful import until the page is reloaded.
 * So this navigates first and refuses to write if the origin still disagrees.
 */
async function importStorage(host, port, options = {}) {
  const {
    origin,
    local = {},
    session = {},
    clear = false,
    mirrorCookies = [],
    openUrl = null,
    navigateTimeoutMs = 20000,
  } = options;

  let targetOrigin;
  try {
    targetOrigin = new URL(origin).origin;
  } catch (error) {
    const err = new Error(`Target origin "${origin}" is not a valid URL`);
    err.code = 'BAD_ORIGIN';
    throw err;
  }

  await assertDebugEndpointReachable(host, port);

  let tabs = listPageTargets(await getTabs(host, port));
  let createdTab = false;
  let target = tabs[0] || null;
  if (!target) {
    const made = await newTab(host, port, `${targetOrigin}/`);
    if (!made?.id) throw new Error('Failed to open a tab for the storage import');
    target = made;
    createdTab = true;
  }

  const readOrigin = async () => {
    try {
      return await evaluateInTab(host, port, target.id, 'location.origin');
    } catch (error) {
      return null;
    }
  };

  let current = await readOrigin();
  let navigated = false;
  if (current !== targetOrigin) {
    await navigateTab(host, port, target.id, `${targetOrigin}/`);
    navigated = true;
    const deadline = Date.now() + navigateTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(250);
      current = await readOrigin();
      if (current === targetOrigin) break;
    }
  }

  if (current !== targetOrigin) {
    const err = new Error(`Tab is on ${current || 'an unreadable page'}, not ${targetOrigin}. Nothing was written.`);
    err.code = 'ORIGIN_MISMATCH';
    throw err;
  }

  const writeExpression = `(() => {
    const data = ${JSON.stringify({ local, session })};
    if (${clear ? 'true' : 'false'}) { localStorage.clear(); sessionStorage.clear(); }
    let local = 0;
    let session = 0;
    for (const [k, v] of Object.entries(data.local)) { localStorage.setItem(k, v); local += 1; }
    for (const [k, v] of Object.entries(data.session)) { sessionStorage.setItem(k, v); session += 1; }
    return JSON.stringify({ origin: location.origin, wrote_local: local, wrote_session: session,
      total_local: localStorage.length, total_session: sessionStorage.length });
  })()`;
  const written = JSON.parse(await evaluateInTab(host, port, target.id, writeExpression));

  const mirrored = [];
  for (const { cookie, key } of mirrorCookies) {
    const value = Object.prototype.hasOwnProperty.call(local, key)
      ? local[key]
      : (Object.prototype.hasOwnProperty.call(session, key) ? session[key] : undefined);
    if (value === undefined) {
      mirrored.push({ cookie, key, applied: false, reason: `the dump has no "${key}" key` });
      continue;
    }
    // Raw, unencoded, exactly as the page's own document.cookie assignment
    // would write it: a JWT is already cookie-safe and encoding it would
    // change the bytes the server sees.
    const cookieExpression = `(() => {
      document.cookie = ${JSON.stringify(`${cookie}=`)} + ${JSON.stringify(String(value))} + "; path=/";
      const prefix = ${JSON.stringify(`${cookie}=`)};
      const hit = document.cookie.split("; ").find((c) => c.startsWith(prefix));
      return JSON.stringify({ ok: !!hit, length: hit ? hit.length - prefix.length : 0 });
    })()`;
    const outcome = JSON.parse(await evaluateInTab(host, port, target.id, cookieExpression));
    mirrored.push({ cookie, key, applied: outcome.ok, length: outcome.length });
  }

  let landed = null;
  if (openUrl) {
    await navigateTab(host, port, target.id, openUrl);
    navigated = true;
    const deadline = Date.now() + navigateTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(250);
      try {
        landed = await evaluateInTab(host, port, target.id, 'location.href');
        if (landed) break;
      } catch (error) {
        landed = null;
      }
    }
  }

  return {
    tab_id: target.id,
    created_tab: createdTab,
    navigated,
    origin: written.origin,
    wrote_local: written.wrote_local,
    wrote_session: written.wrote_session,
    total_local: written.total_local,
    total_session: written.total_session,
    mirrored_cookies: mirrored,
    landed_url: landed,
  };
}


// --- Storage inspector ----------------------------------------------------
// The browser's own Application panel, over the wire: what a tab is holding in
// localStorage, sessionStorage and cookies, and the means to change it.
//
// Storage is partitioned per origin, so everything here is read and written in
// the name of the origin the tab is actually sitting on. A tab on about:blank
// or a data: URL has an opaque origin: there is no store behind it, and saying
// so is far more use than writing into one that evaporates on the next
// navigation - which is exactly how a silent "success" is produced.

// Read from the page, as a fallback for when the browser-side domain cannot
// name the store (partitioned contexts, older or newer protocol shapes).
const PAGE_STORAGE_EXPRESSION = `(() => {
  const read = (store) => {
    const items = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      items.push({ key, value: String(store.getItem(key) ?? '') });
    }
    return { error: null, items };
  };
  const safely = (get) => {
    // Storage access throws outright when cookies are blocked for the origin,
    // and in a sandboxed frame. That is an answer, not a crash.
    try { return read(get()); } catch (error) { return { error: error.message, items: [] }; }
  };
  return {
    origin: location.origin,
    url: location.href,
    local: safely(() => window.localStorage),
    session: safely(() => window.sessionStorage),
  };
})()`;

const AREA_IS_LOCAL = { local: true, session: false };

function assertArea(area) {
  if (!Object.prototype.hasOwnProperty.call(AREA_IS_LOCAL, area)) {
    const err = new Error(`Unknown storage area "${area}". Use "local" or "session".`);
    err.code = 'BAD_AREA';
    throw err;
  }
  return AREA_IS_LOCAL[area];
}

async function pageContext(client) {
  const result = await client.Runtime.evaluate({
    expression: PAGE_STORAGE_EXPRESSION,
    returnByValue: true,
    awaitPromise: false,
  });
  if (result.exceptionDetails) {
    const err = new Error(result.exceptionDetails.exception?.description || 'Could not read the page');
    err.code = 'PAGE_UNREADABLE';
    throw err;
  }
  const value = result.result?.value || {};
  return {
    url: value.url || '',
    origin: value.origin && value.origin !== 'null' ? value.origin : null,
    page: { local: value.local || { error: 'unavailable', items: [] }, session: value.session || { error: 'unavailable', items: [] } },
  };
}

function requireOrigin(context) {
  if (context.origin) return context.origin;
  const err = new Error(
    `This tab is on ${context.url || 'about:blank'}, which has no origin of its own, so it has no storage either. `
    + 'Navigate it to the site first.'
  );
  err.code = 'OPAQUE_ORIGIN';
  throw err;
}

let domStorageEnabled = new WeakSet();

async function enableDomStorage(client) {
  if (domStorageEnabled.has(client)) return;
  await client.DOMStorage.enable();
  domStorageEnabled.add(client);
}

// Chrome identifies a store by `securityOrigin` and, since storage
// partitioning, by `storageKey`. Which one a build accepts is not worth
// guessing at, so both shapes are tried and the one that answers is remembered
// per connection.
const storageIdShape = new WeakMap();

function storageIdCandidates(origin, isLocalStorage) {
  return [
    { securityOrigin: origin, isLocalStorage },
    { storageKey: `${origin}/`, isLocalStorage },
  ];
}

async function withStorageId(client, origin, isLocalStorage, run) {
  await enableDomStorage(client);
  const remembered = storageIdShape.get(client);
  const candidates = storageIdCandidates(origin, isLocalStorage);
  const ordered = remembered === 'storageKey' ? [candidates[1], candidates[0]] : candidates;

  let lastError = null;
  for (const storageId of ordered) {
    try {
      const value = await run(storageId);
      storageIdShape.set(client, storageId.storageKey ? 'storageKey' : 'securityOrigin');
      return value;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('DOMStorage would not name this store');
}

function withBytes(items) {
  const list = (items || []).map((item) => ({
    key: item.key,
    value: item.value,
    bytes: Buffer.byteLength(`${item.key}${item.value}`, 'utf8'),
  }));
  return { items: list, bytes: list.reduce((total, item) => total + item.bytes, 0) };
}

async function readArea(client, context, area) {
  const isLocal = assertArea(area);
  if (!context.origin) {
    return { source: 'page', error: 'This tab has no origin, so no storage.', ...withBytes([]) };
  }

  try {
    const entries = await withStorageId(client, context.origin, isLocal,
      (storageId) => client.DOMStorage.getDOMStorageItems({ storageId }).then((res) => res.entries || []));
    // The protocol returns [[key, value], …].
    const items = entries
      .filter((pair) => Array.isArray(pair) && pair.length)
      .map((pair) => ({ key: String(pair[0] ?? ''), value: String(pair[1] ?? '') }));
    return { source: 'cdp', error: null, ...withBytes(items) };
  } catch (error) {
    // Read from inside the page instead. Less authoritative - the document's
    // own script could in principle have replaced the `localStorage` global -
    // but an answer, and the panel says which way it came.
    const fallback = context.page[area] || { error: error.message, items: [] };
    return { source: 'page', error: fallback.error || null, ...withBytes(fallback.items) };
  }
}

function cookieBelongsTo(cookie, hostname) {
  const domain = String(cookie.domain || '').toLowerCase();
  const host = String(hostname || '').toLowerCase();
  if (!domain || !host) return false;
  const bare = domain.startsWith('.') ? domain.slice(1) : domain;
  return host === bare || host.endsWith(`.${bare}`);
}

async function readCookies(client, context) {
  let hostname = '';
  try { hostname = new URL(context.url).hostname; } catch (error) { /* opaque */ }
  if (!hostname) return { error: null, items: [] };

  try {
    const res = await client.Network.getAllCookies();
    // Every cookie the site would see, not only the ones this exact path would
    // send: a session cookie scoped to /admin is still the site's cookie, and
    // leaving it out of the list is how you conclude it is not set.
    const items = (res.cookies || [])
      .filter((cookie) => cookieBelongsTo(cookie, hostname))
      .map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || '/',
        expires: cookie.expires && cookie.expires > 0 ? cookie.expires : null,
        size: Buffer.byteLength(`${cookie.name}${cookie.value}`, 'utf8'),
        http_only: Boolean(cookie.httpOnly),
        secure: Boolean(cookie.secure),
        same_site: cookie.sameSite || null,
        session: !(cookie.expires && cookie.expires > 0),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { error: null, items };
  } catch (error) {
    return { error: error.message, items: [] };
  }
}

async function storageSnapshot(host, port, targetId) {
  return withSession(host, port, targetId, async (client) => {
    const context = await pageContext(client);
    const [local, session, cookies] = await Promise.all([
      readArea(client, context, 'local'),
      readArea(client, context, 'session'),
      readCookies(client, context),
    ]);
    return {
      url: context.url,
      origin: context.origin,
      has_storage: Boolean(context.origin),
      local,
      session,
      cookies,
      read_at: Date.now(),
    };
  });
}

async function storageSetItem(host, port, targetId, { area, key, value }) {
  const isLocal = assertArea(area);
  return withSession(host, port, targetId, async (client) => {
    const context = await pageContext(client);
    const origin = requireOrigin(context);
    try {
      await withStorageId(client, origin, isLocal,
        (storageId) => client.DOMStorage.setDOMStorageItem({ storageId, key, value }));
      return { area, key, origin, source: 'cdp' };
    } catch (error) {
      await pageStorageWrite(client, area, 'set', { key, value });
      return { area, key, origin, source: 'page' };
    }
  });
}

async function storageRemoveItem(host, port, targetId, { area, key }) {
  const isLocal = assertArea(area);
  return withSession(host, port, targetId, async (client) => {
    const context = await pageContext(client);
    const origin = requireOrigin(context);
    try {
      await withStorageId(client, origin, isLocal,
        (storageId) => client.DOMStorage.removeDOMStorageItem({ storageId, key }));
      return { area, key, origin, source: 'cdp' };
    } catch (error) {
      await pageStorageWrite(client, area, 'remove', { key });
      return { area, key, origin, source: 'page' };
    }
  });
}

async function storageClearArea(host, port, targetId, area) {
  const isLocal = assertArea(area);
  return withSession(host, port, targetId, async (client) => {
    const context = await pageContext(client);
    const origin = requireOrigin(context);
    const before = await readArea(client, context, area);
    try {
      await withStorageId(client, origin, isLocal,
        (storageId) => client.DOMStorage.clear({ storageId }));
      return { area, origin, removed: before.items.length, source: 'cdp' };
    } catch (error) {
      await pageStorageWrite(client, area, 'clear', {});
      return { area, origin, removed: before.items.length, source: 'page' };
    }
  });
}

// The fallback writer. Values go in as arguments rather than interpolated into
// the expression: a value holding a quote or a newline would otherwise either
// break the expression or, worse, run as code.
async function pageStorageWrite(client, area, operation, payload) {
  const store = area === 'local' ? 'localStorage' : 'sessionStorage';
  const expression = `(function (op, key, value) {
    var store = window.${store};
    if (op === 'set') { store.setItem(key, value); return true; }
    if (op === 'remove') { store.removeItem(key); return true; }
    store.clear();
    return true;
  })(${JSON.stringify(operation)}, ${JSON.stringify(payload.key ?? '')}, ${JSON.stringify(payload.value ?? '')})`;

  const result = await client.Runtime.evaluate({ expression, returnByValue: true, awaitPromise: false });
  if (result.exceptionDetails) {
    const err = new Error(result.exceptionDetails.exception?.description || 'The page refused the write');
    err.code = 'STORAGE_WRITE_FAILED';
    throw err;
  }
  return true;
}

// A cookie is not a key and a value: changing the value has to keep the flags,
// or an httpOnly, Secure, SameSite=None session cookie quietly becomes a plain
// one the moment anybody edits it.
async function cookieSet(host, port, targetId, { name, value, domain, path }) {
  return withSession(host, port, targetId, async (client) => {
    const context = await pageContext(client);
    let hostname = '';
    try { hostname = new URL(context.url).hostname; } catch (error) { /* opaque */ }
    if (!hostname) requireOrigin(context);

    const existing = (await readCookies(client, context)).items.find((cookie) => cookie.name === name
      && (!domain || cookie.domain === domain)
      && (!path || cookie.path === path));

    const params = {
      name,
      value: String(value ?? ''),
      domain: domain || (existing ? existing.domain : hostname),
      path: path || (existing ? existing.path : '/'),
      secure: existing ? existing.secure : context.origin?.startsWith('https:') || false,
      httpOnly: existing ? existing.http_only : false,
    };
    if (existing && existing.same_site) params.sameSite = existing.same_site;
    if (existing && existing.expires) params.expires = existing.expires;

    const res = await client.Network.setCookie(params);
    if (res && res.success === false) {
      const err = new Error(`Chrome rejected the cookie "${name}" for ${params.domain}${params.path}`);
      err.code = 'COOKIE_REJECTED';
      throw err;
    }
    return { name, domain: params.domain, path: params.path, created: !existing };
  });
}

async function cookieRemove(host, port, targetId, { name, domain, path }) {
  return withSession(host, port, targetId, async (client) => {
    const context = await pageContext(client);
    const params = { name };
    if (domain) params.domain = domain;
    if (path) params.path = path;
    if (!domain) {
      // Without a domain Chrome deletes nothing, so fall back to the page's own
      // host rather than reporting a deletion that did not happen.
      try { params.domain = new URL(context.url).hostname; } catch (error) { requireOrigin(context); }
    }
    await client.Network.deleteCookies(params);
    return { name, domain: params.domain || null, path: params.path || null };
  });
}

async function cookieClear(host, port, targetId) {
  return withSession(host, port, targetId, async (client) => {
    const context = await pageContext(client);
    const cookies = (await readCookies(client, context)).items;
    for (const cookie of cookies) {
      try {
        await client.Network.deleteCookies({ name: cookie.name, domain: cookie.domain, path: cookie.path });
      } catch (error) { /* one stubborn cookie must not strand the rest */ }
    }
    return { removed: cookies.length };
  });
}


// --- Moving a whole store at once -----------------------------------------
// One item at a time is right for editing and useless for carrying a session
// from one instance to another, which is a dozen localStorage keys and a
// handful of cookies that only mean anything together. Half of them written is
// not a session, so these report exactly what landed and what did not rather
// than stopping at the first refusal.

// Chrome will not take a set of items in one command, so the page is asked to
// do it in one evaluation instead. The whole set goes in as a JSON argument,
// never interpolated into the source: a value holding a quote or a newline
// would otherwise break the expression or, worse, run as code.
async function pageStorageWriteMany(client, area, items, clear) {
  const store = area === 'local' ? 'localStorage' : 'sessionStorage';
  const expression = `(function (items, clear) {
    var store = window.${store};
    if (clear) store.clear();
    var failures = [];
    for (var i = 0; i < items.length; i += 1) {
      try { store.setItem(items[i].key, items[i].value); }
      catch (e) { failures.push({ key: items[i].key, error: String(e && e.message || e) }); }
    }
    return JSON.stringify(failures);
  })(${JSON.stringify(items)}, ${JSON.stringify(Boolean(clear))})`;

  const result = await client.Runtime.evaluate({ expression, returnByValue: true, awaitPromise: false });
  if (result.exceptionDetails) {
    const err = new Error(result.exceptionDetails.exception?.description || 'The page refused the write');
    err.code = 'STORAGE_WRITE_FAILED';
    throw err;
  }
  try { return JSON.parse(result.result?.value || '[]'); } catch (error) { return []; }
}

/**
 * Write a whole localStorage or sessionStorage area.
 *
 * @param {'local'|'session'} area
 * @param {Array<{key: string, value: string}>} items
 * @param {'merge'|'replace'} mode  replace empties the area first
 */
async function storageWriteMany(host, port, targetId, { area, items, mode = 'merge' }) {
  const isLocal = assertArea(area);
  const list = Array.isArray(items) ? items : [];
  const replace = mode === 'replace';

  return withSession(host, port, targetId, async (client) => {
    const context = await pageContext(client);
    const origin = requireOrigin(context);
    const before = await readArea(client, context, area);

    let removed = 0;
    let source = 'cdp';
    const failures = [];

    // Emptied first, and only then refilled, so what is left afterwards is
    // exactly what was sent. Merging into a store that still holds another
    // account's keys is how two sessions end up half mixed.
    if (replace) {
      try {
        await withStorageId(client, origin, isLocal, (storageId) => client.DOMStorage.clear({ storageId }));
      } catch (error) {
        await pageStorageWriteMany(client, area, [], true);
        source = 'page';
      }
      removed = before.items.length;
    }

    if (source === 'cdp') {
      for (let i = 0; i < list.length; i += 1) {
        try {
          await withStorageId(client, origin, isLocal,
            (storageId) => client.DOMStorage.setDOMStorageItem({ storageId, key: list[i].key, value: list[i].value }));
        } catch (error) {
          // The first refusal is taken as "this protocol path does not work
          // here" and everything from there on goes through the page in one
          // evaluation. Retrying each item down a route that has already
          // failed would turn a 200-key paste into 200 failing round trips.
          source = 'page';
          failures.push(...await pageStorageWriteMany(client, area, list.slice(i), false));
          break;
        }
      }
    } else {
      failures.push(...await pageStorageWriteMany(client, area, list, false));
    }

    return {
      area,
      origin,
      source,
      mode: replace ? 'replace' : 'merge',
      written: list.length - failures.length,
      failed: failures.length,
      failures,
      removed,
    };
  });
}

// Accepts this server's own export shape, Chrome's protocol shape, and the
// shape the popular cookie-export extensions use, because those are what a
// person actually has on their clipboard.
function normalizeCookieInput(raw, fallbackHost, originIsHttps) {
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!name) return { error: 'a cookie with no name' };

  const sameSiteRaw = raw.sameSite ?? raw.same_site ?? null;
  const sameSite = typeof sameSiteRaw === 'string' && sameSiteRaw
    ? { strict: 'Strict', lax: 'Lax', none: 'None', no_restriction: 'None', unspecified: null }[sameSiteRaw.toLowerCase()] ?? null
    : null;

  const expiresRaw = raw.expires ?? raw.expirationDate ?? null;
  const expires = Number.isFinite(Number(expiresRaw)) && Number(expiresRaw) > 0 ? Number(expiresRaw) : null;

  const domain = (typeof raw.domain === 'string' && raw.domain) ? raw.domain : fallbackHost;
  if (!domain) return { error: `"${name}" carries no domain and this tab has no host to borrow one from` };

  const cookie = {
    name,
    value: String(raw.value ?? ''),
    domain,
    path: (typeof raw.path === 'string' && raw.path) ? raw.path : '/',
    secure: raw.secure !== undefined ? Boolean(raw.secure) : Boolean(originIsHttps),
    httpOnly: Boolean(raw.httpOnly ?? raw.http_only ?? false),
  };
  if (sameSite) cookie.sameSite = sameSite;
  // SameSite=None without Secure is refused by Chrome outright. The cookie
  // came from somewhere that had both, so carrying the flag over is what the
  // operator meant.
  if (cookie.sameSite === 'None') cookie.secure = true;
  if (expires) cookie.expires = expires;
  return { cookie };
}

/**
 * Write a set of cookies, each keeping the flags it arrived with.
 *
 * Unlike the single-cookie editor this does not read the existing one first:
 * these cookies are being carried in from somewhere else, and their own flags
 * are the ones that matter.
 */
async function cookieWriteMany(host, port, targetId, { cookies, mode = 'merge' }) {
  const list = Array.isArray(cookies) ? cookies : [];
  const replace = mode === 'replace';

  return withSession(host, port, targetId, async (client) => {
    const context = await pageContext(client);
    let hostname = '';
    try { hostname = new URL(context.url).hostname; } catch (error) { /* opaque */ }

    let removed = 0;
    if (replace) {
      const existing = (await readCookies(client, context)).items;
      for (const cookie of existing) {
        try {
          await client.Network.deleteCookies({ name: cookie.name, domain: cookie.domain, path: cookie.path });
          removed += 1;
        } catch (error) { /* one stubborn cookie must not strand the rest */ }
      }
    }

    const failures = [];
    let written = 0;
    for (const raw of list) {
      const { cookie, error } = normalizeCookieInput(raw || {}, hostname, context.origin?.startsWith('https:'));
      if (error) { failures.push({ name: raw?.name || '', error }); continue; }
      try {
        const res = await client.Network.setCookie(cookie);
        if (res && res.success === false) throw new Error(`Chrome rejected it for ${cookie.domain}${cookie.path}`);
        written += 1;
      } catch (err) {
        failures.push({ name: cookie.name, domain: cookie.domain, path: cookie.path, error: err.message });
      }
    }

    return {
      area: 'cookies',
      origin: context.origin,
      mode: replace ? 'replace' : 'merge',
      written,
      failed: failures.length,
      failures,
      removed,
    };
  });
}

module.exports = {
  getTabs,
  captureFrame,
  setEmulation,
  getEmulation,
  setViewportFit,
  getViewportFit,
  clearEmulationState,
  clearEmulationForEndpoint,
  getBrowserUserAgent,
  getSelection,
  insertText,
  newTab,
  closeTab,
  listPageTargets,
  clampScale,
  evaluateInTab,
  getPageDump,
  inspectAt,
  hideHighlight,
  dumpAllPages,
  captureAllPages,
  reloadTab,
  historyGo,
  exportCookies,
  printToPdf,
  captureScreenshot,
  navigateTab,
  bringToFront,
  sendInput,
  importCookies,
  importStorage,
  storageSnapshot,
  storageSetItem,
  storageWriteMany,
  cookieWriteMany,
  storageRemoveItem,
  storageClearArea,
  cookieSet,
  cookieRemove,
  cookieClear,
  assertDebugEndpointReachable,
};
