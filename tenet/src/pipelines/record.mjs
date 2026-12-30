// The pictures and the written record of the pipelines. No line of a pipeline goes into either: only files,
// line numbers, jobs, environments and step kinds.
import {draw} from '../diagram.mjs';
import {kindsOf} from './classify.mjs';

const SYSTEMS = {github: 'GitHub Actions', forgejo: 'Forgejo Actions', azure: 'Azure DevOps', gitlab: 'GitLab CI'};

/** The direct waits: one already implied through another job is not drawn again. */
function arrows(jobs) {
  const byId = new Map(jobs.map(j => [j.id, j]));
  const behind = new Map();
  const before = id => {
    if (!behind.has(id)) {
      behind.set(id, new Set());   // a ring ends here
      const all = new Set();
      for (const need of byId.get(id).needs.filter(n => byId.has(n)))
        for (const n of [need, ...before(need)]) all.add(n);
      behind.set(id, all);
    }
    return behind.get(id);
  };
  return jobs.flatMap(job => {
    const needs = job.needs.filter(n => byId.has(n) && n !== job.id);
    const implied = new Set(needs.flatMap(n => [...before(n)].filter(x => x !== n && !before(x).has(n))));
    return needs.filter(n => !implied.has(n)).map(need => [need, job.id]);
  });
}

export async function picture(pipeline, {rows, findings, also}) {
  const element = id => `${pipeline.file}#${id}`;
  const production = new Set(rows.filter(r => r.file === pipeline.file).map(r => r.job));
  const nodes = pipeline.jobs.map(job => {
    const kinds = [...new Set(job.steps.flatMap(s => kindsOf(s, also).map(k => k.kind)))];
    const lines = [...production.has(job.id) ? ['production'] : [], ...kinds, ...job.unread ? ['not all read'] : []];
    return {'unique-id': element(job.id), 'node-type': 'system', name: job.id, icon: 'job',
      controls: {steps: {requirements: lines.map(id => ({config: {'control-id': id}}))}}};
  });
  const relationships = arrows(pipeline.jobs).map(([from, to], i) => ({'unique-id': `wait-${i}`,
    'relationship-type': {connects: {source: {node: element(from)}, destination: {node: element(to)}}}}));
  const here = findings.filter(f => !f.element || f.element === pipeline.file || f.element.startsWith(`${pipeline.file}#`));
  const passed = !here.length && production.size > 0 && 'Every rule is met';
  return draw({title: pipeline.name.slice(0, 120), nodes, relationships}, here,
    {checked: true, passed, subtitle: `${pipeline.file} · ${SYSTEMS[pipeline.system]}`});
}

const cell = v => String(v ?? '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/[\\`*_[\]<>|]/g, '\\$&');
// An underscore inside a word is not emphasis, and file names are full of them.
const plain = v => cell(v).replace(/(?<=\w)\\_(?=\w)/g, '_');
const row = cells => `| ${cells.map(plain).join(' | ')} |`;
const table = (heads, rows) => [row(heads), `|${heads.map(() => '---').join('|')}|`, ...rows.map(row)];
const WAIVER = /\((waived by [\s\S]*|waiver expired on [^)]*)\)$/;

export function record({pipelines, rows, findings, unread, defaults}) {
  const waived = new Map(findings.flatMap(f => {
    const note = WAIVER.exec(f.message);
    return note ? [[`${f.element}\0${f.control}`, note[1]]] : [];
  }));
  const lines = ['# Pipeline checks', '', defaults
    ? 'No standard sets pipeline rules, so these are the defaults: tests and a dependency scan before production, as warnings.'
    : 'What the standards require before production.'];
  for (const pipeline of pipelines) {
    const mine = rows.filter(r => r.file === pipeline.file);
    lines.push('', `## ${plain(pipeline.file)} (${SYSTEMS[pipeline.system]})`, '');
    if (!mine.length) lines.push('No deploy to production was found in this pipeline.');
    else lines.push(...table(['Job', 'Environment', 'Requirement', 'Level', 'Answer', 'Where', 'Why'], mine.map(r => {
      const note = waived.get(`${r.file}#${r.job}\0PIPE-${r.kind}`);
      return [r.job, r.environment ?? 'not named', r.kind, r.level, r.answer, r.at ? `${r.at.file}:${r.at.line}` : '',
        note ? `${r.why}; ${note}` : r.why];
    })));
  }
  const loose = findings.filter(f => f.source === 'pipeline' && !String(f.element ?? '').includes('#'));
  if (loose.length) lines.push('', '## Not tied to a deploy', '',
    ...table(['Severity', 'File', 'Finding'], loose.map(f => [f.severity, f.element, f.message])));
  if (unread.length) lines.push('', '## Files not read', '',
    ...table(['File', 'Line', 'What', 'Why'], unread.map(u => [u.file, u.line, u.ref, u.why])));
  return `${lines.join('\n')}\n`;
}
