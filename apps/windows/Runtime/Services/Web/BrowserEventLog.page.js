(function (control, emit, identify) {
  if (globalThis.__oxEventControl) return;
  globalThis.__oxEventControl = control;
  const main = window === top;
  const urlBase = Object.getOwnPropertyDescriptor(Node.prototype, 'baseURI')?.get;
  const baseURI = () => urlBase?.call(document) || document.baseURI;
  const sensitive = /authorization|cookie|token|secret|password|passwd|api[-_]?key|session|credential|signature|nonce|jwt|(?:^|[^a-z0-9])(?:auth|code|otp|totp|pin|mfa)(?:$|[^a-z0-9])/i;
  const redactURL = raw => {
    try {
      const url = new URL(raw, baseURI());
      if (url.username || url.password) { url.username = '[REDACTED]'; url.password = '[REDACTED]'; }
      if (sensitive.test(url.pathname)) url.pathname = '/[REDACTED]';
      for (const key of [...url.searchParams.keys()]) if (sensitive.test(key)) url.searchParams.set(key, '[REDACTED]');
      if (sensitive.test(url.hash)) url.hash = '#[REDACTED]';
      return url.href;
    } catch { return '[UNPARSEABLE URL]'; }
  };
  const send = value => {
    if (!control.active || !emit) return;
    try { emit({ timestamp: Date.now(), frameId: identify(), ...value }); } catch {}
  };
  const text = values => values.map(value => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return `${value.name}: ${value.message}`;
    try { return JSON.stringify(value); } catch { return String(value); }
  }).join(' ').slice(0, 2000);
  for (const [method, type] of [['warn', 'warning'], ['error', 'error']]) {
    const original = console[method];
    if (typeof original !== 'function') continue;
    console[method] = function (...values) {
      try { if (control.active) send({ event: 'console', type, text: text(values) }); } catch {}
      return original.apply(this, values);
    };
  }
  addEventListener('error', event => {
    if (event instanceof ErrorEvent) send({ event: 'pageerror', message: String(event.message).slice(0, 2000), stack: String(event.error?.stack ?? '').slice(0, 4000) });
  });
  addEventListener('unhandledrejection', event => {
    const reason = event.reason;
    send({ event: 'pageerror', message: String(reason?.message ?? reason).slice(0, 2000), stack: String(reason?.stack ?? '').slice(0, 4000) });
  });
  let parentId = null;
  try { if (!main) parentId = parent.__oxDocumentID ?? null; } catch {}
  send(main ? { event: 'framenavigated', url: redactURL(location.href) } : { event: 'frameattached', url: redactURL(location.href), parentId });
  if (!main) addEventListener('pagehide', () => send({ event: 'framedetached', parentId }));
  addEventListener('DOMContentLoaded', () => send({ event: 'domcontentloaded' }));
  addEventListener('load', () => send({ event: 'load' }));
  if (!main) return;
  const nativeFormData = globalThis.FormData;
  const protectedForms = new WeakSet();
  const hasPrivateInputs = form => [...form.elements].some(field => field.type === 'password' ||
    /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[\w-]+)(?:$|\s)/i.test(field.autocomplete || ''));
  if (nativeFormData && control.includeBodies) globalThis.FormData = new Proxy(nativeFormData, {
    construct(target, args, receiver) {
      const result = Reflect.construct(target, args, receiver);
      try { if (args[0] instanceof HTMLFormElement && hasPrivateInputs(args[0])) protectedForms.add(result); } catch {}
      return result;
    },
  });
  const includesBody = url => {
    if (!control.includeBodies) return false;
    try {
      const path = new URL(url, baseURI()).pathname;
      return !/auth|sign[-_]?in|login|logon|password|passkey|credential|otp|totp|mfa|\[REDACTED\]|%5Bredacted%5D/i.test(path);
    } catch { return false; }
  };
  const headers = value => {
    const result = {};
    try {
      let count = 0;
      for (const [key, item] of new Headers(value)) {
        if (count++ >= 64) break;
        result[key] = sensitive.test(key) ? '[REDACTED]' : String(item).slice(0, 2048);
      }
    } catch {}
    return result;
  };
  const body = value => {
    if (value == null || protectedForms.has(value)) return null;
    if (value instanceof URLSearchParams || nativeFormData && value instanceof nativeFormData) {
      const fields = {};
      let count = 0;
      for (const [key, entry] of value) {
        if (count++ >= 64) break;
        fields[key] = sensitive.test(key) ? '[REDACTED]' : String(entry).slice(0, 2048);
      }
      return JSON.stringify(fields).slice(0, 8192);
    }
    if (typeof value !== 'string') return `[${value.constructor?.name || typeof value}]`;
    const raw = value.slice(0, 8192);
    try {
      const parsed = JSON.parse(raw);
      const clean = item => Array.isArray(item) ? item.map(clean) : item && typeof item === 'object'
        ? Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, sensitive.test(key) ? '[REDACTED]' : clean(entry)])) : item;
      return JSON.stringify(clean(parsed));
    } catch { return sensitive.test(raw) ? '[REDACTED]' : raw; }
  };
  const readResponseBody = async response => {
    let reader;
    try { reader = response.body?.getReader?.(); } catch { return null; }
    if (!reader) return null;
    const decoder = new TextDecoder();
    let value = '';
    let remaining = 8192;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}); }, 1000);
    try {
      while (!timedOut && remaining > 0) {
        const chunk = await reader.read();
        if (chunk.done) { value = (value + decoder.decode()).slice(0, 8192); break; }
        const part = chunk.value.subarray(0, remaining);
        remaining -= part.byteLength;
        value += decoder.decode(part, { stream: remaining > 0 });
        if (!remaining) { void reader.cancel().catch(() => {}); break; }
      }
    } catch { return null; }
    finally { clearTimeout(timeout); }
    return timedOut ? null : body(value);
  };
  const originalFetch = globalThis.fetch;
  let activeBodyReaders = 0;
  const responseURL = Object.getOwnPropertyDescriptor(globalThis.Response?.prototype ?? {}, 'url')?.get;
  if (originalFetch) globalThis.fetch = async function (input, init) {
    if (!control.active) return originalFetch.apply(this, arguments);
    const generation = control.generation;
    const sendCurrent = value => { if (generation === control.generation) send(value); };
    const started = Date.now();
    let item;
    try {
      const request = input instanceof Request ? input : null;
      item = { resourceType: 'fetch', method: init?.method || request?.method || 'GET', url: redactURL(request?.url || input) };
      send({ event: 'request', ...item, requestHeaders: headers(init?.headers || request?.headers), requestBody: includesBody(item.url) ? body(init?.body) : null });
    } catch {}
    let response;
    try { response = await originalFetch.apply(this, arguments); }
    catch (error) {
      if (item) sendCurrent({ event: 'requestfailed', ...item, failure: 'FetchError', durationMs: Date.now() - started });
      throw error;
    }
    if (!item || !control.active || generation !== control.generation) return response;
    try {
      const finalURL = responseURL?.call(response);
      if (!finalURL) return response;
      const result = { event: 'response', ...item, requestURL: item.url, url: redactURL(finalURL), status: response.status,
        responseHeaders: headers(response.headers), durationMs: Date.now() - started };
      if (!includesBody(item.url) || !includesBody(finalURL) || activeBodyReaders >= 4) sendCurrent(result);
      else {
        try {
          const clone = response.clone();
          activeBodyReaders++;
          void readResponseBody(clone).then(responseBody => sendCurrent({ ...result, responseBody }),
            () => sendCurrent({ ...result, responseBody: null })).finally(() => { activeBodyReaders--; });
        } catch { sendCurrent({ ...result, responseBody: null }); }
      }
    } catch {}
    return response;
  };
  const xhr = globalThis.XMLHttpRequest?.prototype;
  const open = xhr?.open;
  const setRequestHeader = xhr?.setRequestHeader;
  const xhrSend = xhr?.send;
  const xhrResponseURL = xhr && Object.getOwnPropertyDescriptor(xhr, 'responseURL')?.get;
  const requests = new WeakMap();
  if (open) xhr.open = function (method, url) {
    const result = open.apply(this, arguments);
    try { requests.set(this, { resourceType: 'xhr', method, url: redactURL(url), requestHeaders: Object.create(null) }); } catch {}
    return result;
  };
  if (setRequestHeader) xhr.setRequestHeader = function (key, value) {
    const result = setRequestHeader.apply(this, arguments);
    const item = requests.get(this);
    try { if (item) item.requestHeaders[key] = sensitive.test(key) ? '[REDACTED]' : String(value).slice(0, 2048); } catch {}
    return result;
  };
  if (xhrSend) xhr.send = function (value) {
    const item = requests.get(this);
    if (!control.active || !item) return xhrSend.apply(this, arguments);
    const generation = control.generation;
    const includeBodies = includesBody(item.url);
    const started = Date.now();
    const { requestHeaders, ...request } = item;
    try { send({ event: 'request', ...request, requestHeaders, requestBody: includeBodies ? body(value) : null }); } catch {}
    const received = () => {
      if (!control.active || generation !== control.generation) return;
      if (this.status === 0) { send({ event: 'requestfailed', ...request, failure: 'NetworkError', durationMs: Date.now() - started }); return; }
      const finalURL = xhrResponseURL?.call(this);
      if (!finalURL) return;
      const responseHeaders = Object.create(null);
      try {
        for (const line of this.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
          const index = line.indexOf(':');
          if (index > 0) {
            const key = line.slice(0, index);
            responseHeaders[key] = sensitive.test(key) ? '[REDACTED]' : line.slice(index + 1).trim().slice(0, 2048);
          }
        }
      } catch {}
      let responseBody = null;
      if (includeBodies && includesBody(finalURL)) { try { responseBody = body(this.responseText); } catch {} }
      send({ event: 'response', ...request, requestURL: request.url, url: redactURL(finalURL), status: this.status,
        responseHeaders, responseBody, durationMs: Date.now() - started });
    };
    this.addEventListener('loadend', received, { once: true });
    try { return xhrSend.apply(this, arguments); }
    catch (error) { this.removeEventListener('loadend', received); throw error; }
  };
  addEventListener('submit', event => {
    const form = event.target;
    if (!control.active || event.defaultPrevented || !(form instanceof HTMLFormElement)) return;
    const submitter = event.submitter;
    const action = submitter?.hasAttribute('formaction') ? submitter.formAction : form.action;
    const method = submitter?.hasAttribute('formmethod') ? submitter.formMethod : form.method;
    if (method.toLowerCase() === 'dialog') return;
    send({ event: 'request', resourceType: 'document', method: (method || 'GET').toUpperCase(), url: redactURL(action || location.href) });
  });
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.startTime >= (control.since ?? 0)) send({ event: 'requestfinished', resourceType: entry.initiatorType, url: redactURL(entry.name), durationMs: Math.round(entry.duration) });
      }
    }).observe({ entryTypes: ['resource'] });
  } catch {}
  const OriginalWebSocket = globalThis.WebSocket;
  if (OriginalWebSocket) globalThis.WebSocket = new Proxy(OriginalWebSocket, {
    construct(target, args) {
      send({ event: 'websocket', url: redactURL(args[0]) });
      return Reflect.construct(target, args);
    }
  });
})
