/**
 * `pnpm public:preflight [--terms-file <path>] [--aws-profile <name> | --skip-aws] [--keep-images <dir>]` (issue #67).
 *
 * Read-only checks of everything GitHub would show if this repo were made public, run before deciding (RUNBOOK
 * "Before making the repo public"):
 * - history: every commit GitHub holds (branches, tags, every PR head, and commits a force-push or a branch deletion
 *   left behind, which GitHub still serves by SHA): changes, commit and tag messages, and file paths, scanned by
 *   gitleaks with the private rules from the env files (which include the default rules) and the extra terms
 *   (`fixtures-raw/scrub-terms.txt` and `--terms-file`, e.g. your copy of CI's PRIVATE_TERMS);
 * - issue and PR text (bodies, comments, review comments, reviews, the earlier versions of edited ones, commit comments,
 *   releases) and every Actions run log, with the same rules;
 * - every image ever committed: listed, metadata checked (GPS, camera, capture time), copied out with `--keep-images`;
 * - workflow triggers, Actions and repo settings, commit author emails, and the deploy role's trust policy (AWS,
 *   read-only).
 * Prints rule IDs, counts and places only, never a matched value. Fetches into `refs/preflight/<pid>/*` and a private
 * temp folder, both removed at the end; local branches, tags and remotes are left alone. Exit code 1 if a check fails.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { REPO_ROOT, mainRepoRoot, readEnvFile } from './lib/env-file.js';
import {
  ACCEPTED_FILE,
  DEPLOY_ROLE_NAME,
  activityBefores,
  describeFindings,
  editDiffs,
  truncatedConnections,
  forcePushedBefores,
  imageObjects,
  mainSubjects,
  parseAccepted,
  parseGitleaksReport,
  pngMetadata,
  riskyTriggers,
  splitAccepted,
  trustPolicyProblems,
} from './lib/public-preflight.js';
import { parseScrubTerms } from './lib/scrub.js';

const { values } = parseArgs({
  options: {
    'terms-file': { type: 'string' },
    'aws-profile': { type: 'string' },
    'skip-aws': { type: 'boolean', default: false },
    'keep-images': { type: 'string' },
  },
});

// Everything GitHub holds is fetched under one per-run namespace (refs are shared by every worktree; two runs can't
// delete each other's), so the scope never depends on how fresh the local remote-tracking branches are.
const REF_NS = `refs/preflight/${String(process.pid)}`;
const SCOPE = [`--glob=${REF_NS}/*`];
const LOG_CONCURRENCY = 8;

type Status = 'ok' | 'FAIL' | 'check';
const results: { area: string; status: Status; detail: string }[] = [];
const report = (area: string, status: Status, detail: string, lines: string[] = []) => {
  results.push({ area, status, detail });
  console.log(`${status === 'ok' ? '✓' : status === 'FAIL' ? '✗' : '•'} ${area}: ${detail}`);
  for (const l of lines.slice(0, 30)) console.log(`    ${l}`);
  if (lines.length > 30) console.log(`    … ${String(lines.length - 30)} more`);
};

/** Run a command for its output. On failure, say which command and its status only (stderr can hold values). */
function run(cmd: string, args: string[], opts: { allowFail?: boolean } = {}): string | undefined {
  try {
    return execFileSync(cmd, args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 1 << 28,
    });
  } catch (e) {
    if (opts.allowFail) return undefined;
    const status = (e as { status?: number }).status;
    console.error(`${cmd} ${args[0] ?? ''} failed (exit ${String(status)}).`);
    process.exit(2);
  }
}
const runAsync = promisify(execFile);
const gh = (args: string[], opts?: { allowFail?: boolean }) => run('gh', args, opts);

const tmp = mkdtempSync(join(tmpdir(), 'bh-preflight-')); // 0700: it holds private text and the generated rules
const cleanup = () => {
  rmSync(tmp, { recursive: true, force: true });
  const refs = run('git', ['for-each-ref', '--format=delete %(refname)', REF_NS], { allowFail: true }) ?? '';
  if (refs) execFileSync('git', ['update-ref', '--stdin'], { cwd: REPO_ROOT, input: refs });
};
process.on('exit', cleanup);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => process.exit(130));

