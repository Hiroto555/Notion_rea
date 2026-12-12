import type { projectPublicPage } from "../projection";

export type DeliveryPreview = Omit<NonNullable<ReturnType<typeof projectPublicPage>>, "manifest">;
type Published = { preview: DeliveryPreview; noindex: boolean };

const headers = {
  "Cache-Control": "private, no-store, no-cache, max-age=0, must-revalidate",
  "CDN-Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

/** Match the entire issued URL (including origin), never a path or a forwarded host.
 * Every representation goes through the same live lookup, including HEAD and conditional GET. */
export function deliver(request: Request, lookup: (url: string) => Published | undefined) {
  const { method, url } = request;
  const suffix = url.endsWith(".ogp.json") ? ".ogp.json" : url.endsWith(".json") ? ".json" : "";
  const published = (method === "GET" || method === "HEAD") && lookup(url.slice(0, url.length - suffix.length));
  if (!published) return new Response(null, { status: 404, headers });

  const { preview, noindex } = published;
  let body: string | null = null;
  if (method !== "HEAD") {
    if (suffix === ".json") body = preview.json;
    else if (suffix === ".ogp.json") body = JSON.stringify(preview.ogp).replaceAll("<", "\\u003c");
    else body = noindex ? preview.html : preview.html.replace(
      '<meta name="robots" content="noindex">', '<meta name="robots" content="index">');
  }
  return new Response(body, { headers: {
    ...headers,
    "Content-Type": suffix ? "application/json; charset=utf-8" : "text/html; charset=utf-8",
    "X-Robots-Tag": noindex || suffix ? "noindex" : "index",
  } });
}
