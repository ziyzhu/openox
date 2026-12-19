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

const pause=ms=>new Promise(r=>setTimeout(r,ms));
const clean=s=>String(s??'').replace(/\s+/g,' ').trim();
async function wait(fn,ms=8000){const end=Date.now()+ms;do{const v=fn();if(v)return v;await pause(120)}while(Date.now()<end);throw Error('Gemini interface not ready');}
const editor=()=>document.querySelector('.ql-editor[role="textbox"][contenteditable="true"]');
const cid=()=>{const m=location.pathname.match(/^\/app\/([a-f0-9]+)$/);return m?m[1]:null};
const links=()=>[...document.querySelectorAll('a[href]')].filter(a=>a.origin===location.origin&&/^\/app\/[a-f0-9]+$/.test(a.pathname));
const richInt=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const richUrl=v=>{if(typeof v!=='string'||!v)return null;try{const u=new URL(v,location.origin);return ['http:','https:'].includes(u.protocol)?u.href:null;}catch{return null;}};
function richFiles(e,source){const out=[];for(const img of e.querySelectorAll('img[src]')){const u=richUrl(img.currentSrc||img.src);if(!u||img.getAttribute('aria-hidden')==='true'||(img.naturalWidth&&img.naturalWidth<64))continue;out.push({id:null,name:img.alt||'',kind:'image',mimeType:null,sizeBytes:null,url:u,thumbnailUrl:null,width:richInt(img.naturalWidth),height:richInt(img.naturalHeight),pageCount:null,tokenCount:null,source,downloadable:true});}for(const x of e.querySelectorAll('a[href][download],a[href*="download"],a[href*="/file"],a[href$=".pdf"],a[href$=".docx"],a[href$=".csv"],a[href$=".zip"]')){const u=richUrl(x.href);if(!u)continue;out.push({id:null,name:x.getAttribute('download')||(x.textContent||'').trim(),kind:/\.pdf(?:$|\?)/i.test(u)?'document':'file',mimeType:null,sizeBytes:null,url:u,thumbnailUrl:null,width:null,height:null,pageCount:null,tokenCount:null,source,downloadable:true});}const seen=new Set;return out.filter(f=>{if(seen.has(f.url))return false;seen.add(f.url);return true;});}
function messages(){return [...document.querySelectorAll('user-query,model-response')].filter(e=>!e.closest('.conversation-container-leave-animation')).map(e=>{const user=e.tagName==='USER-QUERY';const source=e.querySelector(user?'.query-text':'.markdown');const files=richFiles(e,user?'attachment':'generated');if(!source)return {role:user?'user':'assistant',text:'',files};const clone=source.cloneNode(true);clone.querySelectorAll('.cdk-visually-hidden,button').forEach(n=>n.remove());return {role:user?'user':'assistant',text:clone.textContent.trim(),files};}).filter(m=>m.text||m.files.length).slice(-100);}
async function ready(){await wait(()=>editor());}
async function read(){await ready();if(cid())await wait(()=>messages().some(m=>m.role==='assistant'));const id=cid();return {conversationId:id,url:id?location.origin+'/app/'+id:null,messages:id?messages():[],scope:'rendered'};}
async function open(id){await ready();if(cid()!==id){const previous=document.querySelector('user-query');const a=await wait(()=>links().find(a=>a.pathname==='/app/'+id));a.click();await wait(()=>cid()===id&&(!previous||!previous.isConnected||!!previous.closest('.conversation-container-leave-animation')));}await wait(()=>messages().some(m=>m.role==='assistant'));return await read();}
async function signInState(){const c=new AbortController();const timer=setTimeout(()=>c.abort(),7000);try{const r=await fetch('/app'+location.search,{credentials:'include',cache:'no-store',signal:c.signal});if(r.status!==200||new URL(r.url).origin!==location.origin||new URL(r.url).pathname!=='/app')throw Error('Unexpected Gemini authentication response');const t=await r.text();const m=t.match(/window\.WIZ_global_data\s*=\s*(\{[\s\S]*?\});/);if(!m)throw Error('Gemini authentication data missing');const j=JSON.parse(m[1]);if(typeof j.oPEP7c==='string'&&j.oPEP7c.includes('@')&&typeof j.QrtxK==='string'&&j.QrtxK&&Object.hasOwn(j,'W3Yyqf'))return {signedIn:true,account:j.oPEP7c};if(!Object.hasOwn(j,'oPEP7c')&&j.QrtxK===''&&!Object.hasOwn(j,'W3Yyqf'))return {signedIn:false};throw Error('Unrecognized Gemini authentication state');}finally{clearTimeout(timer)}}
async function send(message,id,beforeSubmit=()=>{}){if(!message.trim())throw Error('Message must not be blank');await ready();const initial=editor();if(initial.textContent.trim())throw Error('Existing Gemini draft; refusing to overwrite');if(id)await open(id);else if(cid()){const a=[...document.querySelectorAll('a[href]')].find(a=>a.origin===location.origin&&a.pathname==='/app'&&a.getAttribute('aria-label')==='New chat');if(!a)throw Error('New chat control unavailable');a.click();await wait(()=>location.pathname==='/app'&&messages().length===0);}const e=await wait(()=>editor());const q=e.parentElement.__quill;if(!q||typeof q.setText!=='function'||typeof q.getText!=='function')throw Error('Gemini editor API unavailable');if(q.getText().trim())throw Error('Existing Gemini draft; refusing to overwrite');const before=messages();if(before.length>=98)throw Error('Conversation exceeds supported send confirmation window; use a shorter chat');console.log('chat phase: editor ready');q.setText(message,'user');await wait(()=>q.getText().trim()===message.trim()&&clean(e.textContent)===clean(message),2500);const button=await wait(()=>{const b=document.querySelector('button[aria-label="Send message"]');return b&&!b.disabled?b:null},3500);console.log('chat phase: sending once');beforeSubmit();button.click();let confirmed=false,reply=null;const end=Date.now()+12000;do{const current=messages();const added=current.slice(before.length);const userIndex=added.findIndex(m=>m.role==='user'&&clean(m.text)===clean(message));if(userIndex>=0&&cid()&&(!id||cid()===id)){confirmed=true;const assistants=added.slice(userIndex+1).filter(m=>m.role==='assistant');reply=assistants.map(m=>m.text).filter(Boolean).join('\n\n')||null;const responseFiles=assistants.flatMap(m=>m.files);if(reply||responseFiles.length)break;}await pause(250)}while(Date.now()<end);const resultId=cid();const responseFiles=confirmed?messages().filter(m=>m.role==='assistant').at(-1)?.files||[]:[];return {conversationId:resultId,url:resultId?location.origin+'/app/'+resultId:null,submissionConfirmed:confirmed,status:confirmed?'submitted':'unconfirmed',reply,responseFiles};}

