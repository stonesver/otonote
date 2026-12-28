// The 120 orders share section tuples within a team/song. Transfer one local
// dictionary and four numbers per order. Keep scores and bonuses as doubles.
export function packArenaSamples(teams) {
  return teams.map(team => {
    const values = [];
    for (const song of team.songs) {
      const start = values.length, sections = new Map();
      for (const sample of song.samples) {
        values.push(sample.noteScore);
        for (const section of sample.sections) {
          let index = sections.get(section);
          if (index === undefined) {
            index = sections.size;
            sections.set(section, index);
          }
          values.push(index);
        }
      }
      for (const s of sections.keys()) {
        values.push(s.index, s.missionType, s.noteScore, s.just, s.combo, s.luckPoints, s.perfectCount, ...s.bonuses);
      }
      song.samples = { start, count: song.samples.length, sections: sections.size, ranks: song.samples[0].sections[0].bonuses.length };
    }
    return new Float64Array(values);
  });
}

function expand(values, { start, count, sections, ranks }) {
  const table = [];
  let i = start + count * 4;
  for (let j = 0; j < sections; j++) {
    const index = values[i++], missionType = values[i++], noteScore = values[i++], just = values[i++];
    const combo = values[i++], luckPoints = values[i++], perfectCount = values[i++], bonuses = [];
    for (let rank = 0; rank < ranks; rank++) bonuses.push(values[i++]);
    table.push({ index, missionType, noteScore, just, combo, luckPoints, perfectCount, bonuses });
  }
  const samples = [];
  for (let k = start; k < start + count * 4; k += 4) {
    samples.push({ noteScore: values[k], sections: [table[values[k + 1]], table[values[k + 2]], table[values[k + 3]]] });
  }
  return samples;
}

export function restoreArenaBatch(result) {
  if (result.sampleBuffers) {
    result.evaluated.forEach((team, i) => {
      for (const song of team.songs) song.samples = expand(result.sampleBuffers[i], song.samples);
    });
    delete result.sampleBuffers;
  }
  return result;
}

// Keep only the compact wire result in the page cache. The gallery usually
// reads just the selected team. Count goals can still enumerate every order.
export function restoreArenaResult(result) {
  const { sampleBuffers, ...metadata } = result;
  if (!sampleBuffers) return structuredClone(result);
  const report = structuredClone(metadata);
  report.candidates.forEach((team, i) => {
    const values = sampleBuffers[i];
    for (const song of team.songs) {
      const descriptor = song.samples;
      Object.defineProperty(song, 'samples', {
        configurable: true, enumerable: true,
        get() {
          const value = expand(values, descriptor);
          Object.defineProperty(this, 'samples', { value, enumerable: true, configurable: true, writable: true });
          return value;
        }
      });
    }
  });
  return report;
}

// A phase transition and the final count must be visible even on short runs.
export function batchArenaProgress(send, now = () => performance.now()) {
  let phase, round, last = -Infinity;
  return progress => {
    const time = now();
    if (phase === progress.phase && round === progress.round && progress.completed !== progress.total && time - last < 50) return;
    phase = progress.phase; round = progress.round; last = time;
    send(progress);
  };
}

// The workbench supplies JSON data, including the actual charts and rules.
// Compare the complete input so a short fingerprint cannot alias another run.
// Retain one completed report, never a resumable or stopped LUCK snapshot.
export function createArenaResultCache() {
  let last;
  return payload => {
    const key = JSON.stringify(payload);
    // A late message can only finish its own entry.
    const entry = { key, result: last?.key === key ? last.result : null };
    last = entry;
    return {
      cached: entry.result && restoreArenaResult(entry.result),
      complete(result) {
        if (result.search?.stopped || result.search?.canContinue) return result;
        entry.result = result;
        return restoreArenaResult(result);
      }
    };
  };
}
