/**
 * A journey drawn as the context view is: the parts its steps name, each in its area, with the steps numbered on
 * the lines between them. Parts are drawn as themselves, not rolled up into what holds them.
 */
import {drawContext, layoutContext} from './context-draw.mjs';
import {AREAS, STATUSES} from './context.mjs';

const RED = '#C0392B', AMBER = '#8A6D00', GREY = '#555555';
export const SIGNS = {failed: '✖ failed', 'to validate': '? to validate', met: '✔ met'};
const CARRIED = ['retiring', 'planned', 'transitional', 'new'];
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const runtimeOf = node => [node.metadata ?? []].flat().find(m => isObject(m?.runtime))?.runtime ?? {};
const external = node => runtimeOf(node).external === true || node.zone === 'internet' || node.zone === 'external';
const pairsOf = r => {
  const {connects, interacts} = r['relationship-type'] ?? {};
  if (connects) return [[connects.source?.node, connects.destination?.node]];
  return interacts ? [interacts.nodes ?? []].flat().map(node => [interacts.actor, node]) : [];
};
const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;

/** The boxes of the parts a journey names. A part's area is the same on every journey's picture. */
export function boxesOf(arch, journey, label) {
  const nodes = new Map(arch.nodes.map(n => [n['unique-id'], n]));
  const holder = new Map();
  for (const r of arch.relationships ?? []) {
    const held = r['relationship-type']?.['composed-of'] ?? r['relationship-type']?.['deployed-in'];
    for (const member of [held?.nodes ?? []].flat()) if (!holder.has(member)) holder.set(member, held.container);
  }
  const calls = (arch.relationships ?? []).flatMap(pairsOf);
  const ours = node => node && !external(node) && node['node-type'] !== 'actor';
  const areaOf = node => AREAS.includes(node.area) ? node.area : node['node-type'] === 'actor' ? 'people' : !external(node) ? 'solution'
    : calls.some(([from, to]) => from === node['unique-id'] && ours(nodes.get(to))) ? 'inbound' : 'outbound';
  // Its own status, else one that what holds it passes down.
  const statusOf = node => {
    if (STATUSES.includes(node.status)) return node.status;
    const above = new Set();
    for (let id = holder.get(node['unique-id']); id !== undefined && !above.has(id); id = holder.get(id)) above.add(id);
    return CARRIED.find(status => [...above].some(id => nodes.get(id)?.status === status)) ?? null;
  };
  const named = [...new Set(journey.steps.flatMap(s => [s.from, s.to]))].filter(id => nodes.has(id));
  return named.map(id => {
    const node = nodes.get(id);
    const outside = external(node);
    return {id, name: label(id), type: node['node-type'], area: areaOf(node), external: outside, status: statusOf(node),
      group: nodes.get(holder.get(id))?.name ?? null, inside: null,
      notes: Array.isArray(node.notes) && node.notes.every(n => typeof n === 'string') ? node.notes : [],
      node: {'node-type': node['node-type'], ...node.icon !== undefined && {icon: node.icon}, metadata: [{runtime: {
        'terraform-address': runtimeOf(node)['terraform-address'], external: outside && node['node-type'] !== 'actor'}}]}};
  });
}

/** Numbers as written on a line, three or more in a row as a range. */
export function ranges(numbers) {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b), runs = [];
  for (const n of sorted) if (runs.length && runs.at(-1).at(-1) === n - 1) runs.at(-1).push(n);
    else runs.push([n]);
  return runs.map(run => run.length > 2 ? `${run[0]}–${run.at(-1)}` : run.join(', ')).join(', ');
}

export const worst = steps => steps.some(s => s.result === 'failed') ? 'failed' : steps.some(s => s.result === 'to validate') ? 'unsure' : null;

/** What a picture of a journey must not hide, and which of its parts are outlined as broken. */
export function marksOf(model, journey, shown) {
  const failing = new Set(model.errors.map(f => f.element));
  const broken = new Set(journey.steps.filter(s => s.result === 'failed').flatMap(s => [s.from, s.to]));
  const here = new Set([journey.id, ...shown, ...journey.steps.map(s => s.id)]);
  const elsewhere = model.errors.filter(f => !here.has(f.element)).length;
  const missing = journey.steps.filter(s => !shown.has(s.from) || !shown.has(s.to)).length;
  const warnings = [
    ...journey.failed.map(why => [`✖ ${why}`, RED]),
    ...journey.unsure.map(why => [`? ${why}`, AMBER]),
    ...elsewhere ? [[`✖ ${plural(elsewhere, 'error')} elsewhere in the design`, RED]] : [],
    ...missing ? [[`? ${plural(missing, 'step')} of this journey ${missing > 1 ? 'are' : 'is'} not drawn`, AMBER]] : [],
    ...model.ran ? [] : [['Design not checked', AMBER]],
    ...model.repoChecks ? [] : [['The repository was not checked', GREY]],
    ['✖ failed, ? to validate, ✔ met. A step with no mark has nothing checking it.', GREY],
  ];
  return {warnings, failed: id => failing.has(id) || broken.has(id)};
}

/** Each step in words, for under a picture that only numbers them. */
export function keyOf(model, journey) {
  const part = id => id === null ? '?' : model.label(id) ?? id;
  return journey.steps.map(s => ({n: s.n, colour: s.result === 'failed' ? RED : s.result === 'to validate' ? AMBER : undefined,
    rows: [{text: `${part(s.from)} → ${part(s.to)}: ${s.says}`},
      {colour: GREY, text: [s.protocol || 'no protocol stated', ...s.firewalls.length ? [`passes ${s.firewalls.join(', ')}`] : [],
        ...STATUSES.includes(s.status) ? [s.status.replaceAll('-', ' ')] : [], ...s.result ? [SIGNS[s.result]] : []].join(' · ')}]}));
}

export function flowContext(arch, model, journey) {
  const boxes = boxesOf(arch, journey, model.label);
  const shown = new Set(boxes.map(b => b.id));
  const lines = new Map();
  for (const step of journey.steps.filter(s => shown.has(s.from) && shown.has(s.to))) {
    const pair = JSON.stringify([step.from, step.to].sort());
    const line = lines.get(pair) ?? {from: step.from, to: step.to, steps: [], heads: {from: false, to: false}};
    lines.set(pair, line);
    line.heads[line.from === step.from ? 'to' : 'from'] = true;
    line.steps.push(step);
  }

  const {failed, warnings} = marksOf(model, journey, shown);
  const key = keyOf(model, journey);

  const picture = {title: journey.name, banner: null, warnings, key,
    boxes: boxes.map(b => ({...b, failed: failed(b.id)})),
    lines: [...lines.values()].map(({steps, ...line}, i) => ({...line, n: i + 1, label: ranges(steps.map(s => s.n)), result: worst(steps),
      status: steps.every(s => s.status === steps[0].status) && STATUSES.includes(steps[0].status) ? steps[0].status : null, entries: []}))};
  return {svg: drawContext(picture, {}), layout: layoutContext(picture)};
}