let searchSession=null;
const searchInput=()=>document.querySelector('input[aria-label="Search chats"]');
let searchObserverInstalled=false;
function observeSearch(){if(searchObserverInstalled)return;searchObserverInstalled=true;const open=XMLHttpRequest.prototype.open,send=XMLHttpRequest.prototype.send;const reqs=new WeakMap();XMLHttpRequest.prototype.open=function(method,url,...rest){reqs.set(this,String(url).includes('rpcids=unqWSc'));return open.call(this,method,url,...rest);};XMLHttpRequest.prototype.send=function(body){if(reqs.get(this)&&typeof body==='string'){try{const field=body.split('&').find(s=>s.startsWith('f.req='));if(field){const envelope=JSON.parse(decodeURIComponent(field.slice(6).replaceAll('+',' ')));const row=envelope.flat().find(x=>Array.isArray(x)&&x[0]==='unqWSc');if(row){const a=JSON.parse(row[1]);let session;if(typeof a[0]==='string'){session={query:a[0],pages:new Map(),seen:new Set()};searchSession=session;}else session=searchSession;const cursor=typeof a[2]==='string'?a[2]:'';if(session)this.addEventListener('load',()=>{try{if(this.status!==200)throw Error('Gemini search HTTP '+this.status);let data;for(const line of this.responseText.split(String.fromCharCode(10))){if(!line.startsWith('['))continue;let rows;try{rows=JSON.parse(line);}catch{continue;}for(const r of rows)if(r?.[0]==='wrb.fr'&&r[1]==='unqWSc')data=JSON.parse(r[2]);}if(!Array.isArray(data)||!Array.isArray(data[0])||(data[1]!=null&&typeof data[1]!=='string'))throw Error('Unexpected Gemini search response');const items=data[0].map(x=>{const pair=x?.[0];if(!Array.isArray(pair)||typeof pair[0]!=='string'||!pair[0].startsWith('c_')||typeof pair[1]!=='string')throw Error('Invalid Gemini search result');const id=pair[0].slice(2);return {id,title:pair[1],url:location.origin+'/app/'+encodeURIComponent(id)};});const nextCursor=data[1]||null;if(nextCursor===cursor&&cursor)throw Error('Gemini search cursor stalled');session.pages.set(cursor,{items,nextCursor});while(session.pages.size>12)session.pages.delete(session.pages.keys().next().value);}catch(e){session.pages.set(cursor,{error:e.message});}},{once:true});}}}catch{}}return send.call(this,body);};}
async function searchChats({query,cursor}){observeSearch();if(!query.trim())throw Error('Search query must not be blank');if(editor()?.textContent.trim())throw Error('Existing Gemini draft preserved');await wait(()=>searchInput()||document.querySelector('a[aria-label="Search chats"]'));if(!searchInput())document.querySelector('a[aria-label="Search chats"]').click();const input=await wait(searchInput);const key=cursor||'';
 if(cursor){if(!searchSession||searchSession.query!==query||input.value!==query)throw Error('Search session changed; restart with no cursor');if(![...searchSession.pages.values()].some(p=>p.nextCursor===cursor))throw Error('Cursor was not returned by this search session');}
 else if(!searchSession||searchSession.query!==query||input.value!==query){if(input.value===query){input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));await pause(400);}input.value=query;input.dispatchEvent(new Event('input',{bubbles:true}));}
 if(cursor&&!searchSession.pages.has(key)){const scroll=await wait(()=>document.querySelector('infinite-scroller.results-list'));scroll.scrollTop=scroll.scrollHeight;scroll.dispatchEvent(new Event('scroll'));}
 const page=await wait(()=>searchSession?.query===query&&searchSession.pages.get(key),14000);if(page.error)throw Error(page.error);page.items.forEach(i=>searchSession.seen.add(i.id));return page;
}
async function openSearch(id){if(!searchSession?.seen.has(id))throw Error('Search for this conversation first');if(searchInput()?.value!==searchSession.query)throw Error('Search state changed');const a=await wait(()=>[...document.querySelectorAll('search-snippet a[href]')].find(a=>a.pathname==='/app/'+id));const old=document.querySelector('user-query');a.click();await wait(()=>cid()===id&&(!old||!old.isConnected||!!old.closest('.conversation-container-leave-animation')));return read();}

