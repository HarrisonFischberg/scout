import type { ReadStatus } from "../context/gather";

type Choice = "retry" | "general" | "stop";

/** Pause before contacting a model. Grant access runs in the button gesture,
 * and is limited to the original site. Scout's own blocks never offer it. */
export function pageRecovery(
  bubble: HTMLElement,
  url: string,
  status: ReadStatus | undefined,
  grant: (origin: string) => Promise<boolean>,
  signal: AbortSignal,
): Promise<Choice> {
  const site = new URL(url);
  const card = document.createElement("div");
  card.className = "card page-recovery";
  const message = document.createElement("p");
  message.setAttribute("role", "status");
  message.textContent = status === "blocked"
    ? "Scout is blocked on this site. Check Permissions in Settings."
    : status === "timeout" ? "This page took too long to load."
      : "Scout couldn’t read " + site.hostname + ". Check site access or try again.";
  const row = document.createElement("div");
  row.className = "row";
  card.append(message, row);
  bubble.replaceChildren(card);
  return new Promise((resolve) => {
    const stop = () => finish("stop");
    function finish(choice: Choice) {
      signal.removeEventListener("abort", stop);
      card.remove();
      resolve(choice);
    }
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    function action(label: string, click: () => void) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = row.childElementCount ? "btn" : "btn primary";
      button.textContent = label;
      button.onclick = click;
      row.append(button);
      return button;
    }
    const retry = action("Retry", () => finish("retry"));
    if (status !== "blocked") {
      action("Grant access", async () => {
        const buttons = row.querySelectorAll("button");
        buttons.forEach((button) => button.disabled = true);
        try {
          if (await grant(site.origin + "/*")) return finish("retry");
        } catch { /* A browser may not support permission prompts here. */ }
        message.textContent = "Access wasn’t granted. Allow Scout in your browser’s website settings, then retry.";
        buttons.forEach((button) => button.disabled = false);
        retry.focus();
      });
    }
    action("Answer generally", () => finish("general"));
    retry.focus({ preventScroll: true });
  });
}
