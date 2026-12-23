import {arenaMissionNames} from './arena-team-skills.mjs';
import {arenaMissionFields} from './arena-section-target.mjs';
import { renderSkillActivation } from './skill-activation-view.mjs';

const el = (tag, text = '', className = '') => {
  const node = document.createElement(tag);
  if (text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
};

const fmt = value => Number.isFinite(value) ? Math.round(value).toLocaleString('zh-CN') : '—';
const signedFmt = value => {
  if (!Number.isFinite(value)) return '—';
  const rounded = Math.round(value);
  if (rounded === 0) return '0';
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toLocaleString('zh-CN')}`;
};

function scoreBreakdown(replay, sample, mission, slots, cards) {
  const summary = el('section', '', 'arena-replay-summary');
  const score = el('div', '', 'arena-replay-score');
  const headline = el('div');
  headline.append(el('span', '回放总分'), el('strong', fmt(replay.score)), el('small', '综合力 ' + fmt(replay.power)));
  const meter = el('div', '', 'arena-score-meter');
  meter.setAttribute('aria-hidden', 'true');
  const legend = el('dl');
  for (const [label, value] of [['音符得分', replay.noteScore], ['名次奖励', replay.rankingBonus]]) {
    const segment = el('span');
    segment.style.flexGrow = value;
    meter.append(segment);
    const item = el('div');
    item.append(el('dt', label), el('dd', fmt(value)));
    legend.append(item);
  }
  score.append(headline, meter, legend);

  const order = el('div', '', 'arena-replay-order');
  const heading = el('div');
  heading.append(el('strong', '技能顺序'), el('small', `${arenaMissionNames[mission]} · 样本 #${sample.sampleIndex} · 操作组 ${sample.playerIndex + 1}`));
  const steps = el('ol');
  for (const index of sample.order) {
    const card = cards.get(slots[index].memberCardId);
    const step = el('li');
    step.title = card.displayName;
    if (card.imageUrl) {
      const img = el('img');
      img.src = card.imageUrl;
      img.alt = card.displayName;
      step.append(img);
    }
    step.append(el('span', String(index + 1)));
    steps.append(step);
  }
  order.append(heading, steps);
  summary.append(score, order);
  return summary;
}

function contributionTable(contributions, cards) {
  const section = el('section', '', 'arena-contributions');
  const header = el('header');
  header.append(el('h3', '单卡技能贡献'), el('small', '总分差 = 原队总分 − 关闭该卡技能后的总分'));
  const table = el('table', '', 'arena-contribution-table');
  const row = table.createTHead().insertRow();
  for (const label of ['配对', '成员', '留影']) row.append(el('th', label));
  const body = table.createTBody();
  const scale = Math.max(1, ...contributions.map(c => Math.abs(c.scoreDelta)));
  for (const {cardId, kind, slotIndex, noteScoreDelta, rankingBonusDelta, scoreDelta} of contributions) {
    if (kind === 'member') {
      const pair = body.insertRow();
      const position = el('th', slotIndex === 2 ? '队长' : `配对 ${slotIndex + 1}`);
      position.scope = 'row';
      if (slotIndex === 2) pair.dataset.leader = 'true';
      pair.append(position);
    }
    const card = cards.get(cardId);
    const cell = body.rows[slotIndex].insertCell();
    const entry = el('div', '', 'arena-contrib-card');
    if (card?.imageUrl) {
      const img = el('img');
      img.src = card.imageUrl;
      img.alt = '';
      img.loading = 'lazy';
      entry.append(img);
    }
    const title = el('div', '', 'arena-contrib-name');
    title.append(el('small', kind === 'member' ? '成员' : '留影'), el('strong', card?.displayName ?? cardId));
    const parts = el('div', '', 'arena-contrib-parts');
    parts.append(el('span', '音符 ' + signedFmt(noteScoreDelta)), el('span', '名次奖励 ' + signedFmt(rankingBonusDelta)));
    const total = el('div', '', 'arena-contrib-total');
    total.dataset.sign = scoreDelta > 0 ? 'pos' : scoreDelta < 0 ? 'neg' : 'zero';
    const bar = el('span');
    bar.style.setProperty('--fill', Math.abs(scoreDelta) / scale * 100 + '%');
    total.append(el('strong', signedFmt(scoreDelta)), bar);
    entry.append(title, parts, total);
    cell.append(entry);
  }
  section.append(header, table, el('p',
    '每次只关闭一张卡的普通与激奏技能，保持综合力、操作、技能顺序和初始随机种子相同。分差仅对应当前样本，可能为负。技能会相互影响，各卡分差不能直接相加。', 'arena-hint'));
  return section;
}