window.ox.install(({action})=>{
registerModelActions(action);
action('searchConversations',{invoke:searchChats});
action('openSearchConversation',{async invoke({conversationId}){return openSearch(conversationId);}});
action('login', { async invoke() {
        const destination = 'https://gemini.google.com/app';
        if (location.href !== new URL(destination, location.href).href)
            location.assign(destination);
        return null;
    } });
action('listSessions', { async invoke() {
        const s = await signInState();
        if (!s.signedIn)
            return [];
        return [{ id: s.account, label: s.account, url: 'https://gemini.google.com/app?authuser=' + encodeURIComponent(s.account) }];
    } });
action('getCurrentConversation',{invoke:read});
action('openConversation',{async invoke({conversationId}){return open(conversationId)}});
action('listWebsiteModels',{async invoke(){await ready();const b=await wait(()=>document.querySelector('button[aria-label^="Open mode picker"]'));b.click();try{await wait(()=>document.querySelector('[role="menu"] [data-mode-id]'));const items=[...document.querySelectorAll('[role="menu"] [data-mode-id]')].filter(e=>!String(e.getAttribute('data-mode-id')).startsWith('upsell_')).map(e=>{const lines=e.innerText.split('\n').map(clean).filter(Boolean).filter(l=>!/^New$/i.test(l));return {name:lines[0]||'',description:lines.slice(1).join(' ')}}).filter(x=>x.name);if(!items.length)throw new Error('Gemini mode picker exposed no model options');return {items,nextCursor:null};}finally{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));}}});
action('chat',{async invoke({message}){return send(message,null)}});
action('continueChat',{async invoke({conversationId,message}){return send(message,conversationId)}});
});