for (const tool of ['gh', 'gitleaks', 'git']) {
  if (
    spawnSync(tool, ['--version'], { stdio: 'ignore' }).status !== 0 &&
    spawnSync(tool, ['version'], { stdio: 'ignore' }).status !== 0
  ) {
    console.error(`${tool} is not installed (LOCAL_DEV).`);
    process.exit(2);
  }
}

// ---- Rule sets ----------------------------------------------------------------------------------------------------
if (values['terms-file'] && !existsSync(resolve(values['terms-file']))) {
  console.error(`No file at ${values['terms-file']}.`);
  process.exit(2);
}
console.log('Rule sets');
const privateToml = join(tmp, 'private.toml');
run('pnpm', ['-s', 'secrets:gitleaks', '--out', privateToml]);
// scrub-terms.txt lines are `term` or `term => replacement`; each term becomes an exact value. The terms file is
// already one term per line (PRIVATE_TERMS format).
const scrubTermsFile = join(mainRepoRoot(), 'fixtures-raw', 'scrub-terms.txt');
const extraTerms = [
  existsSync(scrubTermsFile)
    ? parseScrubTerms(readFileSync(scrubTermsFile, 'utf8'))
        .map((t) => t.term)
        .join('\n')
    : '',
  values['terms-file'] ? readFileSync(resolve(values['terms-file']), 'utf8') : '',
].join('\n');
// Both generated configs extend gitleaks' default rules, so the defaults run with each (a default finding shows twice).
const ruleSets: { name: string; config: string }[] = [{ name: 'private + default', config: privateToml }];
if (extraTerms.trim()) {
  const extraToml = join(tmp, 'extra.toml');
  execFileSync('pnpm', ['-s', 'secrets:gitleaks', '--terms-stdin', '--out', extraToml], {
    cwd: REPO_ROOT,
    input: extraTerms,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  ruleSets.push({ name: 'extra terms', config: extraToml });
}
const accepted = parseAccepted(readFileSync(join(REPO_ROOT, ACCEPTED_FILE), 'utf8'));
console.log(`  ${ruleSets.map((r) => r.name).join(', ')}\n`);

/** Scan a git range or a folder with every rule set; one result line per rule set. */
let reportCount = 0;
function scan(area: string, target: { git: string[] } | { dir: string }) {
  for (const set of ruleSets) {
    const out = join(tmp, `report-${String(++reportCount)}.json`);
    const args =
      'git' in target
        ? ['git', '--no-banner', '--redact', `--log-opts=${target.git.join(' ')}`]
        : ['dir', '--no-banner', '--redact'];
    args.push('-c', set.config, '--report-format', 'json', '--report-path', out, 'git' in target ? '.' : target.dir);
    const r = spawnSync('gitleaks', args, { cwd: REPO_ROOT, stdio: 'ignore' });
    if (!existsSync(out) || (r.status !== 0 && r.status !== 1)) {
      report(`${area} (${set.name})`, 'FAIL', `gitleaks could not run (exit ${String(r.status)})`);
      continue;
    }
    const findings = parseGitleaksReport(readFileSync(out, 'utf8'));
    rmSync(out);
    const { open, accepted: done } = splitAccepted(
      describeFindings(findings, 'dir' in target ? target.dir : undefined),
      accepted,
    );
    report(
      `${area} (${set.name})`,
      open.length === 0 ? 'ok' : 'FAIL',
      `${String(open.length)} finding(s)${done.length ? `, ${String(done.length)} accepted (${ACCEPTED_FILE})` : ''}`,
      open,
    );
  }
}

// ---- Repository facts ---------------------------------------------------------------------------------------------
const repoInfo = JSON.parse(gh(['api', 'repos/{owner}/{repo}']) ?? '{}') as {
  name: string;
  owner: { login: string; id: number };
  id: number;
  visibility: string;
  has_wiki: boolean;
  has_projects: boolean;
};
const slug = `${repoInfo.owner.login}/${repoInfo.name}`;
console.log(`Repository is ${repoInfo.visibility}.\n`);

// ---- History --------------------------------------------------------------------------------------------------------
run('git', [
  'fetch',
  '--quiet',
  '--no-tags',
  'origin',
  `+refs/heads/*:${REF_NS}/heads/*`,
  `+refs/tags/*:${REF_NS}/tags/*`,
  `+refs/pull/*/head:${REF_NS}/pr/*`,
]);
const prNumbers = (
  gh(['pr', 'list', '--state', 'all', '--limit', '1000', '--json', 'number', '--jq', '.[].number']) ?? ''
)
  .split('\n')
  .filter(Boolean);
const replaced: string[] = [];
const FORCE_PUSH_LIMIT = 100;
let forcePushTruncated = 0;
for (const n of prNumbers) {
  const query = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){timelineItems(itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT],first:${String(FORCE_PUSH_LIMIT)}){totalCount nodes{... on HeadRefForcePushedEvent{beforeCommit{oid}}}}}}}`;
  const page = gh([
    'api',
    'graphql',
    '-f',
    `query=${query}`,
    '-f',
    `o=${repoInfo.owner.login}`,
    '-f',
    `r=${repoInfo.name}`,
    '-F',
    `n=${n}`,
  ]);
  replaced.push(...forcePushedBefores(page ?? '{}'));
  forcePushTruncated += truncatedConnections(JSON.parse(page ?? '{}'), FORCE_PUSH_LIMIT);
}
// Force-pushes and branch deletions outside any PR (the activity API; one JSON array per page).
for (const page of (
  gh(['api', '--paginate', 'repos/{owner}/{repo}/activity?per_page=100', '--jq', '[.[] | {before, activity_type}]']) ??
  ''
)
  .split('\n')
  .filter(Boolean)) {
  replaced.push(...activityBefores(page));
}
let replacedFetched = 0;
const replacedUnique = [...new Set(replaced)];
for (const sha of replacedUnique) {
  if (
    run('git', ['fetch', '--quiet', 'origin', `+${sha}:${REF_NS}/replaced/${sha}`], { allowFail: true }) !== undefined
  )
    replacedFetched++;
}
const commitCount = (run('git', ['rev-list', '--count', ...SCOPE]) ?? '0').trim();
report(
  'History in scope',
  'check',
  `${commitCount} commits: branches, tags, ${String(prNumbers.length)} PR heads, ${String(replacedFetched)}/${String(replacedUnique.length)} heads left by force-pushes or branch deletions that GitHub still serves`,
);
if (forcePushTruncated > 0) {
  report(
    'Force-pushes',
    'check',
    `${String(forcePushTruncated)} PR(s) have more than ${String(FORCE_PUSH_LIMIT)} force-pushes: commits replaced by the ones after the first ${String(FORCE_PUSH_LIMIT)} were not scanned; check those PRs by hand`,
  );
}
scan('History changes', { git: SCOPE });

// `gitleaks git` reads only the changes: commit and tag messages (GitHub's merge and squash messages carry PR titles
// and bodies) and file paths are scanned as text.
const historyDir = join(tmp, 'history');
mkdirSync(historyDir);
writeFileSync(join(historyDir, 'commit-messages.txt'), run('git', ['log', ...SCOPE, '--format=%H%n%B']) ?? '');
writeFileSync(
  join(historyDir, 'tag-messages.txt'),
  run('git', ['for-each-ref', '--format=%(refname:short)%0a%(contents)', `${REF_NS}/tags`]) ?? '',
);
writeFileSync(
  join(historyDir, 'paths.txt'),
  // core.quotePath=false: paths as written (accents included), not escaped as octal, so name rules can match them.
  [
    ...new Set(
      (run('git', ['-c', 'core.quotePath=false', 'log', ...SCOPE, '--name-only', '--format=']) ?? '')
        .split('\n')
        .filter(Boolean),
    ),
  ].join('\n'),
);
scan('History messages and paths', { dir: historyDir });

const authors = (run('git', ['log', ...SCOPE, '--format=%ae']) ?? '').split('\n').filter(Boolean);
const notNoreply = authors.filter((a) => !a.endsWith('@users.noreply.github.com'));
report(
  'Commit author emails',
  notNoreply.length === 0 ? 'ok' : 'check',
  `${String(notNoreply.length)} of ${String(authors.length)} commits carry a non-noreply address (${String(new Set(notNoreply).size)} distinct); public with the repo`,
);

// ---- Images ---------------------------------------------------------------------------------------------------------
const images = imageObjects(run('git', ['rev-list', '--objects', ...SCOPE]) ?? '');
// Objects reachable from branches and tags: an image outside this set is only in a commit a force-push or a branch
// deletion left behind, which no longer shows in the repo but which GitHub still serves to anyone with its SHA.
const onBranches = new Set(
  (run('git', ['rev-list', '--objects', `--glob=${REF_NS}/heads/*`, `--glob=${REF_NS}/tags/*`]) ?? '')
    .split('\n')
    .map((l) => l.split(' ')[0]),
);
const imageLines: string[] = [];
let imageProblems = 0;
const keepDir = values['keep-images'] ? resolve(values['keep-images']) : undefined;
if (keepDir) mkdirSync(keepDir, { recursive: true, mode: 0o700 });
for (const img of images) {
  const blob = execFileSync('git', ['cat-file', 'blob', img.sha], { cwd: REPO_ROOT, maxBuffer: 1 << 28 });
  const meta = pngMetadata(blob);
  const risky = meta !== undefined && (meta.gps || meta.exifExtraTags > 0 || meta.sensitiveText);
  if (risky) imageProblems++;
  const metaText =
    meta === undefined
      ? 'not a PNG: check its metadata by hand'
      : meta.chunks.length === 0
        ? 'no metadata'
        : `${meta.chunks.join(' ')}${meta.gps ? ', GPS LOCATION' : ''}${meta.exifExtraTags ? `, ${String(meta.exifExtraTags)} other EXIF tag(s)` : ''}${meta.sensitiveText ? ', LOCATION/CAMERA/TIME in text metadata' : ''}`;
  const where = onBranches.has(img.sha) ? '' : ', ONLY in a commit no branch or tag holds';
  imageLines.push(`${img.sha.slice(0, 8)} ${img.path} (${metaText}${where})`);
  if (keepDir) writeFileSync(join(keepDir, `${img.sha.slice(0, 8)}_${img.path.replaceAll('/', '_')}`), blob);
}
report(
  'Images ever committed',
  imageProblems > 0 ? 'FAIL' : 'check',
  `${String(images.length)} version(s); look at each one${keepDir ? ` in ${keepDir}` : ' (--keep-images <dir> copies them out)'}`,
  imageLines,
);

// ---- Issue and PR text ----------------------------------------------------------------------------------------------
const textDir = join(tmp, 'text');
mkdirSync(textDir);
const dump = (file: string, args: string[]) => {
  writeFileSync(join(textDir, file), gh(['api', '--paginate', ...args]) ?? '');
};
dump('issues-and-prs.txt', [
  'repos/{owner}/{repo}/issues?state=all&per_page=100',
  '--jq',
  '.[] | "#\\(.number) \\(.title)\\n\\(.body // "")\\n"',
]);
dump('issue-comments.txt', [
  'repos/{owner}/{repo}/issues/comments?per_page=100',
  '--jq',
  '.[] | "\\(.html_url)\\n\\(.body // "")\\n"',
]);
dump('review-comments.txt', [
  'repos/{owner}/{repo}/pulls/comments?per_page=100',
  '--jq',
  '.[] | "\\(.html_url)\\n\\(.body // "")\\n"',
]);
writeFileSync(
  join(textDir, 'reviews.txt'),
  prNumbers
    .map(
      (n) =>
        gh([
          'api',
          '--paginate',
          `repos/{owner}/{repo}/pulls/${n}/reviews?per_page=100`,
          '--jq',
          `.[] | "PR${n} review\\n\\(.body // "")\\n"`,
        ]) ?? '',
    )
    .join(''),
);
dump('commit-comments.txt', [
  'repos/{owner}/{repo}/comments?per_page=100',
  '--jq',
  '.[] | "\\(.html_url)\\n\\(.body // "")\\n"',
]);
// Earlier versions of edited text stay readable in the "edited" menu once public. Limits per item (50 edits, 50
// comments or reviews, 50 comments per review) keep the query under GitHub's node limit; `totalCount` says when an
// item has more, so the run reports what it couldn't read.
const EDITS_LIMIT = 50;
const edits = `userContentEdits(first:${String(EDITS_LIMIT)}){totalCount nodes{diff}}`;
const many = (field: string, inner: string) => `${field}(first:${String(EDITS_LIMIT)}){totalCount nodes{${inner}}}`;
const editsQuery = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issueOrPullRequest(number:$n){
  ... on Issue { ${edits} ${many('comments', edits)} }
  ... on PullRequest { ${edits} ${many('comments', edits)} ${many('reviews', `${edits} ${many('comments', edits)}`)} }
}}}`;
let truncated = 0;
const allNumbers = (
  gh(['api', '--paginate', 'repos/{owner}/{repo}/issues?state=all&per_page=100', '--jq', '.[].number']) ?? ''
)
  .split('\n')
  .filter(Boolean);
let editCount = 0;
writeFileSync(
  join(textDir, 'edit-history.txt'),
  allNumbers
    .map((n) => {
      const answer = gh([
        'api',
        'graphql',
        '-f',
        `query=${editsQuery}`,
        '-f',
        `o=${repoInfo.owner.login}`,
        '-f',
        `r=${repoInfo.name}`,
        '-F',
        `n=${n}`,
      ]);
      const parsed: unknown = JSON.parse(answer ?? '{}');
      truncated += truncatedConnections(parsed, EDITS_LIMIT);
      const diffs = editDiffs(parsed);
      editCount += diffs.length;
      return diffs.map((d) => `#${n} edit\n${d}\n`).join('');
    })
    .join(''),
);
writeFileSync(
  join(textDir, 'releases.txt'),
  gh([
    'api',
    '--paginate',
    'repos/{owner}/{repo}/releases?per_page=100',
    '--jq',
    '.[] | "\\(.name // "")\\n\\(.body // "")\\n"',
  ]) ?? '',
);
if (truncated > 0) {
  report(
    'Edit history',
    'check',
    `${String(truncated)} list(s) hold more than ${String(EDITS_LIMIT)} items: earlier versions beyond that were not read; check those issues/PRs by hand`,
  );
}
scan(`Issue/PR text (${String(allNumbers.length)} issues and PRs, ${String(editCount)} earlier versions)`, {
  dir: textDir,
});

// ---- Actions run logs -----------------------------------------------------------------------------------------------
const logDir = join(tmp, 'logs');
mkdirSync(logDir);
const runIds = (gh(['run', 'list', '--limit', '5000', '--json', 'databaseId', '--jq', '.[].databaseId']) ?? '')
  .split('\n')
  .filter(Boolean);
let logsMissing = 0;
const queue = [...runIds];
await Promise.all(
  Array.from({ length: LOG_CONCURRENCY }, async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const { stdout } = await runAsync('gh', ['run', 'view', id, '--log'], { cwd: REPO_ROOT, maxBuffer: 1 << 28 });
        if (stdout) writeFileSync(join(logDir, `run-${id}.log`), stdout);
        else logsMissing++;
      } catch {
        logsMissing++;
      }
    }
  }),
);
report(
  'Actions run logs',
  'check',
  `${String(runIds.length - logsMissing)} of ${String(runIds.length)} downloadable (expired logs are gone for good)`,
);
scan('Actions run logs', { dir: logDir });

// ---- Settings ------------------------------------------------------------------------------------------------------
const workflowsDir = join(REPO_ROOT, '.github', 'workflows');
const triggerLines = readdirSync(workflowsDir)
  .filter((f) => /\.ya?ml$/.test(f))
  .flatMap((f) => riskyTriggers(readFileSync(join(workflowsDir, f), 'utf8')).map((t) => `${f}: ${t}`));
report(
  'Workflow triggers',
  triggerLines.length === 0 ? 'ok' : 'FAIL',
  triggerLines.length === 0
    ? 'no pull_request_target, workflow_run or issue_comment'
    : 'triggers that can run with secrets on fork input',
  triggerLines,
);

const tags = (run('git', ['ls-remote', '--tags', 'origin']) ?? '').split('\n').filter(Boolean).length;
const releases = (gh(['api', 'repos/{owner}/{repo}/releases', '--jq', 'length']) ?? '0').trim();
report(
  'Tags, releases, wiki',
  'check',
  `${String(tags)} tag(s), ${releases} release(s), wiki ${repoInfo.has_wiki ? 'ON: check its pages' : 'off'}; Projects ${repoInfo.has_projects ? 'enabled: check none is linked (not checked here: needs the read-only read:project scope, `gh auth refresh -s read:project`)' : 'off'}`,
);

const protection = gh(['api', `repos/${slug}/branches/main/protection`], { allowFail: true });
report(
  'Branch protection on main',
  protection ? 'ok' : 'check',
  protection
    ? 'present'
    : 'none readable (GitHub Free keeps it off for private repos): add it right after going public',
);
const approval = gh(
  ['api', `repos/${slug}/actions/permissions/fork-pr-contributor-approval`, '--jq', '.approval_policy'],
  { allowFail: true },
)?.trim();
report(
  'Approval for outside contributors',
  approval === 'all_external_contributors' ? 'ok' : 'check',
  approval
    ? `currently ${approval}: set "Require approval for all external contributors"`
    : 'only settable once public: set "Require approval for all external contributors" right after',
);
const workflowPerms =
  gh(['api', `repos/${slug}/actions/permissions/workflow`, '--jq', '.default_workflow_permissions']) ?? '';
report(
  'Default GITHUB_TOKEN permissions',
  workflowPerms.trim() === 'read' ? 'ok' : 'FAIL',
  workflowPerms.trim() || 'unknown',
);

// ---- AWS deploy role trust -------------------------------------------------------------------------------------------
if (values['skip-aws']) {
  report('Deploy role trust (AWS)', 'check', 'skipped (--skip-aws)');
} else {
  const profile = values['aws-profile'] ?? readEnvFile(join(mainRepoRoot(), '.env.aws'))?.AWS_PROFILE;
  const policy = run(
    'aws',
    [
      'iam',
      'get-role',
      '--role-name',
      DEPLOY_ROLE_NAME,
      '--query',
      'Role.AssumeRolePolicyDocument',
      '--output',
      'json',
      ...(profile ? ['--profile', profile] : []),
    ],
    { allowFail: true },
  );
  if (!policy) {
    report(
      'Deploy role trust (AWS)',
      'FAIL',
      `could not read the role (aws sso login${profile ? ` --profile ${profile}` : ''}?), or pass --skip-aws`,
    );
  } else {
    const problems = trustPolicyProblems(
      policy,
      mainSubjects(repoInfo.owner.login, repoInfo.name, repoInfo.owner.id, repoInfo.id),
    );
    report(
      'Deploy role trust (AWS)',
      problems.length === 0 ? 'ok' : 'FAIL',
      problems.length === 0 ? "only this repository's main branch (exact subject)" : 'too broad',
      problems,
    );
  }
}

// ---- Summary -------------------------------------------------------------------------------------------------------
const failed = results.filter((r) => r.status === 'FAIL').length;
const toCheck = results.filter((r) => r.status === 'check').length;
console.log(
  `\n${failed === 0 ? 'No failures' : `${String(failed)} FAILED`}; ${String(toCheck)} item(s) to look at yourself (•). Nothing was changed.`,
);
process.exitCode = failed === 0 ? 0 : 1;
