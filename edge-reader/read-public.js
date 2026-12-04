"use strict";

const RefDeskReader = (() => {
  const readableHosts = new Set([
    "youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be",
    "x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com", "publish.twitter.com",
    "pinterest.com", "www.pinterest.com", "jp.pinterest.com", "pinterest.jp", "www.pinterest.jp", "pin.it",
    "www.autodesk.com", "help.autodesk.com", "www.adobe.com", "helpx.adobe.com",
    "www.artstation.com", "artstation.com", "motionographer.com", "www.behance.net",
    "polyhaven.com", "line-of-action.com", "tips.clip-studio.com", "www.clipstudio.net"
  ]);

  function publicUrl(value) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password || !readableHosts.has(url.hostname)) {
      throw new Error("このURLは自動読み取りの対象外です。本文・字幕を貼り付けて解析できます。");
    }
    url.hash = "";
    return url;
  }

  async function fetchPublic(url, signal) {
    const fromExtension = typeof module === "undefined";
    if (fromExtension && url.hostname === "pin.it") {
      throw new Error("Pinterestの短縮リンクを開き、アドレスバーに表示されたピンのURLを使ってください。");
    }
    for (let hop = 0; hop < 5; hop++) {
      const response = await fetch(url, {
        redirect: fromExtension ? "error" : "manual",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal,
        headers: { Accept: "text/html,application/json", "Accept-Language": "ja,en;q=0.8" }
      });
      if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
        await response.body?.cancel();
        url = publicUrl(new URL(response.headers.get("location"), url));
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("公開ページを読み取れませんでした（HTTP " + response.status + "）。");
      }
      if (!/^(text\/html|application\/(json|xhtml\+xml))\b/i.test(response.headers.get("content-type") || "")) {
        await response.body?.cancel();
        throw new Error("このURLからページの文章を取得できませんでした。");
      }
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      let text = "";
      let bytes = 0;
      try {
        while (bytes < 2_500_000) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value.subarray(0, 2_500_000 - bytes), { stream: true });
          bytes += value.length;
        }
      } finally {
        await reader.cancel();
      }
      return text + decoder.decode();
    }
    throw new Error("転送先を読み取れませんでした。");
  }

  function plain(text) {
    const named = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };
    return String(text || "")
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<[^>]*>/g, "")
      .replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (entity, key) => {
        key = key.toLowerCase();
        if (Object.hasOwn(named, key)) return named[key];
        const code = key.startsWith("#x") ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      })
      .trim();
  }

  function unquote(value) {
    if (value[0] === '"' || value[0] === "'") return value.slice(1, -1);
    return value;
  }

  function extractPage(html, source) {
    const meta = new Map();
    const tags = html.matchAll(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi);
    for (const [tag] of tags) {
      const attrs = new Map();
      for (const [, key, value] of tag.matchAll(/([\w:-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g)) {
        attrs.set(key.toLowerCase(), unquote(value));
      }
      const name = (attrs.get("property") || attrs.get("name") || attrs.get("itemprop") || "").toLowerCase();
      if (name && attrs.get("content") && !meta.has(name)) meta.set(name, plain(attrs.get("content")));
    }
    let description = meta.get("og:description") || meta.get("twitter:description") || meta.get("description") || "";
    if (source === "video") {
      const fullDescription = html.match(/"shortDescription"\s*:\s*("(?:[^"\\]|\\.)*")/)?.[1];
      if (fullDescription) {
        try {
          description = JSON.parse(fullDescription) || description;
        } catch {
          // Keep the public description in the page metadata if the JSON is incomplete.
        }
      }
    }
    const title = meta.get("og:title") || meta.get("twitter:title") || plain(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
    const main = html.match(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/i)?.[2] || "";
    const paragraphs = [...main.replace(/<(script|style|nav|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
      .matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map(([, text]) => plain(text))
      .filter(text => text.length >= 28);
    const body = source === "article" ? [...new Set(paragraphs)].join("\n") : "";
    return {
      title: title.slice(0, 160),
      description: description.slice(0, 5000),
      body: body.slice(0, 12000),
      thumbnail: (meta.get("og:image") || meta.get("twitter:image") || "").slice(0, 4096),
      scope: source === "video" ? "動画ページの公開タイトル・説明欄" : source === "pin" ? "ピンの公開タイトル・説明文" : "公開ページの本文・概要"
    };
  }

  function videoId(url) {
    const segments = url.pathname.split("/").filter(Boolean);
    const id = url.hostname === "youtu.be" ? segments[0] :
      url.searchParams.get("v") || (["shorts", "live", "embed"].includes(segments[0]) ? segments[1] : null);
    return /^[\w-]{11}$/.test(id || "") ? id : "";
  }

  async function readReference(value, read = fetchPublic) {
    const url = publicUrl(value);
    const signal = AbortSignal.timeout(11000);
    if (/(^|\.)(x|twitter)\.com$/.test(url.hostname)) {
      const post = url.pathname.match(/\/status\/(\d+)(?:\/|$)/)?.[1];
      if (!post) throw new Error("Xの個別投稿URLを入力してください。");
      const endpoint = new URL("https://publish.twitter.com/oembed");
      endpoint.searchParams.set("url", "https://twitter.com/i/status/" + post);
      endpoint.searchParams.set("omit_script", "true");
      const data = JSON.parse(await read(endpoint, signal));
      const markup = data.html?.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1];
      if (!markup) throw new Error("Xから公開の投稿本文を取得できませんでした。");
      return { title: "", body: plain(markup), scope: "Xの公開投稿本文" };
    }
    if (url.hostname === "youtu.be" || /(^|\.)youtube\.com$/.test(url.hostname)) {
      const id = videoId(url);
      if (!id) throw new Error("YouTubeの動画URLを入力してください。");
      const canonical = new URL("https://www.youtube.com/watch?v=" + id);
      const embed = new URL("https://www.youtube.com/oembed");
      embed.searchParams.set("url", canonical.href);
      embed.searchParams.set("format", "json");
      const [page, data] = await Promise.allSettled([
        read(canonical, signal).then(html => extractPage(html, "video")),
        read(embed, signal).then(text => JSON.parse(text))
      ]);
      if (page.status === "rejected" && data.status === "rejected") throw new Error("YouTubeから公開情報を取得できませんでした。");
      const result = page.value || { description: "", scope: "動画ページの公開タイトル" };
      const metadata = data.value || {};
      return {
        ...result,
        title: (metadata.title || result.title || "").replace(/\s+-\s+YouTube$/, ""),
        thumbnail: metadata.thumbnail_url || result.thumbnail || "",
        scope: result.description ? "動画ページの公開タイトル・説明欄" : "動画ページの公開タイトル"
      };
    }
    const source = /pinterest\.|^pin\.it$/.test(url.hostname) ? "pin" : "article";
    if (source === "pin" && /\/pin\/\d+/.test(url.pathname)) {
      url.hostname = "www.pinterest.com";
      url.pathname = url.pathname.match(/\/pin\/\d+/)[0] + "/";
      url.search = "";
    }
    return extractPage(await read(url, signal), source);
  }

  return { publicUrl, extractPage, readReference };
})();

if (typeof module !== "undefined") module.exports = RefDeskReader;
