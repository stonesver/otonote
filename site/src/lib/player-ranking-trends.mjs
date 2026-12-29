const HOUR = 3_600_000;

function add(parent, tag, text = '', className = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  parent.append(node);
  return node;
}

export function cutoffSeries(tiers, captured, end, period) {
  return tiers.flatMap(tier => {
    const {score, projectedFinal, samples} = tier;
    if (period === 'final') {
      if (projectedFinal == null) return [];
      return [{...tier, samples:[{time:captured, points:score}, {time:end, points:projectedFinal}]}];
    }
    const recent = samples.filter(row => row.time >= captured - period * HOUR);
    return recent.length ? [{...tier, samples:recent}] : [];
  });
}

function inspect(plot, series, times, x, clock, format, en) {
  const guide = add(plot, 'div', '', 'pr-cutoff-guide');
  const card = add(guide, 'div');
  guide.hidden = true;
  guide.setAttribute('aria-hidden', 'true');
  let index;
  const show = next => {
    index = next;
    const time = times[index], position = x(time);
    const label = clock(time);
    card.replaceChildren();
    add(card, 'strong', label);
    const values = [label];
    for (const {rank, samples, color} of series) {
      const point = samples.find(row => row.time === time);
      if (!point) continue;
      const line = add(card, 'div', 'T' + rank);
      line.style.color = color;
      add(line, 'b', format(point.points));
      values.push('Top ' + rank + ' ' + format(point.points) + ' PT');
    }
    guide.style.left = position + '%';
    guide.classList.toggle('is-left', position > 50);
    plot.setAttribute('aria-valuenow', index);
    plot.setAttribute('aria-valuetext', values.join(', '));
    guide.hidden = false;
  };
  plot.tabIndex = 0;
  plot.setAttribute('role', 'slider');
  plot.setAttribute('aria-label', en ? 'Explore cutoff history' : '逐次查看实测榜线');
  plot.setAttribute('aria-valuemin', 0);
  plot.setAttribute('aria-valuemax', times.length - 1);
  show(times.length - 1);
  guide.hidden = true;
  plot.onfocus = () => { guide.hidden = false; };
  plot.onblur = () => { guide.hidden = true; };
  plot.onpointerleave = event => { if (event.pointerType !== 'touch') guide.hidden = true; };
  plot.onpointerdown = plot.onpointermove = event => {
    const bounds = plot.getBoundingClientRect();
    const offset = 100 * (event.clientX - bounds.left) / bounds.width;
    const next = times.findIndex((time, i) => i === times.length - 1 || offset < (x(time) + x(times[i + 1])) / 2);
    if (next !== index || guide.hidden) show(next);
  };
  plot.onkeydown = event => {
    const next = {ArrowLeft:index - 1, ArrowDown:index - 1, ArrowRight:index + 1, ArrowUp:index + 1,
      Home:0, End:times.length - 1}[event.key];
    if (next != null) {
      event.preventDefault();
      show(Math.max(0, Math.min(times.length - 1, next)));
    }
    if (event.key === 'Escape') guide.hidden = true;
  };
}

function drawPlot(host, series, forecast, en, format) {
  host.replaceChildren();
  const points = series.flatMap(row => row.samples);
  const times = [...new Set(points.map(row => row.time))].sort((a, b) => a - b);
  if (times.length < 2) {
    add(host, 'p', en ? 'Two captures are needed to draw a trend.' : '该时段还没有两次采集记录，暂无法绘制趋势。');
    return;
  }
  const start = times[0], end = times.at(-1);
  const x = time => 100 * (time - start) / (end - start);
  const scores = points.map(row => row.points);
  const min = Math.min(...scores), max = Math.max(...scores);
  const target = Math.max(1, (max - min) / 4);
  const unit = 10 ** Math.floor(Math.log10(target));
  const step = Math.ceil(target / unit) * unit;
  const base = Math.max(0, Math.floor(min / step) * step - (min === max ? step * 2 : 0));
  const intervals = min === max ? 4 : Math.ceil((max - base) / step);
  const y = value => 100 - 100 * (value - base) / (step * intervals);
  const locale = en ? 'en-US' : 'zh-CN';
  const short = new Intl.NumberFormat(locale, {notation:'compact', maximumSignificantDigits:3});
  const axis = add(host, 'div', '', 'pr-cutoff-scale');
  const ticks = Array.from({length:intervals + 1}, (_, i) => base + step * (intervals - i));
  const compact = ticks.map(short.format);
  for (const label of new Set(compact).size === ticks.length ? compact : ticks.map(format)) add(axis, 'span', label);
  const plot = add(host, 'div', '', 'pr-cutoff-plot');
  plot.style.setProperty('--grid-step', 100 / intervals + '%');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  plot.append(svg);
  for (const [line, {color, samples}] of series.entries()) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('stroke', color);
    // Offset adjacent dashes so both colors remain visible when ranks converge.
    if (forecast) path.setAttribute('stroke-dashoffset', line % 2 * 5);
    path.setAttribute('d', samples.map(({time, points, index}, i) => {
      const gap = !i || (!forecast && index !== samples[i - 1].index + 1);
      return (gap ? 'M' : 'L') + x(time) + ',' + y(points);
    }).join(' '));
    svg.append(path);
    samples.forEach(({time, points, index}, i) => {
      if (!forecast && samples[i + 1]?.index === index + 1) return;
      const dot = add(plot, 'i');
      dot.style.left = x(time) + '%';
      dot.style.top = y(points) + '%';
      dot.style.color = color;
    });
  }
  const date = forecast || new Date(start).toDateString() !== new Date(end).toDateString();
  const clock = new Intl.DateTimeFormat(locale, {hourCycle:'h23', hour:'2-digit', minute:'2-digit',
    ...(date && {month:'numeric', day:'numeric'})}).format;
  const labels = add(host, 'div', '', 'pr-cutoff-time');
  add(labels, 'span', clock(start));
  if (!date) add(labels, 'span', clock((end + start) / 2));
  add(labels, 'span', clock(end));
  if (forecast) {
    plot.setAttribute('role', 'img');
    plot.setAttribute('aria-label', en ? 'Current to estimated final PT, values in table' : '当前至预计收官 PT，具体数值见表格');
  } else inspect(plot, series, times, x, clock, format, en);
  return times.length;
}

