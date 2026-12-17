// Original illustrated backgrounds. The composition is drawn at the output
// display's pixel density. The product capture is a separate, intact image.
function landscape(canvas, { w, h, px, sky, seed, layout, name }) {
  const position = (Number(name[0]) - 1) / (layout === "mac" ? 6 : 5);
  const phone = layout === "phone",
    mac = layout === "mac";
  const c = canvas.getContext("2d", { alpha: false });
  canvas.width = px[0];
  canvas.height = px[1];
  c.scale(px[0] / w, px[1] / h);
  const unit = phone ? 1 : mac ? 2.25 : 2;
  const rand = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  const pi = Math.PI;
  const rgb = (s) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16));
  const mix = (a, b, t) =>
    "rgb(" +
    rgb(a)
      .map((v, i) => Math.round(v * (1 - t) + rgb(b)[i] * t))
      .join(",") +
    ")";
  const grad = (g, stops) => {
    for (const [at, color] of stops) g.addColorStop(at, color);
    return g;
  };
  const circle = (x, y, r, color) => {
    c.beginPath();
    c.arc(x, y, r, 0, 2 * pi);
    c.fillStyle = color;
    c.fill();
  };
  function glow(x, y, r, color) {
    circle(
      x,
      y,
      r,
      grad(c.createRadialGradient(x, y, 0, x, y, r), [
        [0, color],
        [1, color.slice(0, 7) + "00"],
      ]),
    );
  }
  function shape(points, color) {
    c.beginPath();
    for (const [x, y] of points) c.lineTo(x, y);
    c.closePath();
    c.fillStyle = color;
    c.fill();
  }
  const horizon = mac ? 675 : phone ? 342 : 601;
  const light = mac ? 0.42 : 0.5;
  c.fillStyle = grad(c.createLinearGradient(0, 0, 0, horizon), [
    [0, sky[0]],
    [0.55, sky[1]],
    [0.74, sky[2]],
    [0.92, sky[3]],
    [1, sky[4]],
  ]);
  c.fillRect(0, 0, w, h);
  // Fine starlight with the open part of the sky reserved for type.
  for (let i = 0; i < (mac ? 530 : phone ? 164 : 260); i++) {
    const x = rand() * w,
      y = rand() * horizon * 0.8;
    const side = mac
      ? x > 0.48 * w || y < 0.12 * h || x < 0.05 * w
      : x < 0.14 * w || x > 0.86 * w || y < 0.06 * horizon;
    const intensity = rand() ** 2;
    c.globalAlpha = (side ? 0.85 : 0.35) * intensity;
    circle(x, y, (0.12 + rand() * 0.68) * unit, "#fff9ef");
  }
  c.globalAlpha = 1;
  function flare(x, y, r) {
    glow(x, y, r * 2.6, "#ffefc22b");
    c.fillStyle = "#fff8db";
    c.beginPath();
    for (let i = 0; i < 4; i++) {
      const a = (pi * i) / 2;
      c.lineTo(x + Math.sin(a) * r * 0.77, y - Math.cos(a) * r);
      const b = a + pi / 2;
      c.bezierCurveTo(
        x + Math.sin(a) * r * 0.1,
        y - Math.cos(a) * r * 0.1,
        x + Math.sin(b) * r * 0.1,
        y - Math.cos(b) * r * 0.1,
        x + Math.sin(b) * r * 0.77,
        y - Math.cos(b) * r,
      );
    }
    c.fill();
  }
  if (mac) {
    flare(604, 109, 9);
    flare(757, 208, 5);
    flare(47, 309, 5);
  } else {
    flare(w * 0.108, horizon * 0.178, 4 * unit);
    flare(w * 0.919, horizon * 0.308, 3 * unit);
    flare(w * 0.812, horizon * 0.074, 2.7 * unit);
  }
  const moonX = mac ? 734 : phone ? 367 : 883,
    moonY = mac ? 172 : phone ? 188 : 349;
  const r = mac ? 37 : phone ? 12 : 30;
  glow(moonX, moonY, r * 5, "#fff9d555");
  c.save();
  c.translate(moonX, moonY);
  c.rotate(-0.66);
  c.beginPath();
  c.arc(0, 0, r, 0.404 * pi, 1.596 * pi);
  c.bezierCurveTo(-0.65 * r, -0.59 * r, -0.65 * r, 0.59 * r, 0.297 * r, 0.955 * r);
  c.closePath();
  c.fillStyle = "#fff6d9";
  c.fill();
  c.restore();
  // Veils of mist, sloping above the treeline.
  for (let i = 0; i < 10; i++) {
    const x = rand() * w,
      y = horizon * (0.72 + rand() * 0.24);
    c.save();
    c.translate(x, y);
    c.rotate(-0.1);
    c.scale(1, 0.016 + rand() * 0.024);
    glow(0, 0, w * (0.08 + rand() * 0.31), sky[4] + "38");
    c.restore();
  }
  function pine(x, y, size, color) {
    if (size < 1) return;
    c.fillStyle = color;
    c.fillRect(x - 0.014 * size, y - 0.64 * size, 0.028 * size, 0.67 * size);
    const width = size * (0.12 + 0.12 * rand());
    const branches = size > 45 ? 17 : 9;
    const points = [[x, y - size]];
    for (const dir of [-1, 1]) {
      const side = [];
      for (let j = 1; j <= branches; j++) {
        const t = j / branches;
        const dy = y - size * (0.98 - t * 0.87);
        const spread = width * dir * Math.pow(t, 0.85) * (0.6 + 0.45 * rand());
        side.push(
          [x + spread * 0.47, dy - size * 0.11],
          [x + spread * 0.77, dy - size * 0.052],
          [x + spread * 0.67, dy - size * 0.053],
          [x + spread, dy],
        );
      }
      points.push(...(dir === 1 ? side.reverse() : side));
    }
    shape(points, color);
  }
  function ridge(points, scale) {
    const result = [points[0]];
    const edge = (a, b, m) => {
      if (b[0] - a[0] < unit * 1.7) {
        result.push(b);
        return;
      }
      const mid = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5 + (rand() - 0.5) * m];
      edge(a, mid, m * 0.57);
      edge(mid, b, m * 0.57);
    };
    for (let i = 1; i < points.length; i++) edge(points[i - 1], points[i], scale);
    return result;
  }
  const lake = mac ? 747 : phone ? 663 : 1040;
  const ink = "#030d19";
  // Alpine peaks with sharp lit faces and shaded gullies.
  for (let layer = 0; layer < 3; layer++) {
    const a = layer === 0 ? 0.45 : layer === 1 ? 0.66 : 0.88;
    const base = horizon * (mac ? 1.05 : 1.08) + layer * unit * 23;
    const points = [];
    for (let j = 0; j <= 12; j++) {
      const x = (w * j) / 12;
      const height = (0.065 + 0.17 * rand() + 0.116 * Math.abs(j / 6 - 1)) * horizon;
      const y = base - height;
      points.push([x, y]);
    }
    const rock = ridge(points, unit * 14);
    const color = mix(sky[2], sky[0], a);
    const fog = mix(sky[3], sky[1], a * 0.75);
    shape(
      [...rock, [w, lake], [0, lake]],
      grad(c.createLinearGradient(0, base - horizon * 0.3, 0, lake), [
        [0, color],
        [1, fog],
      ]),
    );
    for (let j = 1; j < points.length - 1; j++) {
      const [x, y] = points[j];
      if (y > points[j - 1][1] || y > points[j + 1][1]) continue;
      const dir = x > w * light ? -1 : 1;
      const edge = rock.filter((pt) => dir * (pt[0] - x) >= 0 && dir * (pt[0] - x) <= w / 12);
      if (dir < 0) edge.reverse();
      c.globalAlpha = 0.11;
      const facet = [[x, y]];
      for (let i = 1; i < 7; i++) facet.push([x + dir * w * (rand() + 0.06) * i * 0.003, y + unit * i * 4]);
      const shade = grad(c.createLinearGradient(0, y, 0, y + unit * 24), [
        [0, sky[4]],
        [1, sky[4] + "00"],
      ]);
      shape([...edge, ...facet.reverse()], shade);
      c.globalAlpha = 1;
    }
  }
  for (let i = 0; i < 3; i++) {
    const pts = [];
    for (let k = 0; k <= 6; k++)
      pts.push([
        (k * w) / 6,
        lake - unit * (15 + 32 * rand() + Math.abs(k - 3) * (mac ? 18 : 40)) * (1 - 0.31 * i),
      ]);
    const line = ridge(pts, 13 * unit);
    const color = mix(sky[1], ink, 0.2 + 0.25 * i);
    shape([...line, [w, lake + 1], [0, lake + 1]], color);
    for (const [x, y] of line) pine(x, y, unit * (4 + rand() * 14) * (i + 1) * 0.6, color);
  }
  c.fillStyle = grad(c.createLinearGradient(0, lake, 0, h), [
    [0, mix(sky[2], ink, 0.48)],
    [0.46, sky[1]],
    [1, ink],
  ]);
  c.fillRect(0, lake, w, h - lake);
  for (let i = 0; i < 640; i++) {
    const t = rand(),
      x = rand() * w,
      y = lake + (h - lake) * t;
    c.globalAlpha = 0.04 + rand() * 0.24;
    c.fillStyle = Math.abs(x - w * 0.38) < w * (rand() * 0.071 + t * 0.05) ? sky[4] : sky[3];
    c.fillRect(x, y, unit * rand() * (3 + t * 18), unit * 0.5);
  }
  c.globalAlpha = 1;
  for (const direction of [-1, 1]) {
    const start = direction === 1 ? 0 : w;
    const end = direction === 1 ? 0.32 : 0.52;
    for (let i = 0; i < 3; i++) {
      const color = mix(sky[1], ink, 0.55 + i * 0.21);
      const width = w * end * (1 - 0.26 * i);
      const base = lake + unit * (17 + i * 19);
      const maxHeight = (phone ? 140 : mac ? 70 : 122) * unit * (0.6 + 0.2 * i);
      const pts = [];
      for (let j = 0; j <= 95; j++) {
        const t = j / 95,
          x = start + direction * width * t;
        const y = base - unit * 18 * (1 - t) ** 1.4;
        pts.push([x, y]);
        pine(x, y, maxHeight * (1 - t) ** 1.8 * (0.27 + rand() * 0.9), color);
      }
      shape([...pts, [start, base + unit * 3]], color);
      if (i === 2)
        shape([...pts, [start + direction * width * 0.35, base + unit * 3], [start, base + unit * 8]], color);
    }
  }
  // Dark framing trees and the road at the bottom edge of each scene.
  const road = h - (mac ? 48 : phone ? 16 : 28);
  shape(
    [
      [0, h * 0.9],
      [w * 0.15, road - 1],
      [w * 0.85, road - 1],
      [w, road - 35],
      [w, h],
      [0, h],
    ],
    ink,
  );
  for (let i = 0; i < 55; i++) {
    const x = rand() * w;
    const height = (phone ? 150 : 120) * unit * (0.2 + rand()) * Math.max(0.1, Math.abs(x / w - 0.37) * 2) ** 2;
    if (x > w * 0.13 && x < w * 0.87) continue;
    pine(x, road - 2, height, ink);
  }
  // A small trail truck in Scout's icon colors, with warm headlights.
  const tx = w * (mac ? 0.18 + 0.24 * position : 0.235 + 0.53 * position),
    ty = road - 2;
  const s = phone ? 0.91 : mac ? 1.78 : 1.55;
  c.save();
  c.translate(tx, ty);
  c.scale(s, s);
  glow(17, -7, 22, "#ffd47444");
  shape(
    [
      [14, -9],
      [80, -2],
      [80, 0],
      [14, -5],
    ],
    grad(c.createLinearGradient(13, -9, 76, 0), [
      [0, "#ffe89890"],
      [1, "#ffdf8000"],
    ]),
  );
  shape(
    [
      [-13, -9],
      [-9, -18],
      [3, -18],
      [7, -10],
    ],
    "#92ac6f",
  );
  shape(
    [
      [-4, -16],
      [2, -16],
      [5, -10],
      [-4, -10],
    ],
    "#fdd28e",
  );
  shape(
    [
      [-8, -16],
      [-6, -16],
      [-6, -10],
      [-10, -10],
    ],
    "#87a5a5",
  );
  c.fillStyle = "#71995d";
  c.beginPath();
  c.roundRect(-17, -11, 34, 9, 2);
  c.fill();
  c.fillStyle = "#ffe7a7";
  c.fillRect(15, -9, 2, 3);
  c.fillStyle = "#fb8758";
  c.fillRect(-17, -9, 2, 3);
  for (const x of [-10, 10]) {
    circle(x, -3, 4, "#000814");
    circle(x, -3, 2, "#a9bdb7");
  }
  c.restore();
  // Give the caption a quiet sky even in the lighter palettes.
  if (mac) {
    c.save();
    c.scale(1.32, 1);
    glow(191, 274, 501, sky[0] + "d8");
    c.restore();
  } else {
    c.fillStyle = grad(c.createLinearGradient(0, 0, 0, horizon * 0.7), [
      [0, sky[0] + "00"],
      [0.77, sky[0] + "66"],
      [1, sky[0] + "00"],
    ]);
    c.fillRect(0, 0, w, horizon * 0.72);
  }
}
