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
action('listClasses',{async invoke(args){const deadline=Date.now()+20000;while(!document.querySelector('.block.event')&&Date.now()<deadline)await new Promise(r=>setTimeout(r,150));const d=document;if(d.querySelector('#loginButton'))throw new Error('Login expired');const rows=[...d.querySelectorAll('.block.event')];if(!rows.length)throw new Error('Class listing not loaded');const items=rows.map(row=>{const a=row.querySelector('a[href*="event-info?id="]');if(!a)return null;const url=new URL(a.getAttribute('href'),location.origin);return {id:url.searchParams.get('id'),title:a.textContent.trim(),url:url.href};}).filter(x=>x&&x.title.toLowerCase().includes(args.query.toLowerCase()));if(items.length>args.limit)throw new Error('Increase limit to retrieve all matching classes');return {items,nextCursor:null};}});

async function identity(){if(location.hostname!=='tcsp.clubautomation.com')throw new Error('Unsupported club tenant.');const r=await fetch('/member/info',{credentials:'include'});if(!r.ok)throw new Error('Identity request failed: '+r.status);const d=new DOMParser().parseFromString(await r.text(),'text/html');if(d.querySelector('#loginButton')&&d.querySelector('#password'))return null;const e=[...d.querySelectorAll('input[name="email"]')].map(x=>x.value.trim()).find(x=>x.includes('@'));if(!e)throw new Error('Authenticated identity could not be verified.');return {id:'tcsp:'+e.toLowerCase(),label:e+' — Tennis Center Sand Point',url:'https://tcsp.clubautomation.com/member'};}
action('listSessions',{async invoke(){const s=await identity();return s?[s]:[];}});
const cleanText = value => String(value ?? "").replace(/\s+/g, " ").trim();

const usable = element => {
  if (!element || element.disabled || element.readOnly || element.type === "hidden") return false;
  if (element.closest("[hidden], [aria-hidden='true'], [inert]")) return false;
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
};

const waitForStep = async (detectors, timeout = 15000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const [kind, detect] of Object.entries(detectors)) {
      const match = detect();
      if (match) return { kind, match };
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return { kind: "unknown", match: null };
};

const typeInto = (field, value) => {
  field.focus();
  field.select?.();
  if (!document.execCommand("insertText", false, value) || field.value !== value) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, value);
    field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
  }
  field.dispatchEvent(new Event("change", { bubbles: true }));
};

const pageError = (root = document) => [...root.querySelectorAll("[role='alert'], [aria-live='assertive'], [aria-live='polite']")]
  .filter(usable)
  .map(element => cleanText(element.innerText))
  .filter(Boolean)
  .join(" | ")
  .slice(0, 200);

