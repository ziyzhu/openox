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

window.ox.install(({ action }) => {
    action('search', { async invoke(input) {
        const q = String(input.query ?? '').trim();
        if (!q) throw new Error('query is required');
        const n = Math.max(1, Math.min(50, Number(input.limit) || 10));
        let offset = 0, searchId = '';
        if (input.cursor) {
            let st; try { st = JSON.parse(decodeURIComponent(escape(atob(input.cursor)))); } catch (_) { throw new Error('Invalid cursor'); }
            if (st.q !== q) throw new Error('cursor belongs to a different query');
            offset = Number(st.o) || 0; searchId = st.s || '';
        }
        const items = [], seen = new Set();
        let hasMore = true;
        for (let page = 0; page < 5 && items.length < n && hasMore; page++) {
            const params = new URLSearchParams({ keyword: q, offset: String(offset), search_source: 'normal_search', aid: '1988', app_language: 'en', device_platform: 'web_pc' });
            if (searchId) params.set('search_id', searchId);
            const r = await fetch('/api/search/general/full/?' + params, { credentials: 'include' });
            const text = await r.text();
            let j; try { j = JSON.parse(text); } catch (_) { throw new Error('TikTok search returned a non-JSON response (HTTP ' + r.status + '); a verification check may be required'); }
            if (j.status_code !== 0) throw new Error('TikTok search failed (status ' + j.status_code + ')');
            if (!Array.isArray(j.data)) throw new Error('Unexpected TikTok search response');
            searchId = searchId || j.log_pb?.impr_id || '';
            for (const e of j.data) {
                const it = e.item;
                if (!it?.id || it.isAd || seen.has(it.id)) continue;
                seen.add(it.id); items.push(it);
            }
            hasMore = Boolean(j.has_more) && Number(j.cursor) > offset;
            offset = Number(j.cursor) || offset;
        }
        const out = items.slice(0, n);
        const nextCursor = hasMore || items.length > n ? btoa(unescape(encodeURIComponent(JSON.stringify({ q, o: offset, s: searchId })))) : null;
        const num = v => Number(v) || 0;
        return {
            items: out.map(it => {
                const author = it.author?.uniqueId || '';
                const desc = String(it.desc || '').replace(/\s+/g, ' ').trim();
                const st = it.statsV2 || it.stats || {};
                return {
                    title: (author ? '@' + author + ': ' : '') + (desc ? desc.slice(0, 90) : 'TikTok video'),
                    url: author ? 'https://www.tiktok.com/@' + author + '/video/' + it.id : null,
                    snippet: desc ? desc.slice(0, 400) : null,
                    id: String(it.id),
                    data: { videoId: String(it.id), author, authorName: it.author?.nickname || '', verified: Boolean(it.author?.verified), createTime: num(it.createTime), duration: num(it.video?.duration), plays: num(st.playCount), likes: num(st.diggCount), comments: num(st.commentCount), shares: num(st.shareCount), saves: num(st.collectCount) },
                };
            }),
            nextCursor,
            scope: 'TikTok videos (Top keyword search)',
            coverage: nextCursor ? 'partial' : 'unknown',
        };
    }});

    action('listNotifications',{async invoke({limit=30}){
        if(location.pathname!=='/inbox')throw Error('Open the TikTok inbox page before reading notifications');
        const end=Date.now()+15000;let rows=[];
        while(Date.now()<end){rows=[...document.querySelectorAll('[data-e2e="inbox-list-item"],[data-e2e="inbox-item"]')];if(rows.length&&document.querySelector('[data-e2e="inbox-header"]')?.textContent.trim()==='Notifications')break;await new Promise(r=>setTimeout(r,150));}
        if(!rows.length)throw Error('Notification cards did not load; an empty inbox cannot be inferred');
        return {items:rows.slice(0,Math.min(50,Math.max(1,Number(limit)||30))).map(e=>{const title=e.querySelector('[data-e2e="inbox-title"],[data-e2e="inbox-item-title"]');const links=[...e.querySelectorAll('a[href]')];const profile=links.find(a=>a.getAttribute('href')?.startsWith('/@')&&!a.getAttribute('href').includes('/video/'));const video=links.find(a=>a.getAttribute('href')?.includes('/video/'));return {actor:(title?.textContent||'').trim(),content:(e.querySelector('[data-e2e="inbox-content"]')?.textContent||'').trim(),text:e.innerText.trim(),profileUrl:profile?.href||'',videoUrl:video?.href||''};}),nextCursor:null,coverage:'loaded_web_notification_cards_only; pagination_not_exhausted; direct_messages_and_requests_not_checked'};
    }});

    action('listSessions',{async invoke(){
        const end=Date.now()+10000;
        while(Date.now()<end){
            let state={};try{state=JSON.parse(document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__')?.textContent||'{}').__DEFAULT_SCOPE__||{};}catch{}
            const user=state['webapp.app-context']?.user;
            if(user&&String(user.uid||'')&&String(user.uniqueId||''))return [{id:String(user.uid),label:'@'+String(user.uniqueId),url:'https://www.tiktok.com/@'+encodeURIComponent(user.uniqueId)}];
            const heading=[...document.querySelectorAll('h1,h2,[role=heading]')].some(e=>(e.textContent||'').trim()==='Log in to TikTok');
            const login=[...document.querySelectorAll('button,[role=button]')].some(e=>(e.textContent||'').trim()==='Log in');
            if((location.pathname.startsWith('/login')&&heading)||(location.pathname==='/inbox'&&login))return [];
            await new Promise(r=>setTimeout(r,200));
        }
        throw Error('TikTok authenticated identity is not yet verifiable on this screen; do not infer an account');
    }});
    action('login',{async invoke(){
        const end=Date.now()+12000;
        while(Date.now()<end){
            const heading=[...document.querySelectorAll('h1,h2,[role=heading]')].some(e=>(e.textContent||'').trim()==='Log in to TikTok');
            if(location.pathname.startsWith('/login')&&heading&&document.body.textContent.includes('Use phone / email / username'))return null;
            await new Promise(r=>setTimeout(r,200));
        }
        throw Error('TikTok sign-in method chooser is not ready on the selected page');
    }});

  const number = value => value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
  async function scopeFor(path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(path, { credentials: 'include', signal: controller.signal });
      if (!response.ok) throw new Error('TikTok HTTP ' + response.status);
      if (new URL(response.url).origin !== location.origin) throw new Error('TikTok redirected outside the executing origin');
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      const node = doc.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
      if (!node) throw new Error('TikTok data unavailable: page may require login, verification, or be restricted');
      let data;
      try { data = JSON.parse(node.textContent).__DEFAULT_SCOPE__; } catch (_) { throw new Error('TikTok bootstrap parsing failed'); }
      if (!data || typeof data !== 'object') throw new Error('TikTok bootstrap contract changed');
      return data;
    } finally { clearTimeout(timer); }
  }
  function check(detail, name) {
    if (!detail || typeof detail.statusCode !== 'number') throw new Error('TikTok ' + name + ' data unavailable; unsupported page, login, or verification may be required');
    if (detail.statusCode !== 0) throw new Error('TikTok ' + name + ' unavailable (status ' + detail.statusCode + ')');
  }
  action('getProfile', { async invoke(input) {
    const username = input.username.trim().replace(/^@/, '');
    if (!/^[A-Za-z0-9_.]{1,24}$/.test(username)) throw new Error('Supply a TikTok username, not a profile URL');
    const data = await scopeFor('/@' + encodeURIComponent(username));
    const detail = data['webapp.user-detail'];
    check(detail, 'profile');
    const user = detail.userInfo?.user;
    if (!user?.id || !user.uniqueId || user.uniqueId.toLowerCase() !== username.toLowerCase()) throw new Error('TikTok profile identity mismatch or incomplete data');
    const stats = detail.userInfo.statsV2 || detail.userInfo.stats || {};
    return {id:String(user.id),username:user.uniqueId,displayName:String(user.nickname || ''),url:'https://www.tiktok.com/@' + encodeURIComponent(user.uniqueId),bio:String(user.signature || ''),verified:!!user.verified,privateAccount:!!user.privateAccount,followers:number(stats.followerCount),following:number(stats.followingCount),likes:number(stats.heartCount ?? stats.heart),videoCount:number(stats.videoCount)};
  }});
  action('getVideo', { async invoke(input) {
    let url;
    try { url = new URL(input.url); } catch (_) { throw new Error('Supply a canonical TikTok video URL'); }
    const match = url.pathname.match(/^\/@([A-Za-z0-9_.]{1,24})\/video\/(\d+)\/?$/);
    if (url.protocol !== 'https:' || !['tiktok.com','www.tiktok.com'].includes(url.hostname) || url.username || url.password || !match) throw new Error('Supply https://www.tiktok.com/@username/video/id; short links are not supported');
    const data = await scopeFor('/@' + encodeURIComponent(match[1]) + '/video/' + match[2]);
    const detail = data['webapp.reflow.video.detail'] || data['webapp.video-detail'];
    check(detail, 'video');
    const item = detail.itemInfo?.itemStruct;
    if (!item?.id || String(item.id) !== match[2] || !item.author?.uniqueId) throw new Error('TikTok video identity mismatch or incomplete data');
    const author = item.author; const stats = item.stats || {}; const video = item.video || {}; const music = item.music || {};
    const timestamp = number(item.createTime);
    return {id:String(item.id),url:'https://www.tiktok.com/@' + encodeURIComponent(author.uniqueId) + '/video/' + item.id,caption:String(item.desc || ''),createdAt:timestamp !== null && timestamp > 0 ? new Date(timestamp * 1000).toISOString() : null,durationSeconds:number(video.duration),width:number(video.width),height:number(video.height),author:{id:String(author.id || ''),username:author.uniqueId,displayName:String(author.nickname || ''),verified:!!author.verified},views:number(stats.playCount),likes:number(stats.diggCount),comments:number(stats.commentCount),shares:number(stats.shareCount),saves:number(stats.collectCount),music:{id:String(music.id || ''),title:String(music.title || ''),authorName:String(music.authorName || '')},hashtags:(item.challenges || []).map(x=>String(x.title || '')).filter(Boolean)};
  }});
});
