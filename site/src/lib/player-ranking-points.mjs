import {eventTimestamp} from './event-time.mjs';
import {rankingEventState} from './player-ranking-events.mjs';

const HOUR = 3_600_000;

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
  const {points, observedAt, oldestAt, expiresAt, history} = total;
  if (points == null) return null;
  const goals = event?.pointGoals;
  const target = goals?.at(-1);
  const next = goals?.find(goal => goal > points);
  const captured = Date.parse(observedAt);
  const samples = (history ?? []).map(row => ({time:Date.parse(row.observedAt), points:row.points}))
    .filter(row => row.time >= captured - HOUR && row.time <= captured);
  const fresh = Date.parse(expiresAt) > now && data.status !== 'stale' && !data.isFinal;
  const result = {points, target, next, samples, contribution, priorAt, observedAt, oldestAt, fresh};
  const first = samples[0], last = samples.at(-1);
  if (samples.length < 2 || last.time !== captured || first.time >= captured || last.points !== points) return result;

  const elapsed = captured - first.time;
  const rate = (points - first.points) * HOUR / elapsed;
  if (rate < 0) return result;
  result.hourly = Math.round(rate);
  result.minutes = Math.round(elapsed / 60_000);
  if (rate > 0 && next && fresh && data.status === 'available' && data.eventState !== 'ended'
      && rankingEventState(event, now) === 'active') {
    const end = eventTimestamp(event.endAt, event.edition, event.timeZone);
    const eta = captured + (target - points) * HOUR / rate;
    if (end && eta > now) {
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
  host.replaceChildren();
  const locale = en ? 'en-US' : 'zh-CN';
  const fmt = value => value.toLocaleString(locale);
  const time = value => new Date(value).toLocaleString(locale, {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false});
  const add = (parent, tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
  };
  const progress = serverProgress(data, event);
  if (progress) {
    const {points, target, next, samples, hourly, minutes, eta, afterEnd, contribution, priorAt, observedAt, oldestAt, fresh} = progress;
    const section = add(host, 'section', '');
    section.className = 'pr-server-progress';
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
    if (hourly != null) {
      const pace = add(section, 'div', '');
      const label = en ? `Last ${minutes} min` : `采集前 ${minutes} 分钟`;
      pace.append(trend(samples, `${totalLabel} · ${label}`));
      add(pace, 'span', en ? `${label} · ${fmt(hourly)} PT/h` : `${label} · ${fmt(hourly)} PT/小时`);
      if (eta) {
        const date = time(eta);
        add(pace, 'span', en ? `Final goal ETA ${date} (local)` : `预计 ${date}（本地时间）达成末档`);
      } else if (afterEnd) {
        add(pace, 'span', en ? 'Below the final goal at this pace' : '按目前速度预计无法在结束前达成末档');
      }
    }
  }
  if (data.cutoffs.length) {
    const section = add(host, 'section', '');
    section.className = 'pr-point-cutoffs';
    add(section, 'h3', en ? 'Server reward cutoffs · PT' : '本服奖励线 · PT');
    const tiers = add(section, 'dl', '');
    for (const {rank, score} of data.cutoffs) {
      const tier = add(tiers, 'div', '');
      add(tier, 'dt', `TOP ${fmt(rank)}`);
      add(tier, 'dd', fmt(score));
    }
  }
  host.hidden = !host.childElementCount;
}
