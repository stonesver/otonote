export const arenaMissionFields={1:'combo',2:'luckPoints',3:'just'};

// Count both goals on the same replay, then normalize each chart before weighting.
export function singleSectionResults(candidate, songs, mission, target, scoreGoal=null) {
  const field=arenaMissionFields[mission];
  if (!field) throw Error('只支持三段相同的 COMBO、JUST 或 LUCK。');
  if (!(scoreGoal && target==null) && (!Number.isSafeInteger(target) || target<1)) throw Error('请输入正整数目标。');
  let total=0, weighted=0, weightedScore=0;
  const rows=songs.map((song,index)=>{
    const samples=candidate.songs[index].samples;
    let met=0,bestSum=0,scoreSum=0;
    for (const sample of samples) {
      const best=Math.max(...sample.sections.map(section=>section[field]));
      const score=scoreGoal ? sample.sections.reduce((sum,s)=>sum+s.bonuses[scoreGoal.rank-1],sample.noteScore) : 0;
      if ((target==null || best>=target) && (!scoreGoal || score>=scoreGoal.target)) met++;
      bestSum+=best;
      scoreSum+=score;
    }
    const ratio=met/samples.length, scoreMean=scoreSum/samples.length;
    total+=song.weight;
    weighted+=song.weight*ratio;
    weightedScore+=song.weight*scoreMean;
    return {...song,met,count:samples.length,ratio,bestMean:bestSum/samples.length,scoreMean};
  });
  return {ratio:weighted/total,scoreMean:weightedScore/total,rows};
}
