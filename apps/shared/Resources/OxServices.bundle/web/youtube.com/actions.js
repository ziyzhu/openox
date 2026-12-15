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

const clean=v=>String(v??'').replace(/\s+/g,' ').trim();
const text=v=>clean(v?.simpleText??v?.runs?.map(x=>x.text).join('')??'');
async function waitFor(fn,ms=18000){const end=Date.now()+ms;while(Date.now()<end){const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,180));}throw new Error('YouTube page or transcript did not become ready. It may be restricted, loading, or unavailable.');}
function collect(data){const items=[];let nextCursor=null;const seen=new Set();function walk(o){if(!o||typeof o!=='object')return;if(o.videoRenderer){const v=o.videoRenderer;if(!seen.has(v.videoId)){seen.add(v.videoId);items.push({videoId:v.videoId,title:text(v.title),url:'https://www.youtube.com/watch?v='+v.videoId,channel:text(v.ownerText||v.longBylineText),duration:text(v.lengthText),views:text(v.viewCountText),published:text(v.publishedTimeText)});}}if(o.continuationItemRenderer)nextCursor=o.continuationItemRenderer.continuationEndpoint?.continuationCommand?.token||nextCursor;for(const v of Object.values(o))if(typeof v==='object')walk(v);}walk(data);return {items,nextCursor};}
window.ox.install(({action})=>{
action('listSessions',{async invoke(){
const config=await waitFor(()=>typeof window.ytcfg?.get('LOGGED_IN')==='boolean'&&window.ytcfg);
if(!config.get('LOGGED_IN'))return [];
const scope=config.get('DATASYNC_ID'), label=clean(config.get('USER_ACCOUNT_NAME'));
if(!/^[0-9]{10,30}[|][|]$/.test(scope)||!label)throw new Error('Could not verify the active YouTube account identity.');
const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(scope));
const id=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
return [{id,label,url:'https://www.youtube.com/'}];
}});
action('listSubscriptionVideos',{async invoke(args){
if(location.pathname!=='/feed/subscriptions')throw new Error('Open the YouTube subscriptions feed first.');
const tab=await waitFor(()=>window.ytInitialData?.contents?.twoColumnBrowseResultsRenderer?.tabs?.map(x=>x.tabRenderer).find(t=>t?.selected&&t.endpoint?.commandMetadata?.webCommandMetadata?.url==='/feed/subscriptions'&&t.content));
const entries=tab.content.richGridRenderer?.contents;
if(!Array.isArray(entries))throw new Error('Could not identify the current subscriptions video grid.');
const items=[];const seen=new Set();
for(const row of entries){
 const card=row.richItemRenderer?.content?.lockupViewModel;
 if(card?.contentType!=='LOCKUP_CONTENT_TYPE_VIDEO'||!/^[A-Za-z0-9_-]{11}$/.test(card.contentId)||seen.has(card.contentId))continue;
 const m=card.metadata?.lockupMetadataViewModel;
 const parts=m?.metadata?.contentMetadataViewModel?.metadataRows?.flatMap(r=>r.metadataParts)||[];
 const title=clean(m?.title?.content), channel=clean(parts.find(p=>p.text?.commandRuns?.some(c=>c.onTap?.innertubeCommand?.browseEndpoint))?.text?.content);
 if(!title||!channel)continue;
 const views=clean(parts.find(p=>/views?$/i.test(p.accessibilityLabel||''))?.accessibilityLabel);
 const published=clean(parts.find(p=>/ago$/i.test(p.accessibilityLabel||p.text?.content||''))?.accessibilityLabel||parts.find(p=>/ago$/i.test(p.text?.content||''))?.text?.content);
 const duration=clean(card.contentImage?.thumbnailViewModel?.overlays?.flatMap(o=>o.thumbnailBottomOverlayViewModel?.badges||[]).map(b=>b.thumbnailBadgeViewModel?.text).find(t=>/^[0-9]+(?::[0-9]{2})+$/.test(t||'')));
 seen.add(card.contentId);items.push({title,channel,url:'https://www.youtube.com/watch?v='+card.contentId,views,published,duration});
 if(items.length>=(args.limit??50))break;
}
if(!items.length)throw new Error('No recognizable standard videos were available in the subscriptions grid.');
return {items,nextCursor:null};
}});
action('login',{async invoke(){await waitFor(()=>window.ytInitialData?.topbar);if(window.ytcfg?.get('LOGGED_IN')===true)return null;const buttons=window.ytInitialData.topbar.desktopTopbarRenderer?.topbarButtons||[];const b=buttons.map(x=>x.buttonRenderer).find(x=>x?.navigationEndpoint?.signInEndpoint);const url=b?.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url;if(!url||new URL(url).hostname!=='accounts.google.com')throw new Error('YouTube did not expose its Google sign-in route');location.assign(url);return null;}});
action('search',{async invoke(args){const q=String(args.query??'').trim();if(!q)throw new Error('query is required');const n=Math.max(1,Math.min(50,Number(args.limit)||10));const ctx=await waitFor(()=>window.ytcfg?.get?.('INNERTUBE_CONTEXT'));let cont=null;if(args.cursor){let st;try{st=JSON.parse(decodeURIComponent(escape(atob(args.cursor))))}catch{throw new Error('Invalid cursor')}if(st.q!==q)throw new Error('cursor belongs to a different query');cont=st.c;}const items=[];const seen=new Set();const snippets={};let next=null;for(let page=0;page<5&&items.length<n;page++){const body=cont?{context:ctx,continuation:cont}:{context:ctx,query:q};const r=await fetch('/youtubei/v1/search?prettyPrint=false',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw new Error('YouTube search HTTP '+r.status);const data=await r.json();(function w(o){if(!o||typeof o!=='object')return;if(o.videoRenderer){const v=o.videoRenderer;const s=(v.detailedMetadataSnippets||[]).map(x=>text(x.snippetText)).join(' ')||text(v.descriptionSnippet);if(s)snippets[v.videoId]=s;}for(const x of Object.values(o))if(typeof x==='object')w(x);})(data);const res=collect(data);for(const it of res.items){if(!seen.has(it.videoId)){seen.add(it.videoId);items.push(it);}}next=res.nextCursor;if(!next){if(!res.items.length&&!items.length&&!JSON.stringify(data).includes('messageRenderer'))throw new Error('YouTube returned no recognizable video results.');break;}cont=next;}const out=items.slice(0,n);const nextCursor=next?btoa(unescape(encodeURIComponent(JSON.stringify({q,c:next})))):null;return {items:out.map(v=>({title:v.title||'YouTube video',url:v.url,snippet:snippets[v.videoId]||null,id:v.videoId,data:{videoId:v.videoId,channel:v.channel||'',duration:v.duration||'',views:v.views||'',published:v.published||''}})),nextCursor,scope:'YouTube videos (keyword search, ranked)',coverage:nextCursor?'partial':'unknown'};}});
action('searchVideos',{async invoke(args){await waitFor(()=>window.ytInitialData&&window.ytcfg?.get('INNERTUBE_CONTEXT'));if(new URL(location.href).searchParams.get('search_query')!==args.query)throw new Error('Search page identity mismatch');let data=window.ytInitialData;if(args.cursor){const r=await fetch('/youtubei/v1/search?prettyPrint=false',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({context:window.ytcfg.get('INNERTUBE_CONTEXT'),continuation:args.cursor})});if(!r.ok)throw new Error('YouTube search HTTP '+r.status);data=await r.json();if(!data.onResponseReceivedCommands)throw new Error('Unexpected YouTube continuation response');}const result=collect(data);if(!result.items.length&&!JSON.stringify(data).includes('messageRenderer'))throw new Error('YouTube returned no recognizable video results; try another query or check restrictions.');return result;}});
action('getTranscript',{async invoke(args){
if(new URL(location.href).searchParams.get('v')!==args.videoId)throw new Error('Video page identity mismatch');
await waitFor(()=>document.querySelector('ytd-watch-flexy[video-id="'+args.videoId+'"]'));
document.querySelector('video')?.pause();
const rows=()=>[...document.querySelectorAll('ytd-transcript-segment-renderer, transcript-segment-view-model')];
if(!rows().length){
document.querySelector('#description-inline-expander #expand')?.click();
const button=await waitFor(()=>[...document.querySelectorAll('button')].find(x=>x.getClientRects().length&&(x.getAttribute('aria-label')==='Show transcript'||clean(x.textContent)==='Show transcript')));
button.click();
}
const result=await waitFor(()=>{
const r=rows();if(r.length)return {rows:r};
const p=[...document.querySelectorAll('ytd-engagement-panel-section-list-renderer')].filter(x=>x.getAttribute('visibility')==='ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
if(p.some(x=>/no transcript|transcript (is )?not available/i.test(x.textContent)))return {unavailable:true};return null;
});
const segments=(result.rows||[]).map(x=>{const timestamp=clean(x.querySelector('.segment-timestamp, .ytwTranscriptSegmentViewModelTimestamp')?.textContent);const value=clean(x.querySelector('.segment-text, span.ytAttributedStringHost')?.textContent);if(!/^\d+(?::\d{2}){1,2}$/.test(timestamp)||!value)throw new Error('Unrecognized transcript segment');return {timestamp,startSeconds:timestamp.split(':').map(Number).reduce((a,n)=>a*60+n,0),text:value};});
return {videoId:args.videoId,title:clean(document.querySelector('h1.ytd-watch-metadata')?.textContent||document.title.replace(/ - YouTube$/,'')),url:'https://www.youtube.com/watch?v='+args.videoId,status:result.unavailable?'unavailable':'available',segments,text:segments.map(s=>s.timestamp+' '+s.text).join('\n')};}});
});