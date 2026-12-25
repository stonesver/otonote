// Relax support uniqueness while keeping character capacity and the leader.
// This bounds a profile's INTEGER proxy, not song score or reward. Ties may
// safely be skipped only when visiting leaders in the original order.
export function pairingProfileBound(edges, leader, count = 5, weight = edge => edge.weight, rows) {
  const maxima = new Map();
  let leaderBest = -Infinity, character;
  // Complete member rows are interned across leaders. The first edge
  // identifies the whole row, including the applicable leader bonus.
  const width = rows?.width ?? 1;
  for (let i = 0; i < edges.length; i += width) {
    const e = edges[i];
    let value = rows?.maxima.get(e);
    if (value === undefined) {
      value = weight(e);
      for (let j = i + 1; j < i + width; j++) value = Math.max(value, weight(edges[j]));
      rows?.maxima.set(e, value);
    }
    maxima.set(e.character, Math.max(maxima.get(e.character) ?? -Infinity, value));
    if (e.member === leader) { leaderBest = Math.max(leaderBest, value); character = e.character; }
  }
  maxima.delete(character);
  const others = [...maxima.values()].sort((a,b) => b-a);
  return others.length < count-1 ? -Infinity : leaderBest + others.slice(0,count-1).reduce((a,b)=>a+b,0);
}
