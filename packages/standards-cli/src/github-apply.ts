// Ruleset reconciliation for `standards github --apply`: create, update, and
// delete live rulesets so they converge on exactly the declared set. Mutations
// throw on the first API failure so a partial apply is reported, not hidden.

import {
  apiError,
  HTTP_CREATED,
  HTTP_NO_CONTENT,
  HTTP_OK,
  request,
} from './github-api';
import { resolveHiddenBypassActors } from './github-bypass-actors';
import { diffRepositorySettings } from './github-diff';
import { fetchBypassActorCountsViaGraphql } from './github-graphql';
import { fetchLiveRulesets } from './github-ruleset-api';
import { diffRuleset, diffRulesets } from './github-ruleset-diff';
import { isHiddenBypassActors } from './github-ruleset-visibility';
import { type GithubSettings, isRecord } from './github-settings-parse';

// GitHub answers a PATCH containing a plan-unavailable setting with HTTP 200
// and the old value, so the response body — the updated repository — is
// diffed again instead of trusting the status code.
export const applyRepositorySettings = async (
  token: string,
  repo: string,
  repository: Readonly<Record<string, unknown>>,
  liveRepository: Readonly<Record<string, unknown>>,
): Promise<ReadonlyArray<string>> => {
  const diff = diffRepositorySettings(repository, liveRepository);
  if (diff.drifted.length === 0 && diff.unverifiable.length === 0) {
    return [];
  }
  const patched = await request(token, 'PATCH', `/repos/${repo}`, repository);
  if (patched.status !== HTTP_OK || !isRecord(patched.body)) {
    throw new Error(apiError('updating repository settings', patched));
  }
  const persisted = diffRepositorySettings(repository, patched.body);
  const ignored = [
    ...persisted.drifted,
    ...persisted.unverifiable.map(
      (key) =>
        `repository setting "${key}" is missing from the update response`,
    ),
  ];
  if (ignored.length > 0) {
    throw new Error(
      `GitHub returned HTTP 200 but ignored part of the update: ${ignored.join('; ')}. A silently ignored setting is usually unavailable on this GitHub plan; if this plan cannot protect branches, declare the ruleset-enforcement opt-out instead`,
    );
  }
  return ['updated repository merge settings'];
};

export const applySummary = (
  repo: string,
  actions: ReadonlyArray<string>,
  rulesetsSkipped: boolean,
): string => {
  if (rulesetsSkipped) {
    return actions.length === 0
      ? `standards github: enforceable settings already converged for ${repo}; plan-gated settings skipped`
      : `standards github: enforceable settings apply complete for ${repo}; plan-gated settings skipped`;
  }
  return actions.length === 0
    ? 'standards github: already converged; no changes'
    : `standards github: apply complete for ${repo}`;
};

const reconcileRuleset = async (
  token: string,
  repo: string,
  ruleset: Readonly<Record<string, unknown>>,
  liveRuleset: Readonly<Record<string, unknown>> | undefined,
): Promise<string | null> => {
  const name = String(ruleset.name);
  if (liveRuleset === undefined) {
    const created = await request(
      token,
      'POST',
      `/repos/${repo}/rulesets`,
      ruleset,
    );
    if (created.status !== HTTP_CREATED) {
      throw new Error(apiError(`creating ruleset "${name}"`, created));
    }
    return `created ruleset "${name}"`;
  }
  const diff = diffRuleset(ruleset, liveRuleset);
  if (diff.drifted.length === 0 && diff.unverifiable.length === 0) {
    return null;
  }
  const updated = await request(
    token,
    'PUT',
    `/repos/${repo}/rulesets/${String(liveRuleset.id)}`,
    ruleset,
  );
  if (updated.status !== HTTP_OK) {
    throw new Error(apiError(`updating ruleset "${name}"`, updated));
  }
  return `updated ruleset "${name}"`;
};

const deleteRuleset = async (
  token: string,
  repo: string,
  name: string,
  liveRuleset: Readonly<Record<string, unknown>>,
): Promise<string> => {
  const deleted = await request(
    token,
    'DELETE',
    `/repos/${repo}/rulesets/${String(liveRuleset.id)}`,
  );
  if (deleted.status !== HTTP_NO_CONTENT) {
    throw new Error(apiError(`deleting ruleset "${name}"`, deleted));
  }
  return `deleted undeclared ruleset "${name}"`;
};

export const applyRulesets = async (
  token: string,
  repo: string,
  declared: GithubSettings,
): Promise<ReadonlyArray<string>> => {
  const live = await fetchLiveRulesets(token, repo);
  if (live.rulesets === null) {
    throw new Error(live.problem ?? 'unable to read rulesets');
  }
  let comparable = live.rulesets;
  const initialDiff = diffRulesets(declared.rulesets, comparable);
  if (initialDiff.unverifiable.some(isHiddenBypassActors)) {
    const answered = await fetchBypassActorCountsViaGraphql(token, repo);
    comparable = resolveHiddenBypassActors(
      declared.rulesets,
      comparable,
      answered.counts,
    );
  }
  const invisible = diffRulesets(declared.rulesets, comparable).unverifiable;
  if (invisible.length > 0) {
    throw new Error(
      `cannot verify ruleset fields before applying: ${invisible.map(({ name, key }) => `${name}: ${key}`).join('; ')}; use a credential that can read the declared fields`,
    );
  }
  const liveByName = new Map(comparable.map((r) => [String(r.name), r]));
  if (liveByName.size !== comparable.length) {
    throw new Error(
      'duplicate live ruleset names prevent safe reconciliation; remove or rename the duplicate rulesets explicitly',
    );
  }
  const declaredNames = new Set(declared.rulesets.map((r) => String(r.name)));
  const actions: Array<string> = [];
  for (const ruleset of declared.rulesets) {
    // eslint-disable-next-line no-await-in-loop -- GitHub advises against concurrent write requests (secondary rate limits); mutations run sequentially on purpose.
    const action = await reconcileRuleset(
      token,
      repo,
      ruleset,
      liveByName.get(String(ruleset.name)),
    );
    if (action !== null) {
      actions.push(action);
    }
  }
  for (const [name, liveRuleset] of liveByName) {
    if (!declaredNames.has(name)) {
      // eslint-disable-next-line no-await-in-loop -- GitHub advises against concurrent write requests (secondary rate limits); mutations run sequentially on purpose.
      actions.push(await deleteRuleset(token, repo, name, liveRuleset));
    }
  }
  return actions;
};