function modelStreamParser(state, emit) {
  let pending = '', expected = null, size = 0, identity = null, answer = '', finished = false, sawFrame = false;
  const parseFrame = line => {
    let rows;
    try { rows = JSON.parse(line); } catch { throw Error('Invalid Gemini stream frame'); }
    if (!Array.isArray(rows)) throw Error('Invalid Gemini stream rows');
    for (const row of rows) {
      if (row?.[0] !== 'wrb.fr' || typeof row[2] !== 'string') continue;
      let data;
      try { data = JSON.parse(row[2]); } catch { throw Error('Invalid Gemini response payload'); }
      const pair = data?.[1];
      if (!/^c_[a-f0-9]+$/.test(pair?.[0]) || !/^r_[a-f0-9]+$/.test(pair?.[1])) continue;
      const next = {chatId: pair[0].slice(2), messageId: pair[1]};
      if (identity && (identity.chatId !== next.chatId || identity.messageId !== next.messageId)) throw Error('Gemini stream identity changed');
      identity = next;
      const candidate = data?.[4]?.[0];
      const text = candidate?.[1]?.[0];
      if (typeof text === 'string' && text) {
        if (!text.startsWith(answer)) throw Error('Gemini response revised published text');
        if (text.length > 500000) throw Error('Gemini response exceeded the answer limit');
        if (text.length > answer.length) {
          answer = text;
          if (!state.cancelPending && !state.cancelConfirmed) emit({id: state.id, type: 'snapshot', ...next, text});
        }
      }
      if (!finished && data?.[14] === true && candidate?.[8]?.[0] === 2) {
        if (state.cancelPending) {
          state.stopTerminal = true;
          return;
        }
        if (!text || !answer || text !== answer) throw Error('Invalid completed Gemini response');
        finished = true;
      }
    }
  };
  const lines = () => {
    while (true) {
      const n = pending.indexOf('\n');
      if (n < 0) break;
      const line = pending.slice(0, n);
      pending = pending.slice(n + 1);
      if (expected === null) {
        if (/^\d+$/.test(line)) {
          expected = Number(line);
          if (expected > 4000000) throw Error('Gemini frame exceeded size limit');
        } else if (line.trim() && line !== ")]}'") {
          throw Error('Unexpected Gemini stream prefix');
        }
      } else {
        if (!line.startsWith('[')) throw Error('Invalid Gemini stream frame');
        if (expected < line.length || expected > line.length * 4 + 16)
          throw Error('Invalid Gemini stream frame length');
        sawFrame = true;
        parseFrame(line);
        expected = null;
      }
    }
  };
  return {
    push(chunk) {
      size += chunk.length;
      if (size > 4000000) throw Error('Gemini response exceeded the size limit');
      pending += chunk;
      if (pending.length > 4000000) throw Error('Gemini stream buffer exceeded the size limit');
      lines();
    },
    end() {
      if (expected !== null || pending.trim()) throw Error('Gemini stream ended with incomplete frame');
      if (!sawFrame) throw Error('Gemini stream had no response frames');
      if (!finished && !state.stopTerminal && !state.cancelConfirmed) throw Error('Gemini stream ended without confirmed completion');
      if (state.cancelPending) {
        if (!state.stopTerminal) throw Error('Gemini stop was not confirmed by its stream');
        state.cancelConfirmed = true;
        state.phase = 'stopped';
      } else if (finished) { state.phase = 'completed'; emit({id: state.id, type: 'completed'}); }
      return {finished, identity};
    },
  };
}

