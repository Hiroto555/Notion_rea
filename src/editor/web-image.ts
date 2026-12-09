import Image from "@tiptap/extension-image";

export type WebImageResolver = (url: string) => Promise<Blob>;

export function webImage(resolve: WebImageResolver) {
  return Image.extend({
    addNodeView() {
      return ({ node: initial }) => {
        const dom = document.createElement("span");
        const img = document.createElement("img");
        let source: string | undefined;
        let objectUrl: string | undefined;
        let generation = 0;
        const clear = () => {
          img.removeAttribute("src");
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          objectUrl = undefined;
        };
        const load = (node: typeof initial) => {
          img.alt = node.attrs.alt ?? "";
          if (source === node.attrs.src) return;
          source = node.attrs.src;
          const current = ++generation;
          clear();
          dom.textContent = "画像を読み込み中…";
          void resolve(source ?? "").then((blob) => {
            if (generation !== current) return;
            objectUrl = URL.createObjectURL(blob);
            img.src = objectUrl;
            dom.replaceChildren(img);
          }).catch(() => {
            if (generation === current) dom.textContent = "添付画像を表示できません。";
          });
        };
        img.onerror = () => { clear(); dom.textContent = "添付画像を表示できません。"; };
        load(initial);
        return {
          dom,
          update(node) {
            if (node.type !== initial.type) return false;
            load(node);
            return true;
          },
          destroy() { generation++; img.onerror = null; clear(); },
          ignoreMutation: () => true,
        };
      };
    },
  });
}
