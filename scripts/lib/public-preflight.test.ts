import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './env-file.js';
import {
  ACCEPTED_FILE,
  DEPLOY_ROLE_NAME,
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
} from './public-preflight.js';

describe('gitleaks reports', () => {
  const report = JSON.stringify([
    {
      RuleID: 'private-email',
      File: 'docs/A.md',
      StartLine: 3,
      Commit: 'abcdef0123456789',
      Match: 'SECRET',
      Secret: 'SECRET',
    },
    { RuleID: 'private-term', File: '/tmp/x/issues.txt', StartLine: 12, Commit: '', Match: 'SECRET', Secret: 'SECRET' },
  ]);

  it('keeps rule, place and commit, and never the match', () => {
    const findings = parseGitleaksReport(report);
    expect(JSON.stringify(findings)).not.toContain('SECRET');
    expect(describeFindings(findings, '/tmp/x')).toEqual([
      'private-email abcdef01 docs/A.md',
      'private-term issues.txt:12',
    ]);
  });

  it('reads an empty report', () => {
    expect(parseGitleaksReport('[]')).toEqual([]);
  });
});

describe('accepted findings', () => {
  it('matches a printed finding exactly, ignoring the reason and extra spaces', () => {
    const accepted = parseAccepted('# header\n\nprivate-term  run-1.log:9   # apt speed line\n');
    expect(splitAccepted(['private-term run-1.log:9', 'private-term run-1.log:10'], accepted)).toEqual({
      open: ['private-term run-1.log:10'],
      accepted: ['private-term run-1.log:9'],
    });
  });

  it('the committed list parses and holds only rule IDs and places', () => {
    const accepted = parseAccepted(readFileSync(`${REPO_ROOT}/${ACCEPTED_FILE}`, 'utf8'));
    for (const line of accepted) expect(line).toMatch(/^[a-z0-9-]+ \S+$/);
  });
});

describe('scrub terms', () => {
  it('keeps the term, drops replacements, comments and blank lines', () => {
    expect(scrubTermsAsList('# friends\nFriend One => Friend Two\n\n  Corner Shop  \n')).toBe(
      'Friend One\nCorner Shop',
    );
  });
});

describe('force-pushes', () => {
  it('lists the commits a force-push replaced', () => {
    const page = {
      data: {
        repository: {
          pullRequest: { timelineItems: { nodes: [{ beforeCommit: { oid: 'aaa' } }, { beforeCommit: null }, {}] } },
        },
      },
    };
    expect(forcePushedBefores(JSON.stringify(page))).toEqual(['aaa']);
  });
});

/** A PNG made of the given chunks (CRCs zeroed: the reader doesn't check them). */
function png(chunks: [string, Buffer][]): Buffer {
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  for (const [type, data] of chunks) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    parts.push(len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4));
  }
  return Buffer.concat(parts);
}

/** A little-endian EXIF block: IFD0 with the given tags, each with value 0 (pointers point nowhere useful). */
function exif(tags: number[]): Buffer {
  const b = Buffer.alloc(8 + 2 + tags.length * 12 + 4);
  b.write('II', 0, 'latin1');
  b.writeUInt16LE(42, 2);
  b.writeUInt32LE(8, 4);
  b.writeUInt16LE(tags.length, 8);
  tags.forEach((t, i) => b.writeUInt16LE(t, 10 + i * 12));
  return b;
}

describe('PNG metadata', () => {
  it('finds no metadata in a plain screenshot', () => {
    expect(
      pngMetadata(
        png([
          ['IHDR', Buffer.alloc(13)],
          ['IEND', Buffer.alloc(0)],
        ]),
      ),
    ).toEqual({ chunks: [], gps: false, exifExtraTags: 0 });
  });

  it('treats colour space and pixel size as harmless', () => {
    const meta = pngMetadata(
      png([
        ['IHDR', Buffer.alloc(13)],
        ['eXIf', exif([0xa001, 0xa002, 0xa003])],
        ['iTXt', Buffer.from('XML:com.adobe.xmp\0')],
      ]),
    );
    expect(meta).toEqual({ chunks: ['eXIf', 'iTXt'], gps: false, exifExtraTags: 0 });
  });

  it('flags a GPS directory and other EXIF tags (camera, date)', () => {
    const meta = pngMetadata(png([['eXIf', exif([0x8825, 0x010f, 0x9003])]]));
    expect(meta?.gps).toBe(true);
    expect(meta?.exifExtraTags).toBe(3);
  });

  it('ignores files that are not PNGs', () => {
    expect(pngMetadata(Buffer.from('GIF89a'))).toBeUndefined();
  });
});

describe('workflow triggers', () => {
  it('finds triggers that run with secrets on fork input', () => {
    expect(riskyTriggers('on:\n  pull_request_target:\n    types: [opened]\n')).toEqual(['pull_request_target']);
    expect(riskyTriggers('on: [push, workflow_run]\n')).toEqual(['workflow_run']);
  });

  it('ignores plain pull_request and mentions in comments', () => {
    expect(riskyTriggers('on:\n  pull_request:\n  push:\n# never use pull_request_target here\n')).toEqual([]);
  });
});

describe('deploy role trust policy', () => {
  it('checks the role the infra stack creates', () => {
    const stack = readFileSync(`${REPO_ROOT}/infra/src/deploy-stack.ts`, 'utf8');
    expect(stack).toContain(`DEPLOY_ROLE_NAME = '${DEPLOY_ROLE_NAME}'`);
  });

  const subjects = mainSubjects('owner', 'repo', 1, 2);
  const policy = (sub: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Federated: 'arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com' },
          Action: 'sts:AssumeRoleWithWebIdentity',
          Condition: {
            StringEquals: {
              'token.actions.githubusercontent.com:sub': sub,
              'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
            },
            ...extra,
          },
        },
      ],
    });

  it('accepts main of this repo, by name or by immutable IDs', () => {
    expect(trustPolicyProblems(policy('repo:owner/repo:ref:refs/heads/main'), subjects)).toEqual([]);
    expect(trustPolicyProblems(policy('repo:owner@1/repo@2:ref:refs/heads/main'), subjects)).toEqual([]);
  });

  it('rejects another branch, a pull request, a fork or a wildcard', () => {
    for (const sub of [
      'repo:owner/repo:ref:refs/heads/dev',
      'repo:owner/repo:pull_request',
      'repo:fork/repo:ref:refs/heads/main',
    ]) {
      expect(trustPolicyProblems(policy(sub), subjects)).toEqual([
        "statement 1: the subject is not this repository's main branch",
      ]);
    }
    expect(trustPolicyProblems(policy('repo:owner/*', { StringLike: { x: 'y' } }), subjects)).toContain(
      'statement 1: uses StringEquals, StringLike (expected StringEquals only)',
    );
  });

  it('rejects a list of subjects and a second statement', () => {
    expect(trustPolicyProblems(policy(['repo:owner/repo:ref:refs/heads/main']), subjects)).toEqual([
      'statement 1: no single exact subject',
    ]);
    const two = JSON.parse(policy('repo:owner/repo:ref:refs/heads/main')) as { Statement: unknown[] };
    two.Statement.push(two.Statement[0]);
    expect(trustPolicyProblems(JSON.stringify(two), subjects)).toEqual(['2 statements (expected 1)']);
  });
});
