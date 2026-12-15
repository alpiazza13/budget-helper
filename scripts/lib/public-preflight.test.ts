import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './env-file.js';
import {
  ACCEPTED_FILE,
  DEPLOY_ROLE_NAME,
  activityBefores,
  describeFindings,
  editDiffs,
  forcePushedBefores,
  imageObjects,
  mainSubjects,
  parseAccepted,
  parseGitleaksReport,
  pngMetadata,
  riskyTriggers,
  splitAccepted,
  truncatedConnections,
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
    // `<rule> <file>:<line>`, or `<rule> <commit> <file>` for history.
    for (const line of accepted) expect(line).toMatch(/^[a-z0-9-]+ (?:[0-9a-f]{8} )?\S+$/);
    // A card last-4 entry would point readers at the digits once the repo is public.
    for (const line of accepted) expect(line).not.toMatch(/last4/);
  });
});

describe('images in history', () => {
  it('keeps the whole path, spaces included, and only image extensions', () => {
    expect(imageObjects('aaa docs/Screen Shot 1.png\nbbb src/a.ts\nccc\nddd logo.PNG')).toEqual([
      { sha: 'aaa', path: 'docs/Screen Shot 1.png' },
      { sha: 'ddd', path: 'logo.PNG' },
    ]);
  });
});

describe('activity API', () => {
  it('keeps the commits force-pushes and branch deletions left behind, not new branches', () => {
    const page = [
      { before: 'aaa', activity_type: 'force_push' },
      { before: 'bbb', activity_type: 'branch_deletion' },
      { before: 'ccc', activity_type: 'push' },
      { before: '0000000000000000000000000000000000000000', activity_type: 'branch_deletion' },
    ];
    expect(activityBefores(JSON.stringify(page))).toEqual(['aaa', 'bbb']);
  });
});

describe('edit history', () => {
  it('collects every diff, however deep', () => {
    const answer = {
      data: {
        repository: {
          issueOrPullRequest: {
            userContentEdits: { nodes: [{ diff: 'body v1' }, { diff: null }] },
            reviews: { nodes: [{ comments: { nodes: [{ userContentEdits: { nodes: [{ diff: 'review c v1' }] } }] } }] },
          },
        },
      },
    };
    expect(editDiffs(answer)).toEqual(['body v1', 'review c v1']);
  });

  it('counts lists that hold more than the query read', () => {
    const answer = {
      userContentEdits: { totalCount: 3, nodes: [] },
      comments: { totalCount: 51, nodes: [{ userContentEdits: { totalCount: 60, nodes: [] } }] },
    };
    expect(truncatedConnections(answer, 50)).toBe(2);
    expect(truncatedConnections(answer, 100)).toBe(0);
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

/** An iTXt chunk: keyword \0 flag method language \0 translated \0 text (deflated when `compressed`). */
function itxt(keyword: string, text: string, compressed = false): Buffer {
  const body = compressed ? deflateSync(text) : Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from(`${keyword}\0`, 'latin1'), Buffer.from([compressed ? 1 : 0, 0, 0, 0]), body]);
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
    ).toEqual({ chunks: [], gps: false, exifExtraTags: 0, sensitiveText: false });
  });

  it('treats colour space and pixel size as harmless', () => {
    const meta = pngMetadata(
      png([
        ['IHDR', Buffer.alloc(13)],
        ['eXIf', exif([0xa001, 0xa002, 0xa003])],
        ['iTXt', itxt('XML:com.adobe.xmp', '<exif:PixelXDimension>256</exif:PixelXDimension>')],
      ]),
    );
    expect(meta).toEqual({ chunks: ['eXIf', 'iTXt'], gps: false, exifExtraTags: 0, sensitiveText: false });
  });

  it('flags a GPS directory and other EXIF tags (camera, date)', () => {
    const meta = pngMetadata(png([['eXIf', exif([0x8825, 0x010f, 0x9003])]]));
    expect(meta?.gps).toBe(true);
    expect(meta?.exifExtraTags).toBe(3);
  });

  it('reads EXIF behind a JPEG-style `Exif\\0\\0` prefix', () => {
    const meta = pngMetadata(png([['eXIf', Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exif([0x010f])])]]));
    expect(meta?.exifExtraTags).toBe(1);
  });

  it('walks into the GPS directory IFD0 points to, and stops at a pointer cycle', () => {
    // IFD0 at 8: one entry, GPS pointer → 26. GPS IFD at 26: GPSLatitude, and a GPS pointer back to 26.
    const b = Buffer.alloc(26 + 2 + 2 * 12 + 4);
    b.write('II', 0, 'latin1');
    b.writeUInt16LE(42, 2);
    b.writeUInt32LE(8, 4);
    b.writeUInt16LE(1, 8);
    b.writeUInt16LE(0x8825, 10);
    b.writeUInt32LE(26, 18);
    b.writeUInt16LE(2, 26);
    b.writeUInt16LE(0x0002, 28);
    b.writeUInt16LE(0x8825, 40);
    b.writeUInt32LE(26, 48);
    const meta = pngMetadata(png([['eXIf', b]]));
    expect(meta?.gps).toBe(true);
    expect(meta?.exifExtraTags).toBe(3); // the GPS pointer twice and GPSLatitude
  });

  it('flags a location, camera or capture time in XMP or text, compressed or not', () => {
    const gps = pngMetadata(png([['iTXt', itxt('XML:com.adobe.xmp', '<exif:GPSLatitude>1,2N</exif:GPSLatitude>')]]));
    expect(gps?.sensitiveText).toBe(true);
    const camera = pngMetadata(png([['iTXt', itxt('XML:com.adobe.xmp', '<tiff:Model>Phone</tiff:Model>', true)]]));
    expect(camera?.sensitiveText).toBe(true);
    const ztxt = Buffer.concat([Buffer.from('Comment\0\0', 'latin1'), deflateSync('DateTimeOriginal 2020')]);
    expect(pngMetadata(png([['zTXt', ztxt]]))?.sensitiveText).toBe(true);
    const created = pngMetadata(png([['iTXt', itxt('XML:com.adobe.xmp', '<xmp:CreateDate>2020</xmp:CreateDate>')]]));
    expect(created?.sensitiveText).toBe(true);
    expect(pngMetadata(png([['tEXt', Buffer.from('Software\0Preview', 'latin1')]]))?.sensitiveText).toBe(false);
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

  it('rejects another audience', () => {
    const wrongAud = policy('repo:owner/repo:ref:refs/heads/main').replace('sts.amazonaws.com', 'example.com');
    expect(trustPolicyProblems(wrongAud, subjects)).toEqual(['statement 1: audience is not sts.amazonaws.com']);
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
