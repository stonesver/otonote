const HOUR = 3_600_000;

// Use the median slope of widely separated readings. A single busy capture
// should not set the pace for the entire remaining event.
function trendRate(samples, hours, minHours) {
  const since = samples.at(-1).time - hours * HOUR;
  const rows = samples.filter(row => row.time >= since);
  const span = rows.at(-1).time - rows[0].time;
  if (rows.length < 3 || span <= minHours * HOUR) return;
  const slopes = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const elapsed = rows[j].time - rows[i].time;
      if (elapsed >= span / 2) slopes.push((rows[j].points - rows[i].points) * HOUR / elapsed);
    }
  }
  slopes.sort((a, b) => a - b);
  const mid = Math.floor(slopes.length / 2);
  const rate = (slopes[mid] + slopes[slopes.length - 1 - mid]) / 2;
  // Ease in a new window instead of jumping to its full weight at the threshold.
  return {rate, coverage:(span / HOUR - minHours) / (hours - minHours)};
}

export function cutoffRate(samples, recent, hoursLeft) {
  // Never fit a trend across a score correction. The recent rate has
  // already passed the board's freshness and monotonicity checks.
  const reset = samples.findLastIndex((row, i) => i && row.points < samples[i - 1].points);
  const history = reset < 0 ? samples : samples.slice(reset);
  let weight = 1 + 3 * Math.max(0, 1 - hoursLeft / 6);
  let total = recent * weight;
  for (const [hours, minHours, share] of [[6, 2, 2], [24, 8, 3]]) {
    const trend = trendRate(history, hours, minHours);
    if (!trend) continue;
    const effective = share * trend.coverage;
    total += trend.rate * effective;
    weight += effective;
  }
  return total / weight;
}

// Decreasing isotonic regression (pool adjacent violators). Merge whole
// conflicting groups, including cascades, without assigning missing estimates.
export function orderCutoffForecasts(tiers) {
  const groups = [];
  for (const row of tiers) {
    if (row.projectedFinal == null) continue;
    let group = {rows:[row], mean:row.projectedFinal};
    while (groups.length && groups.at(-1).mean < group.mean) {
      const prior = groups.pop();
      const rows = prior.rows.concat(group.rows);
      const mean = (prior.mean * prior.rows.length + group.mean * group.rows.length) / rows.length;
      group = {rows, mean};
    }
    groups.push(group);
  }
  for (const {rows, mean} of groups) {
    for (const row of rows) row.projectedFinal = Math.max(row.score, Math.round(mean));
  }
  return tiers;
}
