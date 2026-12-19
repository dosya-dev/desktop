/**
 * Book content is untrusted input. An .epub/.mobi/.azw3/.fb2 is a zip or a
 * record file of (X)HTML that anyone can write, and foliate-js renders each
 * chapter as a blob: document in a SAME-ORIGIN iframe of the reader page. It
 * does no sanitising of its own (epub.js Loader.loadReplaced even notes
 * "replace inline scripts? probably not worth the trouble"), and external URLs
 * pass through untouched (epub.js isExternal short-circuit).
 *
 * The reader's CSP is what actually stops script there (script-src 'self', no
 * 'unsafe-inline'; the page's meta policy from scripts/reader-template.mjs,
 * plus the host's header: apps/web public/_headers, apps/desktop
 * src/main/csp.ts). This is the second wall, so a CSP regression - which has
 * already happened once, when the build dropped the reader's meta policy - is
 * not enough on its own to run a book's code in the app's origin.
 *
 * Shared verbatim by apps/web and apps/desktop (desktop's
 * scripts/lib/reader-parity.test.ts keeps the copies identical).
 *
 * A DOM walk, not DOMPurify: chapters are whole XHTML documents with
 * namespaces (epub:type drives footnotes, SVG and MathML are common), linked
 * stylesheets and xml-stylesheet processing instructions, all of which a
 * fragment sanitiser either drops or rewrites. This removes only what can
 * execute, navigate, embed another document or reach the network, and keeps
 * the book's structure byte-for-byte otherwise.
 */

/** Elements that run script, embed another document, or retarget URLs. */
const DROP_ELEMENTS = new Set([
  "script", "iframe", "frame", "frameset", "object", "embed", "applet",
  "base", "portal", "fencedframe",
  // SVG: <handler> (SVG Tiny), <discard>; <foreignObject> stays - its HTML is
  // walked like any other subtree.
  "handler", "listener",
]);

/** SVG animation elements can write a javascript: URL into an href at runtime. */
const ANIMATION_ELEMENTS = new Set(["set", "animate", "animatemotion", "animatetransform", "animatecolor"]);

/** Attributes that load a resource into the page. External values are removed. */
const RESOURCE_ATTRS = new Set([
  "src", "srcset", "poster", "data", "background", "lowsrc", "dynsrc",
  "codebase", "archive", "manifest", "ping", "longdesc", "cite", "usemap",
  "imagesrcset", "profile",
]);

/** Attributes that are dropped outright, whatever their value. */
const DROP_ATTRS = new Set(["srcdoc", "formaction", "action", "http-equiv", "is"]);

/** Strip whitespace and control characters browsers ignore inside a scheme. */
function normalizeUrl(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000- \u007f-\u009f]/g, "").toLowerCase();
}

/** True for a URL that may never appear anywhere in a chapter. */
export function isDangerousUrl(value: string): boolean {
  const v = normalizeUrl(value);
  // data: documents (as opposed to data: images, fonts and media, which books
  // legitimately inline) are refused too: they are a document by another name.
  return /^(javascript|vbscript|livescript|mocha):/.test(v)
    || /^data:(text\/html|application\/xhtml|application\/xml|text\/xml|application\/(x-)?javascript|text\/javascript)/.test(v);
}

/**
 * True for a URL that leaves the book: any scheme other than blob:/data:,
 * or a protocol-relative //host. Relative paths and #fragments stay - those
 * are the book's own internal links and resources.
 */
export function isExternalResource(value: string): boolean {
  const v = normalizeUrl(value);
  if (v.startsWith("//") || v.startsWith("\\\\") || v.startsWith("/\\") || v.startsWith("\\/")) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(v);
  if (!scheme) return false;
  return scheme[1] !== "blob" && scheme[1] !== "data";
}

/** srcset is a list; one external candidate taints the whole attribute. */
function srcsetIsExternal(value: string): boolean {
  return value.split(",").some((candidate) => {
    const url = candidate.trim().split(/\s+/)[0] ?? "";
    return url !== "" && (isExternalResource(url) || isDangerousUrl(url));
  });
}

/**
 * CSS reaches the network through url() and @import. The CSP refuses both for
 * any non-blob/data source, but there is no reason to ask it: an external
 * reference becomes an empty url().
 */
