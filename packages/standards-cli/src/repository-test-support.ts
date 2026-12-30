// The repository around this package. scripts/run-tests.ts runs every test that
// imports this module in the `test:repository` task, whose Turbo inputs cover
// the whole repository, so other shared helpers must not import it.

import { join } from 'node:path';

export const ACTUAL_UPSTREAM = join(import.meta.dir, '../../..');
export const SOPS_ACTION = join(
  ACTUAL_UPSTREAM,
  '.github/actions/sops-secret/action.yml',
);
