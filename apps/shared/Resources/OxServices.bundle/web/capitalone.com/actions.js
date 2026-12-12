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
const usable=e=>{if(!e||e.disabled||e.readOnly||e.type==='hidden')return false;for(let p=e;p;p=p.parentElement){if(p.hidden||p.getAttribute('aria-hidden')==='true'||p.hasAttribute('inert'))return false;const s=getComputedStyle(p);if(s.display==='none'||s.visibility==='hidden')return false;}return true;};
const readAccounts=()=>{if(location.hostname!=='myaccounts.capitalone.com'||location.pathname!=='/accountSummary'||!document.querySelector('c1-ease-profile')||![...document.querySelectorAll('h1')].some(e=>e.textContent.trim()==='Account Summary'))return null;const cards=[...document.querySelectorAll('.account-tile[id^="account-"]')];if(!cards.length)return null;return cards.map(card=>{const id=card.id.slice(8);const identity=card.querySelector('.primary-detail__identity');const name=identity?.querySelector('img[alt]')?.alt||identity?.querySelector('[role="heading"]')?.textContent?.trim();const lastDigits=card.querySelector('.primary-detail__identity__account-number')?.textContent.match(/(\d{4})\s*$/)?.[1];const balanceText=[...card.querySelectorAll('c1-ease-main-primary-content .sr-only')].map(e=>e.textContent.trim()).find(t=>/^CURRENT BALANCE:/.test(t));const match=balanceText?.match(/^CURRENT BALANCE:\s*(-?\$[\d,]+\.\d{2})$/);if(!id||!name||!lastDigits||!match)throw Error('A Capital One account tile could not be verified; do not treat it as absent or zero.');const currentBalance=Number(match[1].replace(/[$,]/g,''));const footer=card.querySelector('c1-ease-footer-primary-content');let availableCredit=null;if(footer?.querySelector('.primary-content__label')?.textContent.trim()==='AVAILABLE CREDIT'){const amount=footer.querySelector('.primary-content__amount')?.textContent.replace(/\s/g,'');if(!/^\$[\d,]+\.\d{2}$/.test(amount||''))throw Error('Unrecognized available credit amount');availableCredit=Number(amount.replace(/[$,]/g,''));}return {id,name,lastDigits,currentBalance,availableCredit,currency:'USD'};});};
const page=createEmbeddedAutomation({timeout:12000});
const clean=v=>String(v||'').replace(/\s+/g,' ').trim();
const detailIdentity=()=>{if(location.hostname!=='myaccounts.capitalone.com'||!document.querySelector('c1-ease-profile'))return null;const match=location.pathname.match(/^\/Card\/([^/]+)/);if(!match)return null;let id=match[1];for(let i=0;i<2;i++){try{const decoded=decodeURIComponent(id);if(decoded===id)break;id=decoded;}catch{throw Error('Malformed Capital One card route');}}const logo=document.querySelector('img.c1-ease-account-details-global-nav-bar-container__content__wrapper__header-product-logo');const lastDigits=clean(logo?.parentElement.textContent).match(/(?:\.\.\.|ending in\s*)(\d{4})$/i)?.[1];const name=clean(logo?.alt);if(!id||!name||!lastDigits||!document.querySelector('c1-ease-account-hero'))return null;return {id,name,lastDigits};};
const parseMoney=t=>{const text=clean(t);if(!/^-?\$[\d,]+\.\d{2}$/.test(text))throw Error('Unverified Capital One monetary field');return Number(text.replace(/[$,]/g,''));};
const closeUiDialogs=async()=>{const ds=[...document.querySelectorAll('[role="dialog"]')].filter(usable);if(ds.length>1)throw Error('Unexpected multiple dialogs; review stopped');if(ds.length===1){await page.getByRole('button',{name:'Close Dialog',exact:true}).click();await page.getByRole('dialog').waitFor({state:'hidden'});}};
const ensureDetail=async accountId=>{await wait();const a=detailIdentity();if(!a){const accounts=readAccounts();if(!accounts?.some(a=>a.id===accountId))throw Error('Requested card is not verified in this account summary');await closeUiDialogs();await page.getByTestId('summary-'+accountId).click();}const end=Date.now()+18000;while(Date.now()<end){const current=detailIdentity();if(current){if(current.id!==accountId)throw Error('Card detail does not match requested account');return current;}await new Promise(r=>setTimeout(r,150));}throw Error('Requested card detail did not become ready');};
const signedOut=()=>usable(document.getElementById('usernameInputField'))&&usable(document.getElementById('pwInputField'));
const wait=async()=>{const end=Date.now()+15000;while(Date.now()<end){if(signedOut()||readAccounts()||detailIdentity())return true;await new Promise(r=>setTimeout(r,150));}return false;};
action('listSessions',{async invoke(){await wait();if(signedOut())return [];const accounts=readAccounts()||(detailIdentity()?[detailIdentity()]:null);if(accounts)return accounts.map(a=>({id:a.id,label:'Capital One — '+a.name+' •'+a.lastDigits,url:'https://myaccounts.capitalone.com/accountSummary'}));throw Error('Capital One account identity could not be verified. No conclusion about account ownership can be made.');}});
action('login',{async invoke(input){if(input.auth&&input.auth.type!=='password')throw Error('Unsupported Capital One sign-in method');await wait();if(readAccounts())return null;if(!signedOut())throw Error('Capital One username/password fields are not ready. No sign-in was submitted.');return null;}});
action('listAccounts',{async invoke(){await wait();const accounts=readAccounts();if(!accounts)throw Error('Capital One authenticated account summary is not ready');return {accounts,coverage:'visible_account_summary',allAccountsVerified:false,sourceUrl:'https://myaccounts.capitalone.com/accountSummary'};}});
action('getCardClosureReview',{async invoke({accountId}){const account=await ensureDetail(accountId);await closeUiDialogs();const balanceCell=document.querySelector('c1-ease-account-details-top-middle-grid-cell');if(!/Current balance/i.test(balanceCell?.textContent||''))throw Error('Current balance label is not verified');const currentBalance=parseMoney(balanceCell.querySelector('.cdk-visually-hidden')?.textContent);const txn=document.querySelector('c1-ease-card-transactions-view');const pendingTransactionsPresent=/There are no pending transactions\./.test(txn?.textContent||'')?false:null;const rewardsNode=document.querySelector('.c1-cc-rewards-voucher-tracker__total-rewards-amount');const availableRewards=rewardsNode?parseMoney(rewardsNode.textContent):null;const progress=document.querySelector('.c1-cc-rewards-voucher-tracker__progress-tracker__tracker [role="progressbar"]');const earnedTowardNextReward=progress?parseMoney(progress.getAttribute('aria-valuenow')):null;const nextRewardThreshold=progress?parseMoney(progress.getAttribute('aria-valuemax')):null;await page.locator('#moreAccountServicesLink').click();await page.getByRole('dialog').waitFor({state:'visible'});await page.locator('#recurringMerchantsLink').waitFor({state:'visible'});await page.locator('#lockCardLink').waitFor({state:'visible'});const dialog=[...document.querySelectorAll('[role="dialog"]')].find(d=>usable(d)&&clean(d.textContent).startsWith('I Want To...'));if(!dialog)throw Error('Account services dialog was not verified');const serviceOptions=[...dialog.querySelectorAll('a')].filter(usable).map(e=>clean(e.textContent));if(!serviceOptions.includes('View recurring merchants')||!serviceOptions.includes('Lock card'))throw Error('Account services list is incomplete');const onlineClosureAvailable=serviceOptions.some(t=>/^close (?:your )?(?:account|card)$/i.test(t));return {...account,currentBalance,pendingTransactionsPresent,availableRewards,earnedTowardNextReward,nextRewardThreshold,onlineClosureAvailable,serviceOptions,closureSubmitted:false,recurringMerchantsChecked:false};}});
});
