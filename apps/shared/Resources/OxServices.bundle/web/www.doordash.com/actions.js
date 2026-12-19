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

const ORIGIN = "https://www.doordash.com";
const clean = (value) => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
const amount = (unitAmount) => {
    const value = Number(unitAmount);
    return Number.isFinite(value) ? value / 100 : null;
};
const money = (value, fallbackCurrency = "USD") => ({
    amount: amount(value?.unitAmount),
    currency: clean(value?.currency) || fallbackCurrency,
    display: clean(value?.displayString) || null,
});
const cartMoney = (unitAmount, currency) => ({
    amount: amount(unitAmount),
    currency: clean(currency) || "USD",
    display: null,
});
window.ox.install(({ action }) => {
    action("listDeals", { async invoke(args) {
      if (location.pathname !== "/offers") throw new Error("Open the DoorDash Deals page before reading offers");
      const deadline = Date.now() + 15000;
      while (!document.querySelector('[id^="store-info-"]')) {
        if (Date.now() > deadline) throw new Error("Deals cards did not become ready; no absence inferred");
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      const items = [], seen = new Set();
      for (const card of document.querySelectorAll('[id^="store-info-"]')) {
        const link = card.closest('a');
        const lines = card.innerText.split('\n').map(x=>x.trim()).filter(Boolean);
        if (!link || !lines.length || seen.has(link.href)) continue;
        seen.add(link.href);
        items.push({kind:'store',name:lines[0],details:lines.slice(1).join(' | '),url:link.href});
      }
      for (const banner of document.querySelectorAll('[data-testid="homepage-banner-link"]')) {
        const lines = banner.innerText.split('\n').map(x=>x.trim()).filter(Boolean);
        if (lines.length && banner.href) items.push({kind:'promotion',name:lines[0],details:lines.slice(1).join(' | '),url:banner.href});
      }
      return {items:items.slice(0,args.limit ?? 25),nextCursor:null,limitations:['Visible loaded Deals page snapshot only; not exhaustive.','Coupon wallet and full offer eligibility, caps, expiry, and checkout application are not verified.']};
    }});

    const graphql = async (operationName, query, variables = {}) => {
        const response = await retryFetch(`${ORIGIN}/graphql/${operationName}?operation=${encodeURIComponent(operationName)}`, {
            method: "POST",
            credentials: "include",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                "x-channel-id": "marketplace",
                "x-experience-id": "doordash",
            },
            body: JSON.stringify({ operationName, variables, query: clean(query) }),
        });
        const text = await response.text();
        if (response.status === 401 || response.status === 403) {
            throw new Error("DoorDash requires sign-in");
        }
        if (!response.ok)
            throw new Error(`DoorDash ${operationName} HTTP ${response.status}`);
        let body;
        try {
            body = JSON.parse(text);
        }
        catch {
            throw new Error(`DoorDash ${operationName} returned a non-JSON response`);
        }
        if (body?.errors?.length) {
            throw new Error(`DoorDash ${operationName}: ${body.errors[0]?.message ?? "request failed"}`);
        }
        return body?.data;
    };
    const STORE_QUERY = `
    query storeFeed($storeId: ID!) {
      retailStorePageFeed(storeId: $storeId) {
        storeDetails {
          id
          name
          isActive
          coverSquareImgUrl
          storeHeader {
            id
            name
            description
            coverImgUrl
            ratings {
              averageRating
              numRatings
            }
            distanceFromConsumer {
              value
              label
            }
            priceRangeDisplayString
            status {
              delivery {
                isAvailable
                etaDisplayString
                displayUnavailableStatus
              }
            }
          }
        }
      }
    }
  `;
    const SEARCH_QUERY = `
    query convenienceSearchQuery($input: RetailSearchInput!) {
      retailSearch(input: $input) {
        query
        list {
          id
          urlSlug
          name
          description
          storeId
          menuId
          imageUrl
          itemMsid
          displayUnit
          unit
          ratings {
            averageRating
            displayNumRatings
            numOfRatings
          }
          price {
            displayString
            currency
            decimalPlaces
            unitAmount
          }
          quickAddContext {
            isEligible
            defaultQuantity
            nestedOptions
            specialInstructions
            price {
              displayString
              currency
              decimalPlaces
              unitAmount
            }
          }
        }
        legoRetailItems {
          id
          component {
            id
            category
          }
          custom
        }
        pageInfo {
          hasNextPage
          cursor
        }
      }
    }
  `;
    const CART_QUERY = `
    query consumerOrderCart {
      consumerOrderCart {
        id
        hasError
        cartType
        isConsumerPickup
        isConvenienceCart
        fulfillmentType
        cartStatusType
        subtotal
        total
        currencyCode
        shortenedUrl
        restaurant {
          id
          name
          coverImgUrl
          slug
        }
        orders {
          id
          orderItems {
            id
            quantity
            continuousQuantity
            priceDisplayString
            priceOfTotalQuantity
            item {
              id
              name
              imageUrl
              storeId
            }
          }
        }
      }
    }
  `;
    const RECEIPT_QUERY = `
    query getPostCheckoutConsumerOrderReceipt($orderCartId: ID!) {
      getConsumerOrderReceipt(orderCartId: $orderCartId) {
        commissionMessage
        storeName
        disclaimer
        lineItems {
          label
          note
          finalMoney {
            unitAmount
            displayString
          }
          originalMoney {
            unitAmount
            displayString
          }
        }
        orders {
          orderItemsList {
            id
            specialInstructions
            substitutionPreference
            quantity
            originalQuantity
            weightedActualQuantity
            item {
              id
              name
              description
              price
              priceMonetaryFields {
                unitAmount
                currency
                displayString
                decimalPlaces
                sign
              }
            }
            unitPriceMonetaryFields {
              currency
              unitAmount
              displayString
            }
            optionsList {
              itemExtraOption {
                name
              }
            }
          }
        }
      }
    }
  `;
    const fetchStore = async (storeId) => {
        const data = await graphql("storeFeed", STORE_QUERY, { storeId });
        const details = data?.retailStorePageFeed?.storeDetails;
        if (!details)
            throw new Error(`DoorDash store ${storeId} was not found`);
        const header = details.storeHeader ?? {};
        const delivery = header.status?.delivery ?? {};
        return {
            id: String(details.id ?? header.id ?? storeId),
            name: clean(details.name ?? header.name),
            description: clean(header.description) || null,
            url: `${ORIGIN}/store/${encodeURIComponent(String(details.id ?? storeId))}`,
            imageUrl: clean(header.coverImgUrl ?? details.coverSquareImgUrl) || null,
            isActive: Boolean(details.isActive),
            deliveryAvailable: Boolean(delivery.isAvailable),
            eta: clean(delivery.etaDisplayString) || null,
            unavailableReason: clean(delivery.displayUnavailableStatus) || null,
            distance: clean(header.distanceFromConsumer?.label) || null,
            priceRange: clean(header.priceRangeDisplayString) || null,
            rating: Number.isFinite(Number(header.ratings?.averageRating))
                ? Number(header.ratings.averageRating)
                : null,
            ratingCount: Number.isFinite(Number(header.ratings?.numRatings))
                ? Number(header.ratings.numRatings)
                : null,
        };
    };
    const fetchCart = async () => {
        const data = await graphql("consumerOrderCart", CART_QUERY);
        const cart = data?.consumerOrderCart;
        if (!cart)
            return null;
        const currency = clean(cart.currencyCode) || "USD";
        const items = (cart.orders ?? []).flatMap((order) => (order?.orderItems ?? []).map((orderItem) => ({
            id: String(orderItem.id ?? ""),
            itemId: String(orderItem.item?.id ?? ""),
            name: clean(orderItem.item?.name),
            quantity: Number(orderItem.quantity ?? orderItem.continuousQuantity ?? 0),
            price: {
                amount: amount(orderItem.priceOfTotalQuantity),
                currency,
                display: clean(orderItem.priceDisplayString) || null,
            },
            imageUrl: clean(orderItem.item?.imageUrl) || null,
            storeId: String(orderItem.item?.storeId ?? cart.restaurant?.id ?? ""),
        })));
        return {
            id: String(cart.id),
            status: clean(cart.cartStatusType) || null,
            fulfillmentType: clean(cart.fulfillmentType) || null,
            isPickup: Boolean(cart.isConsumerPickup),
            isConvenience: Boolean(cart.isConvenienceCart),
            hasError: Boolean(cart.hasError),
            store: {
                id: String(cart.restaurant?.id ?? ""),
                name: clean(cart.restaurant?.name),
                imageUrl: clean(cart.restaurant?.coverImgUrl) || null,
                url: cart.restaurant?.id
                    ? `${ORIGIN}/store/${encodeURIComponent(String(cart.restaurant.id))}`
                    : null,
            },
            subtotal: cartMoney(cart.subtotal, currency),
            total: cartMoney(cart.total, currency),
            items,
            checkoutUrl: `${ORIGIN}/consumer/checkout/`,
        };
    };
    const fetchOrders = async (limit) => {
        const response = await retryFetch(`${ORIGIN}/orders`, {
            credentials: "include",
            headers: { Accept: "text/html" },
        });
        const html = await response.text();
        if (response.status === 401 || response.status === 403 || /identity\.doordash\.com/.test(response.url)) {
            throw new Error("DoorDash requires sign-in");
        }
        if (!response.ok)
            throw new Error(`DoorDash order history HTTP ${response.status}`);
        const doc = new DOMParser().parseFromString(html, "text/html");
        const cards = [...doc.querySelectorAll('[data-testid="OrderHistoryOrderItem"]')];
        const seen = new Set();
        const items = [];
        for (const card of cards) {
            const link = [...card.querySelectorAll("a[href]")].find((candidate) => /^\/orders\/[0-9a-f-]+$/i.test(new URL(candidate.getAttribute("href") ?? "", ORIGIN).pathname));
            if (!link)
                continue;
            const url = new URL(link.getAttribute("href") ?? "", ORIGIN);
            const id = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
            if (!id || seen.has(id))
                continue;
            seen.add(id);
            items.push({ id, url: url.toString(), summary: clean(card.textContent) });
            if (items.length >= limit)
                break;
        }
        if (!items.length && /sign.?in/i.test(clean(doc.title))) {
            throw new Error("DoorDash requires sign-in");
        }
        return items;
    };
    const fetchReceipt = async (orderCartId) => {
        const data = await graphql("getPostCheckoutConsumerOrderReceipt", RECEIPT_QUERY, { orderCartId });
        const receipt = data?.getConsumerOrderReceipt;
        if (!receipt)
            throw new Error(`DoorDash order ${orderCartId} was not found`);
        const items = (receipt.orders ?? []).flatMap((order) => (order?.orderItemsList ?? []).map((orderItem) => {
            const itemMoney = orderItem.unitPriceMonetaryFields ?? orderItem.item?.priceMonetaryFields;
            return {
                id: String(orderItem.id ?? ""),
                itemId: String(orderItem.item?.id ?? ""),
                name: clean(orderItem.item?.name),
                description: clean(orderItem.item?.description) || null,
                quantity: Number(orderItem.weightedActualQuantity ?? orderItem.quantity ?? 0),
                originalQuantity: Number(orderItem.originalQuantity ?? orderItem.quantity ?? 0),
                unitPrice: money(itemMoney),
                options: (orderItem.optionsList ?? [])
                    .map((option) => clean(option?.itemExtraOption?.name))
                    .filter(Boolean),
                specialInstructions: clean(orderItem.specialInstructions) || null,
                substitutionPreference: clean(orderItem.substitutionPreference) || null,
            };
        }));
        const lineItems = (receipt.lineItems ?? []).map((lineItem) => ({
            label: clean(lineItem.label),
            note: clean(lineItem.note) || null,
            amount: money(lineItem.finalMoney),
            originalAmount: lineItem.originalMoney ? money(lineItem.originalMoney) : null,
        }));
        const totalLine = [...lineItems].reverse().find((lineItem) => /total/i.test(lineItem.label));
        return {
            id: orderCartId,
            url: `${ORIGIN}/orders/${encodeURIComponent(orderCartId)}`,
            storeName: clean(receipt.storeName),
            commissionMessage: clean(receipt.commissionMessage) || null,
            disclaimer: clean(receipt.disclaimer) || null,
            total: totalLine?.amount ?? null,
            lineItems,
            items,
        };
    };
    action('login', { async invoke() {
            const query = new URLSearchParams({
                client_id: "1666519390426295040",
                intl: "en-US",
                is_iframe_modal: "true",
                last_login_action: "login",
                last_login_method: "google",
                layout: "identity_web_iframe",
                prompt: "none",
                redirect_uri: `${ORIGIN}/post-login/`,
                response_type: "code",
                scope: "*",
                state: "/",
            });
            const destination = `https://identity.doordash.com/auth?${query}`;
            if (location.href !== new URL(destination, location.href).href)
                location.assign(destination);
            return null;
        } });
    action('listSessions', { async invoke() {
            const data = await graphql('oxCurrentConsumer', 'query oxCurrentConsumer { consumer { id firstName lastName isGuest } }');
            const consumer = data?.consumer;
            if (consumer?.isGuest === true) return [];
            if (!consumer?.id || consumer.isGuest !== false) throw Error('DoorDash current consumer identity unavailable');
            const label = [consumer.firstName, consumer.lastName].map(clean).filter(Boolean).join(' ') || String(consumer.id);
            return [{ id: String(consumer.id), label, url: ORIGIN + '/home' }];
        } });
    action("getStore", {
        async invoke({ storeId } = {}) {
            if (!clean(storeId))
                throw new Error("getStore requires storeId");
            return { store: await fetchStore(clean(storeId)) };
        },
    });
    action("searchStoreItems", {
        async invoke({ storeId, query, cursor, limit = 20 } = {}) {
            if (!clean(storeId))
                throw new Error("searchStoreItems requires storeId");
            if (!clean(query))
                throw new Error("searchStoreItems requires query");
            const requestedLimit = Math.max(1, Math.min(50, Number(limit) || 20));
            const data = await graphql("convenienceSearchQuery", SEARCH_QUERY, {
                input: {
                    query: clean(query),
                    storeId: clean(storeId),
                    disableSpellCheck: false,
                    limit: requestedLimit,
                    origin: "RETAIL_SEARCH",
                    filterQuery: "",
                    aggregateStoreIds: [],
                    isDebug: false,
                    ...(clean(cursor) ? { cursor: clean(cursor) } : {}),
                },
            });
            const result = data?.retailSearch;
            const seen = new Set();
            const items = [];
            const listedItems = [...(result?.list ?? [])];
            for (const facet of result?.legoRetailItems ?? []) {
                if (facet?.component?.category !== "card.retail_item" || !clean(facet.custom))
                    continue;
                try {
                    const custom = JSON.parse(facet.custom);
                    const itemData = custom?.item_data ?? {};
                    const itemPrice = itemData.price ?? {};
                    listedItems.push({
                        id: itemData.item_id,
                        name: itemData.item_name,
                        description: custom?.logging?.description,
                        imageUrl: custom?.image?.remote?.uri,
                        price: {
                            unitAmount: itemPrice.unit_amount,
                            currency: itemPrice.currency,
                            displayString: itemPrice.display_string,
                        },
                        unit: itemData.display_unit || itemData.sold_as_info_short_string,
                        ratings: null,
                        quickAddContext: {
                            isEligible: Boolean(custom?.quantity_stepper),
                            defaultQuantity: 1,
                        },
                    });
                }
                catch {
                    console.log(`searchStoreItems ignored malformed facet ${clean(facet?.id)}`);
                }
            }
            for (const item of listedItems) {
                const id = String(item?.id ?? "");
                if (!id || seen.has(id))
                    continue;
                seen.add(id);
                const price = money(item.price ?? item.quickAddContext?.price);
                items.push({
                    id,
                    storeId: clean(storeId),
                    name: clean(item.name),
                    description: clean(item.description) || null,
                    imageUrl: clean(item.imageUrl) || null,
                    price,
                    unit: clean(item.unit) || null,
                    rating: Number.isFinite(Number(item.ratings?.averageRating))
                        ? Number(item.ratings.averageRating)
                        : null,
                    ratingCount: Number.isFinite(Number(item.ratings?.numOfRatings))
                        ? Number(item.ratings.numOfRatings)
                        : null,
                    additionalVariants: null,
                    canQuickAdd: Boolean(item.quickAddContext?.isEligible),
                    defaultQuantity: Number(item.quickAddContext?.defaultQuantity ?? 1),
                });
                if (items.length >= requestedLimit)
                    break;
            }
            console.log(`searchStoreItems store=${clean(storeId)} results=${items.length}`);
            return {
                items,
                nextCursor: result?.pageInfo?.hasNextPage ? clean(result.pageInfo.cursor) || null : null,
            };
        },
    });
    action("getCart", {
        async invoke() {
            return { cart: await fetchCart() };
        },
    });
    action("listOrders", {
        async invoke({ limit = 10 } = {}) {
            const requestedLimit = Math.max(1, Math.min(10, Number(limit) || 10));
            const items = await fetchOrders(requestedLimit);
            return { items, nextCursor: null };
        },
    });
    action("getOrder", {
        async invoke({ orderCartId } = {}) {
            if (!clean(orderCartId))
                throw new Error("getOrder requires orderCartId");
            return { order: await fetchReceipt(clean(orderCartId)) };
        },
    });
    action("prepareCheckout", {
        async invoke() {
            return null;
        },
    });
    action("searchStores", {
        async invoke({ query, locationContext, limit = 20 }) {
            if (locationContext !== "website-selected") throw new Error("Only website-selected directory context is supported; no address is applied");
            const sourceUrl = ORIGIN + "/restaurants-near-me/";
            const response = await retryFetch(sourceUrl, { credentials: "include" });
            if (!response.ok) throw new Error("DoorDash directory unavailable: HTTP " + response.status);
            const doc = new DOMParser().parseFromString(await response.text(), "text/html");
            const seen = new Set(), items = [];
            for (const link of doc.querySelectorAll('a[href*="/store/"]')) {
                const name = clean(link.querySelector('[data-telemetry-id="store.name"]')?.textContent);
                const url = new URL(link.getAttribute("href"), ORIGIN);
                const id = url.pathname.match(/(?:-|\/)(\d+)\/?$/)?.[1];
                if (!name || !id || seen.has(id)) continue;
                seen.add(id);
                if (!name.toLowerCase().includes(query.trim().toLowerCase())) continue;
                const copy = link.cloneNode(true);
                copy.querySelectorAll("style,svg,script").forEach(x => x.remove());
                items.push({ storeId: id, name, url: ORIGIN + url.pathname, summary: clean(copy.textContent).replace(/Icon Loading/g, "") });
            }
            if (!seen.size) throw new Error("DoorDash public directory did not expose store cards; unavailable or unsupported page");
            return { items: items.slice(0, limit), locationContext, locationApplied: false, sourceUrl, complete: false, nextCursor: null, limitations: ["Name filter over the returned public directory only, not marketplace-wide search", "Website-selected locality is not the user location; no address was applied", "No verified directory continuation; fees and ETAs are not checkout quotes", ...(items.length > limit ? ["Output item limit reached"] : [])] };
        }
    });
    action("searchNearbyStores", {
        async invoke({ query, limit = 20 }) {
            const q = clean(query);
            if (!q) throw new Error("query is required");
            const max = Math.max(1, Math.min(50, Number(limit) || 20));
            const sourceUrl = ORIGIN + "/search/store/" + encodeURIComponent(q) + "/";
            const response = await retryFetch(sourceUrl, { credentials: "include" });
            if (!response.ok) throw new Error("DoorDash search unavailable: HTTP " + response.status);
            const doc = new DOMParser().parseFromString(await response.text(), "text/html");
            const deliveryAddress = clean(doc.querySelector('[data-testid="addressTextButton"]')?.textContent) || null;
            const byId = new Map();
            for (const link of doc.querySelectorAll('a[href*="/store/"]')) {
                const url = new URL(link.getAttribute("href"), ORIGIN);
                const id = url.pathname.match(/\/store\/(?:[^/]*-)?(\d+)\/?$/)?.[1];
                const name = clean(link.querySelector('[data-telemetry-id="store.name"]')?.textContent);
                if (!id || !name) continue;
                const copy = link.cloneNode(true);
                copy.querySelectorAll("style,svg,script").forEach(x => x.remove());
                const parts = [...copy.querySelectorAll("span,div")].filter(el => !el.children.length).map(el => clean(el.textContent)).filter(t => t && t !== "Icon Loading" && t !== "•");
                const entry = byId.get(id) ?? { storeId: id, name, url: ORIGIN + "/store/" + id + "/", sponsored: false, parts: [] };
                if (parts.includes("Sponsored")) entry.sponsored = true;
                if (parts.length > entry.parts.length) entry.parts = parts;
                byId.set(id, entry);
            }
            const items = [...byId.values()].map(e => {
                const parts = e.parts.filter(t => t !== e.name && t !== "Sponsored");
                const rating = parts.find(t => /^\d(\.\d)?$/.test(t));
                const deliveryFee = parts.find(t => /delivery fee/i.test(t)) ?? null;
                const offers = parts.filter(t => /off|free|deal|\$\d+ off/i.test(t) && t !== deliveryFee);
                return { storeId: e.storeId, name: e.name, url: e.url,
                    rating: rating ? Number(rating) : null,
                    ratingCount: parts.find(t => /^\(.+\)$/.test(t))?.slice(1, -1) ?? null,
                    distance: parts.find(t => /^[\d.]+ mi$/.test(t)) ?? null,
                    eta: parts.find(t => /^\d+(-\d+)? min$/.test(t)) ?? null,
                    deliveryFee, offers, sponsored: e.sponsored, summary: parts.join(" · ") };
            });
            if (!items.length && !/no results|couldn.t find/i.test(doc.body?.textContent ?? "")) throw new Error("DoorDash search page did not expose store results; it may require sign-in or changed layout");
            return { query: q, deliveryAddress, sourceUrl, items: items.slice(0, max), complete: false,
                limitations: ["First page of DoorDash search results for the account's selected address", "Fees and ETAs are not checkout quotes", ...(items.length > max ? ["Output item limit reached"] : [])] };
        }
    });
    action("getRestaurantMenu", {
        async invoke({ storeId, categoryId, limit = 100 }) {
            const sourceUrl = ORIGIN + "/store/" + storeId;
            const response = await retryFetch(sourceUrl, { credentials: "include" });
            if (!response.ok) throw new Error("DoorDash restaurant unavailable: HTTP " + response.status);
            const doc = new DOMParser().parseFromString(await response.text(), "text/html");
            let stream = "";
            for (const el of doc.scripts) {
                const text = el.textContent, index = text.indexOf(".push([1,");
                if (index < 0) continue;
                try { stream += JSON.parse(text.slice(index + 6, text.lastIndexOf(")")))[1]; } catch {}
            }
            const marker = '"storepageFeed":';
            const index = stream.indexOf(marker);
            if (index < 0) throw new Error("DoorDash public menu unavailable or unsupported server page");
            const start = stream.indexOf("{", index + marker.length);
            let depth = 0, quoted = false, escaped = false, end = start;
            for (; end < stream.length; end++) {
                const c = stream[end];
                if (quoted) {
                    if (escaped) escaped = false;
                    else if (c === "\\") escaped = true;
                    else if (c === '"') quoted = false;
                } else if (c === '"') quoted = true;
                else if (c === "{") depth++;
                else if (c === "}" && --depth === 0) { end++; break; }
            }
            const feed = JSON.parse(stream.slice(start, end));
            const header = feed.storeHeader;
            if (String(header?.id) !== storeId) throw new Error("DoorDash returned a different store");
            let categories = feed.menuBook?.menuCategories;
            if (!Array.isArray(categories)) throw new Error("DoorDash did not expose restaurant categories");
            if (categoryId) {
                categories = categories.filter(c => c.id === categoryId);
                if (!categories.length) throw new Error("DoorDash category not present in this menu");
            }
            let remaining = limit;
            const result = categories.map(category => {
                const list = (feed.itemLists ?? []).find(x => x.id === category.next?.anchor || x.id === category.id);
                const available = list?.items ?? [];
                const items = available.slice(0, remaining).map(item => {
                    const price = item.quickAddContext?.price;
                    return { itemId: String(item.id), name: clean(item.name), description: clean(item.description), price: { amount: typeof price?.unitAmount === "number" && Number.isInteger(price.decimalPlaces) ? price.unitAmount / 10 ** price.decimalPlaces : null, currency: price?.currency ?? header.currency ?? null, display: clean(item.displayPrice) || null } };
                });
                remaining -= items.length;
                return { categoryId: String(category.id), name: clean(category.name), reportedItemCount: category.numItems ?? null, items, complete: !!list && Number.isInteger(category.numItems) && items.length === category.numItems };
            });
            return { storeId, name: clean(header.name), menuId: feed.menuBook?.id ?? null, currency: header.currency ?? null, deliveryAvailable: header.status?.delivery?.isAvailable ?? null, deliveryStatus: header.status?.delivery?.displayUnavailableStatus ?? null, categories: result, sourceUrl, complete: result.every(c => c.complete), nextCursor: null, limitations: ["Public server menu snapshot; availability is website-context dependent, not the user location", "Prices exclude checkout fees, taxes and delivery", "No category/item continuation request verified; incomplete categories are explicit"] };
        }
    });
    action("getMenuItemOptions", {
        async invoke({ storeId, itemId }) {
            const query = "query itemPage($storeId: ID!, $itemId: ID!) { itemPage(storeId: $storeId, itemId: $itemId) { itemHeader { id name description unitAmount currency decimalPlaces menuId lockStatus disableModifierInteraction } optionLists { id name subtitle isOptional minNumOptions maxNumOptions options { id name unitAmount currency decimalPlaces displayString nextCursor nestedExtrasList { id } } } } }";
            const data = await graphql("itemPage", query, { storeId, itemId });
            const page = data?.itemPage, header = page?.itemHeader;
            if (!header || String(header.id) !== itemId) throw new Error("DoorDash item unavailable or did not match requested item");
            const price = value => ({ amount: typeof value?.unitAmount === "number" && Number.isInteger(value.decimalPlaces) ? value.unitAmount / 10 ** value.decimalPlaces : null, currency: value?.currency ?? null, display: value?.displayString ?? null });
            const groups = (page.optionLists ?? []).map(group => ({ groupId: String(group.id), name: clean(group.name), subtitle: clean(group.subtitle), required: typeof group.isOptional === "boolean" ? !group.isOptional : null, minSelections: group.minNumOptions ?? null, maxSelections: group.maxNumOptions ?? null, options: (group.options ?? []).map(option => ({ optionId: String(option.id), name: clean(option.name), increment: price(option), hasNestedOptions: !!option.nestedExtrasList?.length || !!option.nextCursor })) }));
            return { storeId, itemId, menuId: header.menuId ?? null, name: clean(header.name), description: clean(header.description), price: price(header), lockStatus: header.lockStatus ?? null, modifierInteractionDisabled: header.disableModifierInteraction ?? null, groups, sourceUrl: ORIGIN + "/store/" + storeId, complete: Array.isArray(page.optionLists) && groups.every(g => g.options.every(o => !o.hasNestedOptions)), nextCursor: null, limitations: ["Source min/max preserved; group subtitle may describe a narrower visible recommendation set", "Nested modifier requests and conditional choices are not traversed", "Prices are item increments, not a checkout quote; no selections or cart changes"] };
        }
    });
});
