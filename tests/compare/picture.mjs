// Reads the pictures of today's tool and the Rust one and compares what they show, not where: the two layout
// engines put boxes in different places. Used by draw.mjs and check.mjs.

const entities = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};
const plain = text => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => entities[e]);

/** The picture as a tree. It is tenet's own writing, so this need read nothing else. */
function tree(svg) {
  const root = {tag: '', attrs: {}, children: [], text: ''};
  const open = [root];
  for (const [, comment, closing, tag, rest, empty, text] of svg.matchAll(/(<!--[\s\S]*?--!?>)|<(\/?)([\w:-]+)((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>|([^<]+)/g)) {
    if (comment) continue;
    const top = open.at(-1);
    if (text !== undefined) top.text += plain(text);
    else if (closing) open.pop();
    else {
      const node = {tag, attrs: Object.fromEntries([...rest.matchAll(/([\w:-]+)="([^"]*)"/g)].map(m => [m[1], plain(m[2])])), children: [], text: ''};
      top.children.push(node);
      if (!empty) open.push(node);
    }
  }
  return root.children[0];
}

const all = node => [node, ...node.children.flatMap(all)];

/** The points a path goes through: the commands tenet's shapes use, and no others. */
function pathPoints(d) {
  const points = [];
  let x = 0, y = 0, start;
  for (const [, command, args] of d.matchAll(/([MmhvlaLz])([^MmhvlaLz]*)/g)) {
    const n = args.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (command === 'M') [x, y] = n, start = [x, y];
    else if (command === 'h') x += n[0];
    else if (command === 'v') y += n[0];
    else if (command === 'l') x += n[0], y += n[1];
    else if (command === 'a') {
      const [rx, ry, , , , dx, dy] = n;
      // Half an ellipse bulges past both its ends: under a cylinder, and at the left of a pipe.
      if (dy === 0) points.push([x + dx / 2, y + ry]);
      else if (dx === 0) points.push([x - rx, y + dy / 2]);
      x += dx, y += dy;
    }
    else if (command === 'z') [x, y] = start;
    else throw new Error(`path command ${command}`);
    points.push([x, y]);
  }
  return points;
}

/** The rectangle a box's shape takes. */
function bounds(shape) {
  const points = shape.children.flatMap(e => {
    const a = e.attrs;
    if (e.tag === 'rect') return [[+a.x, +a.y], [+a.x + +a.width, +a.y + +a.height]];
    if (e.tag === 'ellipse') return [[+a.cx - +a.rx, +a.cy - +a.ry], [+a.cx + +a.rx, +a.cy + +a.ry]];
    return pathPoints(a.d);
  });
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  return {x: Math.min(...xs), y: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys)};
}

const holds = (outer, inner) => inner.x >= outer.x - 1 && inner.y >= outer.y - 1 && inner.right <= outer.right + 1 && inner.bottom <= outer.bottom + 1;
const onBorder = ([x, y], b) => x >= b.x - 1.5 && x <= b.right + 1.5 && y >= b.y - 1.5 && y <= b.bottom + 1.5
  && [x - b.x, x - b.right, y - b.y, y - b.bottom].some(d => Math.abs(d) <= 1.5);
const sorted = list => list.map(v => JSON.stringify(v)).sort();

/** What a picture says, and what is wrong with it on its own. */
function read(svg) {
  const root = tree(svg);
  const drawing = root.children.find(c => c.tag === 'g' && c.attrs.transform);
  const inside = drawing ? drawing.children : [];
  const words = list => list.filter(c => c.tag === 'text').map(c => [c.attrs.class ?? '', c.attrs.fill, c.text]);
  const banner = root.children.filter(c => c.attrs.class === 'tenet-banner').flatMap(g => words(g.children));
  const key = root.children.filter(c => c.attrs.class === 'tenet-key').flatMap(g => words(g.children).map(w => w[2]));

  const frames = inside.filter(c => c.attrs.class === 'calm-container').map(g => {
    const rect = g.children.find(c => c.tag === 'rect');
    const a = rect.attrs;
    return {id: g.attrs['data-node-id'], group: true, dash: a['stroke-dasharray'] ?? '',
      x: +a.x, y: +a.y, right: +a.x + +a.width, bottom: +a.y + +a.height};
  });
  const parts = inside.filter(c => c.attrs.class === 'calm-node').map(g => {
    const shape = g.children.find(c => c.attrs.class === 'tenet-shape');
    const icon = g.children.find(c => c.attrs.class === 'tenet-icon');
    const {fill, stroke, 'stroke-dasharray': dash} = shape.attrs;
    return {id: g.attrs['data-node-id'], group: false, ...bounds(shape),
      look: [fill, stroke, dash ?? '', shape.children.map(c => c.tag + (c.attrs.d?.replace(/[-\d.\s,]+/g, ' ') ?? '')),
        JSON.stringify(icon.children.map(c => c.attrs))],
      words: g.children.filter(c => c.tag === 'text').map(c => [c.attrs.fill, c.text, c.attrs.textLength ?? '']),
      title: g.children.find(c => c.tag === 'title')?.text};
  });
  const boxes = [...frames, ...parts];
  const size = b => (b.right - b.x) * (b.bottom - b.y);
  const holders = b => frames.filter(f => f !== b && holds(f, b) && size(f) > size(b));
  const holder = b => holders(b).sort((a, c) => size(a) - size(c))[0];

  const faults = [];
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach(b => {
    if (holder(a) === holder(b) && a.x < b.right - 1 && b.x < a.right - 1 && a.y < b.bottom - 1 && b.y < a.bottom - 1)
      faults.push(`${a.id} overlaps ${b.id}`);
  }));

  const lines = [];
  inside.forEach((c, i) => {
    if (c.tag !== 'polyline') return;
    const points = c.attrs.points.split(' ').map(p => p.split(',').map(Number));
    // A group's border may run along a part's: the smallest box is the one meant.
    const end = point => boxes.filter(b => onBorder(point, b)).sort((a, b) => size(a) - size(b))[0]?.id;
    const [from, to] = [end(points[0]), end(points.at(-1))];
    if (from === undefined || to === undefined) faults.push(`a line from ${from} to ${to} misses a box`);
    const next = inside[i + 1]?.tag === 'rect' && inside[i + 2]?.tag === 'text' ? inside[i + 2].text : '';
    lines.push([from, to, c.attrs['stroke-dasharray'] ?? '', c.attrs.stroke, next]);
  });

  // The words over each group's frame: title, word and controls, in the order drawn.
  const headings = inside.filter(c => c.tag === 'text').map(c => [c.attrs.class ?? '', c.attrs['data-for'] ?? '', c.attrs.fill, c.text]);
  const outlines = inside.filter(c => c.tag === 'rect' && c.attrs.class).map(c => [c.attrs.class, c.attrs['data-for']]);
  return {faults, content: {
    heading: words(root.children.filter(c => /^tenet-(title|subtitle)$/.test(c.attrs.class ?? ''))),
    rows: words(root.children.filter(c => !/^tenet-(title|subtitle)$/.test(c.attrs.class ?? ''))),
    banner: banner.map(w => w[2]), key,
    frames: sorted(frames.map(f => [f.id, f.dash, sorted(holders(f).map(h => h.id))])),
    parts: sorted(parts.map(p => [p.id, p.title, p.look, p.words, sorted(holders(p).map(h => h.id))])),
    headings: sorted(headings), lines: sorted(lines), outlines: sorted(outlines),
  }};
}

/** What differs between two pictures, in the first part that does. */
export function pictures(old, ours) {
  if (old === null || ours === null) return old === ours ? [] : [`picture: ${old === null ? 'only Rust wrote one' : 'Rust wrote none'}`];
  const [a, b] = [read(old), read(ours)];
  const differ = Object.keys(a.content).filter(k => JSON.stringify(a.content[k]) !== JSON.stringify(b.content[k])).map(k => {
    const [x, y] = [a.content[k], b.content[k]].map(list => list.map(v => typeof v === 'string' ? v : JSON.stringify(v)));
    return `${k}\n      now only:  ${x.filter(v => !y.includes(v)).slice(0, 3).join(' ').slice(0, 300)}\n      rust only: ${y.filter(v => !x.includes(v)).slice(0, 3).join(' ').slice(0, 300)}`;
  });
  // Where today's picture has a fault of the same kind, it is the design's, not the port's.
  return [...differ, ...b.faults.filter(() => !a.faults.length).slice(0, 3).map(f => `rust picture: ${f}`)];
}

/** The whole of a cylinder and of a pipe counts: lines end on the curve. */
export function shapesCheck() {
  const of = d => bounds({children: [{tag: 'path', attrs: {d}}]});
  if (of('M0 8v84a90 8 0 0 0 180 0v-84').bottom !== 100) throw new Error('self-check: the foot of a cylinder is not seen');
  if (of('M171 0h-162a9 30 0 0 0 0 60h162').x !== 0) throw new Error('self-check: the end of a pipe is not seen');
}

/** The runner must see what it is for: a box moved onto another, and a label changed. */
export function selfCheck(svg) {
  const shapes = [...svg.matchAll(/<g class="tenet-shape"[^>]*><rect x="([\d.]+)" y="([\d.]+)"/g)];
  if (shapes.length < 2) throw new Error('self-check: the design needs two plain boxes');
  const moved = svg.replace(shapes[1][0], shapes[1][0].replace(/x="[\d.]+" y="[\d.]+"/, `x="${shapes[0][1]}" y="${shapes[0][2]}"`));
  const relabelled = svg.replace(/>HTTPS<\/text>/, '>HTTP</text>');
  if (!pictures(svg, moved).some(d => d.includes('overlaps'))) throw new Error('self-check: a box moved onto another was not seen');
  if (!pictures(svg, relabelled).some(d => d.startsWith('lines'))) throw new Error('self-check: a changed label was not seen');
  if (pictures(svg, svg).length) throw new Error('self-check: a picture differs from itself');
}