export function sanitizeCss(css: string): string {
  return css
    .replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, _q, url: string) =>
      isExternalResource(url) || isDangerousUrl(url) ? "url()" : whole)
    .replace(/@import\s+(['"])(.*?)\1\s*;?\s*/gi, (whole, _q, url: string) =>
      isExternalResource(url) || isDangerousUrl(url) ? "" : whole)
    // Legacy script-in-CSS vectors (old IE/Gecko). Dead in every engine the
    // reader runs in, removed so nothing has to reason about that.
    .replace(/expression\s*\(/gi, "(")
    .replace(/-moz-binding\s*:[^;}]*/gi, "")
    .replace(/behavior\s*:[^;}]*/gi, "");
}

function attrName(attr: Attr): string {
  return attr.localName.toLowerCase();
}

function sanitizeElement(el: Element): void {
  const name = el.localName.toLowerCase();
  const isLinkElement = name === "link";
  const isAnchor = name === "a" || name === "area";

  for (const attr of Array.from(el.attributes)) {
    const local = attrName(attr);
    const value = attr.value;

    // Inline handlers: onload, onerror, onclick, onbegin (SVG) ...
    if (local.startsWith("on") || DROP_ATTRS.has(local)) {
      el.removeAttributeNode(attr);
      continue;
    }

    // An SVG animation can only be dangerous through what it animates.
    if (ANIMATION_ELEMENTS.has(name) && local === "attributename"
      && /^(xlink:)?href$|^src$|^on/i.test(value.trim())) {
      el.remove();
      return;
    }

    const isHref = local === "href"; // href and xlink:href share a localName
    if (!isHref && !RESOURCE_ATTRS.has(local)) {
      if (local === "style") {
        const css = sanitizeCss(value);
        if (css !== value) el.setAttribute(attr.name, css);
      } else if (isDangerousUrl(value) && /^(xlink:)?(href|src|action|to|from|values|by)$/i.test(attr.name)) {
        el.removeAttributeNode(attr);
      }
      continue;
    }

    if (isDangerousUrl(value)) {
      el.removeAttributeNode(attr);
      continue;
    }

    // <a href="https://..."> is a link the reader hands to the host, which
    // opens http(s) in a new tab (view.js #handleLinks -> 'external-link' ->
    // main.js -> book-viewer.tsx isWebLink). Everything else with an href or
    // src LOADS what it names, so an external one is removed.
    if (isHref && isAnchor) continue;

    const external = local === "srcset" || local === "imagesrcset"
      ? srcsetIsExternal(value)
      : isExternalResource(value);
    if (external) {
      el.removeAttributeNode(attr);
      continue;
    }
    // <link rel="import|preload|prefetch|..."> with an internal href is still
    // only ever a stylesheet that matters here; keep stylesheets, drop the rest.
    if (isLinkElement && isHref) {
      const rel = (el.getAttribute("rel") ?? "").toLowerCase();
      if (!/\bstylesheet\b/.test(rel)) el.removeAttributeNode(attr);
    }
  }

  if (name === "style" && el.textContent) {
    const css = sanitizeCss(el.textContent);
    if (css !== el.textContent) el.textContent = css;
  }
}

/** Sanitise a parsed chapter document in place. */
export function sanitizeDocument(doc: Document): Document {
  // Processing instructions: xml-stylesheet can name an external sheet or an
  // XSLT transform. Keep only ones that point inside the book.
  const instructions: ProcessingInstruction[] = [];
  const collect = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 7 /* PROCESSING_INSTRUCTION_NODE */) instructions.push(child as ProcessingInstruction);
      else if (child.hasChildNodes()) collect(child);
    }
  };
  collect(doc);
  for (const pi of instructions) {
    const href = /href\s*=\s*["']([^"']*)["']/i.exec(pi.data)?.[1] ?? "";
    const xsl = /type\s*=\s*["'][^"']*xsl/i.test(pi.data);
    if (xsl || isExternalResource(href) || isDangerousUrl(href)) pi.parentNode?.removeChild(pi);
  }

  const all = Array.from(doc.getElementsByTagName("*"));
  for (const el of all) {
    // Already detached with a dropped ancestor.
    if (!el.isConnected && el !== doc.documentElement) continue;
    const name = el.localName.toLowerCase();
    if (DROP_ELEMENTS.has(name)) {
      el.remove();
      continue;
    }
    // <meta http-equiv="refresh"> navigates; any http-equiv is out of place
    // in a chapter. Charset/viewport metas stay - fixed-layout reads viewport.
    if (name === "meta" && el.hasAttribute("http-equiv")) {
      el.remove();
      continue;
    }
    sanitizeElement(el);
  }
  return doc;
}