action('login', { async invoke(input, context) {
const step=await waitForStep({challenge:()=>[...document.querySelectorAll('input[autocomplete="one-time-code"],iframe[src*="captcha"]')].find(usable),credentials:()=>{const username=document.querySelector("#login"),password=document.querySelector("#password"),submit=document.querySelector("#loginButton"),form=username?.closest('form');return usable(username)&&usable(password)&&usable(submit)&&form?.contains(password)&&form?.contains(submit)?{username,password,submit,form}:null;}});
if(step.kind!=='credentials') return null;
if(!input?.account) return null;
if(pageError(step.match.form)) throw Error('Sign-in form reports an error; automatic login stopped without retrying.');
const account=await context.secret(input.account);
typeInto(step.match.username,account.username);
typeInto(step.match.password,account.password);
if(!usable(step.match.submit)) throw Error('Sign-in button unavailable.');
step.match.submit.click();
return null;
}});
action('prepareThursdayGroupRegistration',{async invoke(args){if(location.pathname!='/calendar/event-info'||new URL(location.href).searchParams.get('id')!=='1179883'){location.href='https://tcsp.clubautomation.com/calendar/event-info?id=1179883';return {ready:false,details:'Navigating to class review; no registration submitted.'};}const buttons=[...document.querySelectorAll('.calendar-wrapper .register-button-now')];if(buttons.length!==1)throw new Error('Expected one open session; inspect availability.');const b=buttons[0];if(!document.querySelector('.calendar-wrapper')?.textContent.includes('November 05'))throw new Error('Expected November 5 session is missing.');b.click();const deadline=Date.now()+15000;let root;while(Date.now()<deadline){root=document.querySelector('#register-now-form');if(root&&root.getBoundingClientRect().height>0&&root.querySelector('.members-list'))break;await new Promise(r=>setTimeout(r,150));}if(!root||!root.querySelector('.members-list'))throw new Error('Registration preview did not load.');const members=[...root.querySelectorAll('.select-member')];if(members.length!==1)throw new Error('More than one profile; user must choose in review.');const member=members[0];if(!member.classList.contains('approved'))throw new Error('Your profile is not approved for this class; contact the club.');if(member.classList.contains('registered'))throw new Error('Already registered; no changes made.');if(!member.classList.contains('selected'))member.click();const end=Date.now()+10000;while(Date.now()<end){const selected=document.querySelector('#register-now-form .select-member.selected');if(selected){root=document.querySelector('#register-now-form');return {ready:true,details:root.innerText.replace(/\s+/g,' ').trim().slice(0,1800)};}await new Promise(r=>setTimeout(r,150));}throw new Error('Profile selection not confirmed; inspect review page.');}});
action('prepareClassRegistration',{async invoke(args){if(new URL(location.href).searchParams.get('id')!==args.id)throw new Error('Wrong class page');const deadlineReady=Date.now()+15000;while(!document.querySelector('.calendar-wrapper .register-button-now')&&Date.now()<deadlineReady)await new Promise(r=>setTimeout(r,150));const buttons=[...document.querySelectorAll('.calendar-wrapper .register-button-now')].filter(b=>b.getAttribute('data-schedule-id')===args.scheduleId);if(buttons.length!==1)throw new Error('Requested dated lesson is unavailable or already registered');const b=buttons[0];b.click();const deadline=Date.now()+15000;let root;while(Date.now()<deadline){root=[...document.querySelectorAll('.dialog')].find(e=>e.getBoundingClientRect().height>100&&e.querySelector('.members-list'));if(root&&root.getBoundingClientRect().height>0&&root.querySelector('.members-list'))break;await new Promise(r=>setTimeout(r,150));}if(!root||!root.querySelector('.members-list'))throw new Error('Registration preview did not load.');const members=[...root.querySelectorAll('.select-member')];if(members.length!==1)throw new Error('More than one profile; user must choose in review.');const member=members[0];if(!member.classList.contains('approved'))throw new Error('Your profile is not approved for this class; contact the club.');if(member.classList.contains('registered'))throw new Error('Already registered; no changes made.');if(!member.classList.contains('selected'))member.click();const end=Date.now()+10000;while(Date.now()<end){const selected=root.querySelector('.select-member.selected');if(selected){root=[...document.querySelectorAll('.dialog')].find(e=>e.getBoundingClientRect().height>100&&e.querySelector('.members-list'));const box=root.getBoundingClientRect();const style=getComputedStyle(root);const controls=[...root.querySelectorAll('button,input[type=button],input[type=submit],a')].filter(e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0);if(box.width<250||box.height<100||style.visibility==='hidden'||style.display==='none'||!controls.length)throw new Error('Review dialog is not visibly usable');return {ready:true,details:b.getAttribute('data-title')+' | '+root.innerText.replace(/\s+/g,' ').trim().slice(0,1800)};}await new Promise(r=>setTimeout(r,150));}throw new Error('Profile selection not confirmed; inspect review page.');}});
action('getClassQuote',{async invoke(args){if(!/^[0-9]+$/.test(args.id))throw new Error('Invalid class id.');const page=await fetch('/calendar/event-info?id='+args.id,{credentials:'include'});if(!page.ok)throw new Error('Class lookup failed.');const d=new DOMParser().parseFromString(await page.text(),'text/html');const b=d.querySelector('.register-button-now');if(!b)throw new Error('No open signup preview found.');const eventId=b.getAttribute('data-event-id')||'0',scheduleId=b.getAttribute('data-schedule-id')||'0';if(eventId==='0'&&scheduleId==='0')throw new Error('Missing session identifier.');const response=await fetch('/calendar/event-sign-up-popup',{method:'POST',credentials:'include',headers:{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8','X-Requested-With':'XMLHttpRequest'},body:new URLSearchParams({eventId,scheduleId,purpose:'',useCartSelection:'1'}).toString()});if(!response.ok)throw new Error('Price preview failed: '+response.status);const j=await response.json();if(j.status!==1)throw new Error('Price preview unavailable: '+String(j.message||'unknown response'));const preview=new DOMParser().parseFromString(j.content,'text/html');preview.querySelectorAll('script,style,input').forEach(x=>x.remove());return {id:args.id,details:preview.body.textContent.replace(/\s+/g,' ').trim()};}});
action('getClassAvailability',{async invoke(args){if(!/^[0-9]+$/.test(args.id))throw new Error('Invalid class id.');const url='https://tcsp.clubautomation.com/calendar/event-info?id='+args.id;const r=await fetch(url,{credentials:'include'});if(!r.ok)throw new Error('Class request failed: '+r.status);const d=new DOMParser().parseFromString(await r.text(),'text/html');const root=d.querySelector('.calendar-wrapper');if(!root||d.querySelector('#loginButton'))throw new Error('Class detail not loaded or login expired.');root.querySelectorAll('script,style').forEach(x=>x.remove());const details=root.textContent.replace(/[ \t]+/g,' ').replace(/\n\s*\n/g,'\n').trim();if(d.querySelector('.programs-table'))return {id:args.id,url,details};if(!details.includes('Class #:'))throw new Error('Class identity not found.');if(!details.includes('Instructor'))return {id:args.id,url,details:details+'\nNo dated sessions are currently listed.'};return {id:args.id,url,details};}});

action('getCourtAvailability',{async invoke(args){const deadline=Date.now()+15000;while(!document.querySelector('#reserve-court-filter')&&Date.now()<deadline)await new Promise(r=>setTimeout(r,150));const form=document.querySelector('#reserve-court-filter');if(!form||document.querySelector('#loginButton'))throw Error('Court search unavailable or signed out');const body=new URLSearchParams(new FormData(form));const [y,m,d]=args.date.split('-');body.set('date',m+'/'+d+'/'+y);body.set('interval',String(args.durationMinutes));body.set('time-reserve','');body.set('location-reserve','');body.set('surface-reserve','');body.delete('skipTimesSearch');const r=await fetch('/event/reserve-court-new?ajax=true',{method:'POST',credentials:'include',headers:{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8','X-Requested-With':'XMLHttpRequest'},body:body.toString()});if(!r.ok)throw Error('Court search HTTP '+r.status);const doc=new DOMParser().parseFromString(await r.text(),'text/html');if(doc.querySelector('#loginButton'))throw Error('Court search signed out');const root=doc.querySelector('.pick-time-list')||doc.querySelector('.available-not-text');if(!root)throw Error('Court availability response not recognized');const clean=s=>String(s||'').replace(/\s+/g,' ').trim();const times=[...root.querySelectorAll('a[t]')].map(e=>({time:clean(e.textContent),facility:clean(e.closest('td')?.querySelector('b')?.textContent)}));const message=clean((root.querySelector('.court-not-available-text')||root).textContent);if(!times.length&&!/no |not available|not found|unavailable|available times/i.test(message))throw Error('Unrecognized empty availability: '+message.slice(0,250));return {date:args.date,durationMinutes:args.durationMinutes,times,message};}});

});
