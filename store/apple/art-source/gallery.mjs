import { readFileSync } from "node:fs";

export const sizes = [
  {
    layout: "phone",
    dev: "iphone",
    w: 402,
    h: 874,
    scale: 3,
    suffix: "-iphone-6.9",
    zoom: 440 / 402,
    px: [1320, 2868],
  },
  { layout: "phone", dev: "iphone", w: 402, h: 874, scale: 3, suffix: "-iphone-6.3", px: [1206, 2622] },
  { layout: "pad", dev: "ipad", w: 1032, h: 1376, scale: 2, suffix: "-ipad-13", px: [2064, 2752] },
  { layout: "mac", dev: "mac", w: 1440, h: 900, scale: 2, suffix: "", px: [2880, 1800] },
];
export const shots = JSON.parse(readFileSync(new URL("shots.json", import.meta.url), "utf8"));

export const forDisplay = (display) => shots.filter((shot) => !shot.macOnly || display.dev === "mac");
export const fileName = (display, shot) => shot.name + display.suffix + ".png";
