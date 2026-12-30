import { skillOrdersFor } from '../../../packages/scoring/scoring-rules/skill-order-sampling.mjs';

const slotPermutations = skillOrdersFor('full');

/** One legal change at a time, using the stage-filtered inventory. */
export function* arenaSlotReplacements(base, i, inventory, power) {
  yield* arenaLineupReplacements(base, i, inventory, power);
  yield* arenaSupportReplacements(base, i, inventory.supportCardIds);
}

export function* arenaLineupReplacements(base, i, inventory, power) {
  if (i !== 2) {
    const slots = base.slice();
    [slots[i], slots[2]] = [slots[2], slots[i]];
    yield { slots, name: '队长调整' };
  }
  for (let j = i + 1; j < base.length; j++) {
    const slots = base.slice();
    slots[i] = { ...base[i], supportCardId: base[j].supportCardId };
    slots[j] = { ...base[j], supportCardId: base[i].supportCardId };
    yield { slots, name: '留影重配' };
  }
  const character = power.card(base[i].memberCardId, 'member')._characterID;
  for (const id of inventory.memberCardIds) {
    if (base[i].memberCardId === id || power.card(id, 'member')._characterID !== character) continue;
    const slots = base.slice();
    slots[i] = { ...base[i], memberCardId: id };
    yield { slots, name: '成员替换', id };
  }
}

export function* arenaSupportReplacements(base, i, supportCardIds) {
  for (const id of supportCardIds) {
    if (base.some(s => s.supportCardId === id)) continue;
    const slots = base.slice();
    slots[i] = { ...base[i], supportCardId: id };
    yield { slots, name: '留影替换', id };
  }
}

// Pick by the pool result of the single change, before the full-order cutoff.
// A substitution that loses by itself can still complement another one.
export function* arenaComboCombinations(base, ordered) {
  const choices = new Map();
  for (const { draft } of ordered) {
    const changes = [];
    for (const [i, slot] of draft.slots.entries()) for (const field of ['memberCardId', 'supportCardId']) {
      if (base[i][field] !== slot[field]) changes.push({ i, field, id: slot[field] });
    }
    if (changes.length !== 1) continue;
    const change = changes[0], key = change.i + change.field;
    if (!choices.has(key)) choices.set(key, []);
    const group = choices.get(key);
    if (group.length < 2) group.push(change);
  }
  const groups = [...choices.values()];
  for (const [index, group] of groups.entries()) for (const other of groups.slice(index + 1)) {
    for (const a of group) for (const b of other) {
      if (a.id === b.id) continue;
      const slots = base.slice();
      for (const { i, field, id } of [a, b]) slots[i] = { ...slots[i], [field]: id };
      const name = a.field !== b.field ? '成员与留影同时替换' : a.field === 'memberCardId' ? '双成员替换' : '双留影替换';
      yield { slots, name };
    }
  }

  // The same 5! permutations used for activation orders enumerate every
  // assignment of the five equipped supports. Single swaps were tried above.
  for (const order of slotPermutations) {
    const moved = order.filter((from, i) => from !== i).length;
    if (moved < 3) continue;
    const slots = order.map((from, i) => ({ ...base[i], supportCardId: base[from].supportCardId }));
    yield { slots, name: `${moved} 张留影重配` };
  }
}
