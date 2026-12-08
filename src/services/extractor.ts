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
      try { image.setAttribute(attribute, new URL(value, baseURL).href); }
      catch { /* retain malformed image sources */ }
    }
    for (const attribute of ["srcset", "data-srcset"]) {
      const value = image.getAttribute(attribute);
      if (!value) continue;
      image.setAttribute(attribute, value.replace(/(\S+)(\s+[\d.]+[xw])?(\s*(?:,|$))/g,
        (match, source: string, descriptor = "", separator = "") => {
          try { return new URL(source, baseURL).href + descriptor + separator; }
          catch { return match; }
        }));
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

/**
 * Simple HTML to markdown conversion for article content.
 * Not perfect, but good enough for raw source storage.
 */
function htmlToMarkdown(html: string, baseURL: string): string {
  return html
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
    // Images
    .replace(/<img\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi, tag => {
      const { document } = parseHTML(tag);
      const image = document.querySelector("img");
      let src = image?.getAttribute("src") || image?.getAttribute("srcset")?.match(/^(\S+?)(?:\s|,|$)/)?.[1];
      if (!src) return "";
      try { src = new URL(src, baseURL).href; }
      catch { /* retain malformed image sources */ }
      const alt = (image?.getAttribute("alt") || "").replace(/[\\[\]*_`]/g, "\\$&");
      const destination = src.replace(/[\\()\s<>]/g, character =>
        `%${character.charCodeAt(0).toString(16).toUpperCase()}`
      );
      return `![${alt}](${destination})`;
    })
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
    .trim();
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
