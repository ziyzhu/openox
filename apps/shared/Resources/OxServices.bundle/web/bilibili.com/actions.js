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

window.ox.install(({action})=>{
async function request(path,params){const u=new URL(path,'https://api.bilibili.com');for(const [k,v] of Object.entries(params))u.searchParams.set(k,String(v));const r=await fetch(u.href,{credentials:'include'});if(!r.ok)throw new Error('Bilibili HTTP '+r.status);let j;try{j=await r.json();}catch(e){throw new Error('Bilibili returned a non-JSON response; access may be restricted');}if(j.code!==0)throw new Error('Bilibili error '+j.code+': '+String(j.message||'Request failed'));if(!j.data||typeof j.data!=='object')throw new Error('Bilibili response missing data');return j.data;}
const text=s=>new DOMParser().parseFromString(String(s||''),'text/html').body.textContent||'';
action('search',{async invoke(args){const limit=args.limit??10;const page=args.cursor===undefined?1:Number(args.cursor);if(!Number.isSafeInteger(page)||page<1)throw new Error('Invalid Bilibili page cursor');const d=await request('/x/web-interface/search/type',{search_type:'video',keyword:args.query,page,page_size:limit});if(!Array.isArray(d.result)||Number(d.page)!==page)throw new Error('Unexpected Bilibili search response');const items=d.result.slice(0,limit).map(v=>{if(!v.bvid||!v.title)throw new Error('Search result missing video identity');return {id:v.bvid,title:text(v.title),url:'https://www.bilibili.com/video/'+encodeURIComponent(v.bvid),snippet:text(v.description)||null,data:{author:String(v.author||''),duration:String(v.duration||''),views:Number(v.play)||0,publishedAt:Number(v.pubdate)||0}}});const next=Number(d.next);return {items,nextCursor:items.length&&Number.isSafeInteger(next)&&next>page&&next<=Number(d.numPages)?String(d.next):null,scope:'Public Bilibili videos (ranked keyword search)',coverage:'partial'};}});
action('getVideo',{async invoke(args){if(!/^BV[0-9A-Za-z]+$/.test(args.bvid))throw new Error('Provide a valid BV video identifier');const d=await request('/x/web-interface/view',{bvid:args.bvid});if(d.bvid!==args.bvid||!d.owner||!d.stat||!Array.isArray(d.pages))throw new Error('Unexpected Bilibili video response');return {aid:String(d.aid),id:d.bvid,title:String(d.title),url:'https://www.bilibili.com/video/'+encodeURIComponent(d.bvid),description:String(d.desc||''),author:{id:String(d.owner.mid),name:String(d.owner.name)},durationSeconds:d.duration,publishedAt:d.pubdate,statistics:{views:d.stat.view,likes:d.stat.like,favorites:d.stat.favorite,comments:d.stat.reply,coins:d.stat.coin,shares:d.stat.share},parts:d.pages.map(p=>({page:p.page,cid:String(p.cid),title:String(p.part),durationSeconds:p.duration}))};}});
action('getTranscript',{async invoke(args){
if(!/^BV[0-9A-Za-z]+$/.test(args.bvid))throw new Error('Provide a valid BV video identifier');
const page=args.page??1,start=args.startSeconds??0,limit=args.limit??2000;if(args.endSeconds!==undefined&&args.endSeconds<=start)throw new Error('endSeconds must exceed startSeconds');
const v=await request('/x/web-interface/view',{bvid:args.bvid});if(v.bvid!==args.bvid||!Array.isArray(v.pages))throw new Error('Video identity or parts missing');const part=v.pages.find(p=>p.page===page);if(!part)throw new Error('Requested video part does not exist');
const p=await request('/x/player/v2',{bvid:args.bvid,cid:part.cid});if(p.bvid!==args.bvid||String(p.cid)!==String(part.cid))throw new Error('Subtitle metadata video identity mismatch');
const base={bvid:args.bvid,page,cid:String(part.cid),title:String(v.title||''),status:'no_subtitles',language:null,availableLanguages:[],text:'',segments:[],totalSegments:0,truncated:false};
if(p.need_login_subtitle===true)return {...base,status:'login_required'};
if(!p.subtitle||!Array.isArray(p.subtitle.subtitles))throw new Error('Subtitle metadata missing; cannot determine availability');
const tracks=p.subtitle.subtitles;base.availableLanguages=tracks.map(t=>({code:String(t.lan),name:String(t.lan_doc||t.lan)}));if(!tracks.length)return base;
const track=args.language?tracks.find(t=>t.lan===args.language):tracks[0];if(!track)return {...base,status:'language_unavailable'};if(!track.subtitle_url)throw new Error('Subtitle track missing resource URL');
const u=new URL(track.subtitle_url,'https://www.bilibili.com');if(u.protocol!=='https:'||!(u.hostname==='hdslb.com'||u.hostname.endsWith('.hdslb.com')||u.hostname==='bilibili.com'||u.hostname.endsWith('.bilibili.com')))throw new Error('Unexpected subtitle resource origin');
let r;try{r=await fetch(u.href,{credentials:'omit'});}catch(e){throw new Error('Subtitle resource fetch failed');}if(!r.ok)throw new Error('Subtitle resource HTTP '+r.status);let j;try{j=await r.json();}catch(e){throw new Error('Subtitle resource is not valid JSON');}if(!Array.isArray(j.body))throw new Error('Subtitle resource missing timed body');
const all=j.body.map(x=>{if(typeof x.from!=='number'||typeof x.to!=='number'||x.to<x.from||typeof x.content!=='string')throw new Error('Malformed subtitle segment');return {from:x.from,to:x.to,text:x.content};});const filtered=all.filter(x=>x.to>start&&(args.endSeconds===undefined||x.from<args.endSeconds));const segments=filtered.slice(0,limit);return {...base,status:'available',language:String(track.lan),segments,text:segments.map(x=>x.text).join('\n'),totalSegments:filtered.length,truncated:segments.length<filtered.length};
}});

action('listPopular',{async invoke(args){const page=args.page??1;const d=await request('/x/web-interface/popular',{pn:page,ps:args.limit??20});if(!Array.isArray(d.list)||typeof d.no_more!=='boolean')throw new Error('Popular feed contract changed');return {items:d.list.slice(0,args.limit??20).map(v=>({id:String(v.bvid),aid:String(v.aid),title:String(v.title),url:'https://www.bilibili.com/video/'+encodeURIComponent(v.bvid),description:String(v.desc||''),author:String(v.owner?.name||''),category:String(v.tnamev2||v.tname||''),publishedAt:v.pubdate,views:v.stat.view,likes:v.stat.like,comments:v.stat.reply})),nextCursor:d.no_more?null:String(page+1)};}});
action('listComments',{async invoke(args){if(!/^\d+$/.test(args.aid))throw new Error('Expected numeric video aid');const page=args.page??1,limit=args.limit??20;const d=await request('/x/v2/reply',{type:1,oid:args.aid,sort:args.sort==='newest'?0:2,pn:page,ps:limit});if(!d.page||Number(d.page.num)!==page||!(Array.isArray(d.replies)||d.replies===null))throw new Error('Comments not ready or restricted');return {items:(d.replies||[]).slice(0,limit).map(c=>({id:String(c.rpid_str||c.rpid),text:String(c.content?.message||''),likes:c.like,publishedAt:c.ctime,replyCount:c.rcount})),nextCursor:page*d.page.size<d.page.count?String(page+1):null,total:d.page.count};}});
});