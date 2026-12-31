/**
 * The context view: the solution on one page. A design asks for it with "context", and says of its parts and
 * connections what only that page needs.
 */
export const STATUSES = ['new', 'retained', 'retiring', 'planned', 'transitional', 'out-of-scope'];
export const AREAS = ['people', 'inbound', 'solution', 'outbound', 'supporting'];

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = v => typeof v === 'string' && v.trim() !== '';

/**
 * Refuse a value the page could not show. `data` is the design with its blocks written out, and `fail` reports at
 * a path in it. A design without "context" may use these names for anything, so it is not looked at.
 */
export function checkContext(data, fail) {
  if (!Object.hasOwn(data, 'context')) return;
  const context = data.context ?? {};
  if (!isObject(context)) fail('"context" must be a map; {} is enough', 'context');
  const unknown = Object.keys(context).find(key => key !== 'banner');
  if (unknown !== undefined) fail(`"context" has no key called '${unknown}'`, 'context', unknown);
  if (context.banner !== undefined && !isText(context.banner)) fail('"banner" must be text', 'context', 'banner');

  const oneOf = (values, spec, key, what, path) => {
    if (spec[key] !== undefined && !values.includes(spec[key]))
      fail(`"${key}" of ${what} is one of ${values.join(', ')}`, ...path, key);
  };
  const connection = (spec, what, path) => {
    if (!isObject(spec)) return;
    oneOf(STATUSES, spec, 'status', what, path);
    if (spec.says !== undefined && !isText(spec.says)) fail(`"says" of ${what} must be text`, ...path, 'says');
  };

  for (const [id, spec] of Object.entries(data.nodes ?? {})) {
    if (!isObject(spec)) continue;
    oneOf(STATUSES, spec, 'status', `'${id}'`, ['nodes', id]);
    oneOf(AREAS, spec, 'area', `'${id}'`, ['nodes', id]);
    if (spec.notes !== undefined && !(Array.isArray(spec.notes) && spec.notes.every(isText)))
      fail(`"notes" of '${id}' must be a list of texts`, 'nodes', id, 'notes');
  }
  [data.connects ?? []].flat().forEach((entry, i) => {
    const [pair, detail] = isObject(entry) ? Object.entries(entry)[0] ?? [] : [];
    if (pair !== undefined) connection(detail, `'${pair}'`, ['connects', i, pair]);
  });
  [data.relationships ?? []].flat().forEach((relationship, i) =>
    connection(relationship, `'${relationship?.['unique-id']}'`, ['relationships', i]));
}
