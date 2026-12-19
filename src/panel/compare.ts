import { COMPARE_QUESTION } from "../chat/prompt";
import { MAX_EXTRA_TABS, type TabInfo } from "../chat/tabs";
import { hostOf } from "../permissions/gate";
import type { TabPickerDeps } from "./tab-picker";

/** Keep the selection local until the user commits it. Only Send reads pages. */
export function comparePicker(d: TabPickerDeps, renderAttached: () => void): void {
  const dialog = document.getElementById("compare-dialog") as HTMLDialogElement;
  const list = dialog.querySelector("fieldset")!;
  const filter = dialog.querySelector("input")!;
  const apply = dialog.querySelector<HTMLButtonElement>(".primary")!;
  const note = dialog.querySelector("output")!;
  let choices: TabInfo[] = [];
  const selected = new Map<number, TabInfo>();

  function update(): void {
    apply.disabled = !selected.size;
    note.textContent = choices.length ? selected.size + " of " + MAX_EXTRA_TABS + " selected" : "Open another web page in this window first.";
    for (const input of list.querySelectorAll("input")) input.disabled = !input.checked && selected.size >= MAX_EXTRA_TABS;
  }
  function draw(): void {
    const q = filter.value.trim().toLowerCase();
    list.replaceChildren();
    for (const t of choices) {
      const host = hostOf(t.url) ?? "";
      if (!(t.title + " " + host).toLowerCase().includes(q)) continue;
      const row = document.createElement("label");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = selected.has(t.id);
      input.onchange = () => {
        if (input.checked) selected.set(t.id, t);
        else selected.delete(t.id);
        update();
      };
      const title = document.createElement("span");
      title.textContent = t.title || host;
      const site = document.createElement("small");
      site.textContent = host;
      title.append(site);
      row.append(input, title);
      list.append(row);
    }
    if (!list.childElementCount && choices.length) list.textContent = "No matching tabs";
    update();
  }
  filter.oninput = draw;
  document.getElementById("compare-tabs")!.onclick = async () => {
    d.closePlus();
    if (!d.enabled() || dialog.open) return;
    choices = [];
    selected.clear();
    filter.value = "";
    list.replaceChildren();
    apply.disabled = true;
    note.textContent = "Listing tabs…";
    dialog.showModal();
    const tabs = await d.listTabs();
    if (!dialog.open) return;
    choices = tabs.filter((t) => !t.active);
    for (const t of choices) if (d.attached.get(t.id)?.url === t.url) selected.set(t.id, t);
    draw();
  };
  dialog.querySelector("button")!.onclick = () => dialog.close();
  apply.onclick = () => {
    if (!selected.size || !d.enabled()) return;
    d.attached.clear();
    for (const [id, tab] of selected) d.attached.set(id, tab);
    renderAttached();
    const draft = d.question.value.trim();
    if (!draft.startsWith(COMPARE_QUESTION)) d.question.value = COMPARE_QUESTION + (draft ? "\n" + draft : "");
    dialog.close();
    d.autosize();
    d.question.focus();
  };
}
