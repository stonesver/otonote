/** One legal change at a time, using the stage-filtered inventory. */
export function* arenaSlotReplacements(base, i, inventory, power) {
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
  for (const id of inventory.supportCardIds) {
    if (base.some(s => s.supportCardId === id)) continue;
    const slots = base.slice();
    slots[i] = { ...base[i], supportCardId: id };
    yield { slots, name: '留影替换', id };
  }
}
