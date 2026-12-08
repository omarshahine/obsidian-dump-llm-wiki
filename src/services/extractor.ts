import { requestUrl } from "obsidian";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

export interface ExtractedContent {
  title: string;
  author: string | null;
  content: string;
  excerpt: string;
  hostname: string;
  publishedDate: string | null;
}

/**
 * Extracts article content from a URL using requestUrl + Readability.
 * requestUrl() bypasses CORS (critical for mobile).
 */
export async function extractFromURL(url: string): Promise<ExtractedContent> {
  const response = await requestUrl({ url, method: "GET" });
  const html = response.text;
  const hostname = new URL(url).hostname.replace("www.", "");

  // Parse HTML into a DOM using linkedom (lightweight, no browser needed)
  const { document } = parseHTML(html);

  const baseHref = document.querySelector("base[href]")?.getAttribute("href");
  let baseURL = url;
  try { baseURL = new URL(baseHref || url, url).href; } catch { /* use source */ }
  for (const anchor of document.querySelectorAll("a[href]")) {
    try { anchor.setAttribute("href", new URL(anchor.getAttribute("href")!, baseURL).href); }
    catch { /* retain malformed links */ }
  }

  for (const image of document.querySelectorAll("img, figure, source")) {
    for (const attribute of ["src", "data-src", "data-original"]) {
      const value = image.getAttribute(attribute);
      if (!value) continue;
      if (attribute === "src" && isImagePlaceholder(value)
        && ["data-src", "data-original", "data-srcset"].some(name => image.getAttribute(name))) {
        image.removeAttribute("src");
        continue;
      }
      try { image.setAttribute(attribute, new URL(value, baseURL).href); }
      catch { /* retain malformed image sources */ }
    }
    for (const attribute of ["srcset", "data-srcset"]) {
      const value = image.getAttribute(attribute);
      if (!value) continue;
      image.setAttribute(attribute, parseSrcset(value).map(candidate => {
        let source = candidate.url;
        try { source = new URL(source, baseURL).href; }
        catch { /* retain malformed image sources */ }
        return source + (candidate.descriptor ? ` ${candidate.descriptor}` : "");
      }).join(", "));
    }
  }

  // Extract with Readability
  const reader = new Readability(document as unknown as Document);
  const article = reader.parse();

  if (!article || !article.textContent) {
    // Fallback: extract text from body
    const bodyText = document.body?.textContent?.trim() || "";
    return {
      title: document.title || hostname,
      author: null,
      content: bodyText.substring(0, 10000),
      excerpt: bodyText.substring(0, 200),
      hostname,
      publishedDate: null,
    };
  }

  // Convert Readability HTML output to simple markdown-ish text
  const markdownContent = htmlToMarkdown(article.content || article.textContent, baseURL);

  return {
    title: article.title || document.title || hostname,
    author: article.byline || null,
    content: markdownContent,
    excerpt: article.excerpt || markdownContent.substring(0, 200),
    hostname,
    publishedDate: extractPublishedDate(html),
  };
}

