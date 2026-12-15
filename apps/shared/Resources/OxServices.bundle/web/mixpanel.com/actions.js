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

const cookie = name => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
};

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
    const ORIGIN = "https://mixpanel.com";

    const getAccessToken = async () => {
        const response = await retryFetch("/oauth/access_token/", {
            credentials: "include",
        });
        if (response.status === 401 || response.status === 403 || response.redirected || response.url.includes("/login")) {
            return null;
        }
        if (!response.ok) {
            throw new Error(`Mixpanel token acquisition failed (HTTP ${response.status})`);
        }
        const data = await response.json();
        if (typeof data?.token !== "string" || !data.token) {
            throw new Error("Unexpected Mixpanel token response");
        }
        return data.token;
    };

    const readJson = async (response, path) => {
        const text = await response.text();
        let json;
        try {
            json = JSON.parse(text);
        }
        catch {
            throw new Error(`${path}: non-JSON response (HTTP ${response.status}) — sign in to Mixpanel again`);
        }
        if (!response.ok)
            throw new Error(`${path}: HTTP ${response.status}`);
        if ("status" in json) {
            if (json.status !== "ok")
                throw new Error(`${path}: ${json?.error || json?.message || "Mixpanel request failed"}`);
            return json.results;
        }
        return json;
    };

    const apiGet = async (path) => {
        const token = await getAccessToken();
        const headers = { accept: "application/json" };
        if (token) {
            headers["authorization"] = `Bearer ${token}`;
        }
        const response = await retryFetch(path, {
            credentials: "include",
            headers,
        });
        return readJson(response, path.split("?")[0]);
    };

    const apiPost = async (path, body, projectId, options = {}) => {
        const csrf = cookie("csrftoken");
        const token = await getAccessToken();
        const requestUrl = options.requestUrl ?? `${ORIGIN}/project/${encodeURIComponent(projectId)}/app/events`;
        const headers = {
            accept: "application/json",
            "content-type": options.contentType ?? "text/plain;charset=UTF-8",
            "project-id": projectId,
            "request-url": requestUrl,
            ...options.headers,
        };
        if (csrf) {
            headers["x-csrftoken"] = csrf;
        }
        if (token) {
            headers["authorization"] = `Bearer ${token}`;
        }
        const response = await retryFetch(path, {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify(body),
        });
        return readJson(response, path);
    };

    const asEntries = (value) => value && typeof value === "object" ? Object.entries(value) : [];
    const nullableText = (value) => {
        const text = String(value ?? "").trim();
        return text || null;
    };
    const dashboardRow = (dashboard, workspaceId, projectId) => ({
        id: String(dashboard?.id ?? ""),
        workspaceId,
        title: String(dashboard?.title ?? ""),
        description: nullableText(dashboard?.description),
        creator: nullableText(dashboard?.creator_name ?? dashboard?.creator),
        createdAt: nullableText(dashboard?.created),
        modifiedAt: nullableText(dashboard?.modified),
        private: Boolean(dashboard?.is_private),
        favorited: Boolean(dashboard?.is_favorited),
        url: `${ORIGIN}/project/${encodeURIComponent(projectId)}/view/${encodeURIComponent(workspaceId)}/app/boards#id=${encodeURIComponent(String(dashboard?.id ?? ""))}`,
    });
    const reportRow = (report) => ({
        id: String(report?.id ?? ""),
        name: String(report?.name ?? ""),
        type: String(report?.type ?? report?.original_type ?? ""),
        chartType: nullableText(report?.params?.displayOptions?.chartType),
        description: nullableText(report?.description),
        createdAt: nullableText(report?.created),
        modifiedAt: nullableText(report?.modified),
    });
    const decodeCursor = (cursor) => {
        if (!cursor)
            return null;
        try {
            return JSON.parse(cursor);
        }
        catch {
            throw new Error("Invalid event cursor");
        }
    };
    const projectIdForWorkspace = async (workspaceId) => {
        const user = await apiGet("/api/app/me/?include_workspace_users=false");
        const workspace = user?.workspaces?.[workspaceId];
        const projectId = String(workspace?.project_id ?? "");
        if (!projectId)
            throw new Error(`Workspace not found: ${workspaceId}`);
        return projectId;
    };
    const eventProperties = [
        ["$event_name", "event", "Event Name"],
        ["$time", "event", "Time"],
        ["$distinct_id", "event", "Distinct ID"],
        ["$city", "event", "City"],
        ["mp_country_code", "event", "Country"],
        ["$os", "event", "Operating System"],
        ["$email", "event", "Email"],
        ["$current_url", "event", "Current URL"],
        ["$email", "user", "Email"],
        ["$name", "user", "Name"],
        ["$first_name", "user", "First Name"],
        ["$last_name", "user", "Last Name"],
    ].map(([value, resourceType, label]) => ({
        value,
        resourceType,
        label,
        type: "string",
        propertyDefaultType: "string",
    }));

    action('login', { async invoke(input) {
            if (!location.pathname.startsWith('/login')) {
                location.assign(`${ORIGIN}/login/`);
                return null;
            }
            if (!input.auth) return null;
            if (input.auth.type !== 'provider' || input.auth.service !== 'web:accounts.google.com') throw new Error('Unsupported selected Mixpanel sign-in method');
            const page = createEmbeddedAutomation({ timeout: 5000 });
            await page.locator('[role="button"][aria-labelledby="button-label"]').click();
            return null;
        } });

    action('listSessions', { async invoke() {
            const token = await getAccessToken();
            if (!token)
                return [];
            const r = await fetch('/api/app/me/?include_workspace_users=false', { credentials: 'include', cache: 'no-store', headers: { accept: 'application/json', authorization: 'Bearer ' + token } });
            if (r.status === 401)
                return [];
            if (!r.ok || r.redirected)
                throw Error('Mixpanel identity HTTP ' + r.status);
            const j = await r.json();
            const u = j.results;
            if (j.status !== 'ok' || !u?.user_id)
                throw Error('Invalid Mixpanel identity');
            return [{ id: String(u.user_id), label: String(u.user_email || u.user_name || u.user_id), url: 'https://mixpanel.com/' }];
        } });

    action("getCurrentUser", {
        async invoke() {
            const user = await apiGet("/api/app/me/?include_workspace_users=false");
            return {
                id: String(user?.user_id ?? ""),
                name: String(user?.user_name ?? ""),
                email: String(user?.user_email ?? ""),
            };
        },
    });

    action("listProjects", {
        async invoke() {
            const user = await apiGet("/api/app/me/?include_workspace_users=false");
            const items = asEntries(user?.projects).map(([id, project]) => ({
                id,
                name: String(project?.name ?? ""),
                organizationId: String(project?.organization_id ?? ""),
                timezone: nullableText(project?.timezone),
                role: nullableText(project?.role),
                demo: Boolean(project?.is_demo),
            }));
            console.log(`listProjects: ${items.length} projects`);
            return { items, nextCursor: null };
        },
    });

    action("listWorkspaces", {
        async invoke({ projectId }) {
            const user = await apiGet("/api/app/me/?include_workspace_users=false");
            const items = asEntries(user?.workspaces)
                .map(([id, workspace]) => ({ id, workspace }))
                .filter(({ workspace }) => !projectId || String(workspace?.project_id ?? "") === projectId)
                .map(({ id, workspace }) => ({
                id,
                projectId: String(workspace?.project_id ?? ""),
                name: String(workspace?.name ?? ""),
                description: nullableText(workspace?.description),
                default: Boolean(workspace?.is_default),
                restricted: Boolean(workspace?.is_restricted),
            }));
            console.log(`listWorkspaces: ${items.length} workspaces`);
            return { items, nextCursor: null };
        },
    });

    action("listDashboards", {
        async invoke({ workspaceId }) {
            const [results, projectId] = await Promise.all([
                apiGet(`/api/app/workspaces/${encodeURIComponent(workspaceId)}/dashboards/?`),
                projectIdForWorkspace(workspaceId),
            ]);
            const items = (Array.isArray(results) ? results : []).map((dashboard) => dashboardRow(dashboard, workspaceId, projectId));
            console.log(`listDashboards: workspace=${workspaceId} dashboards=${items.length}`);
            return { items, nextCursor: null };
        },
    });

    action("getDashboard", {
        async invoke({ workspaceId, id }) {
            const [dashboard, projectId] = await Promise.all([
                apiGet(`/api/app/workspaces/${encodeURIComponent(workspaceId)}/dashboards/${encodeURIComponent(id)}/?`),
                projectIdForWorkspace(workspaceId),
            ]);
            const reports = asEntries(dashboard?.contents?.report).map(([, report]) => reportRow(report));
            console.log(`getDashboard: workspace=${workspaceId} dashboard=${id} reports=${reports.length}`);
            return { ...dashboardRow(dashboard, workspaceId, projectId), reports };
        },
    });

    action("getReportData", {
        async invoke({ projectId, workspaceId, dashboardId, id }) {
            const dashboard = await apiGet(`/api/app/workspaces/${encodeURIComponent(workspaceId)}/dashboards/${encodeURIComponent(dashboardId)}/?`);
            const report = asEntries(dashboard?.contents?.report)
                .map(([, value]) => value)
                .find((value) => String(value?.id ?? "") === id);
            if (!report)
                throw new Error(`Report not found on dashboard ${dashboardId}: ${id}`);
            const requestUrl = `${ORIGIN}/project/${encodeURIComponent(projectId)}/view/${encodeURIComponent(workspaceId)}/app/boards#id=${encodeURIComponent(dashboardId)}`;
            const query = new URLSearchParams({ workspace_id: workspaceId, project_id: projectId, query_origin: "dashboard" });
            const results = await apiPost(`/api/query/insights?${query}`, {
                bookmark: report.params,
                use_query_cache: true,
                report_query_origin: report.type ?? report.original_type ?? "insights",
                tracking_props: {
                    bookmark_id: Number(report.id),
                    dashboard_card_id: `report-${report.id}`,
                    dashboard_id: Number(dashboardId),
                    dashboard_query_origin: "dashboard",
                    is_main_query_for_report: true,
                    queried_from_dashboards: true,
                    is_background_repoll: false,
                    report_name: report.type ?? report.original_type ?? "insights",
                    request_url: requestUrl,
                },
                dashboard_id: Number(dashboardId),
            }, projectId, {
                contentType: "application/json; charset=UTF-8",
                requestUrl,
                headers: { "bookmark-id": id },
            });
            console.log(`getReportData: project=${projectId} dashboard=${dashboardId} report=${id}`);
            return {
                id,
                name: String(report?.name ?? ""),
                type: String(report?.type ?? report?.original_type ?? ""),
                headers: Array.isArray(results?.headers) ? results.headers.map(String) : [],
                computedAt: nullableText(results?.computed_at),
                dateFrom: nullableText(results?.date_range?.from_date),
                dateTo: nullableText(results?.date_range?.to_date),
                seriesJson: JSON.stringify(results?.series ?? {}),
                timeComparisonJson: results?.time_comparison == null ? null : JSON.stringify(results.time_comparison),
            };
        },
    });

    action("listEventDefinitions", {
        async invoke({ projectId, workspaceId }) {
            const query = new URLSearchParams({ project_id: projectId, workspace_id: workspaceId });
            const results = await apiGet(`/api/query/data_definitions/events?${query}`);
            const items = (Array.isArray(results) ? results : []).map((event) => ({
                name: String(event?.name ?? ""),
                displayName: nullableText(event?.displayName),
                description: nullableText(event?.description),
                status: nullableText(event?.status),
                verified: Boolean(event?.verified),
                hidden: Boolean(event?.hidden),
                dropped: Boolean(event?.dropped),
                firstSeenAt: nullableText(event?.createdUTC),
                modifiedAt: nullableText(event?.modifiedUTC ?? event?.lastModified),
            }));
            console.log(`listEventDefinitions: project=${projectId} events=${items.length}`);
            return { items, nextCursor: null };
        },
    });

    action("searchEvents", {
        async invoke({ projectId, workspaceId, query, days, cursor, limit }) {
            const pageSize = Math.min(100, Math.max(1, Math.floor(limit ?? 50)));
            const body = {
                bookmark: {
                    entries: [{
                            aggregationOperator: "total",
                            aggregationOperatorPerUser: null,
                            dataGroupId: null,
                            event: { custom: false, label: "All Events", value: "$all_events" },
                            filters: [],
                            filtersOperator: "and",
                            property: null,
                            type: "event",
                        }],
                    filters: [],
                    filtersOperator: "and",
                    dateRange: {
                        type: "in the last",
                        exclusionOffset: null,
                        window: { unit: "day", value: Math.min(90, Math.max(1, Math.floor(days ?? 7))) },
                    },
                    isQuerySamplingEnabled: false,
                },
                search: query,
                search_properties: eventProperties,
                project_id: projectId,
                workspace_id: workspaceId,
                tracking_props: { report_name: "events", is_main_query_for_report: true },
                use_query_sampling: false,
                mode: "raw",
                limit: pageSize,
                paging_window: 30,
            };
            const sentinel = decodeCursor(cursor);
            if (sentinel)
                body.sentinel_event = sentinel;
            const results = await apiPost("/api/query/stream/bookmark", body, projectId);
            const items = (Array.isArray(results?.events) ? results.events : []).map((event) => ({
                name: String(event?.event ?? ""),
                occurredAt: Number(event?.properties?.time ?? 0),
                distinctId: nullableText(event?.properties?.distinct_id),
                properties: asEntries(event?.properties).map(([name, value]) => ({
                    name,
                    value: typeof value === "string" ? value : JSON.stringify(value),
                })),
            }));
            const nextCursor = results?.sentinel_event ? JSON.stringify(results.sentinel_event) : null;
            console.log(`searchEvents: project=${projectId} query=${JSON.stringify(query)} events=${items.length} next=${nextCursor !== null}`);
            return { items, nextCursor };
        },
    });
});