export function renderCutoffTrends(section, tiers, captured, end, en) {
  const format = new Intl.NumberFormat(en ? 'en-US' : 'zh-CN').format;
  const title = en ? 'Server cutoffs · PT' : '本服榜线 · PT';
  const hasRate = tiers.some(row => row.hourly != null);
  const hasForecast = tiers.some(row => row.projectedFinal != null);
  const history = tiers.some(row => row.samples.length > 1);
  const header = add(section, 'div', '', 'pr-cutoff-header');
  add(header, 'h3', title);
  const body = add(section, 'div', '', 'pr-cutoff-body');
  const graph = history && add(body, 'div', '', 'pr-cutoff-graph');
  const table = add(add(body, 'div', '', 'pr-cutoff-values'), 'table');
  table.setAttribute('aria-label', title);
  const head = add(add(table, 'thead'), 'tr');
  add(head, 'th', en ? 'Rank' : '档位');
  add(head, 'th', en ? 'Current' : '当前');
  if (hasRate) add(head, 'th', en ? '1h PT/h' : '近 1h 时速');
  if (hasForecast) add(head, 'th', en ? 'Est. final' : '预计收官');
  const rows = add(table, 'tbody');
  const ranks = new Map(), controls = new Map();
  let selected = null, period = 24;
  const lines = tiers.map((tier, i) => ({...tier, color:'var(--theme-chart-' + (1 + i % 5) + ')'}));
  for (const {rank, score, hourly, projectedFinal, color} of lines) {
    const row = add(rows, 'tr');
    row.style.setProperty('--tier', color);
    const label = add(row, 'th');
    label.scope = 'row';
    const name = 'T' + rank;
    if (history) {
      const button = add(label, 'button', name);
      button.type = 'button';
      button.setAttribute('aria-label', en ? 'Isolate top ' + rank : '单独查看前 ' + rank + ' 名榜线');
      button.onclick = () => { selected = rank === selected ? null : rank; draw(); };
      ranks.set(rank, button);
    } else label.textContent = name;
    add(row, 'td', format(score));
    if (hasRate) add(row, 'td', hourly == null ? '—' : format(hourly));
    if (hasForecast) add(row, 'td', projectedFinal == null ? '—' : format(projectedFinal), 'pr-cutoff-estimate');
  }
  if (!history) return;
  const tabs = add(header, 'div', '', 'ui-segmented');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', en ? 'Chart range' : '榜线图范围');
  const periods = [1, 6, 24];
  if (hasForecast) periods.push('final');
  for (const key of periods) {
    const button = add(tabs, 'button', key === 'final' ? (en ? 'Forecast' : '收官预测') : key + 'h');
    button.type = 'button';
    button.onclick = () => { period = key; draw(); };
    controls.set(key, button);
  }
  const note = add(section, 'p');
  function draw() {
    const active = lines.filter(row => !selected || row.rank === selected);
    if (hasForecast) {
      const missing = !active.some(row => row.projectedFinal != null);
      controls.get('final').disabled = missing;
      if (missing && period === 'final') period = 24;
    }
    for (const [key, button] of controls) button.setAttribute('aria-pressed', key === period);
    for (const [rank, button] of ranks) button.setAttribute('aria-pressed', rank === selected);
    const forecast = period === 'final';
    graph.classList.toggle('is-forecast', forecast);
    const series = cutoffSeries(active, captured, end, period);
    const count = drawPlot(graph, series, forecast, en, format);
    note.textContent = '';
    if (forecast) note.textContent = en
      ? 'Dashed lines show estimates. Rank adjustments can produce ties.' : '虚线为收官预测，按名次校正后可并列。';
    else if (count) note.textContent = en
      ? count + ' captures · Inspect the chart for exact PT.' : count + ' 次采集，滑动查看 PT。';
    note.textContent += selected ? (en ? ' Select the rank again to show all.' : '再点档位显示全部。')
      : (en ? ' Select a rank to zoom in.' : '点档位单独查看。');
  }
  draw();
}
