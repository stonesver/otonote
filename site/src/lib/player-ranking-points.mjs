import {renderCutoffTrends} from './player-ranking-trends.mjs';
import {eventTimestamp} from './event-time.mjs';
import {rankingEventState} from './player-ranking-events.mjs';
import {cutoffRate, orderCutoffForecasts} from './player-ranking-forecast.mjs';

const HOUR = 3_600_000;
// Allow a little scheduling jitter around the ten-minute capture interval.
const MIN_WINDOW = 8 * 60_000;

/** Older snapshots have the player list but no separate reward cutoffs. */
export function pointCutoffs(data, event, previous = []) {
  return data.cutoffs ?? previous.concat(data.entries
    .filter(row => row.rank <= 100 && event?.rewardRanks?.includes(row.rank))
    .map(({rank, score}) => ({rank, score})));
}

export function serverProgress(data, event, now = Date.now()) {
  const prior = data.serverPoints == null ? data.pointHistory?.at(-1) : null;
  const local = prior?.points ?? data.serverPoints;
  const jp = data.serverId === 'jp';
  const total = jp ? {
    points:local, observedAt:prior?.observedAt ?? data.observedAt,
    expiresAt:prior ? null : data.expiresAt, history:data.pointHistory,
  } : data.globalProgress;
  const contribution = jp ? undefined : local;
  const priorAt = prior?.observedAt;
  if (!total) return contribution == null ? null : {contribution, priorAt};
  const {points, observedAt, oldestAt} = total;
  if (points == null) return null;
  const goals = event?.pointGoals;
  const target = goals?.at(-1);
  const next = goals?.find(goal => goal > points);
  const pace = pointPace(total, data, event, now, {target, combined:!jp});
  return {points, target, next, contribution, priorAt, observedAt, oldestAt, ...pace};
}

export function cutoffProgress(data, event, now = Date.now()) {
  const tiers = data.cutoffs.map(({rank, score}) => {
    const history = (data.cutoffHistory ?? []).map((row, index) => ({
      index,
      observedAt:row.observedAt,
      points:row.cutoffs.find(cutoff => cutoff.rank === rank)?.score,
    })).filter(row => row.points != null);
    const series = {points:score, observedAt:data.observedAt, expiresAt:data.expiresAt, history};
    return {rank, score, ...pointPace(series, data, event, now, {cutoff:true})};
  });
  return orderCutoffForecasts(tiers.sort((a, b) => a.rank - b.rank));
}

function pointPace({points, observedAt, expiresAt, history}, data, event, now, {target, combined, cutoff} = {}) {
  const captured = Date.parse(observedAt);
  const since = captured - (combined || cutoff ? 24 : 1) * HOUR;
  const samples = (history ?? []).map(row => ({...row, time:Date.parse(row.observedAt)}))
    .filter(row => row.time >= since && row.time <= captured);
  const fresh = Date.parse(expiresAt) > now && data.status !== 'stale' && !data.isFinal;
  const result = {samples, fresh};
  const recent = cutoff ? samples.filter(row => row.time >= captured - HOUR) : samples;
  const current = recent.at(-1);
  if (recent.length < 2 || current.time !== captured || current.points !== points
      || recent.some((row, i) => i && row.points < recent[i - 1].points)) return result;

  // A capture can repeat the same total or contain only a partial server refresh.
  const readings = combined ? recent.filter(row => row.refreshed).slice(-2) : recent;
  if (readings.length < 2) return result;
  const first = readings[0], last = readings.at(-1);
  const elapsed = last.time - first.time;
  if (elapsed < MIN_WINDOW) return result;
  const rate = (last.points - first.points) * HOUR / elapsed;
  result.hourly = Math.round(rate);
  result.minutes = Math.round(elapsed / 60_000);
  if (combined) result.refreshedAt = last.time;
  if (!rate || !fresh || data.forecastsPaused || Date.parse(data.expiresAt) <= now
      || now - last.time > 2 * HOUR || data.status !== 'available' || data.eventState === 'ended'
      || rankingEventState(event, now) !== 'active') return result;
  const end = eventTimestamp(event.endAt, event.edition, event.timeZone);
  if (!end || end <= now) return result;
  const hoursLeft = (end - last.time) / HOUR;
  const pace = cutoff ? cutoffRate(samples, rate, hoursLeft) : rate;
  const projected = Math.round(last.points + pace * hoursLeft);
  if (projected < points) return result;
  result.projectedFinal = projected;
  if (target > points) {
    const eta = last.time + (target - last.points) * HOUR / rate;
    if (eta > now) {
      if (eta <= end) result.eta = eta;
      else result.afterEnd = true;
    }
  }
  return result;
}

function trend(samples, label) {
  const ns = 'http://www.w3.org/2000/svg';
  const chart = document.createElementNS(ns, 'svg');
  chart.setAttribute('viewBox', '0 0 100 24');
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', label);
  const line = document.createElementNS(ns, 'polyline');
  const values = samples.map(row => row.points);
  const min = Math.min(...values), span = Math.max(...values) - min;
  const start = samples[0].time, duration = samples.at(-1).time - start;
  line.setAttribute('points', samples.map(row =>
    `${100 * (row.time - start) / duration},${span ? 22 - 20 * (row.points - min) / span : 12}`).join(' '));
  chart.append(line);
  return chart;
}

