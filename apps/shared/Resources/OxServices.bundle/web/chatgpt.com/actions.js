function createEmbeddedAutomation({ timeout = 5000 } = {}) {
  const normalize = value => String(value ?? "").replace(/\s+/g, " ").trim();
  const matches = (actual, expected, exact = false) => exact
    ? normalize(actual) === normalize(expected)
    : normalize(actual).toLowerCase().includes(normalize(expected).toLowerCase());
  const visible = element => {
    if (!element.isConnected || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    for (let node = element; node?.nodeType === 1; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    }
    return element.getClientRects().length > 0;
  };
  const disabled = element => element.matches(":disabled") || !!element.closest('[aria-disabled="true"], [inert]');
  const label = element => {
    const ids = element.getAttribute("aria-labelledby");
    if (ids) {
      const text = normalize(ids.split(/\s+/).map(id => element.ownerDocument.getElementById(id)?.textContent ?? "").join(" "));
      if (text) return text;
    }
    if (element.hasAttribute("aria-label")) return normalize(element.getAttribute("aria-label"));
    if (element.labels?.length) return normalize(Array.from(element.labels, item => item.textContent).join(" "));
    if (element.tagName === "IMG") return normalize(element.getAttribute("alt"));
    if (element.tagName === "INPUT" && ["submit", "reset", "button"].includes(element.type)) return normalize(element.value);
    return normalize(element.getAttribute("title") || (["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName) ? "" : element.textContent));
  };
  const role = element => {
    const explicit = element.getAttribute("role")?.trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = element.tagName;
    if (tag === "INPUT") {
      const type = element.type;
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (["checkbox", "radio"].includes(type)) return type;
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return "searchbox";
      if (["text", "email", "tel", "url"].includes(type)) return "textbox";
      return "";
    }
    if (tag === "A") return element.hasAttribute("href") ? "link" : "";
    if (tag === "SELECT") return element.multiple || element.size > 1 ? "listbox" : "combobox";
    if (/^H[1-6]$/.test(tag)) return "heading";
    return ({ BUTTON: "button", TEXTAREA: "textbox", OPTION: "option", IMG: "img", UL: "list", OL: "list", LI: "listitem", TABLE: "table", TR: "row", TD: "cell", TH: "columnheader", DIALOG: "dialog", MAIN: "main", NAV: "navigation" })[tag] ?? "";
  };
  const duration = value => {
    const ms = value ?? timeout;
    if (!Number.isFinite(ms) || ms < 0 || ms > 30000) throw new Error("Automation timeout must be between 0 and 30000 ms");
    return ms;
  };
  duration(timeout);
  const pause = () => new Promise(resolve => setTimeout(resolve, 25));
  const locator = (resolve, description) => {
    const unique = () => {
      const elements = resolve();
      if (elements.length > 1) throw new Error(`Strict locator matched ${elements.length} elements: ${description}`);
      return elements[0];
    };
    const wait = async (predicate, options = {}) => {
      const deadline = Date.now() + duration(options.timeout);
      for (;;) {
        const element = unique();
        if (predicate(element)) return element;
        if (Date.now() >= deadline) throw new Error(`Locator condition timed out: ${description}`);
        await pause();
      }
    };
    const actionable = options => wait(element => element && visible(element) && !disabled(element), options);
    const clickElement = element => {
      element.scrollIntoView({ block: "center", inline: "center" });
      const rect = element.getBoundingClientRect();
      const hit = element.ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!hit || hit !== element && !element.contains(hit)) throw new Error(`Locator is obscured: ${description}`);
      if (!element.isConnected || disabled(element)) throw new Error(`Locator became unavailable: ${description}`);
      element.click();
    };
    const api = {
      ...queries(() => resolve()),
      filter({ hasText }) {
        if (typeof hasText !== "string") throw new Error("filter requires a string hasText");
        return locator(() => resolve().filter(element => matches(element.textContent, hasText)), `${description}.filter`);
      },
      nth(index) {
        if (!Number.isSafeInteger(index) || index < 0) throw new Error("nth requires a nonnegative integer");
        return locator(() => resolve().slice(index, index + 1), `${description}.nth(${index})`);
      },
      first() { return api.nth(0); },
      last() { return locator(() => resolve().slice(-1), `${description}.last()`); },
      async count() { return resolve().length; },
      async isVisible() { const element = unique(); return !!element && visible(element); },
      async waitFor({ state = "visible", ...options } = {}) {
        if (!["attached", "detached", "visible", "hidden"].includes(state)) throw new Error("Unsupported locator state");
        await wait(element => state === "attached" ? !!element : state === "detached" ? !element : state === "visible" ? !!element && visible(element) : !element || !visible(element), options);
      },
      async innerText(options) { return (await wait(element => !!element, options)).innerText; },
      async textContent(options) { return (await wait(element => !!element, options)).textContent; },
      async getAttribute(name, options) { return (await wait(element => !!element, options)).getAttribute(name); },
      async allTextContents() { return resolve().map(element => element.textContent ?? ""); },
      async click(options) { clickElement(await actionable(options)); },
      async fill(value, options) {
        if (typeof value !== "string") throw new Error("fill requires a string");
        const element = await actionable(options);
        if (element.readOnly) throw new Error(`Locator is read-only: ${description}`);
        if (element.tagName === "INPUT" && !["text", "email", "password", "search", "tel", "url", "number"].includes(element.type)) throw new Error("Unsupported input type for fill");
        const view = element.ownerDocument.defaultView;
        const prototype = element.tagName === "INPUT" ? view.HTMLInputElement.prototype : element.tagName === "TEXTAREA" ? view.HTMLTextAreaElement.prototype : null;
        element.focus();
        if (prototype) Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
        else if (element.isContentEditable) element.textContent = value;
        else throw new Error("fill requires an input, textarea, or contenteditable element");
        element.dispatchEvent(new view.Event("input", { bubbles: true }));
        element.dispatchEvent(new view.Event("change", { bubbles: true }));
      },
      async check(options) { await api.setChecked(true, options); },
      async uncheck(options) { await api.setChecked(false, options); },
      async setChecked(checked, options) {
        if (typeof checked !== "boolean") throw new Error("setChecked requires a boolean");
        const element = await actionable(options);
        if (element.tagName !== "INPUT" || !["checkbox", "radio"].includes(element.type)) throw new Error("setChecked requires a checkbox or radio input");
        if (element.checked === checked) return;
        clickElement(element);
        if (element.checked !== checked) throw new Error("Checked state unverified after dispatch; inspect before retrying");
      },
      async selectOption(value, options) {
        const values = Array.isArray(value) ? value : [value];
        if (values.some(item => typeof item !== "string")) throw new Error("selectOption accepts string values only");
        const element = await actionable(options);
        if (element.tagName !== "SELECT" || !element.multiple && values.length !== 1) throw new Error("Invalid selectOption target or values");
        const selected = Array.from(element.options).filter(option => values.includes(option.value));
        if (values.some(value => !selected.some(option => option.value === value)) || selected.some(option => option.disabled || option.parentElement?.disabled)) throw new Error("Select option is missing or disabled");
        for (const option of element.options) option.selected = values.includes(option.value);
        const view = element.ownerDocument.defaultView;
        element.dispatchEvent(new view.Event("input", { bubbles: true }));
        element.dispatchEvent(new view.Event("change", { bubbles: true }));
        return selected.map(option => option.value);
      },
    };
    return api;
  };
  function queries(roots) {
    const find = predicate => [...new Set(roots().flatMap(root => Array.from(root.querySelectorAll("*"))))].filter(predicate);
    return {
      locator(selector) { return locator(() => [...new Set(roots().flatMap(root => Array.from(root.querySelectorAll(selector))))], "css locator"); },
      getByRole(expected, { name, exact = false, includeHidden = false } = {}) {
        return locator(() => find(element => role(element) === expected && (includeHidden || visible(element)) && (name === undefined || matches(label(element), name, exact))), `role=${expected}`);
      },
      getByLabel(text, { exact = false } = {}) {
        return locator(() => find(element => element.matches("input, textarea, select, button, [contenteditable], [aria-label], [aria-labelledby]") && matches(label(element), text, exact)), "label locator");
      },
      getByText(text, { exact = false } = {}) {
        return locator(() => find(element => !element.matches("script, style, head, title") && matches(element.textContent, text, exact)
          && !Array.from(element.children).some(child => matches(child.textContent, text, exact))), "text locator");
      },
      getByPlaceholder(text, { exact = false } = {}) {
        return locator(() => find(element => element.hasAttribute("placeholder") && matches(element.getAttribute("placeholder"), text, exact)), "placeholder locator");
      },
      getByTestId(value) { return locator(() => find(element => element.getAttribute("data-testid") === value), "test id locator"); },
    };
  }
  return queries(() => [document]);
}

(() => {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const visible = e => !!e && !!(e.getBoundingClientRect().width && e.getBoundingClientRect().height);
  const one = selector => [...document.querySelectorAll(selector)].find(visible);
  let pageRef;
  const reference = () => (location.pathname.startsWith('/c/') || /^\/dots\/(?!home$|new$)[^/]+$/.test(location.pathname)) ? location.origin + location.pathname : (pageRef ||= 'page:' + crypto.randomUUID());
  const pageUrl = () => location.origin + location.pathname;
  async function waitFor(get, message, timeout = 15000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const value = get(); if (value) return value; await pause(150); }
    throw new Error(message);
  }
  async function identity() {
    const r = await fetch('/api/auth/session', {credentials:'include', cache:'no-store'});
    if (r.redirected) throw new Error('Unexpected redirect checking ChatGPT session');
    let j; try { j = await r.json(); } catch { throw new Error('Invalid ChatGPT session response'); }
    if (r.status !== 200 || !j || typeof j !== 'object' || Array.isArray(j))
      throw new Error('Unclassified ChatGPT session response: HTTP ' + r.status);
    if (j.user && typeof j.user === 'object' && typeof j.user.id === 'string' && j.user.id) return j.user;
    const keys = Object.keys(j);
    if (!('user' in j) && keys.every(key => key === 'WARNING_BANNER')) return null;
    throw new Error('Unclassified ChatGPT session response shape');
  }
  const composer = () => [...document.querySelectorAll('textarea#mobile-composer-prompt, textarea[aria-label="Chat with ChatGPT"], textarea[placeholder="Ask ChatGPT"], [contenteditable="true"][role="textbox"][aria-label="Ask ChatGPT"]')].find(e=>visible(e)&&!e.id.startsWith('pending-'));
  const roleNodes = () => { const legacy = [...document.querySelectorAll('[data-message-author-role="user"], [data-message-author-role="assistant"]')].filter(visible); if (legacy.length) return legacy; return [...document.querySelectorAll('main h4')].filter(h => /^(You said:|ChatGPT said:)$/.test(h.textContent.trim())).map(h => { const role = h.textContent.trim() === 'You said:' ? 'user' : 'assistant'; const e = h.parentElement.querySelector(role === 'user' ? '[data-user-message-bubble]' : '[data-markdown-text-style="assistant-message"]'); if (e) e.setAttribute('data-ox-message-role',role); return e; }).filter(visible); };
  const nodeRole = e => e.getAttribute('data-message-author-role') || e.getAttribute('data-ox-message-role');
  const richInt = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
  const richUrl = v => { if (typeof v !== 'string' || !v) return null; try { const u=new URL(v,location.origin); return ['http:','https:'].includes(u.protocol)?u.href:null; } catch { return null; } };
  const richFiles = (e,source) => { const out=[]; for(const img of e.querySelectorAll('img[src]')){const u=richUrl(img.currentSrc||img.src);if(!u||img.getAttribute('aria-hidden')==='true'||(img.naturalWidth&&img.naturalWidth<64))continue;out.push({id:null,name:img.alt||'',kind:'image',mimeType:null,sizeBytes:null,url:u,thumbnailUrl:null,width:richInt(img.naturalWidth),height:richInt(img.naturalHeight),pageCount:null,tokenCount:null,source,downloadable:true});} for(const x of e.querySelectorAll('a[href][download],a[href*="/files/"],a[href*="download"],a[href$=".pdf"],a[href$=".docx"],a[href$=".csv"],a[href$=".zip"]')){const u=richUrl(x.href);if(!u)continue;out.push({id:null,name:x.getAttribute('download')||clean(x.textContent),kind:/\.pdf(?:$|\?)/i.test(u)?'document':'file',mimeType:null,sizeBytes:null,url:u,thumbnailUrl:null,width:null,height:null,pageCount:null,tokenCount:null,source,downloadable:true});}const seen=new Set;return out.filter(f=>{if(seen.has(f.url))return false;seen.add(f.url);return true;}); };
  const messageFrom = e => { const role=nodeRole(e); return {role,text:(e.innerText||'').trim(),files:richFiles(e,role==='assistant'?'generated':'attachment')}; };
  const messages = () => roleNodes().map(messageFrom).filter(m => m.text || m.files.length);
  async function send(message, fresh) {
    if (!message || !message.trim()) throw new Error('A nonempty message is required');
    const input = await waitFor(composer, 'ChatGPT composer is not ready; pending startup placeholders cannot accept messages', 3000);
    if (fresh && (location.pathname !== '/' || roleNodes().length)) throw new Error('Refusing to send: this is not a fresh conversation');
    if ((input.value ?? input.innerText ?? '').trim()) throw new Error('Refusing to overwrite an existing message draft');
    if (one('button[aria-label="Stop generating"], button[data-testid="stop-button"]')) throw new Error('A response is already generating');
    const before = new Set(roleNodes());
    input.focus();
    if (input.tagName === 'TEXTAREA') {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,message);
      input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:message}));
      input.dispatchEvent(new Event('change',{bubbles:true}));
    } else {
      const selection = getSelection(); const range = document.createRange();
      range.selectNodeContents(input); selection.removeAllRanges(); selection.addRange(range);
      if (!document.execCommand('insertText',false,message)) throw new Error('ChatGPT editor did not accept text');
    }
    await waitFor(() => clean(input.value ?? input.innerText) === clean(message), 'Message editor did not preserve the requested text', 3000);
    const button = await waitFor(() => {
      const b = one('button[aria-label="Send message"],button[aria-label="Send prompt"],button[data-testid="send-button"],button[type="submit"][aria-label="Send"]');
      return b && !b.disabled ? b : null;
    }, 'Send button unavailable; message remains as a draft', 5000);
    button.click();
    const end = Date.now() + 18000;
    let last = '', stable = 0;
    while (Date.now() < end) {
      const nodes = roleNodes().filter(e => !before.has(e) && nodeRole(e) === 'assistant');
      const node = nodes[nodes.length - 1];
      const text = (node?.innerText || '').trim();
      if (text !== last) { last=text; stable=Date.now(); }
      const stop = one('button[aria-label="Stop generating"],button[data-testid="stop-button"]');
      const accepted = roleNodes().some(e => !before.has(e) && nodeRole(e) === 'user' && clean(e.innerText) === clean(message));
      if (accepted && !stop && Date.now()-stable >= 1800 && (text || (node && richFiles(node,'generated').length))) return {response:text||null,responseFiles:node?richFiles(node,'generated'):[],conversationRef:reference(),url:pageUrl()};
      await pause(200);
    }
    throw new Error('Send outcome uncertain: response did not finish in time. Read the current conversation before any retry.');
  }
  async function modelMenu() {
    const button = await waitFor(() => one('button[aria-label="Select ChatGPT model"]'), 'ChatGPT model picker unavailable');
    if (button.getAttribute('aria-expanded') !== 'true') button.click();
    return waitFor(() => {
      const menu = [...document.querySelectorAll('[role="menu"]')].find(e=>visible(e) && e.querySelector('[role="menuitemradio"]'));
      return menu;
    }, 'Model choices did not appear', 5000);
  }
  const modelRows = menu => [...menu.querySelectorAll('[role="menuitemradio"]')].filter(visible).map(e => ({element:e,name:clean(e.innerText),selected:e.getAttribute('aria-checked')==='true',available:e.getAttribute('aria-disabled')!=='true' && !e.disabled}));
  const closeMenu = menu => menu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true}));

  let dotListObservation = null;
  let dotObserverInstalled = false;
  function installDotObserver() {
    if (dotObserverInstalled) return;
    if (typeof window.fetch !== 'function') throw new Error('ChatGPT request transport is unavailable');
    dotObserverInstalled = true;
    const dotFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      let observesDots = false;
      try {
        const url = typeof input === 'string' ? input : input?.url;
        const u = new URL(url, location.href);
        const method = String(init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
        observesDots = method === 'GET' && u.pathname === '/backend-api/tbo';
      } catch {}
      return dotFetch(input, init).then(response => {
        if (observesDots) {
          void response.clone().text().then(text => {
            let body = null;
            try { body = text ? JSON.parse(text) : null; } catch {}
            dotListObservation = {status: response.status, body, observedAt: Date.now()};
          });
        }
        return response;
      });
    };
  }
  const dotEligibility = () => {
    const text = clean([...document.querySelectorAll('h1,h2,h3,p')].filter(visible).map(e=>e.innerText).join(' '));
    const url = pageUrl();
    if (/aren['’]t available on your plan yet/i.test(text)) return {available:false,state:'plan_rollout',message:'Dots are still rolling out to this plan.',url};
    if (/aren['’]t available in your region yet/i.test(text)) return {available:false,state:'region_unavailable',message:'Dots are not available in this region yet.',url};
    if (/require a Pro plan/i.test(text)) return {available:false,state:'upgrade_required',message:'Dots require an eligible Pro plan.',url};
    if (/require a.*Business Premium seat/i.test(text)) return {available:false,state:'business_premium_required',message:'Dots require a Business Premium seat for this workspace.',url};
    if (/aren['’]t available in your workspace yet/i.test(text)) return {available:false,state:'workspace_unavailable',message:'Dots are not available in this workspace yet.',url};
    if (dotListObservation?.status === 200) return {available:true,state:'available',message:'Dots are available for this account.',url};
    if (/Couldn['’]t load your dot/i.test(text)) return {available:false,state:'unknown',message:'ChatGPT could not load the Dot profile.',url};
    return null;
  };
  async function triggerDotProfileRequest() {
    installDotObserver();
    if (dotListObservation && Date.now() - dotListObservation.observedAt < 30000) return;
    if (location.pathname !== '/dots') {
      history.pushState({},'', '/dots'); window.dispatchEvent(new PopStateEvent('popstate'));
      await waitFor(() => location.pathname === '/dots' || location.pathname === '/dots/home', 'Dots landing route did not load', 8000);
    }
    if (location.pathname === '/dots') {
      history.pushState({},'', '/dots/home'); window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }
  async function readDotAvailability() {
    installDotObserver();
    const immediate=dotEligibility();
    if(immediate) return immediate;
    await triggerDotProfileRequest();
    try { return await waitFor(dotEligibility, 'ChatGPT did not expose a recognized Dots availability state', 10000); }
    catch (error) {
      if (dotListObservation?.status === 404) return {available:false,state:'unknown',message:'Dots are not enabled for this ChatGPT account yet.',url:pageUrl()};
      if (dotListObservation?.status === 200) return {available:true,state:'available',message:'Dots are available for this account.',url:pageUrl()};
      throw error;
    }
  }
  async function observedDots() {
    let availability;
    try { availability=await readDotAvailability(); }
    catch { throw new Error('Dot profiles are unavailable for this ChatGPT account or rollout state'); }
    if(!availability.available) throw new Error(availability.message);
    await triggerDotProfileRequest();
    const observation = await waitFor(() => dotListObservation || dotEligibility(), 'ChatGPT did not issue its page-owned Dot profile request', 12000);
    if(!('status' in observation)) { if(!observation.available) throw new Error(observation.message); throw new Error('Dot profile response was not observed'); }
    if (observation.status === 404) throw new Error('Dots are not available for this ChatGPT account yet');
    if (observation.status !== 200) throw new Error('ChatGPT Dot profile request failed: HTTP ' + observation.status);
    const body = observation.body;
    if (!body || !Array.isArray(body.items) || !(body.cursor == null || typeof body.cursor === 'string')) throw new Error('Unexpected ChatGPT Dot profile response');
    if (body.items.length > 25) throw new Error('Dot profile page exceeds supported bound');
    const items = body.items.map(item => {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) throw new Error('Invalid ChatGPT Dot profile');
      const threadRef = typeof item.active_root_thread_id === 'string' && item.active_root_thread_id ? item.active_root_thread_id : (typeof item.root_thread_id === 'string' && item.root_thread_id ? item.root_thread_id : null);
      return {id:item.id,name:typeof item.display_name === 'string' ? item.display_name : null,status:typeof item.status === 'string' ? item.status : null,threadRef,url:threadRef ? location.origin + '/dots/' + encodeURIComponent(threadRef) : null};
    });
    return {items,complete:body.cursor == null};
  }

  let searchSession = null;
  let searchObserverInstalled = false;
  function installSearchObserver() {
    if (searchObserverInstalled) return;
    searchObserverInstalled = true;
    const originalFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      let query = null;
      try {
        const url = typeof input === 'string' ? input : input?.url;
        if (url && new URL(url,location.href).pathname === '/backend-api/global/search' && typeof init?.body === 'string') query = JSON.parse(init.body);
      } catch {}
      const session = searchSession;
      const matches = session && query?.query === session.query;
      return originalFetch(input, init).then(response => {
        if (matches) {
          const key = query.cursor ?? '';
          void response.clone().json().then(body => {
            if (searchSession !== session) return;
            if (!response.ok || !Array.isArray(body.items) || !(body.cursor === null || typeof body.cursor === 'string') || typeof body.partial_results !== 'boolean') throw new Error('Unexpected search response: HTTP ' + response.status);
            const items = body.items.filter(i=>i.source_type==='conversation').map(i=> {
              if(typeof i.payload?.conversation_id!=='string'||typeof i.title!=='string') throw new Error('Invalid conversation search result');
              return {id:i.payload.conversation_id,title:i.title,snippet:typeof i.snippet==='string'?i.snippet:null};
            });
            if(items.length>100) throw new Error('Search page exceeds supported result bound');
            session.pages.set(key,{items,nextCursor:body.cursor,partialResults:body.partial_results});
            while(session.pages.size>12) session.pages.delete(session.pages.keys().next().value);
          }).catch(error=>{ if(searchSession===session) session.errors.set(key,String(error.message||error)); });
        }
        return response;
      });
    };
  }
  const searchInput = () => one('[role="dialog"] input[role="combobox"]');
  const resultLinks = () => [...document.querySelectorAll('[role="dialog"] a[role="option"][href]')].filter(visible);
  const resultLink = id => resultLinks().find(e=>new URL(e.href).pathname==='/c/'+id);
  async function searchPage(args) {
    await waitFor(()=>{const e=composer();return e&&e.id!=='pending-home-input'?e:null;},'ChatGPT is still showing its startup placeholder',8000);
    installSearchObserver();
    const query = args.query.trim();
    if(!query) throw new Error('A nonempty search query is required');
    const key=args.cursor??'';
    if(key && (!searchSession || searchSession.query!==query || ![...searchSession.pages.values()].some(p=>p.nextCursor===key))) throw new Error('Search cursor is stale or belongs to another query; start a new search');
    if(!key && (!searchSession || searchSession.query!==query)) searchSession={query,pages:new Map(),errors:new Map()};
    if(!searchInput()) {
      if(!one('button[aria-label="Search"]')) one('button[aria-label="Show sidebar"]')?.click();
      const button=await waitFor(()=>one('button[aria-label="Search"]'),'Search button unavailable',4000);
      button.click();
    }
    const input=await waitFor(searchInput,'Search input did not become ready',6000).catch(error=>{const controls=[...document.querySelectorAll('input')].map(e=>({role:e.getAttribute('role'),placeholder:e.getAttribute('placeholder'),visible:visible(e)}));throw new Error(error.message+'; controls='+JSON.stringify(controls)+'; dialogs='+document.querySelectorAll('[role="dialog"]').length+'; path='+location.pathname+'; state='+document.readyState+'; searchButtons='+document.querySelectorAll('button[aria-label="Search"]').length+'; composer='+!!composer());});
    if(key && input.value!==query) throw new Error('Search panel changed; restart this query');
    if(!key && input.value!==query) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,query);
      input.dispatchEvent(new Event('input',{bubbles:true}));
    }
    if(key && !searchSession.pages.has(key)) {
      const panel=one('[role="dialog"] [role="tabpanel"]');
      if(!panel) throw new Error('Search results panel unavailable');
      panel.scrollTop=panel.scrollHeight;
      panel.dispatchEvent(new Event('scroll',{bubbles:true}));
    }
    const page=await waitFor(()=> {
      if(searchSession.errors.has(key)) throw new Error(searchSession.errors.get(key));
      return searchSession.pages.get(key);
    },'No fresh page-owned search response; close and reopen the service before retrying',12000);
    if(page.nextCursor===key) throw new Error('Search source did not advance its cursor');
    return {...page,items:page.items.map(i=>({...i,url:resultLink(i.id)?.href??null}))};
  }

  window.ox.install(({action}) => {
    action('preparePlusPlanReview', { async invoke() {
      if (location.pathname !== '/settings/billing') throw Error('Open ChatGPT Billing settings first.');
      const picker = createEmbeddedAutomation({timeout:9000});
      const dialog = picker.locator('[role="dialog"]').filter({hasText:'Upgrade your plan'});
      const plus = dialog.getByRole('button',{name:'Switch to Plus',exact:true});
      const all = dialog.getByRole('button',{name:'See all plans',exact:true});
      const ready = picker.getByRole('button',{name:'Close pricing',exact:true});
      if (!await ready.isVisible()) await picker.getByRole('button',{name:'Change plan',exact:true}).click();
      await ready.waitFor({state:'visible'});
      if (!await plus.isVisible()) {
        await all.click();
        await plus.waitFor({state:'visible'});
      }
      const b = [...document.querySelectorAll('[role="dialog"] button')].find(e=>visible(e)&&clean(e.innerText)==='Switch to Plus');
      const card = clean(b?.parentElement?.parentElement?.parentElement?.innerText);
      if (!/^Plus\b/.test(card) || !/\$20\b.*\/\s*month\b/i.test(card)) throw Error('Plus at $20 per month was not verified; no plan was changed.');
      return {plan:'ChatGPT Plus',monthlyPrice:'$20 per month'};
    }});
    action('getSubscriptionStatus', { async invoke() {
      if (location.pathname !== '/settings/billing') throw new Error('Open ChatGPT Billing settings first.');
      const until = Date.now() + 8000;
      do {
        for (const e of document.querySelectorAll('div')) {
          if (e.children.length || !visible(e)) continue;
          const change=clean(e.innerText).match(/^Your plan changes to (.+?) on ([A-Za-z]+\s+\d{1,2},\s+\d{4})\.?$/i);
          if (change) return {status:'changes',date:change[2],plan:null,nextPlan:change[1]};
        }
        for (const e of document.querySelectorAll('p')) {
          if (!visible(e)) continue;
          const m = clean(e.innerText).match(/^(?:Your plan )?(auto-renews|renews|expires|ends) on\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})\.?$/i);
          if (m) {
            const plan = e.parentElement?.parentElement?.innerText.split('\n').map(clean).find(t=>/^ChatGPT\s+(?:Plus|Pro|Go|Free|Business)\b/i.test(t)) || null;
            return {status: /renews/i.test(m[1]) ? 'renews' : 'expires', date: m[2], plan};
          }
        }
        await pause(150);
      } while (Date.now() < until);
      throw new Error('Billing settings did not display a recognized renewal or expiration date.');
    }});

    action('getDotAvailability',{async invoke(){return readDotAvailability();}});
    action('listDots',{async invoke(){return observedDots();}});
    action('openDot',{async invoke(args){
      const listed=await observedDots();
      const item=listed.items.find(i=>i.threadRef===args.threadRef);
      if(!item) throw new Error('Dot thread was not returned by the current profile list');
      const target='/dots/'+encodeURIComponent(item.threadRef);
      history.pushState({},'',target); window.dispatchEvent(new PopStateEvent('popstate'));
      await waitFor(()=>location.pathname===target&&(composer()||roleNodes().length),'Dot thread did not finish loading',15000);
      return {url:pageUrl(),conversationRef:reference()};
    }});
    action('getCurrentDotConversation',{async invoke(args){
      if(!/^\/dots\/(?!home$|new$)[^/]+$/.test(location.pathname)) throw new Error('Open a Dot thread first');
      await waitFor(()=>composer()||roleNodes().length,'Dot conversation is not ready',10000);
      const all=messages(),limit=args.limit??50;
      return {conversationRef:reference(),url:pageUrl(),messages:all.slice(-limit),renderedOnly:true,truncated:all.length>limit};
    }});
    action('continueDot',{async invoke(args){
      if(!/^\/dots\/(?!home$|new$)[^/]+$/.test(location.pathname)) throw new Error('Open a Dot thread first');
      if(args.conversationRef!==reference()) throw new Error('Stale Dot thread reference; read the current Dot conversation first');
      return send(args.message,false);
    }});
    action('getInterfaceState',{async invoke(){return {path:location.pathname,readyState:document.readyState,visibility:document.visibilityState,focused:document.hasFocus(),composer:!!composer(),composerKind:composer() ? composer().tagName+':'+(composer().getAttribute('aria-label')||'')+':'+(composer().id||'') : (document.querySelector('textarea[id^="pending-"]')?.id || 'unavailable'),composerControls:[...(composer()?.closest('form')?.querySelectorAll('button')||[])].map(e=>e.getAttribute('aria-label')||e.getAttribute('data-testid')||e.type),modelCandidates:[...document.querySelectorAll('button,[role=button]')].filter(e=>visible(e)&&/^(ChatGPT|GPT-|Auto$|Instant$|Thinking$|Pro$|Choose model|Select model)/.test(clean(e.innerText))).slice(0,8).map(e=>clean(e.innerText).slice(0,80)),dialogs:document.querySelectorAll('[role="dialog"]').length,inputs:document.querySelectorAll('input').length,viewport:innerWidth+'x'+innerHeight,controls:[...document.querySelectorAll('button[aria-label]')].filter(e=>/^(Search|Show sidebar|Hide sidebar|Select ChatGPT model|Close global search|Log in)$/.test(e.getAttribute('aria-label'))).map(e=>({label:e.getAttribute('aria-label'),visible:visible(e),disabled:!!e.disabled||e.getAttribute('aria-disabled')==='true',expanded:e.getAttribute('aria-expanded')}))};}});
    action('searchConversations',{async invoke(args){return searchPage(args);}});
    action('openSearchConversation',{async invoke(args){
      if(!searchSession || ![...searchSession.pages.values()].some(p=>p.items.some(i=>i.id===args.conversationId))) throw new Error('Search for this conversation first');
      if(searchInput()?.value!==searchSession.query) throw new Error('Search panel changed; search again');
      const link=await waitFor(()=>resultLink(args.conversationId),'Result is not loaded in the search panel',4000);
      const target=new URL(link.href).pathname;const previous=roleNodes();link.click();
      await waitFor(()=>location.pathname===target&&!searchInput()&&messages().length&&(!previous.length||roleNodes().some(e=>!previous.includes(e))),'Selected conversation did not finish loading',12000);
      return {url:pageUrl(),conversationRef:reference()};
    }});
    action('openConversation',{async invoke(args){
      await waitFor(composer,'ChatGPT is not ready');
      one('button[aria-label="Show sidebar"]')?.click();
      const rows = () => [...document.querySelectorAll('[role="button"][aria-label]')].filter(e=>visible(e)&&e.getAttribute('aria-label')===args.title&&e.querySelector('button[aria-label="Chat actions"]'));
      await waitFor(()=>rows().length,'Chat not found in loaded sidebar',5000);
      const matches=rows();if(matches.length!==1)throw new Error('Ambiguous chat title; refusing to choose');
      const before=location.pathname;const already=matches[0].getAttribute('aria-current')==='page';matches[0].click();
      await waitFor(()=>location.pathname.startsWith('/c/')&&(already||location.pathname!==before)&&messages().length,'Conversation did not finish loading',10000);
      return {url:pageUrl(),conversationRef:reference()};
    }});
    action('login', { async invoke() {
            const destination = 'https://chatgpt.com/auth/login';
            if (location.href !== new URL(destination, location.href).href)
                location.assign(destination);
            return null;
        } });
    action('listSessions', { async invoke() {
            const r = await fetch('/api/auth/session', { credentials: 'include', cache: 'no-store' });
            if (r.redirected || r.status !== 200)
                throw Error('Session discovery HTTP ' + r.status);
            const j = await r.json();
            if (!j || typeof j !== 'object' || Array.isArray(j))
                throw Error('Invalid session response');
            if (typeof j.user?.id === 'string' && j.user.id)
                return [{ id: j.user.id, label: j.user.email || j.user.name || j.user.id, url: 'https://chatgpt.com/' }];
            if (Object.keys(j).every(k => k === 'WARNING_BANNER') && [...document.querySelectorAll('button')].some(e => visible(e) && /^(Log in|Sign in)$/.test(e.textContent.trim())))
                return [];
            throw Error('Unclassified account state');
        } });
    action('getCurrentUser',{async invoke(){const j=await identity();if(!j)throw new Error('Sign in to ChatGPT');return {id:j.id,name:typeof j.name==='string'?j.name:null,email:typeof j.email==='string'?j.email:null};}});
    action('chat',{async invoke(args){return send(args.message,true);}});
    action('continueChat',{async invoke(args){if(args.conversationRef!==reference())throw new Error('Stale conversation reference; read the current conversation first');if(!messages().length)throw new Error('No loaded conversation to continue');return send(args.message,false);}});
    action('getCurrentConversation',{async invoke(args){await waitFor(composer,'ChatGPT conversation is not ready');const all=messages(),limit=args.limit??50;return {conversationRef:reference(),url:pageUrl(),messages:all.slice(-limit),renderedOnly:true,truncated:all.length>limit};}});
    action('listModels',{async invoke(){const menu=await modelMenu();const items=modelRows(menu).map(({element,...item})=>item);closeMenu(menu);if(!items.length)throw new Error('No model choices available');return {items,nextCursor:null};}});
    action('selectModel',{async invoke(args){let menu=await modelMenu();const row=modelRows(menu).find(r=>r.name===args.name);if(!row || !row.available){closeMenu(menu);throw new Error('Requested model is unavailable');}if(!row.selected)row.element.click();else closeMenu(menu);menu=await modelMenu();const selected=modelRows(menu).find(r=>r.name===args.name)?.selected===true;closeMenu(menu);if(!selected)throw new Error('Model selection was not confirmed; no retry performed');return {name:args.name,selected};}});
  });
})();
