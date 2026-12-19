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

const retryFetch = async (input, init, options) => {
  const retries = options?.retries ?? 3;
  const delay = options?.delay ?? 400;
  const factor = options?.factor ?? 2;
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await window.fetch(input, init);
      const retryable = response.status === 408 || response.status === 429
        || (response.status >= 500 && response.status <= 599);
      if (response.ok || !retryable || attempt >= retries) return response;
      console.log(`retryFetch: status ${response.status}, attempt ${attempt + 1}/${retries}`);
    } catch (error) {
      const message = String(error?.message ?? "");
      const retryable = message.includes("Load failed")
        || message.includes("NetworkError")
        || message.includes("Failed to fetch");
      if (!retryable || attempt >= retries) throw error;
      console.log(`retryFetch: network ${JSON.stringify(message)}, attempt ${attempt + 1}/${retries}`);
    }
    await new Promise(resolve => setTimeout(resolve, delay * Math.pow(factor, attempt)));
  }
};

window.ox.install(({ action }) => {
    const ORIGIN = "https://www.americanexpress.com";
    const START_URL = `${ORIGIN}/en-us/travel`;
    const LOGIN_URL = `${ORIGIN}/en-us/account/login`;
    const GATEWAY = "https://apigw.americanexpress.com/travel/v2";
    const CLIENT_ID = "684C957199C3BE6C153A778D1986032B";
    const uuid = () => "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
    const bookingHeaders = () => ({
        accept: "application/json",
        "x-client-id": CLIENT_ID,
        "x-correlation-id": uuid(),
        "x-locale": "en-US",
    });
    const profileHeaders = () => ({
        accept: "application/json",
        clientId: "TLSONLINE",
        correlationId: uuid(),
        encryption_mech: "TLST1",
    });
    const call = async (path, headers, init) => {
        const r = await retryFetch(`${GATEWAY}${path}`, {
            credentials: "include",
            ...init,
            headers: { ...headers, ...init?.headers },
        });
        if (!r.ok)
            throw new Error(`${init?.method ?? "GET"} ${path.split("?")[0]} HTTP ${r.status}`);
        return r.json();
    };
    const firstArray = (j, keys) => {
        if (Array.isArray(j))
            return j;
        for (const k of keys)
            if (Array.isArray(j?.[k]))
                return j[k];
        for (const v of Object.values(j ?? {}))
            if (Array.isArray(v))
                return v;
        return [];
    };
    const text = (...values) => {
        const value = values.find((candidate) => typeof candidate === "string" || typeof candidate === "number");
        return value === undefined ? null : String(value);
    };
    const loyalty = (item) => ({
        program: text(item?.programName, item?.program_name, item?.loyaltyProgramName, item?.name),
        membershipNumber: text(item?.membershipNumber, item?.membership_number, item?.memberNumber, item?.number),
        vendor: text(item?.vendorName, item?.vendor_name, item?.vendor, item?.providerName),
        status: text(item?.status, item?.statusText),
    });
    const trip = (item) => ({
        tripId: text(item?.tripId, item?.trip_id, item?.bookingId, item?.booking_id, item?.id),
        bookingDate: text(item?.bookingDate, item?.booking_date, item?.createdDate, item?.created_at),
        title: text(item?.title, item?.tripName, item?.name),
        type: text(item?.tripType, item?.type, item?.productType),
        status: text(item?.status, item?.bookingStatus),
        startDate: text(item?.startDate, item?.departureDate, item?.checkInDate),
        endDate: text(item?.endDate, item?.returnDate, item?.checkOutDate),
        destination: text(item?.destinationName, item?.destination, item?.location),
    });
    const segment = (item) => ({
        type: text(item?.segmentType, item?.type, item?.productType),
        title: text(item?.title, item?.name, item?.description),
        origin: text(item?.originName, item?.origin, item?.from),
        destination: text(item?.destinationName, item?.destination, item?.to),
        startDate: text(item?.startDate, item?.departureDate, item?.checkInDate),
        endDate: text(item?.endDate, item?.arrivalDate, item?.checkOutDate),
        status: text(item?.status, item?.bookingStatus),
        confirmationNumber: text(item?.confirmationNumber, item?.confirmation_number, item?.recordLocator),
    });

    const testNode = (root, id) => root.querySelector('[data-testid="' + id + '"]');
    const nodeText = (root, id) => (testNode(root,id)?.innerText || '').trim();
    const money = root => {
        const priceRoot = testNode(root, 'departure-selection-flight-total-price');
        const prices = priceRoot ? [...priceRoot.querySelectorAll('[data-testid="flight-average-price"]')].map(e => e.innerText.trim()).filter(s => /^\$/.test(s)) : [];
        const s = prices[prices.length-1];
        return s ? Number(s.replace(/[^0-9.]/g,'')) : null;
    };
    const flightFields = card => {
        const airlineEl = card.querySelector('[data-testid$="-airline-code"]');
        const airport = suffix => (card.querySelector('[data-testid$="'+suffix+'"]')?.innerText || '').trim();
        const item = {
            airline:(airlineEl?.innerText || '').trim(),
            departureTime:nodeText(card,'departure-date'), arrivalTime:nodeText(card,'arrival-data'),
            origin:airport('-departure-airport-code'),destination:airport('-arrival-airport-code'),
            duration:nodeText(card,'offer-card-flight-duration'),stops:nodeText(card,'offer-card-stop'),
            priceFrom:money(card),currency:'USD',priceBasis:'Starting roundtrip total; return not selected',
            fareOptionsLabel:nodeText(card,'offer-card-select-fare-button')
        };
        return {flightKey:[item.airline,item.departureTime,item.arrivalTime,item.origin,item.destination].join('|'),...item};
    };
    const readyFlightCards = async args => {
        if(location.hostname !== 'www.travel.americanexpress.com') throw Error('Use a fresh booking-app session discovered on www.travel.americanexpress.com for flight searches');
        const desired = new URLSearchParams({adults:String(args.adults),cabinClass:args.cabinClass,children:'0',childrenAges:'',departureDate:args.departureDate,destinationId:args.destinationId,destinationLocationType:args.destinationType,destinationName:args.destination,destinationValue:args.destination,inLapInfants:'0',inSeatInfants:'0',originId:args.originId,originLocationType:args.originType,originName:args.origin,originValue:args.origin,page:'1',pageSize:'50',returnDate:args.returnDate,type:'ROUND_TRIP'});
        const current=new URLSearchParams(location.search);
        const matches=location.pathname==='/en-us/book/flights/search-results' && [...desired].every(([k,v])=>current.get(k)===v);
        let previousCard=null;
        if(!matches) {
            previousCard=document.querySelector('[data-testid="offer-card-wrapper"]');
            const deadline=Date.now()+10000;
            while(Date.now()<deadline&&!window.next?.router?.isReady) await new Promise(r=>setTimeout(r,100));
            if(typeof window.next?.router?.push!=='function') throw Error('Booking client router unavailable; pass the public results URL as pageUrl');
            await window.next.router.push('/flights/search-results?'+desired.toString());
        }
        const q=new URLSearchParams(location.search);
        for(const [key,value] of Object.entries({originValue:args.origin,destinationValue:args.destination,departureDate:args.departureDate,returnDate:args.returnDate,adults:String(args.adults),cabinClass:args.cabinClass})) {
            if(q.get(key)!==value) throw Error('Flight search context mismatch: '+key);
        }
        if(args.returnDate<args.departureDate) throw Error('Return date precedes departure date');
        const deadline=Date.now()+45000;
        while(Date.now()<deadline) {
            if(location.pathname!=='/en-us/book/flights/search-results') throw Error('Flight results redirected to '+location.pathname+'; booking session may require login');
            const cards=[...document.querySelectorAll('[data-testid="offer-card-wrapper"]')];
            if(cards.length && (!previousCard || !previousCard.isConnected) && cards.every(c=>nodeText(c,'departure-date'))) return cards;
            const message=(document.body?.innerText || '');
            if(/verify you are human|access denied|security check/i.test(message)) throw Error('Website verification requires user review');
            if(/no flights found|no flights available|no results found/i.test(message)) return [];
            await new Promise(r=>setTimeout(r,200));
        }
        throw Error('Flight results did not finish loading within 45 seconds; no fares verified');
    };
    action('listFlightOffers',{async invoke(args){
        const cards=await readyFlightCards(args);
        const label=nodeText(document,'pagination-results-text');
        const match=label.match(/viewing\s+([\d,]+)\s+out of\s+([\d,]+)/i);
        const totalCount=match?Number(match[2].replace(/,/g,'')):null;
        const filtered=cards.map(flightFields).filter(f=>!args.airline||f.airline.toLowerCase().includes(args.airline.toLowerCase()));
        return {items:filtered.slice(0,args.limit),nextCursor:null,loadedCount:cards.length,totalCount,
            coverage:totalCount!==null&&totalCount===cards.length&&filtered.length<=args.limit?'complete':'partial',
            sourceUrl:location.origin+location.pathname+location.search};
    }});
    action('getFlightFareOptions',{async invoke(args){
        const cards=await readyFlightCards(args);
        const card=cards.find(c=>flightFields(c).flightKey===args.flightKey);
        if(!card) throw Error('Requested flight is not in loaded search results; refresh search');
        if(!testNode(card,'fare-options')) {
            const button=testNode(card,'offer-card-select-fare-button');
            if(!button || !/View.*Fare Options/i.test(button.innerText)) throw Error('Read-only fare expansion unavailable');
            button.click();
        }
        const deadline=Date.now()+12000;
        while(Date.now()<deadline&&!card.querySelector('[data-testid="fare-brand-container"]')) await new Promise(r=>setTimeout(r,150));
        const brands=[...card.querySelectorAll('[data-testid="fare-brand-container"]')];
        if(!brands.length) throw Error('Fare options did not load');
        return {flightKey:args.flightKey,items:brands.map(b=>({name:nodeText(b,'fare-brand-name'),price:money(b),currency:'USD',priceBasis:'Starting roundtrip total; return not selected',features:[...b.querySelectorAll('[data-testid="fare-feature-item"]')].map(e=>[...new Set(e.innerText.split('\n').map(s=>s.trim()).filter(Boolean))].join('; '))})),nextCursor:null,returnFlightSelected:false};
    }});

    const overviewCards = async () => {
        const deadline=Date.now()+20000;
        while(Date.now()<deadline){
            if(document.getElementById('loginSubmit')||document.getElementById('eliloUserID')) throw Error('American Express is signed out');
            const tiles=[...document.querySelectorAll('[data-testid="product-button"]')];
            if(tiles.length && document.getElementById('gnav_logout')) {
                const cards=tiles.filter(e=>e.querySelector('[data-locator-id="credo_card_bal_title"]')?.textContent.trim()==='Total Balance').map(e=>{
                    const name=e.querySelector('[data-locator-id="credo_card_name"]')?.textContent.trim();
                    const mask=e.querySelector('[data-locator-id="credo_card_acct_num"]')?.textContent.replace(/[^0-9]/g,'');
                    const raw=e.querySelector('[data-testid="balance-value"]')?.textContent.trim();
                    if(!name||!mask||!raw||!/^[-$0-9,.\s]+$/.test(raw))throw Error('Card tile balance or identity is incomplete');
                    const balance=Number(raw.replace(/[$,\s]/g,''));
                    if(!Number.isFinite(balance))throw Error('Card balance could not be parsed');
                    return {name,mask,balance,currency:'USD'};
                });
                if(!cards.length)throw Error('No card balance tiles available');
                return cards;
            }
            await new Promise(r=>setTimeout(r,200));
        }
        throw Error('Amex overview account tiles unavailable; no balances verified');
    };
    action('listCardBalances',{async invoke(){return {items:await overviewCards(),nextCursor:null};}});
action('getCardPaymentStatus',{async invoke(){const cards=await overviewCards();const items=cards.map(card=>{const tiles=[...document.querySelectorAll('[role="button"]')].filter(e=>e.textContent.includes(card.mask)&&e.textContent.includes('Total Balance'));if(tiles.length!==1)throw Error('Amex payment-status tile is missing or ambiguous');const container=tiles[0].closest('.radius-container-sm.border.height-full');if(!container)throw Error('Amex card payment-status container unavailable');const text=container.textContent.replace(/\s+/g,' ').trim();if(!/Payment not required at this time/i.test(text))throw Error('Amex tile does not expose a verified no-payment-required state; further due-date review is needed');return {...card,paymentRequired:false,paymentStatus:'Payment not required at this time'};});return {items,nextCursor:null,observedAt:new Date().toISOString()};}});


    action('listRecentTransactions',{async invoke(args){
        const stamp=()=>[...document.querySelectorAll('[data-testid="activity-feed-transaction-row"]')].map(r=>r.textContent).join('|');
        const before=stamp();const changed=await selectPaymentCard(args.lastDigits);
        await amexPaymentWait(()=>{const title=[...document.querySelectorAll('main h1,main h2')].map(e=>e.textContent).join(' ');return title.includes(args.lastDigits)&&document.getElementById('myca-feed-search')&&(!changed||stamp()!==before);});
        const headings=[...document.querySelectorAll('main h1,main h2')].map(e=>e.textContent).join(' ');
        if(!headings.includes(args.lastDigits)||!headings.toLowerCase().includes(args.cardName.toLowerCase()))throw Error('Selected card mismatch; select requested card before reading');
        const range=document.querySelector('[data-testid="date-picker-popover-button"]')?.textContent.trim();
        if(range!=='Last 30 Days')throw Error('Activity must be on Last 30 Days; current range is '+range);
        const input=document.getElementById('myca-feed-search');if(!input||input.value)throw Error('Activity search is not ready or has a filter');
        const rows=[...document.querySelectorAll('[data-testid="activity-feed-transaction-row"]')];
        const main=document.querySelector('main')?.innerText||'';
        if(!rows.length)throw Error('Transaction table unavailable or empty; not verified');
        const items=rows.slice(0,args.limit||100).map(row=>{const cells=[...row.querySelectorAll('td')];const dateLabel=cells[0]?.querySelector('.DataTable_module_cellTextTruncate')?.textContent.trim();const status=cells[1]?.textContent.trim()||'Posted';const description=cells[2]?.textContent.trim();const raw=cells.at(-1)?.querySelector('.DataTable_module_cellTextTruncate')?.textContent.trim();if(!dateLabel||!description||!raw)throw Error('Transaction row incomplete');const amount=Number(raw.replace(/[$,\s]/g,''));if(!Number.isFinite(amount))throw Error('Invalid transaction amount');return {dateLabel,status,description,amount,currency:'USD'};});
        return {cardName:args.cardName,lastDigits:args.lastDigits,range,items,nextCursor:null,coverage:/reached the end of your transactions/i.test(main)&&rows.length<=args.limit?'complete':'partial'};
    }});

    const amexPaymentWait=async(fn,ms=20000)=>{const end=Date.now()+ms;while(Date.now()<end){const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,150));}throw Error('Amex payment controls or current card data did not become ready');};
    const paymentSelected=()=>{const e=document.querySelector('[data-testid="simple_switcher_selected_option_display"]');if(!e)return null;const name=e.querySelector('[data-testid="simple_switcher_display_name"]')?.textContent.trim();const digits=e.querySelector('[data-testid="simple_switcher_display_number_val"]')?.textContent.replace(/[^0-9]/g,'');return name&&digits?{name,digits,label:name+' ••••'+digits}:null;};
    const selectPaymentCard=async(lastDigits)=>{
        await amexPaymentWait(()=>paymentSelected());
        if(paymentSelected().digits===lastDigits)return false;
        const combo=document.querySelector('[data-testid="simple_switcher_combobox"]');if(!combo)throw Error('Amex card switcher unavailable');
        if(combo.getAttribute('aria-expanded')!=='true')combo.click();
        const option=await amexPaymentWait(()=>[...document.querySelectorAll('[role="option"][data-testid^="simple_switcher_product_option_CARD_PRODUCT_"]')].find(e=>e.getAttribute('aria-label')?.endsWith('ending in '+lastDigits+'.')));
        if(option.getAttribute('aria-disabled')==='true')throw Error('Requested Amex card is unavailable');option.click();
        await amexPaymentWait(()=>paymentSelected()?.digits===lastDigits);return true;
    };
    action('getAmexPaymentActivity',{async invoke(args){
        const stamp=()=>[...document.querySelectorAll('main table tbody tr')].filter(t=>t.querySelectorAll(':scope > td').length===4).map(t=>t.id+'|'+t.textContent).join(';');
        const before=stamp();const changed=await selectPaymentCard(args.lastDigits);
        await amexPaymentWait(()=>{const s=stamp();return document.querySelector('main h1')?.textContent.trim()==='Payment Activity'&&s&&(!changed||s!==before);});
        const rows=[...document.querySelectorAll('main table tbody tr')].filter(t=>t.querySelectorAll(':scope > td').length===4);
        return {card:paymentSelected().label,items:rows.slice(0,args.limit).map(row=>{const c=[...row.querySelectorAll(':scope > td')];const next=row.nextElementSibling;const detail=next?.querySelectorAll(':scope > td').length===1?next.textContent.replace(/\s+/g,' ').trim():'';return {date:c[1].textContent.trim(),status:c[2].textContent.trim(),amountLabel:c[3].textContent.trim(),details:detail};}),nextCursor:null,coverage:'Displayed payment activity; additional pages may exist'};
    }});
    const fillAmexPayment=async(args)=>{
        const old=document.getElementById('FULL_BALANCE');const changed=await selectPaymentCard(args.lastDigits);
        const full=await amexPaymentWait(()=>{const e=document.getElementById('FULL_BALANCE');if(e&&(!changed||e!==old||!old?.isConnected))return e;if(!e&&paymentSelected()?.digits===args.lastDigits&&/No payment is due at this time/i.test(document.querySelector('main')?.innerText||''))throw Error('Amex shows no payment due for this card; nothing submitted');return null;});
        const option=JSON.parse(full.value);if(option.name!=='FULL_BALANCE'||Math.round(Number(option.amount)*100)!==Math.round(args.expectedAmount*100))throw Error('Amex total balance changed; review new amount before preparing');
        const banks=[...document.querySelectorAll('main select')].filter(s=>[...s.options].some(o=>o.textContent.trim().endsWith('-'+args.fundingLastDigits)));
        if(banks.length!==1)throw Error('A unique linked funding account was not found');const bank=banks[0];const options=[...bank.options].filter(o=>o.textContent.trim().endsWith('-'+args.fundingLastDigits));
        if(options.length!==1)throw Error('Funding account selection is ambiguous');const funding=options[0];bank.value=funding.value;bank.dispatchEvent(new Event('change',{bubbles:true}));full.click();
        await amexPaymentWait(()=>bank.value===funding.value&&full.checked);
        const date=document.getElementById('payment-datepicker')?.value;if(date!==args.paymentDate)throw Error('Amex payment date differs from requested date; no payment submitted');
        const b=document.getElementById('makePaymentButton');const rect=b?.getBoundingClientRect();const style=b?getComputedStyle(b):null;
        if(!b||b.textContent.trim()!=='Continue'||b.disabled||!rect||rect.width<50||rect.height<20||parseFloat(style.fontSize)<12||style.display==='none'||style.visibility==='hidden')throw Error('Amex payment review controls are not readable and usable');
        return {card:paymentSelected().label,amount:Number(option.amount),funding:funding.textContent.trim(),paymentDate:date,button:b};
    };
    action('prepareAmexCardPayment',{async invoke(args){
        const r=await fillAmexPayment(args);
        return {card:r.card,amount:r.amount,funding:r.funding,paymentDate:r.paymentDate,submitted:false,readabilityVerified:true};
    }});
    action('payAmexCardBalance',{async invoke(args){
        const r=await fillAmexPayment(args);
        console.log(JSON.stringify({action:'payAmexCardBalance',phase:'formFilled'}));
        r.button.click();
        const submit=await amexPaymentWait(()=>{if(document.getElementById('confirmError'))throw Error('Amex rejected the payment form before review; no payment submitted');const s=document.getElementById('reviewStepSubmit');return location.pathname.includes('/review')&&s&&s.getAttribute('aria-disabled')!=='true'?s:null;});
        const review=document.getElementById('reviewTable')?.innerText.replace(/\s+/g,' ')||'';
        const cents=Math.round(args.expectedAmount*100);const shown=(review.match(/\$[\d,]+\.\d{2}/g)||[]).map(x=>Math.round(Number(x.replace(/[$,]/g,''))*100));
        if(!shown.includes(cents))throw Error('Amex review amount does not match the requested amount; no payment submitted');
        if(!review.includes(args.fundingLastDigits))throw Error('Amex review funding account does not match; no payment submitted');
        console.log(JSON.stringify({action:'payAmexCardBalance',phase:'submitting'}));
        submit.click();
        let conf;
        try{conf=await amexPaymentWait(()=>{if(document.getElementById('confirmError'))return {error:true};const t=document.querySelector('main')?.innerText||'';const m=t.match(/confirmation number is\s+([A-Z0-9]+)/i);return location.pathname.includes('/confirmation')&&m?{number:m[1]}:null;},30000);}
        catch{throw Error('Amex payment was submitted but no confirmation appeared; check payment activity before retrying');}
        if(conf.error)throw Error('Amex reported an error after submission; check payment activity before retrying');
        return {card:r.card,amount:r.amount,funding:r.funding,paymentDate:r.paymentDate,submitted:true,confirmationNumber:conf.number};
    }});

    let profileIdCache = null;
    const fetchProfile = async () => {
        const j = await call("/profile_mgmt/profiles/inquiry_results", profileHeaders(), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
        });
        profileIdCache = j?.profile_id ?? null;
        return j;
    };
    const profileId = async () => profileIdCache ?? (await fetchProfile(), profileIdCache);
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
const loginStep = async () => waitForStep({challenge:()=>document.querySelector('input[autocomplete="one-time-code"], iframe[src*="captcha"]') || (/security check|verify you are human|enter.{0,20}(verification|security) code/i.test(document.body?.innerText||'') ? document.body : null),credentials:()=>{if(!location.pathname.includes('/account/login'))return null;const username=document.getElementById('eliloUserID'),password=document.getElementById('eliloPassword'),submit=document.getElementById('loginSubmit');return usable(username)&&usable(password)&&usable(submit)&&username.closest('form')?.contains(password)&&username.closest('form')?.contains(submit)?{username,password,submit,form:username.closest('form')}:null;},signedIn:()=>!location.pathname.includes('/account/login')&&document.getElementById('gnav_logout')});
    action('login', { async invoke(input, context) {
        const step=await loginStep();
        if(step.kind==='unknown') throw Error('Amex sign-in screen not recognized; automatic login stopped.');
        if(step.kind!=='credentials') return null;
        if(!input?.account) return null;
        if(pageError(step.match.form)) throw Error('Amex sign-in form reports an error; automatic login stopped without retrying.');
        const account=await context.secret(input.account);
        typeInto(step.match.username,account.username);
        typeInto(step.match.password,account.password);
        if(!usable(step.match.submit)) throw Error('Amex login button is unavailable.');
        step.match.submit.click();
        return null;
    }});
    action('listSessions', { async invoke() {
            profileIdCache = null;
            if (location.hostname === 'global.americanexpress.com' && location.pathname.startsWith('/payments/')) {
                const selected=await amexPaymentWait(()=>{if(document.getElementById('eliloUserID'))throw Error('Amex payment session is signed out');const c=paymentSelected();return c&&document.getElementById('gnav_logout')&&document.querySelector('main h1')?c:null;});
                return [{id:'card:'+selected.label,label:selected.label,url:'https://global.americanexpress.com/payments/pay'}];
            }
            if (location.hostname === 'global.americanexpress.com' && location.pathname === '/overview') {
                const cards=await overviewCards();
                const identity=cards.map(c=>c.name+':'+c.mask).sort().join('|');
                return [{id:'cards:'+identity,label:'American Express cards '+cards.map(c=>c.mask).join(', '),url:'https://global.americanexpress.com/overview'}];
            }
            if (location.hostname === 'global.americanexpress.com') {
                const deadline=Date.now()+15000;
                while(Date.now()<deadline){
                    if(document.getElementById('loginSubmit')||document.getElementById('eliloUserID'))return [];
                    const h=[...document.querySelectorAll('main h1,main h2')].find(e=>/[0-9]{4,5}/.test(e.textContent)&&/Card/.test(e.textContent));
                    const control=document.getElementById('myca-feed-search');
                    if(h&&control&&document.getElementById('gnav_logout')){const label=h.textContent.replace(/\s+/g,' ').trim();return [{id:'card:'+label,label,url:'https://global.americanexpress.com/activity'}];}
                    if(/unable to display|try again later/i.test(document.querySelector('main')?.innerText||''))throw Error('Account activity is unavailable; authentication not determined.');
                    await new Promise(resolve=>setTimeout(resolve,150));
                }
                throw Error('Account identity and activity controls not ready; authentication not determined.');
            }

            if (location.hostname === 'www.travel.americanexpress.com') {
                const response = await fetch('/en-us/book/api/auth/session', {credentials:'include',cache:'no-store'});
                if (!response.ok) throw Error('Booking session HTTP '+response.status);
                const booking = await response.json();
                if (booking && Object.keys(booking).length === 0) return [];
                if (!booking?.userId || !booking?.expires || Date.parse(booking.expires) <= Date.now()) throw Error('Booking session identity unavailable or expired');
                return [{id:'booking:'+String(booking.userId),label:'American Express Travel booking',url:'https://www.travel.americanexpress.com/en-us/book/flights/search-results'}];
            }
            const session = await fetch('https://functions.americanexpress.com/ReadUserSession.v1', {
                credentials: 'include',
                cache: 'no-store',
            });
            if (session.status === 400) {
                const error = await session.json();
                if (error?.errorCode === 'IDENT01'
                    && error.description === 'Must provide user JWT after "aat=" under header key "Cookie"')
                    return [];
            }
            if (!session.ok)
                throw Error('American Express session HTTP ' + session.status);
            const j = await fetchProfile();
            if (!j?.profile_id)
                throw Error('American Express profile identity unavailable');
            return [{ id: String(j.profile_id), label: 'American Express ' + String(j.profile_id), url: ORIGIN + '/en-us/account/summary' }];
        } });
    action("getProfile", {
        async invoke() {
            try {
                const j = await fetchProfile();
                const cards = Array.isArray(j?.cards_list) ? j.cards_list : [];
                const name = typeof j?.name === "string"
                    ? j.name
                    : j?.name?.full_name ?? j?.name?.fullName
                        ?? [j?.name?.first_name ?? j?.name?.firstName, j?.name?.last_name ?? j?.name?.lastName]
                            .filter(Boolean).join(" ");
                console.log(`getProfile: profileId=${j?.profile_id ?? "?"} cards=${cards.length}`);
                return {
                    profileId: j?.profile_id ?? null,
                    name: name || null,
                    cardsCount: cards.length,
                };
            }
            catch (e) {
                console.log("getProfile: " + (e?.message ?? String(e)));
                throw e;
            }
        },
    });
    action("listLoyalties", {
        async invoke() {
            try {
                const id = await profileId();
                if (!id)
                    throw new Error("no profileId available");
                const j = await call(`/profile_mgmt/profiles/${id}/primary_traveler/loyalties`, profileHeaders());
                const items = firstArray(j, ["loyalties"]).map(loyalty);
                console.log(`listLoyalties: ${items.length} programs`);
                return { items, nextCursor: null };
            }
            catch (e) {
                console.log("listLoyalties: " + (e?.message ?? String(e)));
                throw e;
            }
        },
    });
    action("listTrips", {
        async invoke({ tripType } = {}) {
            try {
                const type = (tripType ?? "upcoming").toLowerCase();
                const j = await call(`/bookings/summary?type=${type}`, bookingHeaders(), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({}),
                });
                const items = firstArray(j, ["bookings", "trips", "summary", "items", "results"]).map(trip);
                console.log(`listTrips: ${items.length} trips (${type})`);
                return { items, nextCursor: null };
            }
            catch (e) {
                console.log("listTrips: " + (e?.message ?? String(e)));
                throw e;
            }
        },
    });
    action("getTrip", {
        async invoke({ tripId, bookingDate }) {
            try {
                const j = await call("/bookings/details", bookingHeaders(), {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ tripId, bookingDate }),
                });
                console.log(`getTrip: tripId=${tripId} keys=${Object.keys(j ?? {}).join(",")}`);
                return {
                    ...trip({ ...j, tripId, bookingDate }),
                    travelers: firstArray(j, ["travelers", "passengers"]).map((traveler) => text(traveler?.fullName, traveler?.name, traveler?.travelerName)).filter((name) => name !== null),
                    segments: firstArray(j, ["segments", "flights", "hotels", "cars", "items"]).map(segment),
                };
            }
            catch (e) {
                console.log("getTrip: " + (e?.message ?? String(e)));
                throw e;
            }
        },
    });

    action('searchFlightLocations',{async invoke(args){
        if(location.hostname!=='www.travel.americanexpress.com')throw Error('Booking app context required');
        const r=await fetch('/en-us/book/api/lxp/air/smartfill?query='+encodeURIComponent(args.query),{credentials:'include'});
        if(!r.ok)throw Error('Airport smartfill HTTP '+r.status);const j=await r.json();
        if(!Array.isArray(j.airports)||!Array.isArray(j.cities))throw Error('Airport lookup response incomplete');
        const items=[...j.airports.map(x=>({id:x.id,code:x.code,name:x.name,city:x.cityName||'',type:x.isMetropolitanArea?'CITY_CODE':'AIRPORT_CODE'})),...j.cities.map(x=>({id:x.id,code:x.iataCode||'',name:x.name,city:x.name,type:'CITY_CODE'}))];
        return {items:items.slice(0,args.limit||20),nextCursor:null};
    }});

    action('listAnnualMembershipFees',{async invoke(args){
        const visible=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
        const norm=s=>String(s||'').replace(/\s+/g,' ').trim().toLowerCase();
        const wait=async(fn,ms=12000)=>{const end=Date.now()+ms;while(Date.now()<end){const v=fn();if(v)return v;await new Promise(r=>setTimeout(r,150));}throw Error('Card activity controls or filtered results did not become ready.');};
        await wait(()=>document.getElementById('myca-feed-search'));
        const headings=[...document.querySelectorAll('main h1,main h2')].map(e=>e.textContent).join(' ');
        if(!headings.toLowerCase().includes(args.cardName.toLowerCase())||!headings.includes(args.lastDigits))throw Error('Selected card does not match requested card; select the correct card first.');
        const dismiss=[...document.querySelectorAll('button')].find(e=>visible(e)&&norm(e.innerText)==='explore on my own');dismiss?.click();
        const range=document.querySelector('[data-testid="date-picker-popover-button"]');if(!range)throw Error('Activity date range control missing');
        const expected=String(args.year);if(!norm(range.innerText).startsWith(expected)){
            range.click();const option=await wait(()=>[...document.querySelectorAll('button')].find(e=>visible(e)&&(norm(e.innerText)===expected||norm(e.innerText).startsWith(expected+' year'))));option.click();
            await wait(()=>{const b=document.querySelector('[data-testid="date-picker-popover-button"]');return b&&norm(b.innerText).startsWith(expected)&&document.getElementById('myca-feed-search');});
        }
        const input=document.getElementById('myca-feed-search');input.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'MEMBERSHIP');input.dispatchEvent(new Event('input',{bubbles:true}));
        const search=await wait(()=>[...document.querySelectorAll('main button')].find(e=>visible(e)&&norm(e.innerText)==='search'));search.click();
        const rows=await wait(()=>{const rows=[...document.querySelectorAll('[data-testid="activity-feed-transaction-row"]')];return rows.length&&rows.every(e=>/membership/i.test(e.innerText))?rows:null;});
        const items=rows.slice(0,args.limit||10).map(row=>{const cells=[...row.querySelectorAll('td')];if(cells.length<4)throw Error('Fee row incomplete');const label=cells[0].querySelector('.DataTable_module_cellTextTruncate')?.textContent.trim()||'';const description=cells[2].textContent.trim();const raw=cells.at(-1).textContent.trim();const amount=Number(raw.replace(/[^0-9.-]/g,''));if(!label||!Number.isFinite(amount))throw Error('Fee date or amount missing');return {dateLabel:label+', '+args.year,description,amount,currency:'USD'};});
        return {cardName:args.cardName,lastDigits:args.lastDigits,year:args.year,items,nextCursor:null,coverage:'partial',futureRenewalConfirmed:false};
    }});
});
