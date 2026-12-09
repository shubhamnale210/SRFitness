import { html } from '../lib/html.mjs';

/**
 * Accessible bar chart. The SVG is labelled for screen readers and every bar
 * has a <title>; the exact numbers are also given in a table below it.
 * @param {{label: string, value: number}[]} data
 */
export function barChart({ id, title, data, format = (v) => String(v), unit = '', height = 180, alt = false, width = 640, labels = 12 }) {
  const w = width, h = height, padL = 44, padB = 26, padT = 8, padR = 4;
  const max = Math.max(1, ...data.map((d) => d.value));
  const nice = niceMax(max);
  const bw = (w - padL - padR) / Math.max(data.length, 1);
  const y = (v) => padT + (h - padT - padB) * (1 - v / nice);
  const ticks = [0, nice / 2, nice];
  const every = Math.ceil(data.length / labels);
  const total = data.reduce((s, d) => s + d.value, 0);
  return html`<figure class="chart-fig">
    <svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="${id}-t ${id}-d">
      <title id="${id}-t">${title}</title>
      <desc id="${id}-d">${data.length} values, highest ${format(max)}${unit}, total ${format(total)}${unit}. Exact values are in the table below.</desc>
      ${ticks.map((t) => html`<line class="grid" x1="${padL}" x2="${w - padR}" y1="${y(t)}" y2="${y(t)}"/><text x="${padL - 6}" y="${y(t) + 4}" text-anchor="end">${shortNum(t)}</text>`)}
      ${data.map((d, i) => {
        const bh = Math.max(0, h - padB - y(d.value));
        return html`<rect class="${alt ? 'bar-alt' : 'bar'}" x="${padL + i * bw + bw * 0.15}" y="${h - padB - bh}" width="${bw * 0.7}" height="${bh}" rx="${Math.min(4, bw * 0.2)}"><title>${d.label}: ${format(d.value)}${unit}</title></rect>
          ${i % every === 0 ? html`<text x="${padL + i * bw + bw / 2}" y="${h - 8}" text-anchor="middle">${d.short ?? d.label}</text>` : ''}`;
      })}
      <line class="axis" x1="${padL}" x2="${w - padR}" y1="${h - padB}" y2="${h - padB}"/>
    </svg>
    <details class="data-table"><summary>Show the numbers for “${title}”</summary>
      <table><thead><tr><th scope="col">Period</th><th scope="col" class="num">Value</th></tr></thead>
      <tbody>${data.map((d) => html`<tr><td>${d.label}</td><td class="num">${format(d.value)}${unit}</td></tr>`)}</tbody></table>
    </details>
  </figure>`;
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
const shortNum = (n) => (n >= 1e5 ? `${+(n / 1e5).toFixed(1)}L` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
