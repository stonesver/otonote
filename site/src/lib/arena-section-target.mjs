// Count a sample once, even if two or three sections pass the same target.
// Per-song sample counts may differ. Apply song weights after normalization.
export function singleSectionResults(candidate, songs, mission, target) {
  if (![2,3].includes(mission)) throw Error('只支持三段 JUST 或三段 LUCK。');
  if (!Number.isSafeInteger(target) || target<1) throw Error('请输入正整数目标。');
  const field=mission===2?'luckPoints':'just';
  let total=0, weighted=0;
  const rows=songs.map((song,index)=>{
    const samples=candidate.songs[index].samples;
    let met=0,bestSum=0;
    for (const sample of samples) {
      const best=Math.max(...sample.sections.map(section=>section[field]));
      if (best>=target) met++;
      bestSum+=best;
    }
    const ratio=met/samples.length;
    total+=song.weight;
    weighted+=song.weight*ratio;
    return {...song,met,count:samples.length,ratio,bestMean:bestSum/samples.length};
  });
  return {ratio:weighted/total,rows};
}
