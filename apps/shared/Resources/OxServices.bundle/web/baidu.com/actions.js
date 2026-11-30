window.ox.install(({ action }) => {
  action("search", {
    async invoke({ query, limit = 10, cursor }) {
      if (!query.trim()) throw new Error("Search query must not be blank");
      if (cursor) throw new Error("Baidu search does not expose continuation");
      const clean = value => String(value ?? "").replace(/\s+/g, " ").trim();
      const isBaidu = host => host === "baidu.com" || host.endsWith(".baidu.com");
      const resultURL = root => {
        let logged = null;
        try { logged = JSON.parse(root.getAttribute("data-log") ?? "null")?.mu; } catch {}
        const link = root.querySelector("h3 a[href], .c-title a[href], a.c-blocka[href], a[href]");
        for (const candidate of [root.getAttribute("mu"), logged, link?.getAttribute("href")]) {
          if (!candidate) continue;
          try {
            const url = new URL(candidate, location.origin);
            if (/^\d+\.[a-z_]+\.baidu\.com$/.test(url.hostname)) return null;
            if (/^https?:$/.test(url.protocol) && !(isBaidu(url.hostname) && url.pathname === "/s")) return url;
          } catch {}
        }
        return null;
      };
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        if (!isBaidu(location.hostname) || /captcha|wappass/.test(location.hostname + location.pathname)) throw new Error("Baidu requires human verification");
        if (document.querySelector("#seccaptcha, .vcode-body, iframe[src*='captcha']")) throw new Error("Baidu requires human verification");
        const items = [], seen = new Set();
        for (const root of document.querySelectorAll("#content_left > .result, #content_left > .c-container, #results .c-result, .c-result.result")) {
          if (root.matches("[tpl*='ad'], .ec_wise_ad, [data-tuiguang]")) continue;
          const title = clean(root.querySelector("h3, .c-title, [class*='title']")?.textContent);
          const url = resultURL(root);
          if (!title || !url || seen.has(url.href)) continue;
          seen.add(url.href);
          const snippet = clean(root.querySelector(".c-abstract, .content-right_8Zs40, [class*='abstract'], [class*='summary'], .c-span-last")?.textContent);
          items.push({ title, url: url.href, snippet: snippet || null });
          if (items.length === limit) break;
        }
        if (items.length) return { items, nextCursor: null, scope: "Public web", coverage: "unknown" };
        if (document.querySelector(".nors, #noresult, .search-no-result")) return { items: [], nextCursor: null, scope: "Public web", coverage: "complete" };
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      throw new Error("Baidu search results did not become recognizable; absence of results is unverified");
    }
  });
});