function isImagePlaceholder(source: string): boolean {
  return /^(?:data:|about:blank|#)|(?:^|\/)(?:transparent|spacer|pixel|placeholder|loading)(?:[.-]|$)/i.test(source.trim());
}

/** Parse URL tokens before descriptors; commas inside a URL belong to that URL. */
function parseSrcset(value: string): { url: string; descriptor: string }[] {
  const candidates: { url: string; descriptor: string }[] = [];
  let position = 0;
  while (position < value.length) {
    while (position < value.length && /[\s,]/.test(value[position])) position++;
    const start = position;
    while (position < value.length && !/\s/.test(value[position])) position++;
    const token = value.slice(start, position);
    if (!token) break;
    const url = token.replace(/,+$/, "");
    let descriptor = "";
    if (!token.endsWith(",")) {
      const descriptorStart = position;
      while (position < value.length && value[position] !== ",") position++;
      descriptor = value.slice(descriptorStart, position).trim();
    }
    if (url) candidates.push({ url, descriptor });
  }
  return candidates;
}

/**
 * Simple HTML to markdown conversion for article content.
 * Not perfect, but good enough for raw source storage.
 */
function htmlToMarkdown(html: string, baseURL: string): string {
  const { document } = parseHTML(html);
  const images: string[] = [];
  let prefix = "\uE000DUMPIMAGE";
  while (document.toString().includes(prefix)) prefix += "_";
  for (const image of document.querySelectorAll("img")) {
    let src = image.getAttribute("src");
    const lazySource = image.getAttribute("data-src") || image.getAttribute("data-original")
      || parseSrcset(image.getAttribute("data-srcset") || "")[0]?.url;
    const sourceSet = parseSrcset(image.getAttribute("srcset") || "")[0]?.url;
    const placeholder = !src || isImagePlaceholder(src);
    if (placeholder) src = lazySource || sourceSet || src;

    if (!src) {
      image.replaceWith(document.createTextNode(""));
      continue;
    }
    try { src = new URL(src, baseURL).href; }
    catch { /* retain malformed image sources */ }
    const alt = (image.getAttribute("alt") || "").replace(/[\\[\]*_`]/g, "\\$&");
    const destination = src.replace(/[\\()\s<>]/g, character =>
      `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
    );
    const token = `${prefix}${images.length}\uE001`;
    images.push(`![${alt}](${destination})`);
    image.replaceWith(document.createTextNode(token));
  }

  return document.toString()
    // Headers
    .replace(/<h1[^>]*>(.*?)<\/h1>/gi, "# $1\n\n")
    .replace(/<h2[^>]*>(.*?)<\/h2>/gi, "## $1\n\n")
    .replace(/<h3[^>]*>(.*?)<\/h3>/gi, "### $1\n\n")
    .replace(/<h4[^>]*>(.*?)<\/h4>/gi, "#### $1\n\n")
    // Paragraphs and line breaks
    .replace(/<p[^>]*>/gi, "\n\n")
    .replace(/<\/p>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    // Bold and italic
    .replace(/<(strong|b)[^>]*>(.*?)<\/\1>/gi, "**$2**")
    .replace(/<(em|i)[^>]*>(.*?)<\/\1>/gi, "*$2*")
    // Links
    .replace(/<a[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, "[$2]($1)")
    // Lists
    .replace(/<li[^>]*>(.*?)<\/li>/gi, "- $1\n")
    .replace(/<\/?[uo]l[^>]*>/gi, "\n")
    // Code
    .replace(/<code[^>]*>(.*?)<\/code>/gi, "`$1`")
    .replace(/<pre[^>]*>(.*?)<\/pre>/gis, "```\n$1\n```\n")
    // Blockquotes
    .replace(/<blockquote[^>]*>(.*?)<\/blockquote>/gis, (_, content: string) =>
      content
        .split("\n")
        .map((l: string) => `> ${l}`)
        .join("\n")
    )
    // Strip remaining tags
    .replace(/<[^>]+>/g, "")
    // Clean up entities
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    // Clean up whitespace
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    // Restore image Markdown only after HTML cleanup, so alt text stays literal.
    .replace(new RegExp(`${prefix}(\\d+)\uE001`, "g"), (_, index: string) => images[Number(index)]);
}

/**
 * Try to extract a published date from common meta tags.
 */
function extractPublishedDate(html: string): string | null {
  const patterns = [
    /property="article:published_time"\s+content="([^"]+)"/i,
    /name="date"\s+content="([^"]+)"/i,
    /name="DC\.date"\s+content="([^"]+)"/i,
    /datePublished['"]\s*:\s*['"]([\d-T:]+)/i,
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) {
      const date = match[1].split("T")[0];
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
    }
  }

  return null;
}
