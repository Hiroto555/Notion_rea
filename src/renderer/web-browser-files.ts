import { isAttachmentReference } from "../shared/assets";
import { assetDataUrl, type BrowserFilePort } from "../platform/web/file-io";
import { buildPrintReadyHtml } from "./page-export-html";

const allowed = new Set([
  "article", "section", "div", "span", "h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "li",
  "blockquote", "pre", "code", "b", "strong", "i", "em", "s", "u", "hr", "br", "table", "caption", "thead",
  "tbody", "tfoot", "tr", "th", "td", "a", "img", "details", "summary", "figure", "figcaption", "label", "aside", "input",
]);
const drop = new Set(["script", "style", "iframe", "object", "embed", "template", "link", "meta", "svg", "math"]);

export function isWebDocumentLink(href: string) {
  return /^(https?:\/\/|mailto:)/i.test(href);
}

export async function renderWebHtml(content: string, resolve: Parameters<BrowserFilePort["renderHtml"]>[1]) {
  const source = document.createElement("template");
  source.innerHTML = content;
  const out = document.createElement("template");
  const urls = new Map<string, Promise<string>>();
  function dataUrl(url: string, image: boolean) {
    const key = (image ? "image:" : "file:") + url;
    if (!urls.has(key)) urls.set(key, resolve(url).then((asset) => {
      if (image && !asset.mime.startsWith("image/")) throw new Error("本文の添付は画像ではありません。");
      return assetDataUrl(asset);
    }));
    return urls.get(key)!;
  }
  async function copy(nodes: NodeListOf<ChildNode>, parent: DocumentFragment | HTMLElement, depth: number) {
    if (depth > 128) throw new Error("書き出す HTML の階層が深すぎます。");
    for (const node of nodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        parent.append(document.createTextNode(node.textContent ?? ""));
        continue;
      }
      if (!(node instanceof Element) || drop.has(node.localName)) continue;
      const tag = node.localName;
      if (!allowed.has(tag)) {
        await copy(node.childNodes, parent, depth + 1);
        continue;
      }
      const el = document.createElement(tag);
      if (tag === "img") {
        const src = node.getAttribute("src") ?? "";
        if (!isAttachmentReference(src)) {
          parent.append(document.createTextNode(node.getAttribute("alt") ?? "[画像]"));
          continue;
        }
        el.setAttribute("src", await dataUrl(src, true));
        el.setAttribute("alt", node.getAttribute("alt") ?? "");
      } else if (tag === "a") {
        const href = node.getAttribute("href") ?? "";
        if (isAttachmentReference(href)) {
          el.setAttribute("href", await dataUrl(href, false));
          el.setAttribute("download", "");
        } else if (isWebDocumentLink(href)) {
          el.setAttribute("href", href);
          el.setAttribute("rel", "noopener noreferrer");
        }
      } else if (tag === "details") {
        el.setAttribute("open", "");
      } else if (tag === "input") {
        if (node.getAttribute("type") !== "checkbox") continue;
        el.setAttribute("type", "checkbox");
        el.setAttribute("disabled", "");
        if (node.hasAttribute("checked")) el.setAttribute("checked", "");
      }
      const type = node.getAttribute("data-type");
      if ((tag === "ul" && type === "taskList") || (tag === "li" && type === "taskItem"))
        el.setAttribute("data-type", type);
      for (const attr of ["colspan", "rowspan", "start"] as const) {
        const value = node.getAttribute(attr);
        if (value && /^[1-9]\d{0,3}$/.test(value)) el.setAttribute(attr, value);
      }
      await copy(node.childNodes, el, depth + 1);
      parent.append(el);
    }
  }
  await copy((source.content.querySelector("article") ?? source.content).childNodes, out.content, 0);
  return buildPrintReadyHtml(source.content.querySelector("title")?.textContent ?? "Folio", out.innerHTML)
    .replace("<head>", '<head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; base-uri \'none\'; form-action \'none\'">')
    .replace("</style>", "img { max-width: 100%; height: auto; }</style>");
}

export const browserFilePort: BrowserFilePort = {
  pick(accept) {
    return new Promise((resolve, reject) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = accept;
      input.hidden = true;
      document.body.append(input);
      const settle = (file: File | null) => { input.remove(); resolve(file); };
      input.addEventListener("change", () => settle(input.files?.[0] ?? null), { once: true });
      input.addEventListener("cancel", () => settle(null), { once: true });
      try { input.click(); }
      catch (error) { input.remove(); reject(error); }
    });
  },
  download(name, content) {
    const url = URL.createObjectURL(content);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.hidden = true;
    document.body.append(link);
    try { link.click(); }
    finally {
      link.remove();
      // Give the browser time to consume the URL even when it prompts for a destination.
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  },
  renderHtml: renderWebHtml,
  print(html) {
    return new Promise((resolve, reject) => {
      const frame = document.createElement("iframe");
      frame.title = "Folio 印刷";
      frame.className = "web-print-frame";
      frame.setAttribute("sandbox", "allow-same-origin allow-modals");
      const cleanup = () => frame.remove();
      frame.onload = () => {
        const win = frame.contentWindow;
        if (!win) { cleanup(); reject(new Error("印刷用の文書を開けません。")); return; }
        try {
          win.addEventListener("afterprint", cleanup, { once: true });
          win.print();
          window.setTimeout(cleanup, 600_000);
          resolve();
        } catch (error) { cleanup(); reject(error); }
      };
      frame.srcdoc = html;
      document.body.append(frame);
    });
  },
  openExternal: (url) => { window.open(url, "_blank", "noopener,noreferrer"); },
};