function createModelSite(emit) {
  let active = null, observerInstalled = false;
  const fail = (state, error) => { if (!state.cancelConfirmed) emit({id: state.id, type: 'failed', message: String(error.message || error)}); };
  function observeSubmission() {
    if (observerInstalled) return;
    observerInstalled = true;
    const matches = url => {
      const value = new URL(url, location.href);
      return active?.phase === 'submitted' && value.origin === location.origin && value.pathname === '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';
    };
    const claim = () => {
      if (active.captured) { fail(active, Error('Gemini started more than one generation request')); return false; }
      active.captured = true;
      return true;
    };
    const originalFetch = window.fetch;
    window.fetch = function(input, init) {
      const capture = matches(typeof input === 'string' ? input : input.url || String(input)) && claim();
      const state = active;
      const response = originalFetch.apply(this, arguments);
      if (capture) {
        console.log('model capture', 'fetch');
        void response.then(value => collect(value.clone(), state)).catch(error => fail(state, error));
      }
      return response;
    };
    const opened = new WeakMap();
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      opened.set(this, String(url));
      return originalOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function(body) {
      if (matches(opened.get(this) || '') && claim()) {
        const state = active, parser = modelStreamParser(state, emit);
        console.log('model capture', 'xhr');
        let offset = 0;
        this.addEventListener('progress', () => {
          try {
            const text = this.responseText;
            if (text.length > offset) { const delta = text.slice(offset); offset = text.length; parser.push(delta); }
          } catch (error) { fail(state, error); }
        });
        this.addEventListener('loadend', () => {
          try {
            if (this.status !== 200) throw Error('Gemini generation HTTP ' + this.status);
            const text = this.responseText;
            if (text.length > offset) { const delta = text.slice(offset); offset = text.length; parser.push(delta); }
            parser.end();
            state.streamEnded = true;
          } catch (error) { fail(state, error); }
        }, {once: true});
      }
      return originalSend.call(this, body);
    };
  }
  async function collect(response, state) {
    if (!response.ok || response.redirected) throw Error('Gemini generation HTTP ' + response.status);
    const reader = response.body?.getReader();
    if (!reader) throw Error('Gemini generation response is unavailable');
    const decoder = new TextDecoder(), parser = modelStreamParser(state, emit);
    const timeout = setTimeout(() => { state.expired = true; void reader.cancel(); }, 290000);
    try {
      while (true) {
        const part = await reader.read();
        if (state.expired) throw Error('Gemini generation timed out');
        if (part.done) break;
        parser.push(decoder.decode(part.value, {stream: true}));
      }
      parser.push(decoder.decode());
      parser.end();
      state.streamEnded = true;
    } finally {
      clearTimeout(timeout);
      await reader.cancel().catch(() => {});
    }
  }
  return {
    start(id, prompt) {
      if (prompt.length > 32000) throw Error('Gemini context exceeds the website input limit of 32000 characters');
      console.log('model prompt', prompt.length);
      const state = {id, prompt, phase: 'preparing', canceled: false, captured: false, expired: false, cancelPending: false, cancelConfirmed: false, stopTerminal: false, streamEnded: false};
      active = state;
      void (async () => {
        if (!(await signInState()).signedIn) throw Error('Sign in to Gemini');
        if (state.canceled) return;
        await send(prompt, null, () => {
          if (state.canceled) throw Error('Gemini submission canceled');
          observeSubmission();
          state.phase = 'submitted';
        });
        if (!state.captured && !state.canceled) throw Error('Gemini submission could not be correlated; it was not resubmitted');
      })().catch(error => fail(state, error));
    },
    async cancel(id) {
      const state = active;
      if (state?.id !== id) return 'unsupported';
      if (state.phase === 'completed') return 'completed';
      if (state.phase === 'preparing') { state.canceled = true; state.cancelConfirmed = true; return 'cancelled'; }
      if (state.cancelConfirmed) return 'cancelled';
      if (state.cancelPending) return 'requested';
      if (!state.captured || state.streamEnded) return 'unsupported';
      const stop = document.querySelector('button[aria-label="Stop response"]');
      if (!stop || stop.disabled) return 'unsupported';
      state.cancelPending = true;
      try { stop.click(); } catch (error) { state.cancelPending = false; throw error; }
      return 'requested';
    },
  };
}

async function modelCatalog() {
  return [{id: 'website-default', name: 'Default', input: ['text'], contextTokens: null, outputTokens: null, streaming: true, cancellation: true, options: []}];
}

