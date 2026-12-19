const cleanText = value => String(value ?? "").replace(/\s+/g, " ").trim();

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

const normalizeGmailThreadId = (value) => {
    const normalized = cleanText(value);
    const numeric = normalized.match(/^#?thread-[A-Za-z]:(\d+)$/);
    if (numeric)
        return BigInt(numeric[1]).toString(16);
    if (/^[A-Za-z0-9_-]+$/.test(normalized))
        return normalized;
    throw new Error("Gmail thread id is invalid");
};
const normalizeGmailRecipients = (values) => {
    if (!Array.isArray(values))
        throw new Error("Gmail recipients must be an array");
    const recipients = new Map();
    for (const value of values) {
        const recipient = cleanText(value);
        if (!/^[^\s@]+@[^\s@]+$/.test(recipient))
            throw new Error(`Gmail recipient is invalid: ${recipient || "empty value"}`);
        recipients.set(recipient.toLowerCase(), recipient);
    }
    return [...recipients.values()];
};
window.ox.install(({ action }) => {
    const ORIGIN = "https://mail.google.com";
    const ACCOUNTS_URL = "https://accounts.google.com/ListAccounts?gpsia=1&source=Ox&json=standard";
    const MAILBOXES = new Set(["inbox", "starred", "sent", "drafts", "spam", "trash", "all"]);
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitFor = async (read, context, timeoutMs = 20000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const value = read();
            if (value)
                return value;
            await sleep(100);
        }
        throw new Error(`${context}: timed out`);
    };
    const decodeListAccountsPayload = (text) => {
        const trimmed = text.trim();
        if (trimmed.startsWith("["))
            return trimmed;
        const match = trimmed.match(/postMessage\('((?:\\.|[^'])*)'/);
        if (!match)
            throw new Error("Google account list response was not recognized");
        return match[1]
            .replace(/\\x([0-9a-f]{2})/gi, (_, value) => String.fromCharCode(Number.parseInt(value, 16)))
            .replace(/\\u([0-9a-f]{4})/gi, (_, value) => String.fromCharCode(Number.parseInt(value, 16)))
            .replace(/\\\//g, "/")
            .replace(/\\'/g, "'")
            .replace(/\\\\/g, "\\");
    };
    const availableAccounts = async () => {
        const response = await retryFetch(ACCOUNTS_URL, { credentials: "include" });
        if (!response.ok)
            throw new Error(`Google account list: HTTP ${response.status}`);
        const payload = JSON.parse(decodeListAccountsPayload(await response.text()));
        if (!Array.isArray(payload) || !Array.isArray(payload[1])) {
            throw new Error("Google account list response was invalid");
        }
        if (payload[1].some(entry => !Array.isArray(entry)
            || typeof entry[3] !== "string" || !entry[3].includes("@")
            || ![0, 1, false, true].includes(entry[9])))
            throw new Error("Google account authentication state was not recognized");
        const accounts = payload[1]
            .filter((entry) => Array.isArray(entry)
            && typeof entry[3] === "string"
            && entry[3].includes("@")
            && (entry[9] === 1 || entry[9] === true)
            && entry[14] !== 1
            && entry[14] !== true)
            .map((entry, index) => ({
            accountId: String(entry[3]),
            email: String(entry[3]),
            primary: index === 0,
        }));
        console.log(`listAccounts accounts=${accounts.length}`);
        return accounts;
    };
    const resolveAccount = async (accountId) => {
        const accounts = await availableAccounts();
        if (accounts.length === 0)
            throw new Error("No signed-in Gmail accounts are available");
        await ensureMailbox();
        const label = document.querySelector('a[aria-label^="Google Account:"]')?.getAttribute("aria-label") || "";
        const selected = label.match(/\(([^\s()]+@[^\s()]+)\)/)?.[1];
        if (!selected || !selected.includes("@"))
            throw new Error("Select a Gmail session before account-sensitive actions");
        if (accountId && accountId.toLowerCase() !== selected.toLowerCase())
            throw new Error("Gmail accountId does not match the selected session");
        const account = accounts.find(({ accountId: candidate }) => candidate.toLowerCase() === selected.toLowerCase());
        if (account)
            return account;
        throw new Error(`Gmail account is not available: ${accountId}`);
    };
    const accountURL = (accountId, hash) => {
        const url = new URL(`${ORIGIN}/mail/u/`);
        url.searchParams.set("authuser", accountId);
        if (hash)
            url.hash = hash.startsWith("#") ? hash.slice(1) : hash;
        return url;
    };
    const mailboxDocument = () => {
        if (location.hostname !== "mail.google.com")
            return null;
        if (!document.querySelector('[gh="cm"], [role="main"], [data-thread-id]'))
            return null;
        return document;
    };
    const ensureMailbox = async () => waitFor(mailboxDocument, "Gmail mailbox", 30000);
    const normalizedHash = (value) => {
        try {
            return decodeURIComponent(value);
        }
        catch {
            return value;
        }
    };
    const targetHash = (target) => {
        if (target.cursor) {
            const cursor = normalizedHash(target.cursor);
            if (!cursor.startsWith("#"))
                throw new Error("Gmail cursor is invalid");
            if (target.kind === "mailbox" && !new RegExp(`^#${target.mailbox}/p\\d+$`).test(cursor)) {
                throw new Error("Gmail cursor is not a mailbox page returned by the previous result");
            }
            if (target.kind === "search" && !/^#search\/.+\/p\d+$/.test(cursor)) {
                throw new Error("Gmail cursor is not a search page returned by the previous result");
            }
            return target.cursor;
        }
        return target.kind === "mailbox"
            ? `#${target.mailbox}`
            : `#search/${encodeURIComponent(target.query)}`;
    };
    const threadId = (element) => {
        const legacy = element.getAttribute("data-legacy-thread-id")
            || element.closest("[data-legacy-thread-id]")?.getAttribute("data-legacy-thread-id");
        const value = legacy || element.getAttribute("data-thread-id") || "";
        try {
            return normalizeGmailThreadId(value);
        }
        catch {
            return "";
        }
    };
    const threadRows = (doc) => {
        const rows = new Map();
        for (const element of doc.querySelectorAll("[data-thread-id]")) {
            const id = threadId(element);
            if (!id || rows.has(id))
                continue;
            const row = element.closest('tr, [role="row"]') || element;
            let hidden = false;
            for (let p = row; p; p = p.parentElement) { if (getComputedStyle(p).display === "none") { hidden = true; break; } }
            if (hidden) continue;
            rows.set(id, row);
        }
        return [...rows.entries()].map(([id, row]) => ({ id, row }));
    };
    const rowSignature = (doc) => threadRows(doc).map(({ id }) => id).join(",");
    const navigate = async (target, hash, context) => {
        let doc = await ensureMailbox();
        const desired = normalizedHash(hash);
        const previousSignature = rowSignature(doc);
        const routeChanged = normalizedHash(location.hash) !== desired;
        if (normalizedHash(location.hash) !== desired)
            location.hash = hash.slice(1);
        await waitFor(() => normalizedHash(location.hash) === desired, `${context}: route`);
        if (target.kind === "search" && routeChanged && !target.cursor) {
            const input = await waitFor(() => {
                const candidate = mailboxDocument()?.querySelector('input[name="q"]');
                return cleanText(candidate?.value) === cleanText(target.query) ? candidate : null;
            }, `${context}: query`);
            if (typeof KeyboardEvent === "function") {
                for (const type of ["keydown", "keypress", "keyup"]) {
                    input.dispatchEvent(new KeyboardEvent(type, {
                        key: "Enter",
                        code: "Enter",
                        keyCode: 13,
                        which: 13,
                        bubbles: true,
                        cancelable: true,
                    }));
                }
            }
            await sleep(300);
        }
        doc = await waitFor(() => {
            const candidate = mailboxDocument();
            if (!candidate)
                return null;
            if (target.kind === "search") {
                const query = cleanText(candidate.querySelector('input[name="q"]')?.value);
                if (query !== cleanText(target.query))
                    return null;
            }
            if (routeChanged && previousSignature && rowSignature(candidate) === previousSignature)
                return null;
            return candidate;
        }, `${context}: content`);
        await waitFor(() => {
            const main = [...doc.querySelectorAll('[role="main"]')].find(e => e.getClientRects().length > 0);
            if (!main) return null;
            const hasRows = threadRows(doc).length > 0;
            const empty = /No conversations found|No results found|No messages matched your search|Your .* is empty/i.test(main.innerText || "");
            return hasRows || empty;
        }, `${context}: loaded results`, 25000);
        await sleep(600);
        return doc;
    };
    const contactText = (element) => {
        const name = cleanText(element.getAttribute("name") || element.textContent);
        const email = cleanText(element.getAttribute("email") || element.getAttribute("data-hovercard-id"));
        if (name && email && name.toLowerCase() !== email.toLowerCase())
            return `${name} <${email}>`;
        return email || name;
    };
    const participants = (row) => {
        const values = new Set();
        for (const element of row.querySelectorAll("[email], [data-hovercard-id]")) {
            const value = contactText(element);
            if (value)
                values.add(value);
        }
        if (values.size === 0) {
            const sender = cleanText(row.querySelector(".yW, .yP, .zF")?.textContent);
            if (sender)
                values.add(sender);
        }
        return [...values];
    };
    const titledText = (element) => cleanText(element?.getAttribute("title") || element?.getAttribute("data-tooltip") || element?.textContent);
    const threadSummary = ({ id, row }, accountId) => ({
        accountId,
        id,
        subject: cleanText(row.querySelector(".bog, .y6 span[id], [data-thread-perm-id]")?.textContent),
        participants: participants(row),
        snippet: cleanText(row.querySelector(".y2, .Zt")?.textContent).replace(/^[-–—]\s*/, ""),
        latestAt: titledText(row.querySelector(".xW span[title], .xW span, td[title]")),
        unread: row.classList.contains("zE") || row.getAttribute("aria-label")?.toLowerCase().includes("unread") === true,
        starred: Boolean(row.querySelector('.T-KT-Jp, [aria-label*="Starred"], [title*="Starred"]')),
        hasAttachments: Boolean(row.querySelector('.brd, [aria-label*="Attachment"], [title*="Attachment"]')),
        url: accountURL(accountId, `#all/${encodeURIComponent(id)}`).toString(),
    });
    const olderButton = (doc) => {
        const candidates = doc.querySelectorAll('[aria-label*="Older"], [data-tooltip*="Older"], [title*="Older"]');
        for (const element of candidates) {
            const disabled = element.getAttribute("aria-disabled") === "true"
                || element.hasAttribute("disabled")
                || element.classList.contains("T-I-JO");
            if (!disabled)
                return element;
        }
        return null;
    };
    const nextCursor = (doc, hash) => {
        if (!olderButton(doc))
            return null;
        const decoded = normalizedHash(hash);
        const match = decoded.match(/\/p(\d+)$/);
        const page = match ? Number(match[1]) : 1;
        const base = match ? decoded.slice(0, match.index) : decoded;
        return `${base}/p${page + 1}`;
    };
    const listPage = async (target, accountId) => {
        const hash = targetHash(target);
        const context = target.kind === "mailbox" ? `list ${target.mailbox}` : "search Gmail";
        const doc = await navigate(target, hash, context);
        const items = threadRows(doc).map((row) => threadSummary(row, accountId));
        const cursor = nextCursor(doc, hash);
        console.log(`${target.kind} account=${accountId} route=${normalizedHash(hash).replace(/\/p\d+$/, "/p…")} items=${items.length} next=${cursor !== null}`);
        return { accountId, items, nextCursor: cursor };
    };
    const bodyText = (element) => String(element?.innerText || element?.textContent || "")
        .replace(/\r\n?/g, "\n")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    const attachmentRows = (scope) => {
        const attachments = new Map();
        const add = (nameValue, sizeValue = "") => {
            const name = cleanText(nameValue)
                .replace(/^Download attachment\s*/i, "")
                .replace(/^Preview attachment\s*/i, "");
            const size = cleanText(sizeValue);
            if (!name || name.length > 512)
                return;
            if (/^(?:image|photo|attachment)$/i.test(name) && !/\.[A-Za-z0-9]{2,8}$/.test(name))
                return;
            attachments.set(`${name}\n${size}`, { name, size });
        };
        const selectors = [
            ".aV3",
            "[download]",
            "[data-tooltip^=\"Download attachment\"]",
            "[aria-label^=\"Download attachment\"]",
            "[data-tooltip^=\"Preview attachment\"]",
            "[aria-label^=\"Preview attachment\"]",
        ].join(",");
        for (const element of scope.querySelectorAll(selectors)) {
            const container = element.closest(".aQy, .aQH, .aZo, [data-attachment-id]") || element.parentElement;
            const label = element.getAttribute("download")
                || element.getAttribute("aria-label")
                || element.getAttribute("data-tooltip")
                || element.getAttribute("title")
                || element.textContent;
            const explicitName = cleanText(container?.querySelector(".aV3, [download]")?.getAttribute("download")
                || container?.querySelector(".aV3, [download]")?.textContent);
            const filename = explicitName || cleanText(label)
                .replace(/^(?:Download|Preview) attachment\s*/i, "")
                .replace(/,?\s*(?:opens in a new window|scanned for viruses).*$/i, "");
            const size = cleanText(container?.querySelector(".SaH2Ve, .aV4, [data-size]")?.getAttribute("data-size")
                || container?.querySelector(".SaH2Ve, .aV4, [data-size]")?.textContent);
            add(filename, size);
        }
        const text = String(scope.innerText || scope.textContent || "").replace(/\r\n?/g, "\n");
        const lines = text.split("\n").map(value => value.trim()).filter(Boolean);
        const filenamePattern = /(?:^|\s)([^\n]{1,512}?\.[A-Za-z0-9]{2,8})(?=\s|$)/g;
        for (let index = 0; index < lines.length; index++) {
            const line = lines[index];
            const matches = [...line.matchAll(filenamePattern)];
            for (const match of matches) {
                const name = cleanText(match[1]);
                const trailing = line.slice((match.index || 0) + match[0].length);
                const inlineSize = trailing.match(/(?:^|\s)(\d+(?:\.\d+)?\s*(?:B|KB|MB|GB))(?:\s|$)/i)?.[1];
                const nextSize = /^(?:\d+(?:\.\d+)?\s*(?:B|KB|MB|GB))$/i.test(lines[index + 1] || "")
                    ? lines[index + 1]
                    : "";
                if (inlineSize || nextSize) add(name, inlineSize || nextSize);
            }
        }
        return [...attachments.values()];
    };
    const printableMessages = (doc) => {
        const messageRoots = [
            ...doc.querySelectorAll("[data-message-id], .message"),
        ];
        const seen = new Set();
        const messages = [];
        for (const root of messageRoots) {
            const printable = root.matches("table.message");
            const body = (printable ? root.querySelector(":scope > tbody > tr:nth-child(3) > td") : null)
                || root.querySelector(".a3s, [dir=\"ltr\"], [dir=\"auto\"]");
            if (!body)
                continue;
            const id = root.getAttribute("data-message-id")
                || `message-${messages.length + 1}`;
            if (seen.has(id))
                continue;
            seen.add(id);
            const fromNode = root.querySelector(".gD[email], [email], [data-hovercard-id]");
            messages.push({
                id,
                from: fromNode
                    ? contactText(fromNode)
                    : titledText(root.querySelector(printable ? ":scope > tbody > tr:first-child > td:first-child" : ".gD, .from")),
                recipients: titledText(root.querySelector(printable ? ".recipient" : ".hb, .g2, .to")),
                sentAt: titledText(root.querySelector(printable ? ":scope > tbody > tr:first-child > td:last-child" : ".g3[title], .g3, .date")),
                body: bodyText(body),
                attachments: attachmentRows(root),
            });
        }
        if (messages.length > 0)
            return messages;
        const bodies = [...doc.querySelectorAll(".a3s")];
        return bodies.map((body, index) => ({
            id: `message-${index + 1}`,
            from: "",
            recipients: "",
            sentAt: "",
            body: bodyText(body),
            attachments: attachmentRows(body.parentElement || body),
        }));
    };
    const withHTMLDocument = async (html, read) => {
        const blobUrl = URL.createObjectURL(new Blob([html], { type: "text/html" }));
        const frame = document.createElement("iframe");
        frame.hidden = true;
        frame.setAttribute("aria-hidden", "true");
        frame.setAttribute("sandbox", "allow-same-origin");
        const loaded = new Promise((resolve, reject) => {
            frame.addEventListener("load", () => resolve(), { once: true });
            frame.addEventListener("error", () => reject(new Error("Gmail conversation document failed to load")), { once: true });
        });
        frame.src = blobUrl;
        (document.body || document.documentElement).append(frame);
        try {
            await loaded;
            const doc = frame.contentDocument;
            if (!doc)
                throw new Error("Gmail conversation document was unavailable");
            return read(doc);
        }
        finally {
            frame.remove();
            URL.revokeObjectURL(blobUrl);
        }
    };
    const threadSubject = (doc) => {
        const heading = cleanText(doc.querySelector("h2.hP, h2[data-thread-perm-id]")?.textContent);
        if (heading)
            return heading;
        return cleanText(doc.title)
            .replace(/^Gmail\s*[-–—:]\s*/i, "")
            .replace(/\s+-\s+[^-]+@[^-]+\s+-\s+Gmail$/, "");
    };
    const printThread = async (id, accountId) => {
        const url = accountURL(accountId);
        url.searchParams.set("ui", "2");
        url.searchParams.set("view", "pt");
        url.searchParams.set("search", "all");
        url.searchParams.set("th", id);
        const response = await retryFetch(url.toString(), { credentials: "include" });
        const html = await response.text();
        if (response.status === 400)
            throw new Error("Gmail conversation was not available for the selected thread id");
        if (!response.ok)
            throw new Error(`Gmail printable conversation: HTTP ${response.status}`);
        if (/accounts\.google\.com\/ServiceLogin/.test(html)) {
            throw new Error("Gmail session expired. Sign in again.");
        }
        return withHTMLDocument(html, (doc) => {
            const messages = printableMessages(doc);
            if (messages.length === 0)
                throw new Error("Gmail printable conversation contained no readable messages");
            console.log(`getThread account=${accountId} mode=printable idLength=${id.length} messages=${messages.length}`);
            return {
                accountId,
                id,
                subject: threadSubject(doc),
                messages,
                url: accountURL(accountId, `#all/${encodeURIComponent(id)}`).toString(),
            };
        });
    };
    const composeDialogs = () => [...document.querySelectorAll('[role="dialog"]')]
        .filter((element) => element.getClientRects().length > 0 && element.querySelector('input[name="draft"]'));
    const composeBody = (dialog) => dialog.querySelector('[contenteditable="true"][aria-label="Message Body"], [contenteditable="true"][role="textbox"]');
    const activate = (element) => {
        for (const type of ["mousedown", "mouseup", "click"]) {
            element.dispatchEvent(new MouseEvent(type, {
                bubbles: true,
                cancelable: true,
                button: 0,
            }));
        }
    };
    const ensureComposeExpanded = async (dialog) => {
        let expanded = false;
        return waitFor(() => {
            if (!document.contains(dialog))
                throw new Error("Gmail draft editor was detached before sending; no send attempted");
            const body = composeBody(dialog);
            if (body && body.getClientRects().length > 0)
                return dialog;
            const maximize = [...dialog.querySelectorAll('[role="button"], button')]
                .find(element => element.getClientRects().length > 0
                    && (cleanText(element.getAttribute("aria-label")) === "Maximize"
                        || cleanText(element.getAttribute("data-tooltip")) === "Maximize"));
            if (maximize && !expanded) {
                expanded = true;
                maximize.click();
            }
            return null;
        }, "Gmail draft editor ready (no send attempted)");
    };
    const composeIdentity = (dialog) => {
        const id = cleanText(dialog.querySelector('input[name="draft"]')?.value);
        const threadId = cleanText(dialog.querySelector('input[name="rt"]')?.value);
        return id && threadId ? { id, threadId } : null;
    };
    const recipientInput = (dialog) => dialog.querySelector('input[aria-label="To recipients"], input[role="combobox"][type="text"]');
    const recipientContainer = (dialog) => {
        const input = recipientInput(dialog);
        return input?.closest('[aria-label="To"], .anm') || null;
    };
    const selectedRecipients = (dialog) => {
        const container = recipientContainer(dialog);
        if (!container)
            return [];
        const recipients = new Map();
        for (const chip of container.querySelectorAll('[role="option"][data-hovercard-id]')) {
            const email = cleanText(chip.getAttribute("data-hovercard-id"));
            if (/^[^\s@]+@[^\s@]+$/.test(email))
                recipients.set(email.toLowerCase(), email);
        }
        return [...recipients.values()];
    };
    const setInputValue = (input, value) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        if (!setter)
            throw new Error("Gmail input editor was unavailable");
        input.focus();
        setter.call(input, value);
        input.dispatchEvent(new InputEvent("input", {
            bubbles: true,
            composed: true,
            inputType: "insertText",
            data: value,
        }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const setRecipients = async (dialog, values) => {
        await ensureComposeExpanded(dialog);
        const recipients = normalizeGmailRecipients(values);
        const input = recipientInput(dialog);
        const container = recipientContainer(dialog);
        if (!input || !container)
            throw new Error("Gmail recipient editor was unavailable");
        for (const chip of [...container.querySelectorAll('[role="option"][data-hovercard-id]')]) {
            const remove = chip.querySelector('[aria-label^="Press delete"]');
            if (!remove)
                throw new Error("Gmail recipient removal control was unavailable");
            remove.click();
        }
        await waitFor(() => selectedRecipients(dialog).length === 0, "Gmail recipients cleared");
        for (const recipient of recipients) {
            setInputValue(input, recipient);
            const option = await waitFor(() => [...document.querySelectorAll('[role="option"]')]
                .find((element) => element.getClientRects().length > 0
                && (cleanText(element.getAttribute("data-hovercard-id")).toLowerCase() === recipient.toLowerCase()
                    || cleanText(element.textContent).toLowerCase().includes(recipient.toLowerCase()))), `Gmail recipient ${recipient}`);
            option.click();
            await waitFor(() => selectedRecipients(dialog).some((value) => value.toLowerCase() === recipient.toLowerCase()), `Gmail recipient ${recipient} selected`);
        }
        input.blur();
    };
    const setComposeBody = async (dialog, value) => {
        await ensureComposeExpanded(dialog);
        const body = composeBody(dialog);
        if (!body)
            throw new Error("Gmail message editor was unavailable");
        body.focus();
        const selection = getSelection();
        const range = document.createRange();
        range.selectNodeContents(body);
        selection?.removeAllRanges();
        selection?.addRange(range);
        const changed = value
            ? document.execCommand("insertText", false, value)
            : document.execCommand("delete", false);
        if (!changed)
            throw new Error("Gmail message editor rejected the draft body");
        const expected = value.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
        await waitFor(() => bodyText(body) === expected, "Gmail draft body saved");
    };
    const touchComposeBody = async (dialog) => {
        await ensureComposeExpanded(dialog);
        const body = composeBody(dialog);
        if (!body)
            throw new Error("Gmail message editor was unavailable");
        body.focus();
        const selection = getSelection();
        const range = document.createRange();
        range.selectNodeContents(body);
        range.collapse(false);
        selection?.removeAllRanges();
        selection?.addRange(range);
        if (!document.execCommand("insertText", false, " "))
            throw new Error("Gmail message editor rejected the draft update");
        if (!document.execCommand("delete", false))
            throw new Error("Gmail message editor could not finalize the draft update");
    };
    const draftBodyText = (element) => {
        if (!element)
            return "";
        const read = (node, root = false) => {
            if (node.nodeType === Node.TEXT_NODE)
                return node.nodeValue || "";
            if (!(node instanceof HTMLElement))
                return "";
            if (node.tagName === "BR")
                return "\n";
            const value = [...node.childNodes].map((child) => read(child)).join("");
            return !root && /^(DIV|P)$/.test(node.tagName) ? `\n${value}\n` : value;
        };
        return read(element, true)
            .replace(/\r\n?/g, "\n")
            .replace(/[ \t]+\n/g, "\n")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
    };
    const applyDraftFields = async (dialog, fields) => {
        if (fields.to !== undefined)
            await setRecipients(dialog, fields.to);
        if (fields.subject !== undefined) {
            await ensureComposeExpanded(dialog);
            const subject = dialog.querySelector('input[name="subjectbox"]');
            if (!subject)
                throw new Error("Gmail subject editor was unavailable");
            setInputValue(subject, fields.subject);
        }
        if (fields.body !== undefined)
            await setComposeBody(dialog, fields.body);
        else
            await touchComposeBody(dialog);
        if (fields.subject !== undefined) {
            await waitFor(() => dialog.querySelector('input[name="subject"]')?.value === fields.subject, "Gmail draft subject saved");
        }
        await sleep(700);
    };
    const draftSnapshot = (dialog, accountId) => {
        const identity = composeIdentity(dialog);
        if (!identity)
            throw new Error("Gmail draft identifiers were unavailable");
        const { id, threadId } = identity;
        const subject = dialog.querySelector('input[name="subjectbox"]')?.value || "";
        const body = draftBodyText(composeBody(dialog));
        return {
            accountId,
            id,
            threadId,
            to: selectedRecipients(dialog),
            subject,
            body,
            url: accountURL(accountId, location.hash).toString(),
        };
    };
    const openNewDraft = async () => {
        const doc = await ensureMailbox();
        const existing = new Set(composeDialogs().flatMap((dialog) => composeIdentity(dialog)?.id || []));
        const compose = doc.querySelector('[gh="cm"]')
            || [...doc.querySelectorAll('[role="button"]')].find((element) => cleanText(element.textContent) === "Compose");
        if (!compose)
            throw new Error("Gmail Compose button was unavailable");
        compose.click();
        const dialog = await waitFor(() => composeDialogs().find((candidate) => {
            const identity = composeIdentity(candidate);
            return identity && !existing.has(identity.id);
        }), "Gmail new draft");
        return ensureComposeExpanded(dialog);
    };
    const draftRow = (doc, threadId) => [...doc.querySelectorAll('tr, [role="row"]')]
        .find((row) => {
        const elements = row.matches("[data-thread-id]")
            ? [row, ...row.querySelectorAll("[data-thread-id]")]
            : [...row.querySelectorAll("[data-thread-id]")];
        return elements.some((element) => cleanText(element.getAttribute("data-thread-id")) === threadId);
    });
    const openDraft = async (id, threadId) => {
        const existing = composeDialogs().find((dialog) => {
            const identity = composeIdentity(dialog);
            return identity?.id === id && identity.threadId === threadId;
        });
        if (existing)
            return ensureComposeExpanded(existing);
        const doc = await navigate({ kind: "mailbox", mailbox: "drafts" }, "#drafts", "open Gmail draft");
        const row = await waitFor(() => draftRow(doc, threadId), "Gmail draft row");
        row.click();
        const dialog = await waitFor(() => composeDialogs().find((candidate) => {
            const identity = composeIdentity(candidate);
            return identity?.id === id && identity.threadId === threadId;
        }), "Gmail draft editor");
        return ensureComposeExpanded(dialog);
    };
    const requireDraftIdentity = (id, threadId) => {
        const draftId = cleanText(id);
        const draftThreadId = cleanText(threadId);
        if (!/^#msg-[A-Za-z]:[A-Za-z0-9_-]+$/.test(draftId))
            throw new Error("Gmail draft id is invalid");
        if (!/^#thread-[A-Za-z]:[A-Za-z0-9_-]+$/.test(draftThreadId))
            throw new Error("Gmail draft thread id is invalid");
        return { id: draftId, threadId: draftThreadId };
    };
    action('login', { async invoke() {
            location.assign('https://accounts.google.com/ServiceLogin?service=mail&continue=' + encodeURIComponent(ORIGIN + '/mail/'));
            return null;
        } });
    action("getAddAccountUrl", {
        async invoke() {
            return { url: "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmail.google.com%2Fmail%2F&sacu=1&service=mail&flowName=WebLiteSignIn&flowEntry=AddSession" };
        },
    });
    action('listSessions', { async invoke() {
            const accounts = await availableAccounts();
            return accounts.map(a => ({ id: a.accountId, label: a.email, url: accountURL(a.accountId, '#inbox').href }));
        } });
    action("listAccounts", {
        async invoke() {
            return { accounts: await availableAccounts() };
        },
    });
    action("listThreads", {
        async invoke({ accountId, mailbox = "inbox", cursor } = {}) {
            if (!MAILBOXES.has(mailbox))
                throw new Error(`Unsupported Gmail mailbox: ${mailbox}`);
            const account = await resolveAccount(accountId);
            return listPage({ kind: "mailbox", mailbox, cursor }, account.accountId);
        },
    });
    action("searchThreads", {
        async invoke({ accountId, query, cursor } = {}) {
            const value = cleanText(query);
            if (!value)
                throw new Error("Gmail search query is required");
            const account = await resolveAccount(accountId);
            return listPage({ kind: "search", query: value, cursor }, account.accountId);
        },
    });
    action("getInlineImages",{async invoke({accountId,id}){await resolveAccount(accountId);const value=normalizeGmailThreadId(id);const shown=e=>e.getClientRects().length>0;const opened=()=>[...document.querySelectorAll('h2[data-legacy-thread-id]')].some(e=>shown(e)&&e.getAttribute('data-legacy-thread-id')===value)&&[...document.querySelectorAll('.a3s')].some(shown);if(!opened())location.hash=`all/${encodeURIComponent(value)}`;await waitFor(opened,'getInlineImages: conversation did not open',20000);const images=[...document.querySelectorAll('.a3s')].filter(shown).flatMap(b=>[...b.querySelectorAll('img')]).filter(e=>{try{return new URL(e.src).origin===ORIGIN}catch{return false}});if(images.length>30)throw Error('Too many inline images');const files=[];for(const e of images){const r=await fetch(e.src,{credentials:'include'});if(!r.ok)throw Error('Inline image HTTP '+r.status);const blob=await r.blob();if(!blob.type.startsWith('image/')||blob.size>10000000)throw Error('Unexpected image response');const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(Error('Image encoding failed'));reader.readAsDataURL(blob);});files.push({alt:e.alt,mimeType:blob.type,base64});}return {files};}});
    action("getThread", {
        async invoke({ accountId, id } = {}) {
            const value = normalizeGmailThreadId(cleanText(id));
            if (!/^[A-Fa-f0-9]+$/.test(value)) {
                throw new Error("Gmail conversation URL ids must be resolved with searchThreads or listThreads before reading");
            }
            const account = await resolveAccount(accountId);
            return printThread(value, account.accountId);
        },
    });
    action("createDraft", {
        async invoke({ accountId, to, subject, body } = {}) {
            const recipients = normalizeGmailRecipients(to);
            if (recipients.length === 0)
                throw new Error("At least one Gmail recipient is required");
            const account = await resolveAccount(accountId);
            const dialog = await openNewDraft();
            await applyDraftFields(dialog, {
                to: recipients,
                subject: String(subject ?? ""),
                body: String(body ?? ""),
            });
            const draft = draftSnapshot(dialog, account.accountId);
            console.log(`createDraft account=${account.accountId} idLength=${draft.id.length} recipients=${draft.to.length} subjectLength=${draft.subject.length} bodyLength=${draft.body.length}`);
            return { draft };
        },
    });
    action("updateDraft", {
        async invoke({ accountId, id, threadId, to, subject, body } = {}) {
            const identity = requireDraftIdentity(id, threadId);
            if (to === undefined && subject === undefined && body === undefined)
                throw new Error("At least one Gmail draft field is required");
            const account = await resolveAccount(accountId);
            const dialog = await openDraft(identity.id, identity.threadId);
            await applyDraftFields(dialog, {
                ...(to === undefined ? {} : { to: normalizeGmailRecipients(to) }),
                ...(subject === undefined ? {} : { subject: String(subject) }),
                ...(body === undefined ? {} : { body: String(body) }),
            });
            const draft = draftSnapshot(dialog, account.accountId);
            console.log(`updateDraft account=${account.accountId} idLength=${draft.id.length} recipients=${draft.to.length} subjectLength=${draft.subject.length} bodyLength=${draft.body.length}`);
            return { draft };
        },
    });
    action("sendDraft", {
        async invoke({ accountId, id, threadId } = {}) {
            const identity = requireDraftIdentity(id, threadId);
            const account = await resolveAccount(accountId);
            const dialog = await openDraft(identity.id, identity.threadId);
            const draft = draftSnapshot(dialog, account.accountId);
            if (draft.to.length === 0)
                throw new Error("Gmail draft has no recipients");
            if (!draft.subject)
                throw new Error("Gmail draft has no subject");
            if (!draft.body)
                throw new Error("Gmail draft has no body");
            await sleep(500);
            const sendControls = [...dialog.querySelectorAll('[role="button"][data-tooltip^="Send"], [role="button"][aria-label^="Send"]')];
            const send = sendControls.find((element) => element.getClientRects().length > 0)
                || sendControls[0]
                || [...dialog.querySelectorAll('[role="button"]')].find((element) => cleanText(element.textContent) === "Send");
            if (!send)
                throw new Error("Gmail Send button was unavailable");
            console.log(`sendDraft controlVisible=${send.getClientRects().length > 0}`);
            if (send.getClientRects().length > 0)
                send.click();
            else
                activate(send);
            await waitFor(() => !document.contains(dialog), "Gmail draft sent");
            console.log(`sendDraft account=${account.accountId} idLength=${draft.id.length} recipients=${draft.to.length} subjectLength=${draft.subject.length} bodyLength=${draft.body.length}`);
            return {
                accountId: account.accountId,
                id: draft.id,
                threadId: draft.threadId,
                sent: true,
                url: accountURL(account.accountId, "#sent").toString(),
            };
        },
    });
    action("discardDraft", {
        async invoke({ accountId, id, threadId } = {}) {
            const identity = requireDraftIdentity(id, threadId);
            const account = await resolveAccount(accountId);
            const dialog = await openDraft(identity.id, identity.threadId);
            await sleep(500);
            const discardControls = [...dialog.querySelectorAll('[aria-label^="Discard draft"]')];
            const discard = discardControls.find((element) => element.getClientRects().length > 0)
                || discardControls[0]
                || [...dialog.querySelectorAll('[role="button"]')].find((element) => cleanText(element.textContent) === "Discard draft");
            if (!discard)
                throw new Error("Gmail Discard draft button was unavailable");
            console.log(`discardDraft controlVisible=${discard.getClientRects().length > 0}`);
            if (discard.getClientRects().length > 0)
                discard.click();
            else
                activate(discard);
            await waitFor(() => !document.contains(dialog), "Gmail draft discarded");
            console.log(`discardDraft account=${account.accountId} idLength=${identity.id.length}`);
            return {
                accountId: account.accountId,
                id: identity.id,
                threadId: identity.threadId,
                discarded: true,
            };
        },
    });
});
