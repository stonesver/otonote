// Bind to the audited difficulty row. These tap positions and skill times
// exercise replay timing offline and do not reproduce a published chart.
export function syntheticReplayChart() {
  return {
    id: 'music-chart-10000103', trackId: 'music-100001', difficulty: 'expert',
    bpmEvents: [{ tick: 0, bpm: 125 }], skillTimings: [5, 20, 39, 55, 77],
    notes: Array.from({ length: 768 }, (_, i) => ({
      id: `synthetic-${i}`, type: 'tap', tick: 120 * i + 500, position: i % 6, size: 1,
    })),
  };
}
