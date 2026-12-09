import { useEffect, useState } from "react";
import type { WebImageResolver } from "../editor/web-image";

export function useWebCover(source: string | undefined, resolve: WebImageResolver | undefined) {
  const [cover, setCover] = useState<{ source: string; url: string }>();
  useEffect(() => {
    if (!resolve || !source?.startsWith("folio-asset:")) return;
    let live = true;
    let url: string | undefined;
    void resolve(source).then((blob) => {
      if (!live) return;
      url = URL.createObjectURL(blob);
      setCover({ source, url });
    }).catch(() => { if (live) setCover(undefined); });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, resolve]);
  return resolve ? (cover?.source === source ? cover?.url : undefined) : source;
}
