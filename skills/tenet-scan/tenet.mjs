// `tenet`, reachable from the skill's own folder. Imports follow the real location, so a linked skill works.
import {main} from '../../tenet/src/cli.mjs';

process.exitCode = await main(process.argv.slice(2));