const XML_TYPES = new Set(["application/xhtml+xml", "image/svg+xml", "application/xml", "text/xml"]);

/**
 * Parse, sanitise and re-serialise one chapter. Returns the clean markup and
 * the type to serve it as. Anything that is not XML is parsed as HTML; markup
 * that claims to be XML and is not well-formed is reparsed as HTML too, which
 * is what foliate itself does (epub.js loadReplaced).
 */
export function sanitizeMarkup(markup: string, type: string): { markup: string; type: string } {
  const parser = new DOMParser();
  const base = type.split(";")[0].trim().toLowerCase();
  let outType = XML_TYPES.has(base) ? base : "text/html";
  let doc: Document | null = null;
  if (outType !== "text/html") {
    doc = parser.parseFromString(markup, outType as DOMParserSupportedType);
    if (doc.getElementsByTagName("parsererror").length || !doc.documentElement?.namespaceURI) {
      doc = null;
      outType = "text/html";
    }
  }
  if (!doc) doc = parser.parseFromString(markup, "text/html");
  sanitizeDocument(doc);
  if (outType !== "text/html") return { markup: new XMLSerializer().serializeToString(doc), type: outType };

  // Mutation XSS (bounty report 2026-12-19, ct_QUSj): HTML serialisation is
  // not a round trip. `<form><math><mtext></form><form><mglyph><style>` puts
  // markup inside a <style> that is raw text in the tree this walk saw, and
  // live elements (<meta http-equiv=refresh>, <img onerror>) once the iframe
  // parses the serialised string again. So the output is parsed and cleaned
  // again until a pass changes nothing: what the frame parses is then exactly
  // a tree this walk has already cleaned. A chapter that never settles is
  // not served at all.
  let serialized = "<!DOCTYPE html>" + doc.documentElement.outerHTML;
  for (let pass = 0; pass < 4; pass++) {
    const again = sanitizeDocument(parser.parseFromString(serialized, "text/html"));
    const next = "<!DOCTYPE html>" + again.documentElement.outerHTML;
    if (next === serialized) return { markup: serialized, type: outType };
    serialized = next;
  }
  return { markup: EMPTY_SECTION, type: "text/html" };
}

/** The empty page a section gets when its content cannot be made safe. */
const EMPTY_SECTION = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body></body></html>";

interface Section {
  load?: () => unknown;
  unload?: () => unknown;
}

/**
 * Wrap every section's load() so the iframe only ever receives a sanitised
 * blob: document. This is the one place every format meets: EPUB goes through
 * its Loader, MOBI/KF8 and FB2 build their section blobs themselves without
 * any transform hook, TXT and CBZ build a wrapper page. All of them end in a
 * blob: URL handed to the renderer from section.load().
 */
export function sanitizeBookSections(book: { sections?: Section[] }): void {
  for (const section of book.sections ?? []) {
    const load = section.load?.bind(section);
    const unload = section.unload?.bind(section);
    if (!load) continue;
    let current: { from: string; url: string } | null = null;

    section.load = async () => {
      const src = await load();
      if (typeof src !== "string" || src === "") return src;
      if (current && current.from === src) return current.url;
      let markup = EMPTY_SECTION;
      let type = "text/html";
      // Only blob: is the book's own content. Anything else (an external URL
      // a format somehow produced) is not loaded at all.
      if (src.startsWith("blob:")) {
        try {
          const res = await fetch(src);
          const blob = await res.blob();
          ({ markup, type } = sanitizeMarkup(await blob.text(), blob.type));
        } catch {
          markup = EMPTY_SECTION;
          type = "text/html";
        }
      }
      if (current) URL.revokeObjectURL(current.url);
      const url = URL.createObjectURL(new Blob([markup], { type }));
      current = { from: src, url };
      return url;
    };

    section.unload = () => {
      if (current) {
        URL.revokeObjectURL(current.url);
        current = null;
      }
      return unload?.();
    };
  }
}

/**
 * EPUB exposes its resource loader as book.transformTarget. Refuse script
 * manifest items outright, so a chapter's <script src> never even becomes a
 * blob: URL to point at.
 */
export function refuseBookScripts(book: { transformTarget?: EventTarget }): void {
  book.transformTarget?.addEventListener("load", (e) => {
    const detail = (e as CustomEvent<{ isScript?: boolean; allow?: boolean | Promise<boolean> }>).detail;
    if (detail?.isScript) detail.allow = false;
  });
}
