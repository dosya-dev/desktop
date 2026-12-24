/**
 * With Japanese, Chinese or Korean input, Enter accepts the word being written.
 * The browser still sends that Enter as a key press, and a field that saves,
 * sends or adds on Enter would act on a half-written word. This one listener
 * keeps such an Enter from every handler in the app; the word itself is
 * accepted by the browser as always, because the default stays.
 *
 * Safari ends the word first and sends its Enter after that, no longer marked
 * as composing but with the code 229. Rich editors handle composing themselves.
 */
export function installImeEnterGuard(win: Window = window): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !(e.isComposing || e.keyCode === 229)) return;
    const tag = (e.target as Element | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") e.stopImmediatePropagation();
  };
  win.addEventListener("keydown", onKeyDown, true);
  return () => win.removeEventListener("keydown", onKeyDown, true);
}