export function showPointSummary(host, data, event, en) {
  // Heading ticks update the combined ETA. Keep the plot and its keyboard
  // focus intact until the snapshot changes or its forecasts expire.
  const chart = data.cutoffs.length && host.querySelector('.pr-point-cutoffs');
  if (chart) host.querySelector('.pr-server-progress')?.remove();
  else host.replaceChildren();
  const locale = en ? 'en-US' : 'zh-CN';
  const fmt = value => value.toLocaleString(locale);
  const time = value => new Date(value).toLocaleString(locale, {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false});
  const add = (parent, tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
  };
  const now = Date.now();
  const progress = serverProgress(data, event, now);
  if (progress) {
    const {points, target, next, samples, hourly, minutes, eta, afterEnd, contribution, priorAt, observedAt, oldestAt, fresh} = progress;
    const section = document.createElement('section');
    section.className = 'pr-server-progress';
    if (chart) host.prepend(section);
    else host.append(section);
    const jp = data.serverId === 'jp';
    const localLabel = en ? 'This server' : '本服贡献';
    const totalLabel = jp ? (en ? 'Server-wide PT' : '全服累计 PT') : (en ? 'Combined PT across 3 servers' : '三服累计 PT');
    const heading = add(section, 'h3', points == null ? localLabel : totalLabel);
    add(heading, 'strong', points == null ? `${fmt(contribution)} PT` : fmt(points));
    if (points == null) {
      add(section, 'p', en ? 'Waiting for data from all three servers.' : '三服数据未齐，暂不显示累计进度。');
    } else if (!jp) {
      const meta = add(section, 'div', '');
      if (contribution != null) add(meta, 'span', `${localLabel} ${fmt(contribution)} PT`);
      const stamp = fresh ? (en ? 'Combined as of' : '三服采集于') : (en ? 'Historical total' : '三服历史合计');
      const range = !fresh && oldestAt && time(oldestAt) !== time(observedAt) ? `${time(oldestAt)} – ` : '';
      add(meta, 'span', `${stamp} ${range}${time(observedAt)}`);
    }
    if (priorAt) add(section, 'p', en ? `This server last recorded at ${time(priorAt)}` : `本服上次采集于 ${time(priorAt)}`);
    if (target) {
      add(heading, 'span', `/ ${fmt(target)}`);
      const bar = add(section, 'progress', '');
      bar.max = target;
      bar.value = Math.min(points, target);
      bar.setAttribute('aria-label', totalLabel);
      add(section, 'p', !next ? (en ? 'All goals reached' : '全部档位已达成') : en
        ? `${fmt(next - points)} PT to the next goal of ${fmt(next)}`
        : `下一档 ${fmt(next)}，还差 ${fmt(next - points)} PT`);
    }
    const waiting = !jp && fresh && !data.forecastsPaused && progress.projectedFinal == null && data.eventState !== 'ended'
      && rankingEventState(event, now) === 'active';
    if (hourly != null || waiting) {
      const pace = add(section, 'div', '');
      if (samples.length > 1) pace.append(trend(samples, en ? `${totalLabel} trend` : `${totalLabel} 趋势`));
      if (hourly != null) {
        const label = jp ? (en ? `Last ${minutes} min` : `采集前 ${minutes} 分钟`)
          : (en ? `Refreshed ${time(progress.refreshedAt)}` : `上次刷新 ${time(progress.refreshedAt)}`);
        add(pace, 'span', en ? `${label} · ${fmt(hourly)} PT/h` : `${label} · ${fmt(hourly)} PT/小时`);
      }
      if (waiting) add(pace, 'span', en ? 'Waiting for total PT updates to estimate the finish.' : '等待累计值刷新后估算收官 PT');
      if (eta) {
        const date = time(eta);
        add(pace, 'span', en ? `Final goal ETA ${date} (local)` : `预计 ${date}（本地时间）达成末档`);
      } else if (afterEnd) {
        add(pace, 'span', en ? 'Below the final goal at this pace' : '按目前速度预计无法在结束前达成末档');
      }
      if (progress.projectedFinal != null) {
        const estimate = add(section, 'p', en ? 'Projected final PT ' : '预计收官 PT ');
        add(estimate, 'strong', fmt(progress.projectedFinal));
        add(estimate, 'span', jp ? (en ? ' at the current pace' : '（按当前时速粗估）')
          : (en ? ' based on the last two updates' : '（按最近两次刷新间的时速粗估）'));
      }
    }
  }
  if (data.cutoffs.length) {
    const tiers = cutoffProgress(data, event, now);
    const end = eventTimestamp(event?.endAt, event?.edition, event?.timeZone);
    const key = [data.serverId, data.eventId, data.observedAt, end, en, tiers.length,
      tiers.some(t => t.projectedFinal != null)].join('/');
    if (!chart || chart.dataset.snapshot !== key) {
      const section = document.createElement('section');
      section.className = 'pr-point-cutoffs';
      section.dataset.snapshot = key;
      renderCutoffTrends(section, tiers, Date.parse(data.observedAt), end, en);
      if (chart) chart.remove();
      host.append(section);
    }
  }
  host.hidden = !host.childElementCount;
}
