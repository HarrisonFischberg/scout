import { examples, type Draft } from "../workflows/templates";
import { frequencies, nextRun, scheduleUrl, type Timing } from "../workflows/schedule";
import { newRequestId } from "../bridge/messages";
import type { TaskHost } from "../server/task-host";
import type { StorageArea } from "../settings/settings";
import { change, expand, library, variables, type SavedWorkflow, type WorkflowRun } from "../workflows/library";

export type ActiveWorkflows = ReturnType<TaskHost["workflows"]>;

interface Options {
  storage?: StorageArea;
  site: string;
  url: string;
  generate(description: string): Promise<Draft>;
  authorize(): Promise<void>;
  active(): Promise<ActiveWorkflows>;
  stop(id: string): Promise<void>;
  closePlus(): void;
  run(name: string, input: WorkflowRun): void;
}

export function workflowPicker(opts: Options): (query?: string) => void {
  const button = document.getElementById("workflows")!;
  const dialog = document.getElementById("workflow-dialog") as HTMLDialogElement;
  const body = dialog.querySelector("section")!;
  const error = dialog.querySelector("output")!;
  const storage = opts.storage;
  if (!storage) {
    button.hidden = true;
    return () => {};
  }
  let screen = 0;
  function reset() {
    screen++;
    body.replaceChildren();
    error.textContent = "";
    dialog.scrollTop = 0;
  }
  function fail(e: unknown) {
    error.textContent = e instanceof Error ? e.message : "Could not update Workflows.";
  }
  function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", parent: HTMLElement = body) {
    const item = document.createElement(tag);
    item.textContent = text;
    parent.append(item);
    return item;
  }
  function action(parent: HTMLElement, text: string, fn: () => void | Promise<void>, primary = false) {
    const b = node("button", text, parent);
    b.type = "button";
    b.className = primary ? "btn primary" : "btn";
    b.onclick = async () => {
      b.disabled = true;
      try { await fn(); } catch (e) { fail(e); } finally { b.disabled = false; }
    };
    return b;
  }
  function row() {
    const box = node("div");
    box.className = "wf-actions";
    return box;
  }
  function edit(old?: SavedWorkflow, seed?: Draft) {
    reset();
    if (seed) node("small", "Review the steps before saving. Nothing runs until you choose Run or Enable schedule.");
    if (seed?.timing) node("p", "Suggested schedule · " + timingLabel(seed.timing) + ". Confirm it after saving.").className = "wf-notice";
    if (old?.schedule) node("p", "Editing this workflow will turn off its schedule. Review and enable it again after saving.").className = "wf-notice";
    const name = node("input", "", node("label", "Workflow name"));
    name.maxLength = 60;
    name.value = old?.name ?? seed?.name ?? "";
    name.placeholder = "Weekly research";
    const steps = node("textarea", "", node("label", "Steps · one per line"));
    steps.rows = 5;
    steps.value = (old ?? seed)?.steps.join("\n") ?? "";
    steps.placeholder = "Find {{topic}} on this page\nSummarize the evidence";
    node("small", "Up to 12 steps. Use {{topic}} for a value you fill in at run time. Templates are saved on this device.");
    const minutes = node("select", "", node("label", "Time limit per run"));
    for (const n of [5, 15, 30, 60]) minutes.add(new Option(n + " minutes", String(n)));
    minutes.value = String(old?.minutes ?? 15);
    const review = node("input", "", node("label", "Pause after each step"));
    review.type = "checkbox";
    review.checked = old?.review ?? false;
    if (old?.checkpoint) node("small", "Saving changes clears this workflow’s checkpoint.");
    const buttons = row();
    action(buttons, "Cancel", () => old ? preview(old) : list());
    action(buttons, "Save workflow", async () => {
      const item = { id: old?.id ?? newRequestId(), revision: newRequestId(), name: name.value.trim(),
        steps: steps.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), minutes: Number(minutes.value), review: review.checked };
      await change(storage!, item.id, old?.revision, () => item);
      if (dialog.open) preview(item, seed?.timing);
    }, true);
    name.focus();
  }
  function timingLabel(t: Timing) {
    if (t.frequency === "hourly") return "Hourly at :" + t.time.slice(-2);
    const day = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][t.weekday];
    return (t.frequency === "weekly" ? "Every " + day : t.frequency === "daily" ? "Daily" : "Weekdays") + " at " + t.time;
  }
  function preview(w: SavedWorkflow, suggested?: Timing) {
    reset();
    const nav = row();
    action(nav, "All workflows", () => list());
    action(nav, "Edit", () => edit(w));
    const remove = action(nav, "Delete", async () => {
      if (remove.textContent === "Delete") {
        remove.textContent = "Confirm delete";
        return;
      }
      await change(storage!, w.id, w.revision, () => undefined);
      await list();
    });
    node("h3", w.name);
    node("small", opts.site + " · " + w.minutes + " min limit · " + (w.review ? "Pause after each step" : "Run in sequence"));
    const schedule = w.schedule;
    if (schedule) {
      node("p", timingLabel(schedule) + (w.checkpoint ? " · On hold for review" : " · Next " + new Date(schedule.next).toLocaleString())).className = "wf-notice";
      node("small", "Scheduled page · " + schedule.url);
      if (schedule.last) node("small", "Last run · " + schedule.last + " · " + new Date(schedule.lastAt!).toLocaleString());
      action(row(), "Turn off schedule", async () => {
        const { schedule: _removed, ...rest } = w;
        const updated = { ...rest, revision: newRequestId() };
        await change(storage!, w.id, w.revision, (current) => {
          if (current?.checkpoint?.at !== w.checkpoint?.at) throw new Error("Progress changed. Reopen Workflows.");
          return updated;
        });
        preview(updated);
      });
    }
    const inputs = variables(w.steps).map((key, index) => {
      const input = node("input", "", node("label", key));
      input.maxLength = 500;
      input.value = schedule?.values[index] ?? "";
      input.autocomplete = "off";
      return input;
    });
    const steps = node("ol");
    const start = node("select", "", node("label", "Start at"));
    const items = w.steps.map((s, i) => {
      start.add(new Option("Step " + (i + 1), String(i)));
      return node("li", s, steps);
    });
    start.value = String(w.checkpoint?.index ?? 0);
    if (w.checkpoint) {
      const n = w.checkpoint.index + 1;
      node("p", w.checkpoint.phase === "started"
        ? "Step " + n + " was interrupted and may have acted. Check this page before repeating the step or skipping ahead."
        : "Ready for step " + n + ". Check the current tab and re-enter any inputs. Earlier results are not carried across runs.").className = "wf-notice";
    }
    node("small", "Runs in this tab while Safari is open. You can close Scout. Return to this tab for approvals. Provider charges may apply. Results follow your chat history settings.");
    const run = action(row(), "Run workflow", () => {
      const input = { id: w.id, revision: w.revision, start: Number(start.value), ...(w.checkpoint ? { checkpointAt: w.checkpoint.at } : {}), values: inputs.map((i) => i.value) };
      expand(w, input);
      dialog.close();
      opts.run(w.name, input);
    }, true);
    function update() {
      const values = inputs.map((i) => i.value.trim());
      const keys = variables(w.steps);
      items.forEach((item, i) => {
        item.textContent = w.steps[i]!.replace(/\{\{([\w -]{1,40})\}\}/g, (m, name: string) => values[keys.indexOf(name.trim())] || m);
        item.classList.toggle("wf-skip", i < Number(start.value));
      });
      run.disabled = values.some((v) => !v) || start.selectedIndex < 0;
      run.textContent = w.checkpoint && w.checkpoint.index === Number(start.value)
        ? (w.checkpoint.phase === "started" ? "Retry step " : "Resume at step ") + (Number(start.value) + 1)
        : "Run workflow";
    }
    start.onchange = update;
    for (const input of inputs) input.oninput = update;
    update();
    if (!w.checkpoint) {
      const timing = schedule ?? suggested;
      const box = node("details");
      box.className = "wf-schedule";
      node("summary", schedule ? "Change schedule" : "Schedule recurring runs", box);
      box.open = !!suggested;
      const repeat = node("select", "", node("label", "Repeat", box));
      for (const f of frequencies) repeat.add(new Option(f[0]!.toUpperCase() + f.slice(1), f));
      repeat.value = timing?.frequency ?? "daily";
      const dayLabel = node("label", "Day of week", box);
      const day = node("select", "", dayLabel);
      ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"].forEach((d, i) => day.add(new Option(d, String(i))));
      day.value = String(timing?.weekday ?? 1);
      const time = node("input", "", node("label", "Local time", box));
      time.type = "time";
      time.value = timing?.time ?? "09:00";
      const next = node("small", "", box);
      const target = schedule?.url ?? opts.url;
      node("small", "Scheduled page · " + target, box);
      const open = node("input", "", node("label", "Open this page if closed", box));
      open.type = "checkbox";
      open.checked = schedule?.open ?? false;
      node("small", "Scout saves this URL and the inputs above locally. Avoid private links or sensitive values. Runs start at step 1 while Safari is open. Provider charges apply each time.", box);
      if (w.review) node("small", "Pausing after a step puts future runs on hold until you finish the workflow.", box);
      function readTiming(): Timing {
        return { frequency: repeat.value as Timing["frequency"], weekday: Number(day.value), time: time.value };
      }
      function showNext() {
        dayLabel.hidden = repeat.value !== "weekly";
        next.textContent = time.value ? timingLabel(readTiming()) + " · Next " + new Date(nextRun(readTiming(), Date.now())).toLocaleString() : "Choose a time.";
      }
      repeat.onchange = time.onchange = day.onchange = showNext;
      showNext();
      action(box, schedule ? "Update schedule" : "Enable schedule", async () => {
        if (!browser.alarms?.onAlarm) throw new Error("This browser does not support recurring runs.");
        const values = inputs.map((input) => input.value.trim());
        expand(w, { id: w.id, revision: w.revision, start: 0, values });
        const url = scheduleUrl(target);
        const rule = readTiming();
        await opts.authorize();
        if (!dialog.open) return;
        const updated = { ...w, revision: newRequestId(), schedule: { ...rule, next: nextRun(rule, Date.now()), url, open: open.checked, values } };
        await change(storage!, w.id, w.revision, (current) => {
          if (current?.checkpoint) throw new Error("Review the interrupted run first.");
          return updated;
        });
        preview(updated);
      }, true);
    }
    if (suggested) body.querySelector("details")?.scrollIntoView({ block: "end" });
    else (inputs[0] ?? start).focus({ preventScroll: true });
  }
  async function list(query = "") {
    reset();
    const ticket = screen;
    const [all, active] = await Promise.all([library(storage!), opts.active()]);
    if (!dialog.open || screen !== ticket) return;
    const pending = all.filter((w) => w.checkpoint && !active.some((job) => job.id === w.id));
    if (pending.length) {
      node("h3", "Needs review");
      for (const w of pending) {
        const review = action(body, w.name, () => preview(w));
        review.className = "wf-choice";
        node("small", "Step " + (w.checkpoint!.index + 1), review);
      }
    }
    if (active.length) {
      node("h3", "Running in Safari");
      for (const job of active) {
        const buttons = row();
        const visit = action(buttons, job.name + " · " + (job.waiting ? "Waiting for you" : job.stage ?? "Starting"), async () => {
          if (!browser.tabs.update) throw new Error("Switch to the running tab to view progress.");
          await browser.tabs.update(job.tabId, { active: true });
          dialog.close();
        });
        visit.title = "Switch to this tab";
        action(buttons, "Stop", async () => {
          await opts.stop(job.taskId);
          buttons.replaceChildren();
          node("small", job.name + " · Stop requested", buttons);
        });
      }

    }
    const builder = node("div");
    builder.className = "wf-builder";
    const description = node("textarea", "", node("label", "Describe a workflow", builder));
    description.placeholder = "Type your workflow here, and we’ll create an automated workflow for you.";
    description.rows = 3;
    description.maxLength = 4000;
    node("small", "Your model drafts the steps from this description. You decide what runs.", builder);
    const generate = action(builder, "Create with AI", async () => {
      const text = description.value.trim();
      if (!text) { description.focus(); return; }
      error.textContent = "";
      generate.textContent = "Drafting steps…";
      description.readOnly = true;
      try {
        const draft = await opts.generate(text);
        if (dialog.open && ticket === screen) edit(undefined, draft);
      } catch (e) {
        if (dialog.open && ticket === screen) fail(e);
      } finally {
        generate.textContent = "Create with AI";
        description.readOnly = false;
      }
    }, true);
    if (all.length) node("h3", "Saved workflows");
    const search = node("input");
    search.type = "search";
    search.placeholder = "Find a workflow";
    search.setAttribute("aria-label", "Find a workflow");
    search.value = query;
    const choices = node("div");
    function draw() {
      choices.replaceChildren();
      search.hidden = !all.length && !query;
      for (const w of [...all].sort((a,b) => (a.schedule?.next ?? Infinity) - (b.schedule?.next ?? Infinity)).filter((item) => !item.checkpoint && !active.some((job) => job.id === item.id) && item.name.toLowerCase().includes(search.value.toLowerCase()))) {
        const b = action(choices, w.name, () => preview(w));
        b.className = "wf-choice";
        node("small", w.checkpoint ? "Review step " + (w.checkpoint.index + 1) : w.schedule ? "Next " + new Date(w.schedule.next).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : w.steps.length + (w.steps.length === 1 ? " step" : " steps"), b);
      }
      if (!choices.childElementCount && search.value && !pending.length) node("small", "No matching workflows.", choices);
    }
    search.oninput = draw;
    draw();
    action(row(), "New workflow", () => edit());
    node("h3", "Start from a template");
    const templates = node("div");
    templates.className = "wf-grid";
    for (const sample of examples) action(templates, sample.name, () => edit(undefined, sample)).className = "wf-choice";
    if (query) search.focus();
    else description.focus({ preventScroll: true });
  }
  function open(query = "") {
    if (dialog.open || button.hidden) return;
    opts.closePlus();
    dialog.showModal();
    void list(query).catch(fail);
  }
  dialog.querySelector("button")!.onclick = () => dialog.close();
  dialog.onclose = reset;
  button.onclick = () => open();
  return open;
}
