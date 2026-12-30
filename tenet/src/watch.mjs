import {existsSync, watch as watchDir} from 'node:fs';
import {basename, dirname, resolve} from 'node:path';
import {staleCrossings, writeCrossings} from './crossings.mjs';
import {withBanner} from './diagram.mjs';
import {staleGrids, writeGrids} from './grid-draw.mjs';
import {lastSvg, run, writeArch, writeSvg} from './pipeline.mjs';
import {explain} from './errors.mjs';
import {bannerViews, tryViews} from './views.mjs';

const DEBOUNCE_MS = 100;

/** Redraw on every save. `onDone` gets {findings, ran} or {error} after each pass. */
export function watch(file, options, {onDone = () => {}} = {}) {
  const name = basename(file);
  let timer, busy = false, again = false, closed = false;

  async function pass() {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      // An editor that saves by rename leaves a moment with no file; the next event brings it.
      if (existsSync(file)) {
        const result = await run(file, {...options, onDraft: ({arch, svg}) => {
          writeArch(file, arch);
          writeSvg(file, svg);
        }});
        writeSvg(file, result.svg);
        let error = options.views ? (await tryViews(file, result)).error : undefined;
        // A list of someone else's in the way must not spoil the picture that was just drawn.
        try {
          writeCrossings(file, result.arch, result.findings, result.ran);
          writeGrids(file, result);
        } catch (failed) {
          error = explain(failed);
        }
        onDone({findings: result.findings, ran: result.ran});
        if (error) onDone({error});
      }
    } catch (error) {
      const at = error.name === 'DesignError' && error.line ? `:${error.line}` : '';
      const message = `${name}${at}: ${explain(error)}`;
      onDone({error: message});
      try {
        writeSvg(file, withBanner(lastSvg(file), [message]));
        if (options.views) bannerViews(file, [message]);
        staleCrossings(file, message);
        staleGrids(file, [message]);
      } catch (failed) {
        onDone({error: explain(failed)});
      }
    } finally {
      busy = false;
      if (again && !closed) {
        again = false;
        pass();
      }
    }
  }

  // The directory is watched, not the file: a rename would leave a file watch on the old one.
  const watcher = watchDir(dirname(resolve(file)), (event, changed) => {
    if (changed !== name) return;
    clearTimeout(timer);
    timer = setTimeout(pass, DEBOUNCE_MS);
  });
  pass();

  return {close() {
    closed = true;
    clearTimeout(timer);
    watcher.close();
  }};
}
