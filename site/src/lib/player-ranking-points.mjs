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
  const points = prior?.points ?? data.serverPoints;
  if (!Number.isSafeInteger(points) || points < 0) return null;
  const goals = data.serverGoals ?? event?.pointGoals?.[data.serverId];
  const target = goals?.at(-1);
  const next = goals?.find(goal => goal > points);
  const captured = Date.parse(prior?.observedAt ?? data.observedAt);
  const samples = (data.pointHistory ?? []).map(row => ({time:Date.parse(row.observedAt), points:row.points}))
    .filter(row => row.time >= captured - HOUR && row.time <= captured);
  const result = {points, target, next, samples, priorAt:prior?.observedAt};
  const first = samples[0], last = samples.at(-1);
  if (samples.length < 2 || last.time !== captured || first.time >= captured || last.points !== points) return result;

  const elapsed = captured - first.time;
  const rate = (points - first.points) * HOUR / elapsed;
  if (rate < 0) return result;
  result.hourly = Math.round(rate);
  result.minutes = Math.round(elapsed / 60_000);
  if (rate > 0 && next && !prior && data.status === 'available' && !data.isFinal && data.eventState !== 'ended'
      && Date.parse(data.expiresAt) > now && rankingEventState(event, now) === 'active') {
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
  const fmt = value => value.toLocaleString(en ? 'en-US' : 'zh-CN');
  const add = (parent, tag, text) => {
    const node = document.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
  };
  const progress = serverProgress(data, event);
  if (progress) {
    const {points, target, next, samples, hourly, minutes, eta, afterEnd, priorAt} = progress;
    const section = add(host, 'section', '');
    section.className = 'pr-server-progress';
    const heading = add(section, 'h3', en ? 'Server-wide PT' : '全服累计 PT');
    add(heading, 'strong', fmt(points));
    if (priorAt) {
      const date = new Date(priorAt).toLocaleString(en ? 'en-US' : 'zh-CN');
      add(section, 'p', en ? `Last recorded at ${date}` : `上次采集于 ${date}`);
    }
    if (target) {
      add(heading, 'span', `/ ${fmt(target)}`);
      const bar = add(section, 'progress', '');
      bar.max = target;
      bar.value = Math.min(points, target);
      bar.setAttribute('aria-label', en ? 'Progress to the final goal' : '全服最终目标进度');
      add(section, 'p', !next ? (en ? 'All goals reached' : '全部档位已达成') : en
        ? `${fmt(next - points)} PT to the next goal of ${fmt(next)}`
        : `下一档 ${fmt(next)}，还差 ${fmt(next - points)} PT`);
    }
    if (hourly != null) {
      const pace = add(section, 'div', '');
      const label = en ? `Last ${minutes} min` : `近 ${minutes} 分钟`;
      pace.append(trend(samples, en ? `Server points · ${label}` : `${label}全服积分趋势`));
      add(pace, 'span', en ? `${label} · ${fmt(hourly)} PT/h` : `${label} · ${fmt(hourly)} PT/小时`);
      if (eta) {
        const date = new Date(eta).toLocaleString(en ? 'en-US' : 'zh-CN', {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false});
        add(pace, 'span', en ? `Final goal ETA ${date} (local)` : `预计 ${date}（本地时间）达成末档`);
      } else if (afterEnd) {
        add(pace, 'span', en ? 'Below the final goal at this pace' : '按目前速度预计无法在结束前达成末档');
      }
    }
  }
  if (data.cutoffs.length) {
    const section = add(host, 'section', '');
    section.className = 'pr-point-cutoffs';
    add(section, 'h3', en ? 'Reward cutoffs · PT' : '奖励线 · PT');
    const tiers = add(section, 'dl', '');
    for (const {rank, score} of data.cutoffs) {
      const tier = add(tiers, 'div', '');
      add(tier, 'dt', `TOP ${fmt(rank)}`);
      add(tier, 'dd', fmt(score));
    }
  }
  host.hidden = !host.childElementCount;
}
