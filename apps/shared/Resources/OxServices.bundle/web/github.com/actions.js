const pageCursor = (value, firstPage) =>
  Math.max(firstPage, Number.parseInt(value ?? String(firstPage), 10) || firstPage);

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
    const log = (...args) => console.log(...args);
    const ORIGIN = "https://github.com";
    const decode = (s) => s
        .replace(/<\/?(em|mark)>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&#x27;/g, "'");
    const fetchText = async (path, init = {}) => {
        const r = await retryFetch(path, { credentials: "include", ...init });
        return { status: r.status, text: await r.text(), headers: r.headers };
    };
    const parseJson = (path, status, text) => {
        if (status >= 400)
            throw new Error(`${path}: GitHub request failed (HTTP ${status})`);
        try {
            return JSON.parse(text);
        }
        catch {
            throw new Error(`${path}: non-JSON response (HTTP ${status}) — sign in to GitHub may have expired`);
        }
    };
    const VERIFIED_HEADERS = {
        "Accept": "application/json",
        "github-verified-fetch": "true",
        "x-requested-with": "XMLHttpRequest",
    };
    const fetchPayload = async (path) => {
        const { status, text } = await fetchText(path, { headers: VERIFIED_HEADERS });
        const json = parseJson(path, status, text);
        return json?.payload ?? json;
    };
    const fetchReactPageData = async (path) => {
        const headers = { ...VERIFIED_HEADERS, "GitHub-Is-React": "true" };
        const result = await fetchText(path, { headers });
        return { ...result, json: parseJson(path, result.status, result.text) };
    };
    const fetchDoc = async (path) => {
        const { status, text } = await fetchText(path);
        if (status >= 400)
            throw new Error(`${path}: GitHub request failed (HTTP ${status})`);
        return new DOMParser().parseFromString(text, "text/html");
    };
    const nextLink = (headers) => headers.get("link")?.match(/<([^>]+)>;\s*rel=["']?next["']?/i)?.[1] ?? null;
    const textOf = (element) => element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    const statusFrom = (element) => element?.querySelector("svg[aria-label]")?.getAttribute("aria-label")?.replace(/^This job\s+/i, "").replace(/:\s*$/, "").trim() ?? "";
    const searchPayload = async (type, query, cursor) => {
        const page = pageCursor(cursor, 1);
        const qs = new URLSearchParams({ q: query, type, p: String(page) });
        const path = `/search?${qs}`;
        const { status, text } = await fetchText(path);
        if (status >= 400)
            throw new Error(`${path}: GitHub search failed (HTTP ${status})`);
        const doc = new DOMParser().parseFromString(text, "text/html");
        const embedded = doc.querySelector('script[data-target="react-app.embeddedData"]')?.textContent;
        if (!embedded)
            throw new Error(`${path}: GitHub did not return search data`);
        let payload;
        try {
            const root = JSON.parse(embedded)?.payload;
            payload = root?.blackbirdSearchRoute ?? root;
            if (!payload) throw new Error("Missing GitHub search route data");
        }
        catch {
            throw new Error(`${path}: GitHub returned malformed search data`);
        }
        if (type === "code" && payload.logged_in === false) throw new Error("GitHub code search requires sign-in");
        const results = payload.results ?? payload.searchResults?.results ?? payload.search?.results;
        if (!Array.isArray(results))
            throw new Error(`${path}: GitHub returned an unsupported search result shape`);
        const next = doc.querySelector('a[rel="next"]')?.getAttribute("href");
        return { results, nextCursor: results.length > 0 && (next || Number(payload.page_count) > page) ? String(page + 1) : null };
    };
    const splitNwo = (nwo) => {
        const [owner, repo] = nwo.split("/");
        if (!owner || !repo)
            throw new Error(`Expected "owner/repo", got ${JSON.stringify(nwo)}`);
        return { owner, repo };
    };
    const formBody = (form) => {
        const body = new URLSearchParams();
        for (const element of form.querySelectorAll("input[name], textarea[name], select[name]")) {
            if (element.disabled)
                continue;
            const type = (element.getAttribute("type") ?? "").toLowerCase();
            if ((type === "checkbox" || type === "radio") && !element.checked)
                continue;
            body.append(element.name, element.value ?? "");
        }
        return body;
    };
    const pullRequestFromURL = (value) => {
        if (!value)
            return null;
        const url = new URL(value, ORIGIN);
        if (url.origin !== ORIGIN)
            return null;
        const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/);
        if (!match)
            return null;
        return { id: Number(match[3]), url: `${ORIGIN}/${match[1]}/${match[2]}/pull/${match[3]}` };
    };
    const repoFromSearch = (r) => {
        const name = decode(r.hl_name ?? "");
        return {
            name,
            description: r.hl_trunc_description ? decode(r.hl_trunc_description) : null,
            language: r.language ?? null,
            stars: r.followers ?? 0,
            topics: r.topics ?? [],
            archived: !!r.archived,
            isPrivate: !r.public,
            starredByMe: !!r.starred_by_current_user,
            url: `${ORIGIN}/${name}`,
        };
    };
    const issueFromSearch = (r) => {
        const nwo = `${r.repo?.repository?.owner_login}/${r.repo?.repository?.name}`;
        const isPr = r.issue?.issue?.pull_request_id != null || r.merged != null;
        return {
            number: r.number,
            title: decode(r.hl_title ?? ""),
            state: r.state,
            repo: nwo,
            author: r.author_name ?? "",
            comments: r.num_comments ?? 0,
            labels: (r.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name ?? "")),
            isPullRequest: isPr,
            createdAt: r.created ?? null,
            url: `${ORIGIN}/${nwo}/${isPr ? "pull" : "issues"}/${r.number}`,
        };
    };
    const attr = (doc, selector, name) => doc.querySelector(selector)?.getAttribute(name) ?? null;
    action("listSessions", { async invoke() {
        const doc = await fetchDoc("/");
        const login = attr(doc, 'meta[name="user-login"]', "content");
        if (login) return [{ id: login.toLowerCase(), label: login, url: ORIGIN + "/" }];
        if (doc.querySelector('a[href^="/login"]')) return [];
        throw new Error("GitHub session state could not be determined");
    }});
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
const step=await waitForStep({challenge:()=>[...document.querySelectorAll('input[autocomplete="one-time-code"],iframe[src*="captcha"]')].find(usable),credentials:()=>{const username=document.querySelector("#login_field"),password=document.querySelector("#password"),submit=document.querySelector("input[name=\"commit\"]"),form=username?.closest('form');return usable(username)&&usable(password)&&usable(submit)&&form?.contains(password)&&form?.contains(submit)?{username,password,submit,form}:null;}});
if(step.kind!=='credentials') return null;
if(!input?.account || input.account.serviceID!=="web:github.com") return null;
if(pageError(step.match.form)) throw Error('Sign-in form reports an error; automatic login stopped without retrying.');
const account=await context.secret(input.account);
typeInto(step.match.username,account.username);
typeInto(step.match.password,account.password);
if(!usable(step.match.submit)) throw Error('Sign-in button unavailable.');
step.match.submit.click();
return null;
}});
    action("getCurrentUser", {
        async invoke() {
            const doc = await fetchDoc("/");
            const login = attr(doc, 'meta[name="user-login"]', "content");
            if (!login)
                throw new Error("GitHub requires sign-in");
            return { login, avatarUrl: `${ORIGIN}/${login}.png`, url: `${ORIGIN}/${login}` };
        },
    });
    action("listMyRepos", {
        async invoke({ cursor }) {
            const doc = await fetchDoc("/");
            const login = attr(doc, 'meta[name="user-login"]', "content");
            if (!login)
                throw new Error("GitHub requires sign-in");
            const { results, nextCursor } = await searchPayload("repositories", `user:${login} sort:updated`, cursor);
            return { items: results.map(repoFromSearch), nextCursor };
        },
    });
    action("searchRepos", {
        async invoke({ query, cursor }) {
            const { results, nextCursor } = await searchPayload("repositories", query, cursor);
            return { items: results.map(repoFromSearch), nextCursor };
        },
    });
    action("searchCode", {
        async invoke({ query, cursor }) {
            const { results, nextCursor } = await searchPayload("code", query, cursor);
            const items = results.map((r) => {
                const nwo = r.repo_nwo ?? `${r.repo?.repository?.owner_login}/${r.repo?.repository?.name}`;
                const ref = (r.ref_name ?? "HEAD").replace(/^refs\/(heads|tags)\//, "");
                const snippet = (r.snippets ?? [])
                    .flatMap((s) => s.lines ?? [])
                    .map((line) => decode(line))
                    .join("\n");
                return {
                    repo: nwo,
                    path: r.path ?? "",
                    url: r.path ? `${ORIGIN}/${nwo}/blob/${ref}/${r.path}` : "",
                    snippet,
                };
            });
            return { items, nextCursor };
        },
    });
    action("getUser", {
        async invoke({ username }) {
            const { results } = await searchPayload("users", `user:${username}`);
            const u = results.find((r) => (r.login ?? "").toLowerCase() === username.toLowerCase()) ?? results[0];
            if (!u)
                throw new Error(`User not found: ${username}`);
            return {
                login: u.login,
                name: u.name || null,
                bio: u.profile_bio || null,
                location: u.location || null,
                followers: u.followers ?? 0,
                repos: u.repos ?? 0,
                avatarUrl: u.avatar_url ?? `${ORIGIN}/${u.login}.png`,
                url: `${ORIGIN}/${u.login}`,
            };
        },
    });
    action("getRepo", {
        async invoke({ repo }) {
            const { owner, repo: name } = splitNwo(repo);
            const path = `/${owner}/${name}`;
            const { status, text } = await fetchText(path);
            if (status >= 400)
                throw new Error(`Repository not found or inaccessible (HTTP ${status}): ${owner}/${name}`);
            const doc = new DOMParser().parseFromString(text, "text/html");
            const canonical = attr(doc, 'meta[property="og:url"]', "content") ?? attr(doc, 'link[rel="canonical"]', "href");
            if (canonical) {
                const canonicalPath = new URL(canonical, ORIGIN).pathname.replace(/\/$/, "").toLowerCase();
                if (canonicalPath !== path.toLowerCase())
                    throw new Error(`GitHub returned a different page for repository ${owner}/${name}`);
            }
            const num = (id) => {
                const m = text.match(new RegExp(`id="${id}"[^>]*title="([^"]+)"`));
                return m ? parseInt(m[1].replace(/\D/g, ""), 10) || 0 : 0;
            };
            const desc = text.match(/property="og:description" content="([^"]*)"/)?.[1];
            const defaultBranch = text.match(/"defaultBranch":"([^"]+)"/)?.[1] ?? null;
            const isPrivate = /"private":true/.test(text) || /"isPrivate":true/.test(text);
            return {
                name: `${owner}/${name}`,
                description: desc ? decode(desc.replace(/\.\s*Contribute to .*$/, "")) : null,
                defaultBranch,
                stars: num("repo-stars-counter-star"),
                forks: num("repo-network-counter"),
                isPrivate,
                url: `${ORIGIN}/${owner}/${name}`,
            };
        },
    });
    action("listBranches", {
        async invoke({ repo, cursor }) {
            const { owner, repo: name } = splitNwo(repo);
            const page = pageCursor(cursor, 1);
            const payload = await fetchPayload(`/${owner}/${name}/branches/all?page=${page}`);
            const items = (payload.branches ?? []).map((branch) => ({
                name: branch.name,
                isDefault: !!branch.isDefault,
                author: branch.author?.login ?? null,
            }));
            return { items, nextCursor: payload.has_more ? String(payload.current_page + 1) : null };
        },
    });
    action("listCommits", {
        async invoke({ repo, ref, cursor }) {
            const { owner, repo: name } = splitNwo(repo);
            const branch = ref || "HEAD";
            const suffix = cursor ? `?after=${encodeURIComponent(cursor)}` : "";
            const payload = await fetchPayload(`/${owner}/${name}/commits/${branch}${suffix}`);
            const route = payload.commitsRefRoute ?? payload;
            const items = (route.commitGroups ?? []).flatMap((g) => (g.commits ?? []).map((c) => ({
                oid: c.oid,
                message: c.shortMessage,
                author: c.authors?.[0]?.login ?? c.authors?.[0]?.displayName ?? "",
                authoredDate: c.authoredDate,
                url: `${ORIGIN}${c.url}`,
            })));
            const pagination = route.filters?.pagination;
            return { items, nextCursor: pagination?.hasNextPage ? pagination.endCursor ?? null : null };
        },
    });
    action("listRepoContents", {
        async invoke({ repo, path, ref }) {
            const { owner, repo: name } = splitNwo(repo);
            const branch = ref || "HEAD";
            const sub = path ? `/${path.replace(/^\/+/, "")}` : "";
            const payload = await fetchPayload(`/${owner}/${name}/tree/${branch}${sub}`);
            const items = (payload.codeViewTreeRoute?.tree?.items ?? []).map((it) => ({
                name: it.name,
                path: it.path,
                type: it.contentType === "directory" ? "dir" : "file",
            }));
            return { items, nextCursor: null };
        },
    });
    action("commitFileEdits", {
        async invoke({ owner, repo, branch, path, message, edits }) {
            const parts = [owner, repo, "edit", ...branch.split("/"), ...path.split("/")];
            if (decodeURIComponent(location.pathname) !== "/" + parts.join("/"))
                throw new Error("Open the exact GitHub file editor before committing.");
            const wait = async (get, description) => {
                const deadline = Date.now() + 4500;
                while (Date.now() < deadline) {
                    const result = get();
                    if (result) return result;
                    await new Promise(resolve => setTimeout(resolve, 75));
                }
                throw new Error(description);
            };
            const button = (root, name) => [...root.querySelectorAll("button")].find(el => el.textContent.trim() === name && !el.disabled && usable(el));
            const view = await wait(() => document.querySelector(".cm-content")?.cmTile?.view, "GitHub source editor did not load.");
            const source = view.state.doc.toString();
            if (!edits.length || edits.length > 25) throw new Error("Supply between 1 and 25 replacements.");
            const changes = edits.map(({ oldText, newText }) => {
                const from = source.indexOf(oldText);
                if (from < 0 || source.indexOf(oldText, from + 1) >= 0)
                    throw new Error("A replacement no longer matches exactly once. Read the current file before editing.");
                return { from, to: from + oldText.length, insert: newText };
            }).sort((a, b) => a.from - b.from);
            if (changes.some((item, index) => index > 0 && item.from < changes[index - 1].to))
                throw new Error("Text replacements overlap.");
            if (changes.every(item => item.insert === source.slice(item.from, item.to)))
                throw new Error("No changes to commit.");
            if (button(document, "Commit changes..."))
                throw new Error("The GitHub editor already contains unsaved changes.");
            view.dispatch({ changes });
            (await wait(() => button(document, "Commit changes..."), "GitHub did not detect the edits.")).click();
            const dialog = await wait(() => document.querySelector('[role="dialog"] #commit-message-input')?.closest('[role="dialog"]'), "GitHub did not open its commit dialog.");
            const direct = dialog.querySelector('input[type="radio"][value="direct"]');
            if (!direct || direct.disabled) throw new Error("Direct commits are unavailable for this branch.");
            if (!direct.checked) direct.click();
            if (!direct.checked) throw new Error("GitHub did not select the target branch.");
            const input = dialog.querySelector("#commit-message-input");
            typeInto(input, message);
            if (input.value !== message) throw new Error("GitHub did not accept the commit message.");
            const submit = await wait(() => button(dialog, "Commit changes"), "GitHub did not enable commit submission.");
            const url = new URL("/" + [owner, repo, "blob", ...branch.split("/"), ...path.split("/")].map(encodeURIComponent).join("/"), location.origin).href;
            submit.click();
            return { status: "submitted", url };
        },
    });
    action("getFileContent", {
        async invoke({ repo, path, ref }) {
            const { owner, repo: name } = splitNwo(repo);
            const branch = ref || "HEAD";
            const clean = path.replace(/^\/+/, "");
            const route = `/${owner}/${name}/blob/${branch}/${clean}?plain=1`;
            const { status, text } = await fetchText(route);
            if (status >= 400)
                throw new Error(`File not found or inaccessible (HTTP ${status}): ${clean}`);
            const doc = new DOMParser().parseFromString(text, "text/html");
            const embedded = doc.querySelector('script[data-target="react-app.embeddedData"]')?.textContent;
            if (!embedded) {
                const cells = Array.from(doc.querySelectorAll('[data-testid="code-cell"]'));
                const footer = doc.querySelector('[data-testid="blob-size"]')?.textContent || "";
                const lineCount = footer.match(/([\d,]+)\s+lines?\b/i)?.[1];
                if (!lineCount || !cells.length || Number(lineCount.replace(/,/g, "")) !== cells.length || !cells.every((cell, index) => cell.id === `LC${index + 1}`))
                    throw new Error(`GitHub did not return complete file data: ${clean}`);
                const lines = cells.map(cell => cell.textContent === "\n" ? "" : cell.textContent);
                return { repo: `${owner}/${name}`, path: clean, ref: branch, content: `${lines.join("\n")}\n` };
            }
            const payload = JSON.parse(embedded)?.payload;
            const blob = payload?.codeViewBlobLayoutRoute?.blob;
            const rawLines = payload?.["codeViewBlobLayoutRoute.StyledBlob"]?.rawLines;
            if (blob?.truncated)
                throw new Error(`File is too large to return completely: ${clean}`);
            if (!blob?.viewable || !Array.isArray(rawLines))
                throw new Error(`File is not readable as text: ${clean}`);
            return { repo: `${owner}/${name}`, path: clean, ref: branch, content: `${rawLines.join("\n")}\n` };
        },
    });
    action("listIssues", {
        async invoke({ repo, state, cursor }) {
            const { owner, repo: name } = splitNwo(repo);
            const q = `repo:${owner}/${name} is:issue is:${state || "open"} sort:updated`;
            const { results, nextCursor } = await searchPayload("issues", q, cursor);
            return { items: results.map(issueFromSearch), nextCursor };
        },
    });
    action("listPullRequests", {
        async invoke({ repo, state, cursor }) {
            const { owner, repo: name } = splitNwo(repo);
            const q = `repo:${owner}/${name} is:pr is:${state || "open"} sort:updated`;
            const { results, nextCursor } = await searchPayload("issues", q, cursor);
            return { items: results.map(issueFromSearch), nextCursor };
        },
    });
    action("createPullRequest", {
        async invoke({ owner, repo, title, head, base, body, draft, maintainerCanModify }) {
            const comparePath = `/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?expand=1`;
            const doc = await fetchDoc(comparePath);
            const form = [...doc.querySelectorAll("form")]
                .find((candidate) => candidate.querySelector('[name="pull_request[title]"]'));
            if (!form)
                throw new Error("GitHub did not return a pull-request form; sign in and verify repository access and branch names");
            const actionURL = new URL(form.getAttribute("action") ?? "", ORIGIN);
            if (actionURL.origin !== ORIGIN || (form.getAttribute("method") ?? "get").toLowerCase() !== "post")
                throw new Error("GitHub returned an unsupported pull-request form");
            const payload = formBody(form);
            payload.set("pull_request[title]", title);
            if (body !== undefined)
                payload.set("pull_request[body]", body);
            payload.set("pull_request[draft]", draft ? "true" : "false");
            if (maintainerCanModify !== undefined)
                payload.set("pull_request[maintainer_can_modify]", maintainerCanModify ? "1" : "0");
            log(`createPullRequest submit repo=${owner}/${repo} base=${base} head=${head} draft=${!!draft}`);
            const response = await fetch(actionURL.href, {
                method: "POST",
                credentials: "include",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: payload.toString(),
            });
            const text = await response.text();
            if (response.status >= 400)
                throw new Error(`GitHub pull-request creation failed (HTTP ${response.status})`);
            const resultDoc = new DOMParser().parseFromString(text, "text/html");
            const result = [
                response.url,
                response.headers.get("location"),
                attr(resultDoc, 'link[rel="canonical"]', "href"),
                attr(resultDoc, 'meta[property="og:url"]', "content"),
            ].map(pullRequestFromURL).find(Boolean);
            if (!result)
                throw new Error("GitHub did not confirm the created pull request");
            log(`createPullRequest created repo=${owner}/${repo} number=${result.id}`);
            return result;
        },
    });
    const getThread = async (repo, kind, number) => {
        const { owner, repo: name } = splitNwo(repo);
        const { text } = await fetchText(`/${owner}/${name}/${kind}/${number}`);
        const title = text.match(/property="og:title" content="([^"]*)"/)?.[1] ?? "";
        const body = text.match(/property="og:description" content="([^"]*)"/)?.[1] ?? "";
        const state = text.match(/"state":"(open|closed|merged)"/i)?.[1]?.toLowerCase() ?? null;
        return {
            number: parseInt(number, 10),
            title: decode(title.replace(/\s*·.*$/, "")),
            state,
            body: decode(body),
            repo: `${owner}/${name}`,
            url: `${ORIGIN}/${owner}/${name}/${kind}/${number}`,
        };
    };
    action("getIssue", {
        async invoke({ repo, number }) {
            return await getThread(repo, "issues", String(number));
        },
    });
    action("getPullRequest", {
        async invoke({ repo, number }) {
            const t = await getThread(repo, "pull", String(number));
            return { ...t, isPullRequest: true };
        },
    });
    const pullPayload = async (repo, number, route) => {
        const { owner, repo: name } = splitNwo(repo);
        return await fetchPayload(`/${owner}/${name}/pull/${number}/${route}`);
    };
    action("listPullRequestFiles", {
        async invoke({ repo, number }) {
            const payload = await pullPayload(repo, number, "changes");
            const route = payload.pullRequestsChangesRoute ?? {};
            if (route.pageLimits?.filesLimitExceeded) {
                throw new Error(`GitHub truncated pull request files at ${route.pageLimits.filesLimit ?? "its"} file limit`);
            }
            const summaries = new Map((route.diffSummaries ?? []).map((summary) => [summary.path, summary]));
            const items = (route.diffContents ?? []).map((file) => {
                const summary = summaries.get(file.path) ?? {};
                return {
                    path: file.path,
                    status: (file.status ?? summary.changeType ?? "").toString().toLowerCase(),
                    additions: file.linesAdded ?? summary.linesAdded ?? 0,
                    deletions: file.linesDeleted ?? summary.linesDeleted ?? 0,
                    isBinary: !!file.isBinary,
                    isTooBig: !!file.isTooBig,
                    truncatedReason: file.truncatedReason ?? null,
                };
            });
            return { items, nextCursor: null };
        },
    });
    action("listPullRequestCommits", {
        async invoke({ repo, number }) {
            const payload = await pullPayload(repo, number, "commits");
            const route = payload.pullRequestsCommitsRoute ?? {};
            if (route.truncated)
                throw new Error("GitHub truncated the pull request commit list");
            const items = (route.commitGroups ?? []).flatMap((group) => (group.commits ?? []).map((commit) => ({
                oid: commit.oid,
                message: commit.shortMessage ?? "",
                author: commit.authors?.[0]?.login ?? commit.authors?.[0]?.displayName ?? "",
                authoredDate: commit.authoredDate,
                url: commit.url?.startsWith("http") ? commit.url : `${ORIGIN}${commit.url ?? ""}`,
            })));
            return { items, nextCursor: null };
        },
    });
    action("listPullRequestChecks", {
        async invoke({ repo, number }) {
            const payload = await pullPayload(repo, number, "checks");
            const fragment = payload["pullRequestsChecksRoute.Main"]?.value ?? "";
            const doc = new DOMParser().parseFromString(fragment, "text/html");
            const items = [];
            for (const suite of doc.querySelectorAll('details[id^="sidebar_check_suite_"]')) {
                const runLink = suite.querySelector('summary a[href*="/actions/runs/"]');
                const workflow = textOf(runLink?.querySelector("span") ?? runLink);
                for (const jobLink of suite.querySelectorAll('a[href*="/actions/runs/"][href*="/job/"]')) {
                    const href = jobLink.getAttribute("href") ?? "";
                    const ids = href.match(/\/actions\/runs\/([^/]+)\/job\/([^/?#]+)/);
                    if (!ids)
                        continue;
                    const row = jobLink.closest(".checks-list-item");
                    items.push({
                        name: textOf(jobLink),
                        workflow,
                        status: statusFrom(row),
                        runId: ids[1],
                        jobId: ids[2],
                        url: `${ORIGIN}${href.split("?")[0]}`,
                    });
                }
            }
            return { items, nextCursor: null };
        },
    });
    const reviewThread = (thread) => ({
        id: String(thread.id),
        subjectType: thread.subjectType ?? "",
        isResolved: !!thread.isResolved,
        resolvedBy: thread.resolvedBy?.login ?? null,
        comments: (thread.commentsData?.comments ?? []).map((comment) => ({
            id: String(comment.id),
            author: comment.author?.login ?? "",
            body: comment.body ?? "",
            createdAt: comment.createdAt ?? null,
            url: comment.url ?? "",
        })),
    });
    action("listPullRequestReviewThreads", {
        async invoke({ repo, number, cursor }) {
            const { owner, repo: name } = splitNwo(repo);
            const base = `/${owner}/${name}/pull/${number}`;
            if (cursor) {
                if (!cursor.startsWith(`${base}/page_data/threads?`))
                    throw new Error("Invalid review-thread cursor");
                const { json, headers } = await fetchReactPageData(cursor);
                return { items: (json ?? []).map(reviewThread), nextCursor: nextLink(headers) };
            }
            const payload = await fetchPayload(`${base}/changes`);
            const markers = payload.pullRequestsChangesRoute?.markers ?? {};
            const items = Object.values(markers.threads ?? {}).map(reviewThread);
            const pageInfo = markers.threadsPageInfo;
            const nextCursor = pageInfo?.hasNextPage && pageInfo.cursor
                ? `${base}/page_data/threads?after=${encodeURIComponent(pageInfo.cursor)}`
                : null;
            return { items, nextCursor };
        },
    });
    action("listWorkflowRuns", {
        async invoke({ repo, workflow, cursor }) {
            const { owner, repo: name } = splitNwo(repo);
            const base = `/${owner}/${name}/actions`;
            if (cursor && cursor !== base && !cursor.startsWith(`${base}?`) && !cursor.startsWith(`${base}/`)) {
                throw new Error("Invalid workflow-run cursor");
            }
            const workflowPath = workflow
                ? `/workflows/${workflow.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/")}`
                : "";
            const doc = await fetchDoc(cursor ?? `${base}${workflowPath}`);
            const items = [...doc.querySelectorAll('.Box-row[id^="check_suite_"]')].map((row) => {
                const link = row.querySelector('a[href*="/actions/runs/"]');
                const href = link?.getAttribute("href") ?? "";
                const runId = href.match(/\/actions\/runs\/([^/?#]+)/)?.[1] ?? "";
                return {
                    runId,
                    title: textOf(row.querySelector(".markdown-title")),
                    workflow: textOf(row.querySelector(".text-small .text-bold")),
                    status: statusFrom(link),
                    branch: row.querySelector("a.branch-name")?.getAttribute("title") ?? null,
                    createdAt: row.querySelector("relative-time")?.getAttribute("datetime") ?? null,
                    duration: textOf(row.querySelector('svg[aria-label="Run duration"]')?.parentElement) || null,
                    url: href ? `${ORIGIN}${href}` : "",
                };
            }).filter((run) => run.runId);
            const nextCursor = doc.querySelector('a[rel="next"]')?.getAttribute("href") ?? null;
            return { items, nextCursor };
        },
    });
    action("getWorkflowRun", {
        async invoke({ repo, runId }) {
            const { owner, repo: name } = splitNwo(repo);
            const path = `/${owner}/${name}/actions/runs/${runId}`;
            const doc = await fetchDoc(path);
            const summary = doc.querySelector('[aria-label="Workflow run summary"]');
            const labelParent = (label) => [...(summary?.querySelectorAll("span") ?? [])].find((span) => textOf(span) === label)?.parentElement ?? null;
            const triggerText = textOf([...(summary?.querySelectorAll("span") ?? [])]
                .find((span) => textOf(span).startsWith("Triggered via ")) ?? null);
            const jobs = [...doc.querySelectorAll("streaming-graph-job")].map((job) => {
                const link = job.querySelector('a[href*="/job/"]');
                const href = link?.getAttribute("href") ?? "";
                const jobId = href.match(/\/job\/([^/?#]+)/)?.[1] ?? "";
                return {
                    jobId,
                    name: textOf(job.querySelector('[data-target="streaming-graph-job.name"]')),
                    status: statusFrom(link),
                    duration: textOf(link?.querySelector(".text-small")) || null,
                    url: href ? `${ORIGIN}${href}` : "",
                };
            }).filter((job) => job.jobId);
            const commitHref = summary?.querySelector('a[href*="/commit/"]')?.getAttribute("href") ?? "";
            return {
                runId: String(runId),
                title: textOf(doc.querySelector(".PageHeader-title .markdown-title")),
                workflow: textOf(doc.querySelector(".PageHeader-parentLink-label")),
                status: textOf(labelParent("Status")?.querySelector(".h4")),
                event: triggerText.match(/^Triggered via\s+(\S+)/i)?.[1] ?? null,
                branch: summary?.querySelector("a.branch-name")?.getAttribute("title") ?? null,
                commitSha: commitHref.match(/\/commit\/([^/?#]+)/)?.[1] ?? null,
                createdAt: summary?.querySelector("relative-time")?.getAttribute("datetime") ?? null,
                duration: textOf(labelParent("Total duration")?.querySelector(".h4")) || null,
                jobs,
                url: `${ORIGIN}${path}`,
            };
        },
    });
    action("getWorkflowJob", {
        async invoke({ repo, runId, jobId }) {
            const { owner, repo: name } = splitNwo(repo);
            const path = `/${owner}/${name}/actions/runs/${runId}/job/${jobId}`;
            const doc = await fetchDoc(path);
            const header = doc.querySelector(`[data-url$="/runs/${jobId}/header"]`);
            const headerText = textOf(header);
            const steps = [...doc.querySelectorAll("check-step")].map((step) => ({
                number: parseInt(step.getAttribute("data-number") ?? "0", 10),
                name: step.getAttribute("data-name") ?? "",
                conclusion: step.getAttribute("data-conclusion") || null,
                startedAt: step.getAttribute("data-started-at"),
                completedAt: step.getAttribute("data-completed-at"),
            }));
            return {
                runId: String(runId),
                jobId: String(jobId),
                name: textOf(doc.querySelector("#check-step-header-title .two-line-wrapping"))
                    || textOf(doc.querySelector('[data-target="streaming-graph-job.name"]')),
                status: headerText.split(/\s+/)[0] ?? "",
                startedAt: steps[0]?.startedAt ?? null,
                completedAt: header?.querySelector("relative-time")?.getAttribute("datetime") ?? null,
                duration: headerText.match(/\sin\s+(.+)$/)?.[1] ?? null,
                steps,
                url: `${ORIGIN}${path}`,
            };
        },
    });
    action("listNotifications", {
        async invoke({ cursor }) {
            const doc = await fetchDoc(`/notifications${cursor ? `?after=${encodeURIComponent(cursor)}` : ""}`);
            const repoFromUrl = (url) => {
                const m = url.match(/github\.com\/([^/]+\/[^/]+)/);
                return m ? m[1] : "";
            };
            const items = [...doc.querySelectorAll(".notifications-list-item")].map((row) => {
                const link = row.querySelector("a.notification-list-item-link");
                const url = link?.href ?? "";
                return {
                    title: row.querySelector(".markdown-title")?.innerText.trim() ?? "",
                    repo: repoFromUrl(url),
                    url,
                    unread: row.classList.contains("notification-unread"),
                };
            }).filter((n) => n.title || n.url);
            return { items, nextCursor: null };
        },
    });
    action("searchIssues", {
        async invoke({ query, cursor }) {
            const { results, nextCursor } = await searchPayload("issues", query, cursor);
            return { items: results.map(issueFromSearch), nextCursor };
        },
    });
    const MY_ISSUE_FILTERS = {
        assigned: "assignee:@me",
        created: "author:@me",
        mentioned: "mentions:@me",
    };
    const MY_PR_FILTERS = {
        created: "author:@me",
        assigned: "assignee:@me",
        "review-requested": "review-requested:@me",
        involves: "involves:@me",
    };
    const listMine = async (kind, filters, fallback, args) => {
        const qualifier = filters[args.filter ?? fallback] ?? filters[fallback];
        const q = `is:${kind} is:${args.state || "open"} ${qualifier} sort:updated`;
        const { results, nextCursor } = await searchPayload("issues", q, args.cursor);
        return { items: results.map(issueFromSearch), nextCursor };
    };
    action("listMyIssues", {
        async invoke(args) {
            return await listMine("issue", MY_ISSUE_FILTERS, "assigned", args);
        },
    });
    action("listMyPullRequests", {
        async invoke(args) {
            return await listMine("pr", MY_PR_FILTERS, "created", args);
        },
    });
    action("getCommit", {
        async invoke({ repo, sha }) {
            const { owner, repo: name } = splitNwo(repo);
            const payload = await fetchPayload(`/${owner}/${name}/commit/${sha}`);
            const c = payload.commit ?? {};
            const files = (payload.diffEntryData ?? []).map((f) => ({
                path: f.path ?? f.newPath ?? f.oldPath ?? "",
                changeType: (f.changeType ?? f.status ?? null)?.toString().toLowerCase() ?? null,
                additions: f.numAdded ?? f.linesAdded ?? f.additions ?? null,
                deletions: f.numRemoved ?? f.linesDeleted ?? f.deletions ?? null,
            }));
            return {
                oid: c.oid ?? sha,
                message: c.shortMessage ?? "",
                author: c.authors?.[0]?.login ?? c.authors?.[0]?.displayName ?? "",
                authoredDate: c.authoredDate ?? null,
                parents: (c.parents ?? []).map((p) => p.oid ?? p).filter(Boolean),
                files,
                url: `${ORIGIN}/${owner}/${name}/commit/${c.oid ?? sha}`,
            };
        },
    });
    action("listIssueComments", {
        async invoke({ repo, number }) {
            const { owner, repo: name } = splitNwo(repo);
            const doc = await fetchDoc(`/${owner}/${name}/issues/${number}`);
            const items = [...doc.querySelectorAll(".js-timeline-item")].map((el) => {
                const body = el.querySelector(".comment-body, .js-comment-body");
                if (!body)
                    return null;
                return {
                    author: el.querySelector("a.author")?.textContent?.trim() ?? "",
                    createdAt: el.querySelector("relative-time")?.getAttribute("datetime") ?? null,
                    body: body.textContent?.trim() ?? "",
                };
            }).filter((c) => !!c);
            return { items, nextCursor: null };
        },
    });
    const listTaggedRefs = async (repo, route, cursor) => {
        const { owner, repo: name } = splitNwo(repo);
        const base = `/${owner}/${name}/${route}`;
        if (cursor && cursor !== base && !cursor.startsWith(`${base}?`))
            throw new Error(`Invalid ${route} cursor`);
        const doc = await fetchDoc(cursor ?? base);
        const seen = new Set();
        const items = [];
        for (const a of doc.querySelectorAll('a[href*="/releases/tag/"]')) {
            const tag = decodeURIComponent((a.getAttribute("href") ?? "").split("/tag/")[1] ?? "");
            const label = a.textContent?.trim() ?? "";
            if (!tag || seen.has(tag))
                continue;
            seen.add(tag);
            items.push({ tag, name: label && label !== tag ? label : tag, url: `${ORIGIN}/${owner}/${name}/releases/tag/${tag}` });
        }
        const nextCursor = doc.querySelector('a[rel="next"]')?.getAttribute("href") ?? null;
        return { items, nextCursor };
    };
    action("listReleases", {
        async invoke({ repo, cursor }) {
            return await listTaggedRefs(repo, "releases", cursor);
        },
    });
    action("listTags", {
        async invoke({ repo }) {
            return await listTaggedRefs(repo, "tags");
        },
    });
    action("getReadme", {
        async invoke({ repo, ref }) {
            const { owner, repo: name } = splitNwo(repo);
            const branch = ref || "HEAD";
            const names = ["README.md", "readme.md", "README.rst", "README.txt", "README", "docs/README.md"];
            for (const fn of names) {
                const r = await retryFetch(`https://raw.githubusercontent.com/${owner}/${name}/${branch}/${fn}`, { credentials: "omit" });
                if (r.status < 400)
                    return { repo: `${owner}/${name}`, path: fn, content: await r.text() };
            }
            throw new Error(`README not found in ${owner}/${name}`);
        },
    });

});
