/** Copy just the requested text during the user's click, preserving their selection. */
export async function copyText(text: string): Promise<void> {
  let copied = false;
  const write = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
    event.stopImmediatePropagation();
    copied = true;
  };
  document.addEventListener("copy", write, true);
  try {
    if (document.execCommand("copy") && copied) return;
  } finally {
    document.removeEventListener("copy", write, true);
  }
  await navigator.clipboard.writeText(text);
}