export function createArenaTeamReplay({ input, candidate, cards, data, preview, comboRooms, state, cache, available }) {
  const root = el('section', '', 'arena-replay-panel');
  root.setAttribute('aria-label', '单卡贡献与激奏回放');

  if (!input?.songs?.length) {
    root.append(el('p', '请先运行配队计算，再查看单卡贡献与模拟回放。', 'arena-hint'));
    return { element: root, activate() {}, destroy() {} };
  }

  const participants = input.stage.participantCount;
  const mission = candidate.songs[0].samples[0].sections[0].missionType;
  const luck = mission === 2;
  const maxSample = luck ? 9999 : (input.performanceScenario?.samples ?? 1) * 120 - 1;

  state.songIndex = Math.min(state.songIndex ?? preview?.songIndex ?? 0, input.songs.length - 1);
  state.ranks = Array.isArray(state.ranks) && state.ranks.length === 3
    ? state.ranks.map(r => Math.min(Math.max(1, Number(r) || 1), participants))
    : preview?.mode === 'same' ? [participants, participants, participants] : [1, 1, 1];
  state.sampleIndex = Math.max(0, Math.min(maxSample, Number(state.sampleIndex) || 0));
  state.scenarioSource = state.scenarioSource ?? (preview?.mode === 'combo' ? 'combo' : preview?.mode === 'opponents' ? 'opponents' : 'ranks');

  const header = el('header');
  const controls = el('div', '', 'arena-replay-controls');

  const songLabel = el('label', '回放歌曲');
  const songSelect = el('select', '', 'ui-select');
  input.songs.forEach((song, index) => {
    const opt = el('option', `${song.title} · ${song.difficulty.toUpperCase()}`);
    opt.value = String(index);
    songSelect.append(opt);
  });
  songSelect.value = String(state.songIndex);
  songLabel.append(songSelect);

  const assumptionWrap = el('div', '', 'arena-replay-assumption');
  const sourceLabel = el('label', '名次来源');
  const sourceSelect = el('select', '', 'ui-select');
  const optRanks = el('option', '指定三段名次');
  optRanks.value = 'ranks';
  const optOpp = el('option', '使用当前对手试算');
  optOpp.value = 'opponents';
  if (comboRooms) {
    const opt = el('option', '使用计数队参考对局');
    opt.value = 'combo';
    sourceSelect.append(opt);
  }
  sourceSelect.append(optRanks, optOpp);
  sourceLabel.append(sourceSelect);

  const ranksWrap = el('div', '', 'arena-replay-ranks');
  const rankSelects = [0, 1, 2].map(sectionIdx => {
    const lbl = el('label', `第 ${sectionIdx + 1} 段`);
    const sel = el('select', '', 'ui-select');
    for (let r = 1; r <= participants; r++) {
      const opt = el('option', `第 ${r} 名`);
      opt.value = String(r);
      sel.append(opt);
    }
    sel.value = String(state.ranks[sectionIdx]);
    lbl.append(sel);
    ranksWrap.append(lbl);
    return sel;
  });

  const sampleLabel = el('label', '样本编号');
  const sampleRow = el('div', '', 'arena-replay-sample-row');
  const samplePrev = el('button', '‹', 'ui-btn-outline');
  samplePrev.type = 'button';
  samplePrev.setAttribute('aria-label', '上一个样本');
  const sampleInput = el('input', '', 'ui-input');
  sampleInput.type = 'number';
  sampleInput.min = '0';
  sampleInput.max = String(maxSample);
  sampleInput.step = '1';
  sampleInput.value = String(state.sampleIndex);
  sampleInput.setAttribute('aria-label', '回放样本编号');
  const sampleNext = el('button', '›', 'ui-btn-outline');
  sampleNext.type = 'button';
  sampleNext.setAttribute('aria-label', '下一个样本');
  sampleRow.append(samplePrev, sampleInput, sampleNext);
  sampleLabel.append(sampleRow);

  const runBtn = el('button', '计算回放与贡献', 'ui-btn-primary arena-replay-run');
  runBtn.type = 'button';

  assumptionWrap.append(sourceLabel, ranksWrap);
  controls.append(songLabel, assumptionWrap, sampleLabel, runBtn);

  const assumptionNote = el('p', '', 'arena-hint arena-replay-assumption-note');
  const statusEl = el('p', '', 'arena-status');
  statusEl.setAttribute('role', 'status');
  const output = el('div', '', 'arena-replay-output');

  header.append(el('h3', '单曲回放'), assumptionNote);
  root.append(header, controls, statusEl, output);

  let worker = null;
  let requestSeq = 0;
  let activated = false;

  const hasValidOpponents = () => {
    const opp = preview?.opponents?.get?.(state.songIndex);
    if (!opp || opp.length !== 3 || opp.some(rows => rows.length !== participants - 1)) return false;
    const key = arenaMissionFields[mission];
    return !opp.flat().some(o => !Number.isSafeInteger(o[key]) || o[key] < 0 || o[key] > 0x7fffffff);
  };

  const syncControls = () => {
    const oppAvailable = hasValidOpponents();
    optOpp.disabled = !oppAvailable;
    if (!oppAvailable && state.scenarioSource === 'opponents') state.scenarioSource = 'ranks';
    sourceSelect.value = state.scenarioSource;
    ranksWrap.hidden = state.scenarioSource !== 'ranks';
    samplePrev.disabled = state.sampleIndex <= 0;
    sampleNext.disabled = state.sampleIndex >= maxSample;
    assumptionNote.textContent = state.scenarioSource === 'combo'
      ? '使用该样本对应的满养成计数队，单卡对照也会重算三段名次。'
      : state.scenarioSource === 'opponents'
      ? `回放名次依据：当前「对手试算」填写的 ${participants - 1} 名对手数据。`
      : `假设三段分别为第 ${state.ranks.join(' / ')} 名`;
  };

  const cacheKey = () => {
    const opp = state.scenarioSource === 'opponents' ? preview.opponents.get(state.songIndex) : null;
    return JSON.stringify([candidate.id, state.songIndex, state.sampleIndex, state.scenarioSource, opp ? opp : state.ranks]);
  };

  const stopWorker = () => {
    worker?.terminate();
    worker = null;
  };

  const renderReplayResult = (result) => {
    output.replaceChildren();
    const { replay, contributions, sample } = result;

    output.append(
      scoreBreakdown(replay, sample, mission, candidate.draft.slots, cards),
      contributionTable(contributions, cards)
    );

    const playbackSection = el('section', '', 'arena-replay-playback');
    const playbackHost = el('div', '', 'arena-replay-host');
    playbackSection.append(playbackHost);
    output.append(playbackSection);
    renderSkillActivation(playbackHost, replay, {
      memberCards: data.memberCards,
      supportCards: data.supportCards,
      chart: input.songs[state.songIndex].chart,
    });
  };

  const compute = () => {
    syncControls();
    const key = cacheKey();
    stopWorker();
    const reqId = ++requestSeq;
    if (cache.has(key)) {
      runBtn.disabled = false;
      statusEl.textContent = '';
      statusEl.removeAttribute('data-error');
      renderReplayResult(cache.get(key));
      return;
    }
    if (!available) {
      statusEl.textContent = '配队计算完成后可查看单卡贡献与激奏回放。';
      return;
    }
    runBtn.disabled = true;
    statusEl.removeAttribute('data-error');
    statusEl.textContent = '正在计算单卡贡献与激奏回放…';
    output.replaceChildren(el('p', '正在按当前条件模拟 11 次回放（整队 + 10 张单卡对照）…', 'arena-hint'));

    const song = input.songs[state.songIndex];
    const payload = {
      rules: input.rules,
      stage: input.stage,
      song,
      songIndex: state.songIndex,
      performanceScenario: input.performanceScenario,
      draft: candidate.draft,
      sampleIndex: state.sampleIndex,
      ...(state.scenarioSource === 'combo'
        ? { opponents: comboRooms[state.songIndex][state.sampleIndex] }
        : state.scenarioSource === 'opponents'
        ? { opponents: preview.opponents.get(state.songIndex) }
        : { ranks: [...state.ranks] }),
    };

    try {
      worker = new Worker(new URL('./arena-team-replay-worker.mjs', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data: msg }) => {
        if (msg.requestId !== reqId) return;
        stopWorker();
        runBtn.disabled = false;
        if (msg.type === 'result') {
          cache.set(key, msg.result);
          statusEl.textContent = '';
          renderReplayResult(msg.result);
        } else {
          statusEl.setAttribute('data-error', '');
          statusEl.textContent = msg.error || '回放计算失败，请重试。';
          output.replaceChildren();
        }
      };
      worker.onerror = event => {
        if (reqId !== requestSeq) return;
        stopWorker();
        runBtn.disabled = false;
        statusEl.setAttribute('data-error', '');
        statusEl.textContent = event.message || '回放计算线程异常，请重试。';
        output.replaceChildren();
      };
      worker.postMessage({ requestId: reqId, payload });
    } catch (error) {
      stopWorker();
      runBtn.disabled = false;
      statusEl.setAttribute('data-error', '');
      statusEl.textContent = error.message;
      output.replaceChildren();
    }
  };

  songSelect.addEventListener('change', () => {
    state.songIndex = Number(songSelect.value);
    syncControls();
    if (activated) compute();
  });
  sourceSelect.addEventListener('change', () => {
    state.scenarioSource = sourceSelect.value;
    syncControls();
    if (activated) compute();
  });
  rankSelects.forEach((sel, idx) => {
    sel.addEventListener('change', () => {
      state.ranks[idx] = Number(sel.value);
      syncControls();
      if (activated) compute();
    });
  });
  const setSample = next => {
    const clamped = Math.max(0, Math.min(maxSample, Number(next) || 0));
    state.sampleIndex = clamped;
    sampleInput.value = String(clamped);
    syncControls();
    if (activated) compute();
  };
  sampleInput.addEventListener('change', () => setSample(sampleInput.value));
  samplePrev.addEventListener('click', () => setSample(state.sampleIndex - 1));
  sampleNext.addEventListener('click', () => setSample(state.sampleIndex + 1));
  runBtn.addEventListener('click', () => { activated = true; compute(); });

  syncControls();
  if (cache.has(cacheKey())) {
    activated = true;
    renderReplayResult(cache.get(cacheKey()));
  }

  return {
    element: root,
    activate() {
      activated = true;
      compute();
    },
    destroy() {
      stopWorker();
      output.querySelector('.arena-replay-host')?.stopReplay?.();
    },
  };
}
