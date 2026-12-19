import type { Timing } from "./schedule";

export interface Draft {
  name: string;
  steps: string[];
  timing?: Timing;
}

export const examples: Draft[] = [
  { name: "Deal Hunter", steps: [
    "Identify the exact model, variant, seller and displayed price of {{product}}. Record the product URL.",
    "Look for public promotions and coupon terms on the merchant’s site. Search for other offers on the same variant. Do not apply codes, change a cart or buy anything.",
    "Compare the offers including known shipping and fees. Cite links and distinguish confirmed prices from unverified coupon savings.",
  ] },
  { name: "RunPod GPU Shopper", steps: [
    "On RunPod, find available GPUs with at least {{VRAM}} GB per GPU. Record hourly rates, locations, availability and pricing type. Do not deploy or add funds.",
    "Calculate costs for {{hours}} hours per GPU. Separate storage charges and flag missing prices.",
    "Rank the best three options for {{workload}}. Explain the tradeoffs and cite the rates. Do not rent anything.",
  ] },
  { name: "Competitor Research", steps: [
    "Identify the audience, core promises and distinguishing features of the company on this page.",
    "Check the public product and pricing pages. Record prices, limits and trial conditions with links.",
    "Compare against {{our product}}. Separate supported gaps from assumptions and propose three opportunities.",
  ] },
  { name: "GitHub Reviewer", steps: [
    "Read this repository’s README and summarize its purpose, installation requirements and license.",
    "Review recent commits, releases and open issues. Identify recurring maintenance concerns with dates and links.",
    "Summarize adoption tradeoffs for {{use case}}. Do not run code or modify the repository.",
  ] },
  { name: "Website Auditor", steps: [
    "Review this page from the perspective of {{audience}}. Identify the main promise and primary action.",
    "Inspect navigation, readability, form labels, trust signals and friction along the path to {{goal}}. Do not submit forms.",
    "Prioritize five specific improvements with supporting page evidence and a way to measure each change.",
  ] },
  { name: "Travel Planner", steps: [
    "Find accommodation options on this site in {{destination}} for {{dates}} for {{guests}} guests within {{budget}}. Do not book anything.",
    "Compare available prices, taxes, cancellation terms, location and amenities. Report gaps explicitly.",
    "Recommend three options with links, total estimated costs and reasons. Do not reserve or pay.",
  ] },
  { name: "Form Assistant", steps: [
    "Inspect this form for {{purpose}} and list required fields. Leave all fields unchanged.",
    "Fill only empty, non-sensitive fields with these details supplied by me: {{details}}. Skip uncertain values and never submit.",
    "Check for validation errors, list what still needs attention and leave the form for my review.",
  ] },
  { name: "Review a product", steps: ["Find the displayed price and product specifications for {{item}} on this page.", "Check the page for shipping and returns. Report missing details.", "Use the findings to list tradeoffs for {{item}}. Do not buy anything."] },
  { name: "Research brief", steps: ["Read the page and list its main claims about {{topic}}.", "Identify the evidence on the page for each claim and flag gaps.", "Write a short brief on {{topic}} using those findings and cite the page."] },
  { name: "Prepare a form", steps: ["Identify the fields needed for {{purpose}}. Leave the form unchanged.", "List missing information and suggest what to prepare. Do not submit anything."] },
];
