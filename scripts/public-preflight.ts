/**
 * `pnpm public:preflight [--terms-file <path>] [--aws-profile <name> | --skip-aws] [--keep-images <dir>]` (issue #67).
 *
 * Read-only checks of everything GitHub would show if this repo were made public, run before deciding (RUNBOOK
 * "Before making the repo public"):
 * - history: every commit GitHub holds (branches, tags, every PR head, and commits a force-push replaced, which GitHub
 *   still serves by SHA), scanned by gitleaks with the default rules, the private rules from the env files, and the
 *   extra terms (`fixtures-raw/scrub-terms.txt` and `--terms-file`, e.g. your copy of CI's PRIVATE_TERMS);
 * - issue and PR text (bodies, comments, review comments, reviews) and every Actions run log, with the same rules;
 * - every image ever committed: listed, metadata checked (GPS, camera tags), and copied out with `--keep-images`;
 * - workflow triggers, Actions and repo settings, commit author emails, and the deploy role's trust policy (AWS,
 *   read-only).
 * Prints rule IDs, counts and places only, never a matched value. Fetches into `refs/preflight/*` and a private temp
 * folder, both removed at the end. Exit code 1 if any check fails.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import { REPO_ROOT, mainRepoRoot, readEnvFile } from './lib/env-file.js';
import {
  ACCEPTED_FILE,
  DEPLOY_ROLE_NAME,
  IMAGE_EXTENSIONS,
  parseAccepted,
  splitAccepted,
  describeFindings,
  forcePushedBefores,
  mainSubjects,
  parseGitleaksReport,
  pngMetadata,
  riskyTriggers,
  scrubTermsAsList,
  trustPolicyProblems,
} from './lib/public-preflight.js';

const { values } = parseArgs({
  options: {
    'terms-file': { type: 'string' },
    'aws-profile': { type: 'string' },
    'skip-aws': { type: 'boolean', default: false },
    'keep-images': { type: 'string' },
  },
});

const REF_NS = 'refs/preflight';
const SCOPE = ['--remotes=origin', `--glob=${REF_NS}/*`, '--tags'];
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

const tmp = mkdtempSync(join(tmpdir(), 'bh-preflight-'));
chmodSync(tmp, 0o700);
const cleanup = () => {
  rmSync(tmp, { recursive: true, force: true });
  const refs = run('git', ['for-each-ref', '--format=delete %(refname)', REF_NS], { allowFail: true }) ?? '';
  if (refs) execFileSync('git', ['update-ref', '--stdin'], { cwd: REPO_ROOT, input: refs });
};
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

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
const extraTerms = [
  join(mainRepoRoot(), 'fixtures-raw', 'scrub-terms.txt'),
  ...(values['terms-file'] ? [resolve(values['terms-file'])] : []),
]
  .filter((f) => existsSync(f))
  .map((f) => (basename(f) === 'scrub-terms.txt' ? scrubTermsAsList(readFileSync(f, 'utf8')) : readFileSync(f, 'utf8')))
  .join('\n');
const ruleSets: { name: string; config?: string }[] = [{ name: 'default' }, { name: 'private', config: privateToml }];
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
    if (set.config) args.push('-c', set.config);
    args.push('--report-format', 'json', '--report-path', out, 'git' in target ? '.' : target.dir);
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
run('git', ['fetch', '--quiet', '--tags', 'origin', `+refs/pull/*/head:${REF_NS}/pr/*`]);
const prNumbers = (
  gh(['pr', 'list', '--state', 'all', '--limit', '1000', '--json', 'number', '--jq', '.[].number']) ?? ''
)
  .split('\n')
  .filter(Boolean);
const replaced: string[] = [];
for (const n of prNumbers) {
  const query = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){timelineItems(itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT],first:100){nodes{... on HeadRefForcePushedEvent{beforeCommit{oid}}}}}}}`;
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
}
let replacedFetched = 0;
for (const sha of replaced) {
  if (
    run('git', ['fetch', '--quiet', 'origin', `+${sha}:${REF_NS}/replaced/${sha}`], { allowFail: true }) !== undefined
  )
    replacedFetched++;
}
const commitCount = (run('git', ['rev-list', '--count', ...SCOPE]) ?? '0').trim();
report(
  'History in scope',
  'check',
  `${commitCount} commits: branches, tags, ${String(prNumbers.length)} PR heads, ${String(replacedFetched)}/${String(replaced.length)} force-pushed-away heads GitHub still serves`,
);
scan('History', { git: SCOPE });

const authors = (run('git', ['log', ...SCOPE, '--format=%ae']) ?? '').split('\n').filter(Boolean);
const notNoreply = authors.filter((a) => !a.endsWith('@users.noreply.github.com'));
report(
  'Commit author emails',
  notNoreply.length === 0 ? 'ok' : 'check',
  `${String(notNoreply.length)} of ${String(authors.length)} commits carry a non-noreply address (${String(new Set(notNoreply).size)} distinct); public with the repo`,
);

// ---- Images ---------------------------------------------------------------------------------------------------------
const images = (run('git', ['rev-list', '--objects', ...SCOPE]) ?? '')
  .split('\n')
  .map((l) => l.split(' '))
  .filter(([, p]) => p !== undefined && IMAGE_EXTENSIONS.test(p))
  .map(([sha, p]) => ({ sha: sha ?? '', path: p ?? '' }));
// Objects reachable from branches and tags: an image outside this set is only in a force-pushed-away commit, which no
// longer shows in the repo but which GitHub still serves to anyone with its SHA.
const onBranches = new Set(
  (run('git', ['rev-list', '--objects', '--remotes=origin', '--tags']) ?? '').split('\n').map((l) => l.split(' ')[0]),
);
const imageLines: string[] = [];
let imageProblems = 0;
const keepDir = values['keep-images'] ? resolve(values['keep-images']) : undefined;
if (keepDir) mkdirSync(keepDir, { recursive: true });
for (const img of images) {
  const blob = execFileSync('git', ['cat-file', 'blob', img.sha], { cwd: REPO_ROOT, maxBuffer: 1 << 28 });
  const meta = pngMetadata(blob);
  const risky = meta !== undefined && (meta.gps || meta.exifExtraTags > 0);
  if (risky) imageProblems++;
  const metaText =
    meta === undefined
      ? 'not a PNG: check its metadata by hand'
      : meta.chunks.length === 0
        ? 'no metadata'
        : `${meta.chunks.join(' ')}${meta.gps ? ', GPS LOCATION' : ''}${meta.exifExtraTags ? `, ${String(meta.exifExtraTags)} other EXIF tag(s)` : ''}`;
  const where = onBranches.has(img.sha) ? '' : ', ONLY in a force-pushed-away commit';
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
scan(`Issue/PR text (${String(prNumbers.length)} PRs and the issues)`, { dir: textDir });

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
  `${String(tags)} tag(s), ${releases} release(s), wiki ${repoInfo.has_wiki ? 'ON: check its pages' : 'off'}; Projects ${repoInfo.has_projects ? 'enabled: check none is linked (needs read:project, so not checked here)' : 'off'}`,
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
