"use strict";

function makeDemoMesh() {
  const vertices = [], triangles = [], chart = [], uv = [];
  const rings = 12, slices = 20;
  function ellipsoid(cx, cy, rx, ry, rz, front, back = front) {
    const start = vertices.length / 3;
    for (let row = 0; row <= rings; row++) {
      const latitude = Math.PI * row / rings;
      for (let column = 0; column <= slices; column++) {
        const angle = 2 * Math.PI * column / slices;
        vertices.push(cx + rx * Math.sin(latitude) * Math.sin(angle),
          cy + ry * Math.cos(latitude), rz * Math.sin(latitude) * Math.cos(angle));
      }
    }
    for (let row = 0; row < rings; row++) {
      for (let column = 0; column < slices; column++) {
        const a = start + row * (slices + 1) + column;
        const b = a + 1, c = a + slices + 1, d = c + 1;
        const label = Math.cos(2 * Math.PI * (column + 0.5) / slices) >= 0 ? front : back;
        const l = column / slices, r = (column + 1) / slices;
        const t = row / rings, btm = (row + 1) / rings;
        triangles.push(a, c, b, b, c, d);
        uv.push(l, t, l, btm, r, t, r, t, l, btm, r, btm);
        chart.push(label, label);
      }
    }
  }
  ellipsoid(0, .73, .14, .18, .135, 23, 24);
  ellipsoid(0, .40, .235, .18, .128, 1, 2);
  ellipsoid(0, .12, .18, .26, .12, 1, 2);
  for (const side of [-1, 1]) {
    const offset = side > 0 ? 1 : 0;
    ellipsoid(side * .32, .37, .16, .07, .07, 16 - offset);
    ellipsoid(side * .52, .37, .14, .052, .056, 20 - offset);
    ellipsoid(side * .66, .37, .065, .047, .047, 3 + offset);
    ellipsoid(side * .092, -.22, .091, .235, .082, 7 + offset);
    ellipsoid(side * .097, -.59, .067, .217, .067, 11 + offset);
    ellipsoid(side * .098, -.82, .074, .052, .113, 6 - offset);
  }
  return { format: "densepose-mesh-v1", kind: "synthetic", name: "合成 3D 人体", vertices, triangles, chart, uv,
    parts: [{ name: "全身", charts: [...new Set(chart)] }, { name: "头部", charts: [23, 24] },
      { name: "躯干", charts: [1, 2] },
      { name: "左手臂", charts: [15, 19] }, { name: "右手臂", charts: [16, 20] },
      { name: "左手", charts: [4] }, { name: "右手", charts: [3] },
      { name: "左腿", charts: [8, 12] }, { name: "右腿", charts: [7, 11] },
      { name: "左脚", charts: [5] }, { name: "右脚", charts: [6] }] };
}