const modelGenerations = new Map();
const modelSite = createModelSite(modelEvent);
const modelDelay = ms => new Promise(resolve => setTimeout(resolve, ms));
function modelFailure(message) {
  const value = message.toLowerCase();
  if (/sign.in|session ended|unauth|401/.test(value)) return 'authentication';
  if (/rate.?limit|parallel.?limit|too.many.requests|429/.test(value)) return 'rateLimited';
  if (/context|too many tokens|prompt too long/.test(value)) return 'contextOverflow';
  if (/network|timed out|fetch failed|stream ended/.test(value)) return 'network';
  return 'provider';
}
function modelEvent(event) {
  const state = modelGenerations.get(event.id);
  if (!state || state.terminal) return;
  if (event.chatId) state.chatId = event.chatId;
  if (event.messageId) state.messageId = event.messageId;
  if (event.type === 'snapshot') {
    if (typeof event.text !== 'string' || event.text.length > 500000 || !event.text.startsWith(state.text)) {
      state.terminal = {type: 'failed', message: 'Model response revised published text or exceeded the size limit', kind: 'provider'};
    } else state.text = event.text;
  }
  if (event.type === 'completed') state.terminal = {type: 'completed'};
  if (event.type === 'failed') {
    const message = String(event.message || 'Model generation failed');
    state.terminal = {type: 'failed', message, kind: modelFailure(message)};
  }
}
function registerModelActions(action) {
  action('listModels', {async invoke() { return {models: await modelCatalog()}; }});
  action('startModelGeneration', {async invoke(args) {
    if (modelGenerations.size) throw Error('This page already owns a generation');
    const models = await modelCatalog();
    const selected = models.find(model => model.id === args.modelId);
    if (!selected) throw Error('The selected website model is unavailable');
    if (args.options.temperature !== null || args.options.maxTokens !== null) throw Error('This website does not support generation options');
    const staged = window.__oxWebsiteFiles || [];
    const files = args.attachments.map(ref => {
      const file = staged[ref.id];
      if (!(file instanceof File) || file.name !== ref.name || file.type !== ref.mimeType) throw Error('Staged attachment does not match its reference');
      const modality = file.type === 'application/pdf' ? 'pdf' : file.type.startsWith('image/') ? 'image' : null;
      if (!modality || !selected.input.includes(modality)) throw Error('The selected model does not support this attachment');
      return file;
    });
    if (new Set(args.attachments.map(ref => ref.id)).size !== files.length) throw Error('Duplicate attachment references');
    window.__oxWebsiteFiles = files;
    const id = crypto.randomUUID();
    const prompt = JSON.stringify({task: 'Follow the supplied conversation and system instructions. Return only the assistant response.', conversation: args.messages});
    const state = {id, prompt, text: '', emitted: 0, events: [], terminal: null, publishedTerminal: false, chatId: '', messageId: '', started: Date.now()};
    modelGenerations.set(id, state);
    console.log('model start', id, selected.id, files.length);
    try { modelSite.start(id, prompt, selected.id === 'website-default' ? '' : selected.id, args.messages.filter(message => message.role === 'system').map(message => message.text).join('\n\n')); }
    catch (error) { modelEvent({id, type: 'failed', message: String(error.message || error)}); }
    return {generationId: id, submission: 'uncertain'};
  }});
  action('readModelGeneration', {async invoke({generationId, after, waitMilliseconds}) {
    const state = modelGenerations.get(generationId);
    if (!state || !Number.isInteger(after) || after < 0 || after > state.events.length) throw Error('Invalid generation or event cursor');
    const deadline = Date.now() + Math.min(1000, Math.max(0, waitMilliseconds));
    while (after === state.events.length && state.emitted === state.text.length && !state.terminal && Date.now() < deadline) await modelDelay(Math.min(50, deadline - Date.now()));
    if (!state.terminal && Date.now() - state.started > 300000) state.terminal = {type: 'failed', message: 'Model generation timed out', kind: 'network'};
    if (state.events.length >= 4095 && !state.terminal) state.terminal = {type: 'failed', message: 'Model event history exceeded the limit', kind: 'provider'};
    if (state.emitted !== state.text.length && state.events.length < 4095) {
      state.emitted = state.text.length;
      state.events.push({type: 'text', text: state.text});
    }
    if (state.terminal && !state.publishedTerminal) {
      state.events.push(state.terminal);
      state.publishedTerminal = true;
      console.log('model terminal', generationId, state.terminal.type);
    }
    const events = state.events.slice(after, after + 1000);
    return {nextCursor: after + events.length, events};
  }});
  action('cancelModelGeneration', {async invoke({generationId}) {
    const state = modelGenerations.get(generationId);
    if (!state) throw Error('Unknown generation');
    if (state.terminal) return {status: 'completed'};
    const result = await modelSite.cancel(generationId);
    const status = typeof result === 'string' ? result : result === true ? 'cancelled' : 'requested';
    console.log('model cancel', generationId, status);
    return {status};
  }});
}
