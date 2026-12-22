// What a field accepts versus what a person (or a model) writes. Date, time
// and number inputs silently drop a value in the wrong format, and a select
// takes only one of its own options, so Scout mode converts the value first
// and says plainly when it cannot. Pure functions: unit-tested without a browser.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const pad = (n: number): string => String(n).padStart(2, "0");

function ymd(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  if (!(y >= 1000 && y <= 9999 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  return y + "-" + pad(m) + "-" + pad(d);
}

const monthOf = (word: string): number => MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1;

/** "12/25/2026", "March 3, 2027", "3 Mar 2027" or "2026-12-25" as 2026-12-25. Numbers alone read month first unless that cannot be. */
export function parseDate(text: string): string | null {
  const t = text.trim().replace(/\s+/g, " ");
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(t);
  if (m) return ymd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(t);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a > 12 ? ymd(Number(m[3]), b, a) : ymd(Number(m[3]), a, b);
  }
  m = /^(?:[a-z]+,? )?([a-z]{3,})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/i.exec(t);
  if (m && monthOf(m[1]!)) return ymd(Number(m[3]), monthOf(m[1]!), Number(m[2]));
  m = /^(?:[a-z]+,? )?(\d{1,2})(?:st|nd|rd|th)? ([a-z]{3,})\.?,? (\d{4})$/i.exec(t);
  if (m && monthOf(m[2]!)) return ymd(Number(m[3]), monthOf(m[2]!), Number(m[1]));
  return null;
}

/** "3:30 PM", "3pm" or "15:30" as 15:30. */
export function parseTime(text: string): string | null {
  const m = /^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(?:([ap])\.?\s?m\.?)?$/i.exec(text.trim());
  if (!m || (m[2] === undefined && m[3] === undefined)) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? "0");
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  }
  return h <= 23 && min <= 59 ? pad(h) + ":" + pad(min) : null;
}

export type FieldValue = { ok: true; value: string } | { ok: false; message: string };

/** The value in the format an input of this type takes. Text-like types pass through unchanged. */
export function fieldValue(type: string, raw: string): FieldValue {
  const text = raw.trim();
  const pass: FieldValue = { ok: true, value: raw };
  if (text === "") return pass;
  switch (type) {
    case "date": {
      const d = parseDate(text);
      return d ? { ok: true, value: d } : { ok: false, message: "This is a date field. Give the date as YYYY-MM-DD, for example 2026-12-25." };
    }
    case "time": {
      const t = parseTime(text);
      return t ? { ok: true, value: t } : { ok: false, message: "This is a time field. Give the time as HH:MM in 24-hour form, for example 15:30." };
    }
    case "datetime-local": {
      const m = /^(.+?)(?:T|,? (?:at )?)(\d{1,2}(?::\d{2}){0,2}\s*(?:[ap]\.?\s?m\.?)?)$/i.exec(text);
      const d = m && parseDate(m[1]!);
      const t = m && parseTime(m[2]!);
      return d && t ? { ok: true, value: d + "T" + t } : { ok: false, message: "This field takes a date and time as YYYY-MM-DDTHH:MM, for example 2026-12-25T15:30." };
    }
    case "month": {
      let m = /^(\d{4})[-/](\d{1,2})$/.exec(text);
      if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return { ok: true, value: m[1] + "-" + pad(Number(m[2])) };
      m = /^([a-z]{3,})\.?,? (\d{4})$/i.exec(text);
      if (m && monthOf(m[1]!)) return { ok: true, value: m[2] + "-" + pad(monthOf(m[1]!)) };
      const d = parseDate(text);
      return d ? { ok: true, value: d.slice(0, 7) } : { ok: false, message: "This is a month field. Give it as YYYY-MM, for example 2026-12." };
    }
    case "number":
    case "range": {
      // "1,200" is twelve hundred; "12,50" could be either, so it is not guessed.
      const bare = text.replace(/[\s$€£¥%]/g, "");
      const n = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(bare) ? bare.replace(/,/g, "") : bare;
      return n !== "" && !n.includes(",") && Number.isFinite(Number(n)) ? { ok: true, value: n } : { ok: false, message: "This field takes a number only, for example 1200." };
    }
    default:
      return pass;
  }
}

const WORD_CHAR = /[\p{L}\p{N}-]/u;
const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Which option a person means by `want`: its exact label or value first, then
 * the one option whose label contains it as whole words or is contained in it ("California"
 * for "CA - California"). -1 when none or several fit: Scout does not guess.
 */
export function matchOption(options: ReadonlyArray<{ label: string; value: string }>, want: string): number {
  const w = norm(want);
  if (!w) return options.findIndex((o) => o.value === "" || norm(o.label) === "");
  const labels = options.map((o) => norm(o.label));
  let i = labels.indexOf(w);
  if (i >= 0) return i;
  i = options.findIndex((o) => o.value === want);
  if (i >= 0) return i;
  i = options.findIndex((o) => norm(o.value) === w);
  if (i >= 0) return i;
  // Whole words only: "Men" is not "Women", and "Small" is not "X-Small".
  const within = (hay: string, needle: string): boolean => {
    for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
      const before = hay[at - 1] ?? " ";
      const after = hay[at + needle.length] ?? " ";
      if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return true;
    }
    return false;
  };
  const tiers: Array<(label: string) => boolean> = [
    (l) => within(l, w),
    (l) => l.length >= 3 && within(w, l),
  ];
  for (const fits of tiers) {
    const hits = labels.flatMap((l, k) => (l && fits(l) ? [k] : []));
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) return -1;
  }
  return -1;
}

/** For the model when nothing matched: the options closest to what it asked for, then the first few. */
export function optionHelp(options: ReadonlyArray<{ label: string }>, want: string): string {
  const words = norm(want).split(/[^\p{L}\p{N}]+/u).filter((x) => x.length >= 2);
  const labels = options.map((o) => o.label.replace(/\s+/g, " ").trim().slice(0, 60)).filter(Boolean);
  const near = labels.filter((l) => words.some((x) => l.toLowerCase().includes(x)));
  const shown = [...new Set([...near, ...labels])].slice(0, 12);
  return "No single option matches " + JSON.stringify(want.slice(0, 60)) + ". Use one of the option labels exactly"
    + (shown.length ? ", for example: " + shown.map((l) => JSON.stringify(l)).join(", ") + (labels.length > shown.length ? " (" + labels.length + " options in all)" : "") : "") + ".";
}
