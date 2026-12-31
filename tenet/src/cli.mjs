import {existsSync, statSync} from 'node:fs';
import {basename, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {compare} from './compare.mjs';
import {staleCrossings} from './crossings.mjs';
import {staleChangeGrids, staleGrids, writeChangeGrids, writeReview} from './grid-draw.mjs';
import {against, staleChanges, summary, writeChanges} from './changes.mjs';
import {diff} from './diff.mjs';
import {discover} from './discover.mjs';
import {doctor} from './doctor.mjs';
import {draftFile} from './draft.mjs';
import {withBanner} from './diagram.mjs';
import {lastSvg, run, writeArch, writeSvg} from './pipeline.mjs';
import {bannerPipelines, runPipelines} from './pipelines/run.mjs';
import {findAddresses} from './found.mjs';
import {format} from './report.mjs';
import {ruleList} from './rule-list.mjs';
import {requestable, staleRules, writeRules} from './rules-write.mjs';
import {staleCheck, writeCheck} from './deployed-report.mjs';
import {collapse, scanContext, scanVerify} from './scan.mjs';
import {bannerViews, tryViews} from './views.mjs';
import {watch} from './watch.mjs';
import {explain} from './errors.mjs';
import {terminal} from './text.mjs';

const USAGE = `Usage:
  tenet render <file.yaml>   check the design, write <name>.svg and <name>.architecture.json
  tenet watch  <file.yaml>   the same as render, again on each save (Ctrl+C to stop)
                           render and watch --views: also <name>.overview.svg and one <name>.view-<group>.svg each
  tenet check  <file.yaml>   the same, plus repository, Compose and Terraform plan checks
  tenet compare <file.yaml>  how a deployment differs from the design, drawn in <name>.compare.svg;
                           takes exactly one of --compose, --tfshow or --kubernetes
                           --environment <name>: compare only that environment's parts, for a zoned design
  tenet diff <design.yaml>  what changed from the approval the design names, listed in <name>.changes.md;
                           exit 1 when the board must see a change, 2 when it could not compare
  tenet diff <approved.yaml> <as-built.yaml>
                           parts, connections and controls that differ, drawn in <as-built>.diff.svg
  tenet rules <design.yaml>  the firewall rules to request, from the approved design and <name>.addresses.yaml,
                           listed in <name>.firewall.md and <name>.firewall.csv; exit 1 when a rule is too wide or
                           waits for approval, 2 when no list could be made
  tenet addresses <design.yaml> --tfshow <file> [--environment <name>]
                           write what Terraform states of the parts' addresses and ports to
                           <name>.addresses.found.yaml; --check: write nothing, exit 1 if it is out of date
  tenet pipeline [<file.yaml>] [--repo <dir>]
                           the CI/CD pipelines of a repository against the steps required before production:
                           <name>.pipeline.md and a picture of each (without a design: pipeline.md in the repository)
  tenet draft --tfshow <file> [--out <file.yaml>] [--tf-dir <dir>]
                           write a first design from a Terraform plan (default draft.tenet.yaml);
                           --tf-dir (also compare --tfshow): the folder of its .tf files, to read how references are written (needs python-hcl2)
  tenet discover [--repo <dir>] [--tfshow <file>] [--manifests <file>] [--arm <file>] [--cloudformation <file>]... [--out <file.yaml>]
                           draft a design from the files of a repository (default draft.tenet.yaml): what deploys it,
                           its code and its settings; guesses are comments
                           discover --add <file.json>: put in the draft what the tenet-discover skill found and quoted
  tenet doctor               whether this machine has what tenet needs
  tenet lsp [--preview]      language server for editors: underlines findings in *.tenet.yaml files
  tenet scan-context <file.yaml>   for the tenet-scan skill: the files of --repo a scan may read
  tenet scan-verify <findings.json>  keep the findings whose quoted evidence is really in --repo
Options:
  --library <dir>     add a control library (repeatable; not with "standards" in the design)
  --update-standards  accept a moved standards tag and rewrite tenet.lock (not with watch)
  --update-approval   diff, rules: accept a moved approval tag and rewrite tenet.lock
  --locked            for CI: fail instead of adding a pin to tenet.lock
  --strict            check, compare, pipeline: fail when a control's check is not verified
                      rules: fail when an address or a port is still needed, or a rule is not shown to be in place
  --against <csv>     rules: compare with exports of the real firewall rules; may be given more than once
  --format <style>    text (default), json or markdown
  --design <file>     scan-verify: apply the design's "accepted" list
  --repo <dir>        check, compare, pipeline, scan-*: repository (default: current directory)
  --compose <file>    check, compare: Compose file, relative to --repo (check default compose.yaml)
  --tfshow <file>     check, compare: output of 'tofu show -json' or 'terraform show -json'
  --cloudformation <file>  discover: a template Git does not track, such as CDK output (repeatable)
  --arm <file>        discover: an ARM template, such as the output of 'az bicep build'
  --kubernetes <path> compare, check: rendered manifests, a file or a folder, relative to --repo
  --manifests <file>  discover: output of 'helm template' or 'kubectl kustomize'
`;

const OPTIONS = {
  library: {type: 'string', multiple: true}, format: {type: 'string', default: 'text'},
  design: {type: 'string'}, repo: {type: 'string'}, compose: {type: 'string'}, tfshow: {type: 'string'}, kubernetes: {type: 'string'}, arm: {type: 'string'},
  cloudformation: {type: 'string', multiple: true},
  against: {type: 'string', multiple: true},   // rules: exports of the real firewall rules
  'update-standards': {type: 'boolean'}, 'update-approval': {type: 'boolean'}, add: {type: 'string'}, locked: {type: 'boolean'}, strict: {type: 'boolean'}, out: {type: 'string'}, 'tf-dir': {type: 'string'}, environment: {type: 'string'},
  manifests: {type: 'string'},
  check: {type: 'boolean'},   // addresses: compare, do not write
  stdio: {type: 'boolean'},   // lsp: some editors name the transport
  views: {type: 'boolean'},   // render, watch
  preview: {type: 'boolean'},   // lsp: draw <name>.preview.svg while typing
};

/** The two steps of a repository scan. They only read and print, tenet.lock included: the scan is advice and never fails a build. */
async function scan(command, file, values) {
  try {
    if (command === 'scan-context') {
      console.log(JSON.stringify(await scanContext(file, {...values, locked: true}), null, 2));
    } else {
      const result = await scanVerify(file, values);
      const {coverage, skipped, withheld, secretScanner, rejected, dropped} = result;
      const read = coverage ? `read ${coverage.read} of ${coverage.listed} files (the scanner's own account)` +
        (coverage.unread.length ? `; not read, by folder: ${coverage.unread.map(u => `${u.folder} (${u.files})`).join(', ')}` : '')
        : 'files read: not reported';
      const unseen = skipped.length ? `\nskipped, so not scanned: ${skipped.map(s => `${s.file} (${s.why})`).join(', ')}` : '';
      const held = withheld.length ? `\nwithheld as secret: ${withheld.map(w => w.file).join(', ')}` : '';
      const checked = secretScanner.used ? '\nsecrets: checked by gitleaks'
        : `\ngitleaks: ${secretScanner.why}, so only file names and patterns were checked for secrets. Install it to add a check.`;
      const lost = rejected.map(r => `\n  ${r.file}:${r.line} ${r.why}`).join('');
      console.log(values.format === 'json' ? JSON.stringify(result, null, 2)
        : `${format(collapse(result.groups), values.format)}\n\n${read}${unseen}${held}${checked}\ndropped: ${dropped}${lost}`);
    }
    return 0;
  } catch (error) {
    console.error(explain(error));
    return 2;
  }
}

async function draft(values) {
  const out = values.out ?? 'draft.tenet.yaml';
  try {
    const result = await draftFile(values.tfshow, out, {library: values.library, tfDir: values['tf-dir']});
    console.log(`Wrote ${out}, a draft to correct. Then: tenet compare ${out} --tfshow ${values.tfshow}`);
    if (result.findings.length) console.log(format(result.findings, values.format));
    return result.ran && !result.findings.some(f => f.severity === 'error') ? 0 : 1;
  } catch (error) {
    console.error(explain(error));
    return 2;
  }
}

async function pipeline(file, values) {
  const repo = values.repo ?? '.';
  try {
    const {findings, written, ran, unread} = await runPipelines({design: file, repo, library: values.library,
      locked: values.locked, updateStandards: values['update-standards']});
    if (findings.length || ran) console.log(format(findings, values.format));
    if (!ran) {
      console.error(`no pipeline was read in ${repo}` + unread.map(u => `\n  ${terminal(u.file)}: ${terminal(u.why)}`).join(''));
      return 2;
    }
    if (values.format === 'text') console.log(`Wrote ${written.join(', ')}`);
    const unverified = values.strict ? findings.filter(f => f.unverified).length : 0;
    if (unverified) console.error(`--strict: ${unverified} not verified`);
    return unverified || findings.some(f => f.severity === 'error') ? 1 : 0;
  } catch (error) {
    const design = error.name === 'DesignError';
    const message = `${file ? `${basename(error.file ?? file)}${design && error.line ? `:${error.line}` : ''}: ` : ''}${explain(error)}`;
    (design ? console.log : console.error)(message);
    try {
      bannerPipelines(file, repo, [message]);
    } catch (failed) {
      console.error(explain(failed));
      return 2;
    }
    return design ? 1 : 2;
  }
}

async function rules(file, values) {
  try {
    const list = await ruleList(file, {library: values.library, locked: values.locked,
      updateStandards: values['update-standards'], updateApproval: values['update-approval'], against: values.against});
    writeRules(file, list);
    if (list.check) writeCheck(file, list);
    const failed = list.findings.filter(f => f.severity === 'error').length;
    const waiting = list.rows.filter(r => r.status === 'not approved').length;
    if (values.format === 'json') console.log(JSON.stringify(list, null, 2));
    else {
      if (list.findings.length) console.log(format(list.findings, values.format));
      console.log(list.draft ? `Draft, not approved: ${list.rows.length} rules, ${list.needed} needed values.`
        : `${requestable(list).length} rules to request, ${list.needed} needed values, ${waiting} waiting for approval, ${list.rows.filter(r => r.status === 'to close').length} to close.`);
    }
    if (values.strict && list.needed) console.error(`--strict: ${list.needed} needed values`);
    const {open, unsure} = list.check ? tally(list.check, values.format !== 'json') : {open: 0, unsure: 0};
    if (values.strict && unsure) console.error(`--strict: ${unsure} firewall rules not shown to be in place or not to be told`);
    return failed || waiting || open || (values.strict && (list.needed || unsure)) ? 1 : 0;
  } catch (error) {
    const message = `${basename(error.file ?? file)}${error.name === 'DesignError' && error.line ? `:${error.line}` : ''}: ${explain(error)}`;
    console.error(message);
    try {
      staleRules(file, message);
      if (values.against) staleCheck(file, message);
    } catch (failed) {
      console.error(explain(failed));
    }
    return 2;
  }
}

/** How the real rules compare: what is open that nothing approved needs, and what is not shown to be so or otherwise. */
function tally({rows, beyond, blind, others, elsewhere}, print) {
  const count = result => rows.filter(r => r.result === result).length;
  const extra = beyond.filter(b => !b.waived && b.result !== 'cannot tell').length;
  const open = extra + count('still open') + count('open before approval');
  const unsure = ['missing', 'partly', 'cannot tell', 'not checked'].reduce((n, result) => n + count(result), 0)
    + beyond.filter(b => b.result === 'cannot tell').length
    // A rule for a part with no address is among the others', unseen.
    + (blind.length && others ? 1 : 0);
  if (print) console.log(`Firewalls: ${['in place', 'partly', 'missing', 'cannot tell', 'not checked', 'still open', 'open before approval']
    .filter(result => result === 'in place' || count(result)).map(result => `${count(result)} ${result}`).join(', ')}; ${extra} open beyond the list` +
    `${beyond.some(b => b.result === 'cannot tell') ? `, ${beyond.filter(b => b.result === 'cannot tell').length} that cannot be told` : ''}` +
    `${blind.length ? `; ${blind.length} parts have no IP address to know their rules by` : ''}` +
    `${elsewhere.length ? `; ${elsewhere.length} from or to any address for other hosts` : ''}.`);
  return {open, unsure};
}

async function addresses(file, values) {
  try {
    const result = await findAddresses(file, {tfshow: values.tfshow, environment: values.environment, check: values.check,
      library: values.library, locked: values.locked});
    if (values.format === 'json') console.log(JSON.stringify(result, null, 2));
    else {
      for (const {part, value, why} of result.unfilled) console.log(terminal(`${part}  ${value} not filled: ${why}`));
      for (const said of result.says) console.log(terminal(said));
      for (const message of result.undesigned) console.log(terminal(`${message}; no rule is made for it`));
      console.log(terminal(values.check ? `${basename(result.path)} is ${result.stale ? 'out of date' : 'up to date'}`
        : `Wrote ${basename(result.path)}: ${result.filled} parts filled, ${result.unfilled.length} values not.`));
    }
    return values.check && result.stale ? 1 : 0;
  } catch (error) {
    console.error(`${basename(error.file ?? file)}${error.name === 'DesignError' && error.line ? `:${error.line}` : ''}: ${explain(error)}`);
    return 2;
  }
}

export async function main(argv) {
  let args;
  try {
    args = parseArgs({args: argv, options: OPTIONS, allowPositionals: true});
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const {values, positionals: [command, file, ...extra]} = args;
  if (command === 'doctor' && !file) return doctor();
  if (command === 'lsp' && !file) {
    (await import('./lsp.mjs')).serve({preview: values.preview});
    return 0;
  }
  if (values['tf-dir'] && !statSync(values['tf-dir'], {throwIfNoEntry: false})?.isDirectory()) {
    console.error(`--tf-dir is not a directory: ${values['tf-dir']}`);
    return 2;
  }
  // Ignored, it would read as a check that was made.
  if (values.against && command !== 'rules') {
    console.error(USAGE);
    return 2;
  }
  if (command === 'discover') {
    if (file || (values.out && !/\.ya?ml$/i.test(values.out))) {
      console.error(USAGE);
      return 2;
    }
    try {
      return await discover(values);
    } catch (error) {
      console.error(explain(error));
      return 2;
    }
  }
  if (command === 'pipeline') {
    if (extra.length || !['text', 'json', 'markdown'].includes(values.format) || (values.locked && values['update-standards']) || values['update-approval']) {
      console.error(USAGE);
      return 2;
    }
    if (file && !(/\.ya?ml$/i.test(file) && existsSync(file))) {
      console.error(existsSync(file) ? 'the input must be a .yaml or .yml file' : `no such file: ${file}`);
      return 2;
    }
    if (!statSync(values.repo ?? '.', {throwIfNoEntry: false})?.isDirectory()) {
      console.error(`--repo is not a directory: ${values.repo}`);
      return 2;
    }
    return pipeline(file, values);
  }
  if (command === 'draft') {
    if (file || !values.tfshow || (values.out && !/\.ya?ml$/i.test(values.out))) {
      console.error(USAGE);
      return 2;
    }
    return draft(values);
  }
  if (!['render', 'watch', 'check', 'compare', 'diff', 'rules', 'addresses', 'scan-context', 'scan-verify'].includes(command) || !file
      || extra.length > (command === 'diff' ? 1 : 0)
      || (command === 'compare' && [values.compose, values.tfshow, values.kubernetes].filter(Boolean).length !== 1)
      || (values.kubernetes && !['check', 'compare'].includes(command))
      || !['text', 'json', 'markdown'].includes(values.format) || (command === 'watch' && values['update-standards'])
      || (values.views && !['render', 'watch'].includes(command))
      || (values['tf-dir'] && !(command === 'compare' && values.tfshow))
      || (values.environment !== undefined && !['compare', 'addresses'].includes(command))
      || (command === 'addresses' && !values.tfshow) || (values.check && command !== 'addresses')
      || (values.locked && values['update-standards']) || (values['update-approval'] && (values.locked || !['diff', 'rules'].includes(command)))
      || (values.strict && !['check', 'compare', 'rules'].includes(command))) {
    console.error(USAGE);
    return 2;
  }
  for (const input of [file, ...extra]) {
    if (command !== 'scan-verify' && !/\.ya?ml$/i.test(input)) {
      console.error('the input must be a .yaml or .yml file');
      return 2;
    }
    if (!existsSync(input)) {
      console.error(`no such file: ${input}`);
      return 2;
    }
  }
  if (command === 'check' && values.kubernetes && !existsSync(resolve(values.repo ?? '.', values.kubernetes))) {
    console.error(`no such file or folder: ${values.kubernetes}`);
    return 2;
  }
  if (['check', 'compare', 'scan-context', 'scan-verify'].includes(command) && !statSync(values.repo ?? '.', {throwIfNoEntry: false})?.isDirectory()) {
    console.error(`--repo is not a directory: ${values.repo}`);
    return 2;
  }
  if (values.design && !existsSync(values.design)) {
    console.error(`no such file: ${values.design}`);
    return 2;
  }
  if (command.startsWith('scan-')) return scan(command, file, values);
  if (command === 'rules') return rules(file, values);
  if (command === 'addresses') return addresses(file, values);
  if (command === 'watch') {
    console.log(`Watching ${file}. Ctrl+C to stop.`);
    watch(file, values, {onDone: ({findings, ran, error}) =>
      console.log(`[${new Date().toLocaleTimeString()}] ${error ?? (ran || findings.length ? format(findings, values.format) : 'checks did not run')}`)});
    return 0;
  }
  const comparing = command === 'compare';
  const diffing = command === 'diff';
  const output = comparing ? 'compareSvg' : diffing ? 'diffSvg' : 'svg';
  const drawn = diffing ? extra[0] ?? file : file;   // the file the diagram is named after
  const options = {...values, updateStandards: values['update-standards'], updateApproval: values['update-approval']};
  try {
    const result = comparing ? await compare(file, options)
      : diffing ? await diff(extra.length ? file : null, drawn, options)
        : await run(file, {...options, repoChecks: command === 'check'});
    if (!comparing && !diffing) writeArch(file, result.arch);
    writeSvg(drawn, result.svg, output);
    if (result.findings.length || result.ran) console.log(format(result.findings, values.format));
    // Last on the screen, so that a long run of lines still ends with what matters.
    if (diffing && values.format === 'text') console.log(terminal(`Compared with ${against(result.approval)}. ${summary(result.changes)}`));
    if (diffing) {
      try {
        writeChanges(drawn, result.changes, result.approval);
      } catch (error) {
        console.error(explain(error));
        // The grid of an earlier run must not be read as this one's either.
        staleChangeGrids(drawn, [explain(error)]);
        return 2;
      }
      try {
        writeChangeGrids(drawn, result);
      } catch (error) {
        console.error(explain(error));
        return 2;
      }
    }
    if (command === 'render' || command === 'check') {
      try {
        writeReview(file, result);
      } catch (error) {
        console.error(explain(error));
        return 2;
      }
    }
    // After the findings: a view that cannot be made must not hide them.
    if (values.views) {
      const {written, error} = await tryViews(file, result);
      if (error) {
        console.error(error);
        return 2;
      }
      if (!written.length) console.error('--views: the design has no groups (no "contains"), so there are no views');
    }
    if (!result.ran) return 2;
    const unverified = values.strict ? result.findings.filter(f => f.unverified).length : 0;
    if (unverified) console.error(`--strict: ${unverified} not verified`);
    return unverified || result.findings.some(f => f.severity === 'error') ? 1 : 0;
  } catch (error) {
    // Whatever went wrong, an earlier diagram must not be left looking like the result of this run.
    const design = error.name === 'DesignError';
    const message = `${basename(error.file ?? file)}${design && error.line ? `:${error.line}` : ''}: ${explain(error)}`;
    (design ? console.log : console.error)(message);
    try {
      writeSvg(drawn, withBanner(lastSvg(drawn, output), [message]), output);
      if (values.views) bannerViews(file, [message]);
      // "diff" made no list or grid from the file it compared with, so those are left as they are.
      if (diffing) {
        staleChanges(drawn, message);
        staleChangeGrids(drawn, [message]);
      }
      else {
        staleCrossings(file, message);
        staleGrids(file, [message]);
      }
    } catch (failed) {
      console.error(explain(failed));
      return 2;
    }
    // A comparison that could not be made is never a pass, and never "there are changes".
    return design && !diffing ? 1 : 2;
  }
}
