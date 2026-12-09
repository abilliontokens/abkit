/*
 * Copyright (c) 2026 Stencil Labs, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

// `tab.extract("markdown" | "text", {selector?, outline?, filter?})`: the page's readable content, worked out in the
// page's isolated world from its current DOM. Readability (pi-utils' reimplementation of @mozilla/readability's used
// surface, readability/readability.ts) isolates an article; extract uses it only if it covers most of the visible
// page text. Markdown follows omp's renderHtml conventions (CommonMark with GFM tables and strikethrough, `- `
// bullets, `**`/`*` emphasis, `* * *` rules, fenced code with its language, heading permalinks and decorative images
// dropped, hidden elements dropped by their attributes).

(function () {
"use strict";

const lib = globalThis.__abhost.lib;
const { ToolError } = lib;

/** Page function `(format, options)` → `{ content }`, `{ pdf: true }`, `{ empty: true }` or `{ error }`. */
lib.READABLE_SOURCE = String(function (format, options) {
    if (/^(?:application|text)\/pdf$/.test(document.contentType))
        return { pdf: true };

    // ─── Readability ───

    const UNLIKELY = /-ad-|ai2html|banner|breadcrumbs|comment|community|combx|disqus|extra|footer|gdpr|header|legends|menu|related|remark|replies|rss|shoutbox|sidebar|skyscraper|social|sponsor|supplemental|ad-break|agegate|pagination|pager|popup/i;
    const POSSIBLE = /and|article|body|column|content|main|shadow/i;
    const POSITIVE = /article|body|content|entry|hentry|h-entry|main|page|pagination|post|text|blog|story/i;
    const NEGATIVE = /-ad-|hidden|^hid$| hid$| hid |^hid |banner|comment|com-|contact|footer|gdpr|masthead|media|meta|outbrain|promo|related|scroll|share|shoutbox|sidebar|skyscraper|sponsor|shopping|tags|widget/i;
    const BYLINE = /byline|author|dateline|writtenby|p-author/i;
    const SCORE_TAGS = new Set(["SECTION", "H2", "H3", "H4", "H5", "H6", "P", "TD", "PRE"]);
    const DROP_TAGS = [
      "form",
      "fieldset",
      "object",
      "embed",
      "footer",
      "link",
      "aside",
      "iframe",
      "input",
      "textarea",
      "select",
      "button"
    ];
    const UNLIKELY_ROLES = new Set(["menu", "menubar", "complementary", "navigation", "alert", "alertdialog", "dialog"]);
    const ARTICLE_TYPES = /^(?:Article|AdvertiserContentArticle|NewsArticle|AnalysisNewsArticle|OpinionNewsArticle|ReportageNewsArticle|ReviewNewsArticle|Report|ScholarlyArticle|MedicalScholarlyArticle|SocialMediaPosting|BlogPosting|LiveBlogPosting|DiscussionForumPosting|TechArticle|APIReference)$/;
    const NORMALIZE = /\s{2,}/g;
    const ELEMENT_NODE = 1;
    const TEXT_NODE = 3;
    const CDATA_SECTION_NODE = 4;
    function elements(collection) {
      return Array.from(collection);
    }
    function descendants(root) {
      const result = [];
      const pending = elements(root.children).reverse();
      while (pending.length) {
        const node = pending.pop();
        if (!node)
          continue;
        result.push(node);
        const children = elements(node.children);
        for (let index = children.length - 1;index >= 0; index--)
          pending.push(children[index]);
      }
      return result;
    }
    function text(node) {
      return (node.textContent ?? "").trim().replace(NORMALIZE, " ");
    }
    function matchLabel(node) {
      return `${typeof node.className === "string" ? node.className : ""} ${node.id ?? ""}`;
    }
    function classWeight(node) {
      const label = matchLabel(node);
      return (POSITIVE.test(label) ? 25 : 0) - (NEGATIVE.test(label) ? 25 : 0);
    }
    function initialScore(node) {
      let score = classWeight(node);
      switch (node.tagName) {
        case "DIV":
          score += 5;
          break;
        case "PRE":
        case "TD":
        case "BLOCKQUOTE":
          score += 3;
          break;
        case "ADDRESS":
        case "OL":
        case "UL":
        case "DL":
        case "DD":
        case "DT":
        case "LI":
        case "FORM":
          score -= 3;
          break;
        case "H1":
        case "H2":
        case "H3":
        case "H4":
        case "H5":
        case "H6":
        case "TH":
          score -= 5;
          break;
      }
      return score;
    }
    function linkDensity(node) {
      const total = text(node).length;
      if (!total)
        return 0;
      let linked = 0;
      for (const link of elements(node.getElementsByTagName("a"))) {
        linked += text(link).length * ((link.getAttribute("href") ?? "").startsWith("#") ? 0.3 : 1);
      }
      return linked / total;
    }
    function isSpace(code) {
      if (code <= 32)
        return code === 32 || code >= 9 && code <= 13;
      if (code < 160)
        return false;
      return code === 160 || code === 5760 || code >= 8192 && code <= 8202 || code === 8232 || code === 8233 || code === 8239 || code === 8287 || code === 12288 || code === 65279;
    }
    function isSeparator(code) {
      return code === 44 || code === 1548 || code === 65104 || code === 65040 || code === 65041 || code === 11841 || code === 11828 || code === 11826 || code === 65292;
    }
    const SEPARATORS = /[\u002c\u060c\ufe50\ufe10\ufe11\u2e41\u2e34\u2e32\uff0c]/;
    const BLANK = 1;
    const LEADING_SPACE = 2;
    const TRAILING_SPACE = 4;

    class TextRun {
      length = 0;
      flags = BLANK;
      commas = 0;
      separators = 0;
      reset() {
        this.length = 0;
        this.flags = BLANK;
        this.commas = 0;
        this.separators = 0;
      }
      append(length, flags, commas, separators) {
        this.commas += commas;
        this.separators += separators;
        if (flags & BLANK) {
          if (flags & LEADING_SPACE)
            this.flags |= this.flags & BLANK ? LEADING_SPACE | TRAILING_SPACE : TRAILING_SPACE;
          return;
        }
        if (this.flags & BLANK) {
          this.length = length;
          this.flags = this.flags & LEADING_SPACE | flags;
          return;
        }
        if (this.flags & TRAILING_SPACE || flags & LEADING_SPACE)
          this.length++;
        this.length += length;
        this.flags = this.flags & LEADING_SPACE | flags & TRAILING_SPACE;
      }
      appendText(value) {
        if (!value)
          return;
        let length = 0;
        let commas = 0;
        let separators = 0;
        let seen = false;
        let gap = false;
        for (let index = 0;index < value.length; index++) {
          const code = value.charCodeAt(index);
          if (isSpace(code)) {
            if (seen)
              gap = true;
            continue;
          }
          if (gap) {
            length++;
            gap = false;
          }
          length++;
          seen = true;
          if (isSeparator(code)) {
            separators++;
            if (code === 44)
              commas++;
          }
        }
        const flags = seen ? (isSpace(value.charCodeAt(0)) ? LEADING_SPACE : 0) | (gap ? TRAILING_SPACE : 0) : BLANK | LEADING_SPACE | TRAILING_SPACE;
        this.append(length, flags, commas, separators);
      }
    }
    function isTag(node, upper, lower) {
      return node.tagName === upper || node.tagName === lower;
    }

    class SubtreeStats {
      #countsAsText;
      #index = new Map;
      #length = [];
      #flags = [];
      #commas = [];
      #separators = [];
      #paragraphs = [];
      #images = [];
      #inputs = [];
      #linkStart = [];
      #linkEnd = [];
      #links = [];
      constructor(countsAsText) {
        this.#countsAsText = countsAsText;
      }
      length(node) {
        const index = this.#at(node);
        return index < 0 ? text(node).length : this.#length[index];
      }
      blank(node) {
        const index = this.#at(node);
        return index < 0 ? !text(node) : (this.#flags[index] & BLANK) !== 0;
      }
      commas(node) {
        const index = this.#at(node);
        return index < 0 ? text(node).split(",").length - 1 : this.#commas[index];
      }
      separators(node) {
        const index = this.#at(node);
        return index < 0 ? text(node).split(SEPARATORS).length - 1 : this.#separators[index];
      }
      paragraphs(node) {
        const index = this.#at(node);
        return index < 0 ? node.getElementsByTagName("p").length : this.#paragraphs[index];
      }
      images(node) {
        const index = this.#at(node);
        return index < 0 ? node.getElementsByTagName("img").length : this.#images[index];
      }
      inputs(node) {
        const index = this.#at(node);
        return index < 0 ? node.getElementsByTagName("input").length : this.#inputs[index];
      }
      linkDensity(node) {
        const index = this.#at(node);
        if (index < 0)
          return linkDensity(node);
        const total = this.#length[index];
        if (!total)
          return 0;
        let linked = 0;
        for (let link = this.#linkStart[index];link < this.#linkEnd[index]; link++)
          linked += this.#links[link];
        return linked / total;
      }
      #at(node) {
        const index = this.#index.get(node);
        if (index !== undefined)
          return index;
        if (node.nodeType !== ELEMENT_NODE)
          return -1;
        let root = node;
        while (root.parentNode?.nodeType === ELEMENT_NODE)
          root = root.parentNode;
        this.#measure(root);
        return this.#index.get(node) ?? -1;
      }
      #measure(root) {
        const first = this.#length.length;
        const order = [];
        const anchors = [];
        const pending = [root];
        while (pending.length) {
          const node = pending.pop();
          if (!node)
            continue;
          this.#index.set(node, first + order.length);
          order.push(node);
          if (isTag(node, "A", "a"))
            anchors.push(node);
          this.#linkStart.push(this.#links.length + anchors.length);
          this.#linkEnd.push(0);
          this.#length.push(0);
          this.#flags.push(0);
          this.#commas.push(0);
          this.#separators.push(0);
          this.#paragraphs.push(0);
          this.#images.push(0);
          this.#inputs.push(0);
          const children = node.childNodes;
          for (let child = children.length - 1;child >= 0; child--) {
            if (children[child].nodeType === ELEMENT_NODE)
              pending.push(children[child]);
          }
        }
        const run = new TextRun;
        for (let offset = order.length - 1;offset >= 0; offset--) {
          const node = order[offset];
          const index = first + offset;
          const children = node.childNodes;
          const leaf = !children.length || isTag(node, "TEMPLATE", "template");
          run.reset();
          if (leaf)
            run.appendText(node.textContent ?? "");
          let paragraphs = 0;
          let images = 0;
          let inputs = 0;
          let linkEnd = this.#linkStart[index];
          for (let child = 0;child < children.length; child++) {
            const childNode = children[child];
            if (childNode.nodeType !== ELEMENT_NODE) {
              if (!leaf && this.#countsAsText(childNode))
                run.appendText(childNode.textContent ?? "");
              continue;
            }
            const element = childNode;
            const at = this.#index.get(element) ?? -1;
            if (!leaf)
              run.append(this.#length[at], this.#flags[at], this.#commas[at], this.#separators[at]);
            paragraphs += this.#paragraphs[at] + (isTag(element, "P", "p") ? 1 : 0);
            images += this.#images[at] + (isTag(element, "IMG", "img") ? 1 : 0);
            inputs += this.#inputs[at] + (isTag(element, "INPUT", "input") ? 1 : 0);
            linkEnd = this.#linkEnd[at];
          }
          this.#length[index] = run.length;
          this.#flags[index] = run.flags;
          this.#commas[index] = run.commas;
          this.#separators[index] = run.separators;
          this.#paragraphs[index] = paragraphs;
          this.#images[index] = images;
          this.#inputs[index] = inputs;
          this.#linkEnd[index] = linkEnd;
        }
        for (const anchor of anchors) {
          const length = this.#length[this.#index.get(anchor) ?? -1];
          this.#links.push(length * ((anchor.getAttribute("href") ?? "").startsWith("#") ? 0.3 : 1));
        }
      }
    }
    function visible(node) {
      const style = node.getAttribute("style")?.toLowerCase() ?? "";
      return !node.hasAttribute("hidden") && node.getAttribute("aria-hidden") !== "true" && !/display\s*:\s*none|visibility\s*:\s*hidden/.test(style);
    }
    function removeAll(root, tags) {
      const container = root;
      for (const tag of tags) {
        for (const node of elements(container.getElementsByTagName(tag)))
          node.remove();
      }
    }
    function replaceChildren(parent, children) {
      if (parent.replaceChildren)
        parent.replaceChildren();
      else
        while (parent.firstChild)
          parent.firstChild.remove();
      for (const child of children)
        parent.appendChild(child);
    }
    function moveChildren(from, to) {
      if (!from.replaceChildren) {
        while (from.firstChild)
          to.appendChild(from.firstChild);
        return;
      }
      const children = Array.from(from.childNodes);
      from.replaceChildren();
      for (const child of children)
        to.appendChild(child);
    }
    function entityDecode(value) {
      if (!value)
        return value;
      const named = { quot: '"', amp: "&", apos: "'", lt: "<", gt: ">" };
      return value.replace(/&(quot|amp|apos|lt|gt);/g, (_, name) => named[name] ?? "").replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (_, hex, decimal) => {
        const value = Number.parseInt(hex ?? decimal ?? "0", hex ? 16 : 10);
        return String.fromCodePoint(value === 0 || value > 1114111 || value >= 55296 && value <= 57343 ? 65533 : value);
      });
    }
    function titleFromDocument(document) {
      const titleElement = elements(document.getElementsByTagName("title"))[0];
      const original = typeof document.title === "string" ? document.title.trim() : titleElement ? text(titleElement) : "";
      let title = original;
      const separators = [...original.matchAll(/ [|\\/>»-] /g)];
      if (separators.length) {
        title = original.slice(0, separators.at(-1)?.index);
        if (title.trim().split(/\s+/).length < 3)
          title = original.replace(/^[^|\\/>»-]*[|\\/>»-]/, "");
      } else if (title.includes(": ")) {
        const matchingHeading = elements(document.querySelectorAll("h1, h2")).some((node) => text(node) === title);
        if (!matchingHeading) {
          const suffix = original.slice(original.lastIndexOf(":") + 1);
          title = suffix.trim().split(/\s+/).length < 3 ? original.slice(original.indexOf(":") + 1) : suffix;
        }
      } else if (title.length > 150 || title.length < 15) {
        const headings = elements(document.getElementsByTagName("h1"));
        if (headings.length === 1)
          title = text(headings[0]);
      }
      title = title.trim().replace(NORMALIZE, " ");
      if (title.split(/\s+/).length <= 4)
        return original;
      return title;
    }
    function jsonLdMetadata(document) {
      for (const script of elements(document.getElementsByTagName("script"))) {
        if (script.getAttribute("type") !== "application/ld+json")
          continue;
        try {
          const decoded = JSON.parse((script.textContent ?? "").replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, ""));
          const records = Array.isArray(decoded) ? decoded : [decoded];
          for (const candidate of records) {
            if (!candidate || typeof candidate !== "object")
              continue;
            const record = candidate;
            if (typeof record["@type"] !== "string" || !ARTICLE_TYPES.test(record["@type"]))
              continue;
            const author = record.author;
            let byline;
            if (author && typeof author === "object" && !Array.isArray(author)) {
              const name = author.name;
              if (typeof name === "string")
                byline = name.trim();
            } else if (Array.isArray(author)) {
              const names = author.flatMap((item) => {
                if (!item || typeof item !== "object")
                  return [];
                const name = item.name;
                return typeof name === "string" ? [name.trim()] : [];
              });
              if (names.length)
                byline = names.join(", ");
            }
            const publisher = record.publisher;
            const publisherName = publisher && typeof publisher === "object" ? publisher.name : undefined;
            return {
              title: typeof record.name === "string" ? record.name.trim() : typeof record.headline === "string" ? record.headline.trim() : undefined,
              byline,
              excerpt: typeof record.description === "string" ? record.description.trim() : undefined,
              siteName: typeof publisherName === "string" ? publisherName.trim() : undefined,
              publishedTime: typeof record.datePublished === "string" ? record.datePublished.trim() : undefined
            };
          }
        } catch {}
      }
      return {};
    }
    function metadataFromDocument(document, jsonLd) {
      const values = new Map;
      for (const meta of elements(document.getElementsByTagName("meta"))) {
        const content = meta.getAttribute("content")?.trim();
        if (!content)
          continue;
        const property = meta.getAttribute("property")?.toLowerCase().replace(/\s/g, "");
        const name = meta.getAttribute("name")?.toLowerCase().replace(/\s/g, "").replace(/\./g, ":");
        if (property && /^(?:article|dc|dcterm|og|twitter):(?:author|creator|description|published_time|title|site_name)$/.test(property))
          values.set(property, content);
        else if (name && /^(?:(?:dc|dcterm|og|twitter|parsely|weibo:(?:article|webpage))[-:]?)?(?:author|creator|pub-date|description|title|site_name)$/.test(name))
          values.set(name, content);
      }
      const articleAuthor = values.get("article:author");
      const result = {
        title: jsonLd.title ?? values.get("dc:title") ?? values.get("dcterm:title") ?? values.get("og:title") ?? values.get("title") ?? values.get("twitter:title") ?? titleFromDocument(document),
        byline: jsonLd.byline ?? values.get("dc:creator") ?? values.get("dcterm:creator") ?? values.get("author") ?? values.get("parsely-author") ?? (articleAuthor && !/^https?:\/\//.test(articleAuthor) ? articleAuthor : undefined),
        excerpt: jsonLd.excerpt ?? values.get("dc:description") ?? values.get("dcterm:description") ?? values.get("og:description") ?? values.get("description") ?? values.get("twitter:description"),
        siteName: jsonLd.siteName ?? values.get("og:site_name"),
        publishedTime: jsonLd.publishedTime ?? values.get("article:published_time") ?? values.get("parsely-pub-date") ?? null
      };
      return {
        title: entityDecode(result.title) ?? undefined,
        byline: entityDecode(result.byline) ?? undefined,
        excerpt: entityDecode(result.excerpt) ?? undefined,
        siteName: entityDecode(result.siteName) ?? undefined,
        publishedTime: entityDecode(result.publishedTime)
      };
    }

    class Readability {
      #document;
      #options;
      #scores = new Map;
      #byline;
      #lang = null;
      #textByNodeType = new Map;
      constructor(document, options = {}) {
        this.#document = document;
        this.#options = options;
      }
      parse() {
        const documentElement = this.#document.documentElement;
        if (!documentElement)
          return null;
        const max = this.#options.maxElemsToParse ?? 0;
        if (max > 0) {
          const count = descendants(documentElement).length + 1;
          if (count > max)
            throw new Error(`Aborting parsing document; ${count} elements found`);
        }
        const jsonLd = this.#options.disableJSONLD ? {} : jsonLdMetadata(this.#document);
        const metadata = metadataFromDocument(this.#document, jsonLd);
        removeAll(this.#document, ["script", "style"]);
        const body = this.#document.body;
        if (!body)
          return null;
        const pristine = Array.from(body.childNodes, (node) => node.cloneNode(true));
        const attempts = [];
        for (const mode of [0, 1, 2, 3]) {
          if (mode)
            replaceChildren(body, mode === 3 ? pristine : pristine.map((node) => node.cloneNode(true)));
          this.#scores.clear();
          this.#byline = undefined;
          const attempt = this.#extract(body, documentElement, metadata.title ?? "", mode);
          if (attempt)
            attempts.push(attempt);
          if (attempt && attempt.length >= (this.#options.charThreshold || 500))
            break;
        }
        attempts.sort((left, right) => right.length - left.length);
        const best = attempts[0];
        if (!best?.length)
          return null;
        if (!metadata.excerpt) {
          const firstParagraph = elements(best.element.getElementsByTagName("p"))[0];
          if (firstParagraph)
            metadata.excerpt = (firstParagraph.textContent ?? "").trim();
        }
        const contentText = best.element.textContent ?? "";
        const serializer = this.#options.serializer ?? ((node) => node.innerHTML);
        return {
          title: metadata.title,
          byline: metadata.byline ?? this.#byline,
          dir: best.dir,
          lang: this.#lang,
          content: serializer(best.element),
          textContent: contentText,
          length: contentText.length,
          excerpt: metadata.excerpt,
          siteName: metadata.siteName,
          publishedTime: metadata.publishedTime
        };
      }
      #extract(body, documentElement, articleTitle, mode) {
        this.#lang = documentElement.getAttribute("lang");
        const stripUnlikely = mode === 0;
        const weightClasses = mode < 2;
        const all = [documentElement, ...descendants(documentElement)];
        const scored = [];
        let titleRemoved = false;
        for (const node of all) {
          if (node === documentElement || node.tagName === "BODY")
            continue;
          const label = matchLabel(node);
          if (!visible(node) || node.getAttribute("aria-modal") === "true" && node.getAttribute("role") === "dialog") {
            node.remove();
            continue;
          }
          if (!this.#byline) {
            const byline = this.#bylineText(node, label);
            if (byline) {
              this.#byline = byline;
              node.remove();
              continue;
            }
          }
          if (!titleRemoved && /^(?:H1|H2)$/.test(node.tagName) && this.#similar(articleTitle, text(node)) > 0.75) {
            titleRemoved = true;
            node.remove();
            continue;
          }
          if (stripUnlikely && UNLIKELY.test(label) && !POSSIBLE.test(label) || UNLIKELY_ROLES.has(node.getAttribute("role") ?? "")) {
            node.remove();
            continue;
          }
          if (SCORE_TAGS.has(node.tagName))
            scored.push(node);
        }
        const stats = new SubtreeStats(this.#countsAsText);
        for (const paragraph of scored)
          this.#scoreParagraph(paragraph, weightClasses, stats);
        let top;
        let topScore = Number.NEGATIVE_INFINITY;
        for (const [candidate, raw] of this.#scores) {
          if (candidate.tagName === "BODY" || candidate.tagName === "HTML")
            continue;
          const score = raw * (1 - stats.linkDensity(candidate));
          this.#scores.set(candidate, score);
          if (score > topScore) {
            top = candidate;
            topScore = score;
          }
        }
        if (!top || top.tagName === "BODY")
          top = body;
        while (top.parentNode && top.parentNode.tagName !== "BODY" && top.parentNode.children.length === 1)
          top = top.parentNode;
        const parent = top.parentNode;
        const article = this.#document.createElement("DIV");
        const siblings = parent ? elements(parent.children) : [top];
        const threshold = Math.max(10, (this.#scores.get(top) ?? topScore) * 0.2);
        for (const sibling of siblings) {
          const siblingLength = stats.length(sibling);
          const sameClassBonus = sibling.className && sibling.className === top.className ? (this.#scores.get(top) ?? 0) * 0.2 : 0;
          const include = sibling === top || (this.#scores.get(sibling) ?? 0) + sameClassBonus >= threshold || sibling.tagName === "P" && (siblingLength > 80 && stats.linkDensity(sibling) < 0.25 || siblingLength > 0 && siblingLength < 80 && stats.linkDensity(sibling) === 0 && /\.(?: |$)/.test(text(sibling)));
          if (!include)
            continue;
          if (["DIV", "ARTICLE", "SECTION", "P", "OL", "UL"].includes(sibling.tagName)) {
            article.appendChild(sibling);
            continue;
          }
          const replacement = this.#document.createElement("DIV");
          for (const attribute of Array.from(sibling.attributes))
            replacement.setAttribute(attribute.name, attribute.value);
          moveChildren(sibling, replacement);
          article.appendChild(replacement);
        }
        this.#clean(article, mode < 3);
        const page = this.#document.createElement("DIV");
        page.id = "readability-page-1";
        page.className = "page";
        moveChildren(article, page);
        article.appendChild(page);
        const content = text(article);
        let dir;
        let ancestor = top;
        while (ancestor) {
          if (ancestor.getAttribute) {
            dir = ancestor.getAttribute("dir");
            if (dir)
              break;
          }
          ancestor = ancestor.parentNode;
        }
        return { element: article, length: content.length, dir };
      }
      #scoreParagraph(node, weightClasses, stats) {
        const length = stats.length(node);
        if (length < 25)
          return;
        const score = 1 + (stats.separators(node) + 1) + Math.min(Math.floor(length / 100), 3);
        let ancestor = node.parentNode;
        for (let level = 0;ancestor && level < 5; level++, ancestor = ancestor.parentNode) {
          const element = ancestor;
          if (!element.tagName || !element.parentNode || !element.parentNode.tagName)
            continue;
          const baseline = this.#scores.get(element) ?? initialScore(element) - (weightClasses ? 0 : classWeight(element));
          const divisor = level === 0 ? 1 : level === 1 ? 2 : level * 3;
          this.#scores.set(element, baseline + score / divisor);
        }
      }
      #clean(root, conditional) {
        removeAll(root, DROP_TAGS);
        for (const heading of elements(root.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
          if (classWeight(heading) < 0 || linkDensity(heading) > 0.33)
            heading.remove();
        }
        if (conditional) {
          const stats = new SubtreeStats(this.#countsAsText);
          for (const node of elements(root.querySelectorAll("table, ul, div"))) {
            if (node === root)
              continue;
            const paragraphs = stats.paragraphs(node);
            const images = stats.images(node);
            if (classWeight(node) < 0 || stats.blank(node) && !images || stats.commas(node) + 1 < 10 && (images > paragraphs && paragraphs > 0 || stats.inputs(node) > Math.floor(paragraphs / 3) || stats.linkDensity(node) > 0.5))
              node.remove();
          }
        }
        for (const paragraph of elements(root.getElementsByTagName("p"))) {
          if (!text(paragraph) && !paragraph.querySelector("img, embed, object, iframe"))
            paragraph.remove();
        }
        for (const node of [root, ...descendants(root)]) {
          if (!this.#options.keepClasses) {
            const preserved = (this.#options.classesToPreserve ?? []).filter((name) => node.className.split(/\s+/).includes(name));
            if (node.id === "readability-page-1")
              preserved.unshift("page");
            if (preserved.length)
              node.className = [...new Set(preserved)].join(" ");
            else
              node.removeAttribute("class");
          }
          for (const attr of [
            "style",
            "align",
            "background",
            "bgcolor",
            "border",
            "cellpadding",
            "cellspacing",
            "frame",
            "hspace",
            "rules",
            "valign",
            "vspace"
          ])
            node.removeAttribute(attr);
        }
      }
      #bylineText(node, label) {
        if (node.getAttribute("rel") !== "author" && !(node.getAttribute("itemprop") ?? "").includes("author") && !BYLINE.test(label))
          return;
        const value = text(node);
        return value.length > 0 && value.length < 100 ? value : undefined;
      }
      #countsAsText = (node) => {
        if (node.nodeType === TEXT_NODE || node.nodeType === CDATA_SECTION_NODE)
          return true;
        const value = node.textContent;
        if (!value)
          return false;
        let counts = this.#textByNodeType.get(node.nodeType);
        if (counts === undefined) {
          const probe = this.#document.createElement("DIV");
          probe.appendChild(node.cloneNode(false));
          counts = probe.textContent === value;
          this.#textByNodeType.set(node.nodeType, counts);
        }
        return counts;
      };
      #similar(left, right) {
        const leftTokens = left.toLowerCase().split(/\W+/).filter(Boolean);
        const rightTokens = right.toLowerCase().split(/\W+/).filter(Boolean);
        if (!leftTokens.length || !rightTokens.length)
          return 0;
        const unmatched = rightTokens.filter((token) => !leftTokens.includes(token));
        return 1 - unmatched.join(" ").length / rightTokens.join(" ").length;
      }
    }

    // ─── Rendering (omp's renderHtml conventions: CommonMark with GFM tables and strikethrough) ───

    const BLOCK_TAG_NAMES = "ADDRESS ARTICLE ASIDE BLOCKQUOTE CAPTION DD DETAILS DIALOG DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION SUMMARY TABLE TR UL";
    const BLOCK_TAGS = new Set(BLOCK_TAG_NAMES.split(" "));
    const PREFORMATTED = new Set(["PRE", "XMP", "LISTING", "PLAINTEXT"]);
    const MARKDOWN_BLOCKS = new Set([...BLOCK_TAGS, ...PREFORMATTED, "TBODY", "THEAD", "TFOOT", "TD", "TH", "MENU", "DIR", "CENTER", "HGROUP", "SEARCH", "LEGEND", "NOSCRIPT"]);
    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
    const NEVER_RENDERED = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK", "SVG", "CANVAS", "IFRAME", "OBJECT", "EMBED", "INPUT", "SELECT", "TEXTAREA", "OPTION", "DATALIST", "MAP", "AUDIO", "VIDEO", "SOURCE", "TRACK", "DIALOG"]);
    const HTML_SPACE = /[ \t\n\r\f]+/g;
    const INVISIBLE = /[\u200B\u2060\uFEFF]/g;
    const trimSpace = text => text.replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, "");

    /** Hidden by its own attributes, as renderHtml's `hidden: "drop"` judges it. */
    function isHidden(el) {
        if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden")?.trim().toLowerCase() === "true")
            return true;
        const style = el.getAttribute("style");
        if (!style)
            return false;
        for (const declaration of style.split(";")) {
            const colon = declaration.indexOf(":");
            if (colon < 0)
                continue;
            const property = declaration.slice(0, colon).trim().toLowerCase();
            const value = declaration.slice(colon + 1).split("!", 1)[0].trim().toLowerCase();
            if ((property === "display" && value === "none") || (property === "visibility" && value === "hidden"))
                return true;
        }
        return false;
    }

    /** Text of a subtree with line breaks at block boundaries, as `innerText` gives it (readable.ts `blockText`). */
    function blockText(root) {
        if (SKIP_TAGS.has(root.tagName.toUpperCase()))
            return (root.textContent ?? "").trimEnd();
        const parts = [];
        let pendingBreaks = 0;
        let cellsInRow = 0;
        const append = text => {
            if (pendingBreaks > 0) {
                while (parts.length > 0) {
                    const last = parts[parts.length - 1].replace(/[ \t]+$/, "");
                    if (last) {
                        parts[parts.length - 1] = last;
                        parts.push("\n".repeat(pendingBreaks));
                        break;
                    }
                    parts.pop();
                }
                pendingBreaks = 0;
            }
            parts.push(text);
        };
        const walk = (node, pre) => {
            if (node.nodeType === TEXT_NODE) {
                let text = node.textContent ?? "";
                if (!pre) {
                    text = text.replace(/[ \t\n\r\f]+/g, " ");
                    const last = parts[parts.length - 1];
                    if (pendingBreaks > 0 || !last || " \n\t".includes(last.at(-1)))
                        text = text.replace(/^ /, "");
                }
                if (text)
                    append(text);
                return;
            }
            if (node.nodeType !== ELEMENT_NODE)
                return;
            const tag = node.tagName.toUpperCase();
            if (node !== root && (SKIP_TAGS.has(tag) || isHidden(node)))
                return;
            if (tag === "BR") {
                if (parts.length > 0)
                    pendingBreaks++;
                return;
            }
            if (tag === "TR")
                cellsInRow = 0;
            if (tag === "TD" || tag === "TH") {
                if (cellsInRow > 0)
                    append("\t");
                cellsInRow++;
            }
            const breaks = tag === "P" ? 2 : BLOCK_TAGS.has(tag) ? 1 : 0;
            pendingBreaks = Math.max(pendingBreaks, breaks);
            const closedDetails = node !== root && tag === "DETAILS" && !node.hasAttribute("open");
            let summary = false;
            for (const child of node.childNodes) {
                if (closedDetails) {
                    const isSummary = !summary && child.nodeType === ELEMENT_NODE && child.tagName.toUpperCase() === "SUMMARY";
                    if (!isSummary)
                        continue;
                    summary = true;
                }
                walk(child, pre || tag === "PRE");
            }
            pendingBreaks = Math.max(pendingBreaks, breaks);
        };
        walk(root, root.parentElement?.closest("pre") != null);
        return parts.join("").trimEnd();
    }

    // omp renders the extracted fragment without a base URL.
    function markdownTarget(value) {
        const target = trimSpace(value ?? "").replace(/[\t\n\r]/g, "");
        return !target || target === "#" || /^(?:javascript|vbscript|data):/i.test(target) ? "" : target;
    }

    function destination(target) {
        let depth = 0;
        for (const char of target) {
            if (char === "(")
                depth++;
            else if (char === ")" && --depth < 0)
                break;
        }
        if (depth === 0 && !/[ <>\p{Cc}]/u.test(target))
            return target;
        return `<${target.replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\p{Cc}/gu, "")}>`;
    }

    function escapeText(text) {
        return text.replace(/([\\`*[\]<~]|&(?=#?[a-zA-Z0-9]+;)|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}]))/gu, "\\$1");
    }

    function inlineCode(text) {
        const fence = "`".repeat(longestTicks(text) + 1);
        const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
        return `${fence}${pad}${text}${pad}${fence}`;
    }

    function codeLanguage(el, code = false) {
        const valid = value => /^[\w+#.-]{1,24}$/.test(value) && !/^(?:none|default)$/i.test(value);
        for (const token of (el.getAttribute("class") ?? "").split(HTML_SPACE)) {
            const match = /^(?:language-|lang-|highlight-source-|highlight-)(.+)$/.exec(token) ?? (code && /^tab-(.+)$/.exec(token));
            if (match && valid(match[1]))
                return match[1].toLowerCase();
        }
        for (const key of ["data-language", "data-lang", "syntax"]) {
            const value = el.getAttribute(key)?.trim();
            if (value !== undefined)
                return valid(value) ? value.toLowerCase() : "";
        }
        return "";
    }

    function permalinkClass(el) {
        return (el.getAttribute("class") ?? "").split(HTML_SPACE).some(token => /^(?:hash-link|headerlink|header-anchor|header-link|heading-anchor|heading-link|anchor|anchor-link|anchorjs-link|permalink|toc-backref)$/.test(token));
    }

    function hiddenFromMarkdown(el) {
        return NEVER_RENDERED.has(el.tagName.toUpperCase()) || isHidden(el);
    }

    function inlineChildren(node, state) {
        let text = "";
        for (const child of node.childNodes)
            text += inline(child, state);
        return text;
    }

    function longestTicks(text, minimum = 0) {
        for (const run of text.matchAll(/`+/g))
            minimum = Math.max(minimum, run[0].length);
        return minimum;
    }

    function visibleCode(el, preformatted, codeOnly = false) {
        let text = "";
        const separator = preformatted ? "\n" : " ";
        for (const child of el.childNodes) {
            if (child.nodeType === TEXT_NODE) {
                text += child.textContent.replace(INVISIBLE, "");
                continue;
            }
            if (child.nodeType !== ELEMENT_NODE || hiddenFromMarkdown(child))
                continue;
            const tag = child.tagName.toUpperCase();
            if (preformatted && (tag === "BUTTON" || (child.getAttribute("class") ?? "").split(HTML_SPACE).some(token => /(?:^|[-_])(?:lineno|linenos|linenumber|line-number|line-numbers-wrapper|line-numbers-rows)$/i.test(token))))
                continue;
            if (tag === "BR") {
                text += separator;
                continue;
            }
            if (codeOnly && tag !== "CODE" && !child.querySelector("code"))
                continue;
            const block = MARKDOWN_BLOCKS.has(tag);
            if (block && text && !text.endsWith(separator))
                text += separator;
            text += visibleCode(child, preformatted, codeOnly && tag !== "CODE");
            if (block && text && !text.endsWith(separator))
                text += separator;
        }
        return text;
    }

    function image(node, state) {
        const alt = trimSpace(node.getAttribute("alt") ?? "").replace(INVISIBLE, "").replace(HTML_SPACE, " ");
        if (state.plain)
            return alt ? ` ${alt} ` : "";
        let src = "";
        for (const key of ["src", "data-src", "data-original", "data-lazy-src"]) {
            src = markdownTarget(node.getAttribute(key));
            if (src)
                break;
        }
        if (src.length > 512)
            src = "";
        if (!alt) {
            // A standalone content image may be useful without alt text; a decorative one is not.
            const decoration = /\b(?:icons?|logo|avatar|emoji|sprite|badge|spacer|pixel|separator|divider|favicon)\b/i;
            if (!src || state.inlineOnly || state.cell || !/^(?:P|DIV|FIGURE|BODY|ARTICLE|SECTION|MAIN)$/.test(node.parentElement?.tagName ?? "")
                || Array.from(node.parentElement.childNodes).some(sibling => sibling !== node && (sibling.nodeType === TEXT_NODE
                    ? trimSpace(sibling.textContent) : sibling.nodeType === ELEMENT_NODE && sibling.tagName !== "BR" && !hiddenFromMarkdown(sibling)))
                || /^(?:presentation|none)$/.test(node.getAttribute("role")?.trim() ?? "")
                || decoration.test(`${node.getAttribute("class") ?? ""} ${src}`)
                || ["width", "height"].some(key => {
                    const value = node.getAttribute(key) ?? node.style.getPropertyValue(key);
                    return /^\d+(?:\.\d+)?(?:px)?$/.test(value.trim()) && Number.parseFloat(value) < 48;
                }))
                return "";
        } else if (/^(?:image|img|photo|picture|icon|logo|screenshot|graphic|thumbnail|placeholder|spacer)$/i.test(alt)
            || !/[\p{L}\p{N}]/u.test(alt) || /^(?:--|==|__|\*\*)|(?:--|==|__|\*\*)$/.test(alt) || /(?:^|[^\p{L}\p{N}])(?:separator|divider|spacer)(?=$|[^\p{L}\p{N}])/iu.test(alt)
            || /(?:^|[^\p{L}\p{N}])(?:logo|icon|avatar)[^\p{L}\p{N}]*$/iu.test(alt)
            || /^(?:\S+\.(?:png|jpe?g|gif|svg|webp|avif|bmp|ico|tiff?)|[\p{L}\p{N}-]*_[\p{L}\p{N}_-]*)$/iu.test(alt)) {
            return "";
        }
        const adjacentImage = node.previousSibling?.nodeName === "IMG" && !hiddenFromMarkdown(node.previousSibling);
        return `${adjacentImage ? " " : ""}![${escapeText(alt)}]${src ? `(${destination(src)})` : ""}`;
    }

    function inline(node, state) {
        if (node.nodeType === TEXT_NODE) {
            const text = node.textContent.replace(INVISIBLE, "").replace(HTML_SPACE, " ");
            return state.plain ? text : escapeText(text);
        }
        if (node.nodeType !== ELEMENT_NODE || hiddenFromMarkdown(node))
            return "";
        const tag = node.tagName.toUpperCase();
        const children = (options = state) => inlineChildren(node, options);
        const wrap = marker => {
            if (state.plain || (marker !== '"' && state.styles?.includes(marker)))
                return children({ ...state, inlineOnly: true });
            const inner = children({ ...state, inlineOnly: true, styles: [...(state.styles ?? []), marker] });
            const trimmed = trimSpace(inner);
            return trimmed ? inner.replace(trimmed, () => `${marker}${trimmed}${marker}`) : inner;
        };
        switch (tag) {
        case "BR":
            return state.plain || (state.inlineOnly && !state.cell) ? " " : "\n";
        case "STRONG":
        case "B":
            return state.heading ? children() : wrap("**");
        case "EM":
        case "I":
            return wrap("*");
        case "DEL":
        case "S":
        case "STRIKE":
            return wrap("~~");
        case "Q":
            return wrap('"');
        case "SUB":
        case "SUP": {
            const inner = children({ ...state, inlineOnly: true });
            const text = trimSpace(inner);
            if (!text || state.plain)
                return inner;
            const superscript = tag === "SUP";
            let script = "";
            if (/^[0-9+\-−=()]+$/.test(text)) {
                const symbols = superscript ? "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾" : "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎";
                script = text.replace(/./g, char => symbols["0123456789+-=()".indexOf(char === "−" ? "-" : char)]);
            } else if (superscript && /^[a-z]{1,3}$/.test(text) && /\d$/.test(node.previousSibling?.textContent ?? "")) {
                script = text;
            } else {
                script = `${superscript ? "^" : "_"}${text.includes(" ") ? `(${text})` : text}`;
            }
            return inner.replace(text, () => script);
        }
        case "CODE":
        case "KBD":
        case "SAMP":
        case "TT":
        case "PRE":
        case "XMP":
        case "LISTING":
        case "PLAINTEXT": {
            const text = visibleCode(node, false).replace(HTML_SPACE, " ");
            const content = trimSpace(text);
            return state.plain || !content ? text : text.replace(content, () => inlineCode(content));
        }
        case "A": {
            const href = markdownTarget(node.getAttribute("href"));
            const permalink = permalinkClass(node);
            if ((state.heading || permalink) && /^[#¶§🔗⚓¤† \t\n\r\f]*$/u.test(node.textContent.replace(INVISIBLE, ""))
                && !node.querySelector("img[alt]:not([alt=''])"))
                return "";
            if (state.plain || state.inLink || !href || (state.heading && (permalink || href.startsWith("#"))))
                return children();
            const inner = children({ ...state, inLink: true, inlineOnly: true });
            const label = trimSpace(inner);
            return label ? inner.replace(label, () => `[${label}](${destination(href)})`) : inner;
        }
        case "IMG":
            return image(node, state);
        default:
            return MARKDOWN_BLOCKS.has(tag) ? ` ${children()} ` : children();
        }
    }

    /** The paragraph text of inline content: whitespace collapsed, line breaks kept. */
    function paragraph(text, mode) {
        const lines = text.split("\n").map(line => trimSpace(line.replace(HTML_SPACE, " ")));
        while (lines.length && !lines.at(-1))
            lines.pop();
        let out = "";
        let blank = false;
        for (let line of lines) {
            if (!line) {
                blank = true;
                continue;
            }
            if (!mode)
                line = line.replace(/^([#>+=-])|^(\d{1,9})([.)])(?= |$)/, (_, first, digits, mark) => first ? `\\${first}` : `${digits}\\${mark}`);
            if (out)
                out += mode === "cell" ? "<br>" : mode ? " " : blank ? "\n\n" : "\\\n";
            out += line;
            blank = false;
        }
        return out;
    }

    function indent(text, prefix, first = prefix) {
        return text.split("\n").map((line, index) => (index === 0 ? first : line ? prefix : prefix.trimEnd()) + line).join("\n");
    }

    function renderList(el, state) {
        const ordered = el.tagName === "OL";
        const reversed = ordered && el.hasAttribute("reversed");
        const items = Array.from(el.children).filter(child => child.tagName === "LI" && !hiddenFromMarkdown(child));
        let number = listNumber(el.getAttribute("start")) ?? (reversed ? items.length : 1);
        const out = [];
        for (const item of items) {
            if (ordered)
                number = listNumber(item.getAttribute("value")) ?? number;
            const marker = ordered ? `${Math.max(0, Math.min(number, 999999999))}. ` : "- ";
            let duplicate;
            if (ordered) {
                for (const child of item.childNodes) {
                    if (child.nodeType === TEXT_NODE && trimSpace(child.textContent.replace(INVISIBLE, "")))
                        break;
                    if (child.nodeType !== ELEMENT_NODE || hiddenFromMarkdown(child))
                        continue;
                    if (!MARKDOWN_BLOCKS.has(child.tagName) && listNumber(trimSpace(child.textContent.replace(INVISIBLE, "")).replace(/[.)]$/, "")) === number)
                        duplicate = child;
                    break;
                }
                number += reversed ? -1 : 1;
            }
            const content = blocks(item, state, duplicate);
            if (!content.length)
                continue;
            const body = content.map(({ text, tight }, index) => `${index === 0 ? "" : tight ? "\n" : "\n\n"}${text}`).join("");
            out.push(indent(body, " ".repeat(marker.length), marker));
        }
        return out.join("\n");
    }

    function listNumber(text) {
        return /^[+-]?\d+$/.test(trimSpace(text ?? "")) ? Number(text) : undefined;
    }

    function nestedListIsTight(el) {
        if (!/^(?:UL|OL|MENU|DIR)$/.test(el.tagName))
            return false;
        return el.tagName !== "OL" || (listNumber(el.getAttribute("start")) ?? (el.hasAttribute("reversed")
            ? Array.from(el.children).filter(child => child.tagName === "LI" && !hiddenFromMarkdown(child)).length : 1)) === 1;
    }

    const joinBlocks = blocks => blocks.map(block => block.text).join("\n\n");

    function fenceCode(code, language = "") {
        const fence = "`".repeat(longestTicks(code, 2) + 1);
        return `${fence}${language}\n${code}\n${fence}`;
    }

    function tableSpan(cell, name) {
        const value = (cell.getAttribute(name) ?? "").trim();
        return /^\d+$/.test(value) ? Math.max(1, Math.min(Number(value), name === "colspan" ? 1000 : 65534)) : 1;
    }

    function gridTable(rows) {
        const pending = [];
        const widths = [];
        const grid = rows.map(row => {
            const slots = [];
            let column = 0;
            const empty = () => {
                if (pending[column] > 0)
                    pending[column]--;
                slots.push({ text: "", column: column++, span: 1 });
            };
            for (const cell of row) {
                while (pending[column] > 0)
                    empty();
                const span = tableSpan(cell, "colspan");
                const height = tableSpan(cell, "rowspan");
                const text = paragraph(inlineChildren(cell, { plain: true }), "inline");
                const width = Array.from(text).length;
                if (span === 1)
                    widths[column] = Math.max(widths[column] ?? 0, width);
                slots.push({ text, column, span, width });
                for (let offset = 0; offset < span; offset++)
                    pending[column + offset] = height - 1;
                column += span;
            }
            while (column < pending.length)
                empty();
            return slots;
        });
        if (!grid.some(row => row.some(slot => slot.text)))
            return "";
        const lines = grid.map(row => row.map(({ text, column, span, width = 0 }) => {
            let available = (span - 1) * 2;
            for (let offset = 0; offset < span; offset++)
                available += widths[column + offset] ?? 0;
            return text + " ".repeat(Math.max(0, available - width) + 2);
        }).join("").trimEnd());
        if (rows[0].every(cell => cell.tagName === "TH"))
            lines.splice(1, 0, Array.from({ length: pending.length }, (_, column) => "-".repeat(widths[column] ?? 0)).join("  ").trimEnd());
        return fenceCode(lines.join("\n"));
    }

    function renderTable(table, state) {
        const rows = [];
        for (const row of table.rows) {
            if (hiddenFromMarkdown(row) || (row.parentElement !== table && hiddenFromMarkdown(row.parentElement)))
                continue;
            const cells = Array.from(row.cells).filter(cell => !hiddenFromMarkdown(cell));
            if (cells.length)
                rows.push(cells);
        }
        const widths = rows.map(row => row.reduce((total, cell) => total + tableSpan(cell, "colspan"), 0));
        const columns = widths.reduce((max, width) => Math.max(max, width), 0);
        const full = row => columns >= 2 && row.length === 1
            && (tableSpan(row[0], "colspan") >= columns || row[0].getAttribute("colspan")?.trim().endsWith("%"));
        const start = rows.findIndex(row => !full(row) || row.every(cell => cell.tagName === "TH"));
        const hasBlocks = cell => {
            let paragraphs = 0;
            for (const child of cell.querySelectorAll("p,table,ul,ol,dl,menu,dir,li,dt,dd,pre,xmp,listing,plaintext,blockquote,h1,h2,h3,h4,h5,h6,hr,details,figure")) {
                if (!child.closest("[hidden], [aria-hidden=true]") && !hiddenFromMarkdown(child) && (child.tagName !== "P" || ++paragraphs > 1))
                    return true;
            }
            return false;
        };
        if (rows.some(row => row.some(hasBlocks))) {
            const first = rows.findIndex(row => !full(row));
            const properties = rows.slice(first);
            if (first >= 0 && properties.length >= 2 && properties.every(row => {
                if (row.length !== 2 || row.some(cell => tableSpan(cell, "colspan") !== 1 || tableSpan(cell, "rowspan") !== 1))
                    return false;
                const name = trimSpace(row[0].textContent);
                return name && Array.from(name).length <= 80 && !hasBlocks(row[0]) && !row[1].querySelector("table");
            })) {
                const intro = rows.slice(0, first).flatMap(row => row.map(cell => joinBlocks(blocks(cell, state))));
                return [...intro, ...properties.map(([term, definition]) => {
                    const name = boldTerm(term, state);
                    const description = joinBlocks(blocks(definition, state));
                    return description ? `${name}\n${indent(description, "  ", ": ")}` : name;
                })].filter(Boolean).join("\n\n");
            }
            return joinBlocks(blocks(table, state));
        }
        if (start < 0)
            return joinBlocks(blocks(table, state));

        let end = rows.length;
        while (end > start + 1 && full(rows[end - 1]))
            end--;
        const body = rows.slice(start, end);
        const header = rows.some(row => row.some(cell => cell.tagName === "TH"));
        const spans = body.some(row => row.some(cell => tableSpan(cell, "rowspan") > 1));
        const ragged = body.some((row, index) => !full(row) && widths[start + index] !== columns);
        if (!header && (body.length < 2 || columns < 2 || spans || ragged))
            return joinBlocks(blocks(table, state));

        let rendered;
        if (spans || ragged) {
            rendered = gridTable(body);
        } else {
            const cells = body.map(row => {
                const texts = [];
                for (const cell of row) {
                    texts.push(paragraph(inlineChildren(cell, { ...state, inlineOnly: true, cell: true }), "cell").replace(/\|/g, "\\|"));
                    for (let count = tableSpan(cell, "colspan"); count > 1; count--)
                        texts.push("");
                }
                return texts;
            }).filter((row, index) => index === 0 || row.some(Boolean));
            const keep = Array.from({ length: columns }, (_, column) => column).filter(column => cells.some(row => row[column]));
            const lines = cells.map(row => `| ${keep.map(column => row[column] ?? "").join(" | ")} |`);
            lines.splice(1, 0, `| ${keep.map(() => "---").join(" | ")} |`);
            rendered = keep.length ? lines.join("\n") : "";
        }
        const caption = table.caption && !hiddenFromMarkdown(table.caption) ? joinBlocks(blocks(table.caption, state)) : "";
        const rowBlocks = rows => rows.flatMap(row => row.map(cell => joinBlocks(blocks(cell, state))));
        return [...rowBlocks(rows.slice(0, start)), caption, rendered, ...rowBlocks(rows.slice(end))].filter(Boolean).join("\n\n");
    }

    function renderPre(el, state) {
        const descendant = el.querySelector("code");
        const code = visibleCode(el, true, !!descendant).replace(/\r\n?/g, "\n");
        const first = code.search(/[^ \t\n\r\f]/);
        if (first < 0)
            return "";
        const body = code.slice(code.lastIndexOf("\n", first) + 1).replace(/[ \t\n\r\f]+$/, "");
        return fenceCode(body, codeLanguage(el, true) || (descendant && codeLanguage(descendant, true)) || state.language);
    }

    function headingLevel(el) {
        const tag = el.tagName;
        if (/^H[1-6]$/.test(tag))
            return Number(tag[1]);
        if (el.getAttribute("role")?.trim().toLowerCase() === "heading") {
            const level = Number(el.getAttribute("aria-level"));
            return Number.isInteger(level) && level >= 1 && level <= 6 ? level : 2;
        }
        return Number(/(?:^|[ \t])(?:heading-h|md-h)([1-6])(?=$|[ \t])/.exec(el.getAttribute("class") ?? "")?.[1] ?? 0);
    }

    function linkedBlock(text, state, heading = false) {
        if (!text || !state.card?.target || (!heading && (text.startsWith("![") || !/[\p{L}\p{N}]/u.test(text))))
            return text;
        const { target } = state.card;
        state.card.target = "";
        return heading && target.startsWith("#") ? text : `[${text}](${destination(target)})`;
    }

    function boldTerm(el, state) {
        const text = paragraph(inlineChildren(el, { ...state, heading: true, inlineOnly: true, styles: ["**"] }), "inline");
        return text ? `**${text}**` : "";
    }

    /** One block element as Markdown, or "" for nothing. */
    function renderBlock(el, state) {
        const tag = el.tagName.toUpperCase();
        const level = headingLevel(el);
        if (level) {
            const text = paragraph(inlineChildren(el, { ...state, heading: true, inlineOnly: true }), "inline");
            return text ? `${"#".repeat(level)} ${linkedBlock(text.replace(/#+$/, "\\$&"), state, true)}` : "";
        }
        if (PREFORMATTED.has(tag) || (MARKDOWN_BLOCKS.has(tag)
            && (el.style?.whiteSpace === "pre" || (el.getAttribute("class") ?? "").split(HTML_SPACE).some(token => token === "whitespace-pre" || token === "hljs" || token.startsWith("hljs-")))
            && Array.from(el.childNodes).some(child => child.nodeType === TEXT_NODE && child.textContent.includes("\n"))))
            return renderPre(el, state);
        switch (tag) {
        case "A":
            return joinBlocks(blocks(el, { ...state, inLink: true, card: { target: markdownTarget(el.getAttribute("href")) } }));
        case "UL":
        case "OL":
        case "MENU":
        case "DIR":
            return renderList(el, state);
        case "BLOCKQUOTE": {
            const inner = joinBlocks(blocks(el, state));
            return inner ? indent(inner, "> ") : "";
        }
        case "HR":
            return "* * *";
        case "TABLE":
            return renderTable(el, state);
        case "DL": {
            const out = [];
            for (const child of el.children) {
                if (hiddenFromMarkdown(child))
                    continue;
                if (child.tagName === "DD") {
                    const text = joinBlocks(blocks(child, state));
                    if (text)
                        out.push(indent(text, "  ", ": "));
                } else {
                    const text = renderBlock(child, state);
                    if (text)
                        out.push(text);
                }
            }
            return out.join("\n");
        }
        case "DT":
        case "SUMMARY":
            return boldTerm(el, state);
        case "DIV": {
            const language = codeLanguage(el);
            return joinBlocks(blocks(el, language ? { ...state, language } : state));
        }
        default:
            return joinBlocks(blocks(el, state));
        }
    }

    /** The Markdown blocks of an element's children; inline runs between blocks become paragraphs. */
    function blocks(el, state = {}, skip) {
        const out = [];
        let run = "";
        const flush = () => {
            const text = paragraph(run);
            run = "";
            if (!text)
                return;
            if (el.tagName !== "DD" && (!/\S/.test(text) || /^[|·•‧∙/“”„"'‘’«»–—‐:-]{1,3}$/.test(text.replace(/[\\ \t\n\r\f]/g, ""))))
                return;
            out.push({ text: linkedBlock(text, state), tight: false });
        };
        for (const child of el.childNodes) {
            if (child === skip)
                continue;
            if (child.nodeType === ELEMENT_NODE) {
                const tag = child.tagName.toUpperCase();
                if (hiddenFromMarkdown(child))
                    continue;
                const card = tag === "A" && !state.inLink && Array.from(child.children).some(el => MARKDOWN_BLOCKS.has(el.tagName) || headingLevel(el));
                if (MARKDOWN_BLOCKS.has(tag) || headingLevel(child) || card) {
                    flush();
                    const text = renderBlock(child, state);
                    if (text)
                        out.push({ text, tight: nestedListIsTight(child) });
                    continue;
                }
            }
            run += inline(child, state);
        }
        flush();
        return out;
    }

    /** `root` as Markdown. */
    function toMarkdown(root) {
        return joinBlocks(blocks(root));
    }

    // ─── Extraction (readable.ts) ───

    function normalize(text) {
        return text?.trim() || undefined;
    }

    function markdownHeading(line) {
        const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
        return match ? { level: match[1].length, title: match[2] } : null;
    }

    function filterMarkdownSections(markdown, filter) {
        const needle = filter.trim().toLocaleLowerCase();
        if (!needle)
            return markdown;
        const lines = markdown.split("\n");
        const keep = new Uint8Array(lines.length);
        for (let index = 0; index < lines.length; index++) {
            const heading = markdownHeading(lines[index]);
            if (!heading || !heading.title.toLocaleLowerCase().includes(needle))
                continue;
            let end = index + 1;
            while (end < lines.length) {
                const next = markdownHeading(lines[end]);
                if (next && next.level <= heading.level)
                    break;
                end++;
            }
            keep.fill(1, index, end);
        }
        return lines.filter((_, index) => keep[index] === 1).join("\n").trim();
    }

    function preserveCodeBlocks(markdown, preserve) {
        // The writer can fence a block inside a quote or a list. A list marker on the opening line
        // becomes indentation on the closing line.
        const openings = /^((?: *(?:>|[-+*]|\d{1,9}[.)]|:) )* *)(`{3,}(?!`)|~{3,})([^\n]*)$/gm;
        let result = "";
        let end = 0;
        for (let open; (open = openings.exec(markdown));) {
            const [, prefix, fence, info] = open;
            if (fence[0] === "`" && info.includes("`"))
                continue;
            const indent = prefix.replace(/(?:[-+*]|\d{1,9}[.)]|:)(?= )/g, marker => " ".repeat(marker.length));
            const closingIndent = /^ {0,3}$/.test(indent) ? " {0,3}" : indent;
            const closing = new RegExp(`^${closingIndent}${fence[0]}{${fence.length},}[ \\t]*$`, "gm");
            const start = openings.lastIndex + 1;
            closing.lastIndex = start;
            const close = closing.exec(markdown);
            result += markdown.slice(end, open.index + prefix.length) + preserve(markdown.slice(start, close ? Math.max(start, close.index - 1) : undefined));
            openings.lastIndex = end = close ? closing.lastIndex : markdown.length;
        }
        if (end)
            markdown = result + markdown.slice(end);

        const listIndents = [];
        let blank = true;
        let inCode = false;
        return markdown.replace(/^[^\n]*$/gm, line => {
            const quote = /^(?: {0,3}> ?)+/.exec(line)?.[0] ?? "";
            const content = line.slice(quote.length);
            if (!content.trim()) {
                blank = true;
                return line;
            }
            const indent = content.search(/\S/);
            while (listIndents.at(-1) > indent)
                listIndents.pop();
            // Indentation within a list is relative to the item, and cannot start code mid-paragraph.
            const base = listIndents.at(-1) ?? 0;
            inCode = (blank || inCode) && /^(?: {4}| *\t)/.test(content.slice(base));
            blank = false;
            if (inCode)
                return quote + preserve(content);
            const marker = /^(?:[-+*]|\d{1,9}[.)]|:) +/.exec(content.slice(indent));
            if (marker)
                listIndents.push(indent + marker[0].length);
            return line;
        });
    }

    const PLAIN_TEXT_MARKUP = /\\([\\`*_[\]~<&#+>=.)\n-])|(?<![\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])|[*`~]/gu;
    function markdownToPlainText(markdown) {
        // Hide literal code from the markup pass, including code spans used as link labels.
        // The HTML parser drops NULs, so these placeholders cannot collide with rendered text.
        const code = [];
        const preserve = text => `\0${code.push(text) - 1}\0`;
        const plain = preserveCodeBlocks(markdown, preserve)
            .replace(/\\[\\`]|(`+)(?!`)([^\n]*?)(?<!`)\1(?!`)|`+/g, (match, _ticks, literal) => {
                if (literal === undefined)
                    return match;
                if (literal.startsWith(" ") && literal.endsWith(" ") && /[^ ]/.test(literal))
                    literal = literal.slice(1, -1);
                return preserve(literal);
            })
            .replace(/^#{1,6}\s+/gm, "")
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
            .replace(/^\s*[-*+]\s+/gm, "")
            .replace(PLAIN_TEXT_MARKUP, (_match, escaped) => escaped ?? "")
            .trim();
        return code.length ? plain.replace(/\0(\d+)\0/g, (_, index) => code[index]) : plain;
    }

    // Keep the main article only when it retains at least this fraction of the page's visible text tokens (omp's
    // readable.ts: articles that lost required content covered at most 84%, kept ones at least 89%).
    const MIN_ARTICLE_COVERAGE = 0.85;

    function textTokens(text) {
        return text.normalize("NFKC").toLowerCase().matchAll(/[\p{L}\p{M}\p{N}]+/gu);
    }

    function articleCoverage(pageText, articleText) {
        const counts = new Map();
        let total = 0;
        for (const [token] of textTokens(pageText)) {
            counts.set(token, (counts.get(token) ?? 0) + 1);
            total++;
        }
        if (!total)
            return 0;
        let matched = 0;
        for (const [token] of textTokens(articleText)) {
            const remaining = counts.get(token);
            if (remaining > 0) {
                counts.set(token, remaining - 1);
                matched++;
            }
        }
        return matched / total;
    }

    function toReadable(textContent, markdownContent) {
        const text = format === "text" ? textContent?.trimEnd() || undefined : normalize(textContent);
        let content = text;
        if (format === "markdown" || options.filter || options.outline) {
            content = normalize(markdownContent());
            if (content && options.filter)
                content = normalize(filterMarkdownSections(content, options.filter));
            if (content && options.outline)
                content = normalize(content.split("\n").filter(line => markdownHeading(line) !== null).join("\n"));
            if (content && format === "text" && !options.outline)
                content = markdownToPlainText(content);
        }
        return content ?? null;
    }

    const doc = new DOMParser().parseFromString(document.documentElement.outerHTML, "text/html");
    if (options.selector) {
        let selected;
        try {
            selected = doc.querySelector(options.selector);
        } catch (error) {
            return { error: `selector ${JSON.stringify(options.selector)} is not valid CSS: ${error.message}` };
        }
        if (!selected)
            return { error: `selector ${JSON.stringify(options.selector)} matched no element` };
        const text = blockText(selected);
        const result = selected.innerHTML?.trim() && text && toReadable(text, () => toMarkdown(selected));
        return result ? { content: result } : { empty: true };
    }

    const pageMarkdown = toMarkdown(doc.body);
    const pageText = markdownToPlainText(pageMarkdown);
    const article = new Readability(doc.cloneNode(true), { serializer: node => node, keepClasses: true }).parse();
    const fragment = article?.content;
    if (fragment) {
        const articleMarkdown = toMarkdown(fragment);
        const articleText = markdownToPlainText(articleMarkdown);
        if (articleText && articleCoverage(pageText, articleText) >= MIN_ARTICLE_COVERAGE) {
            const result = toReadable(format === "text" ? blockText(fragment) : undefined, () => articleMarkdown);
            return result ? { content: result } : { empty: true };
        }
    }

    const result = toReadable(pageText, () => pageMarkdown);
    return result ? { content: result } : { empty: true };
});

lib.extendTab({
    /** The main article if it holds most of the page's text, otherwise the whole visible page, as Markdown or text. */
    async extract(formatArg, optsArg) {
        const { format, opts } = lib.extractArgs(formatArg, optsArg);
        for (const key of Object.keys(opts)) {
            if (!["selector", "outline", "filter"].includes(key))
                throw new ToolError(`tab.extract() has no ${JSON.stringify(key)} option; it takes selector, outline, filter`);
        }
        const options = { selector: opts.selector, outline: opts.outline === true, filter: typeof opts.filter === "string" ? opts.filter : undefined };
        const label = `tab.extract(${JSON.stringify(format)})`;
        let answer;
        try {
            answer = await this._eval(lib.READABLE_SOURCE, [format, options], { world: "isolated", timeoutMs: this._timeouts().quickOpMs, failUnresponsive: true });
        } catch (error) {
            if (error?.kind === "js")
                throw new ToolError(`${label} failed: ${String(error.message).replace(/^\S+ browser \w+ failed \(js\): /, "")}`);
            throw error;
        }
        if (answer?.pdf)
            return await lib.extractPdf(this, label);
        if (answer?.error)
            throw new ToolError(`${label}: ${answer.error}`);
        if (typeof answer?.content !== "string" || !answer.content)
            throw new ToolError(`${label} found no readable content on ${this._state.url}`);
        return answer.content;
    },
});
})();
