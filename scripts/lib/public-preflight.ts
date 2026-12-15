/**
 * Pure helpers for `pnpm public:preflight` (issue #67): read gitleaks reports, PNG metadata, workflow triggers and the
 * deploy role's trust policy. No I/O. Nothing here returns a matched value: findings carry rule IDs and locations only.
 */
import { inflateSync } from 'node:zlib';
import { z } from 'zod';

/** The AWS deploy role (`infra/src/deploy-stack.ts` DEPLOY_ROLE_NAME; a test keeps them equal). */
export const DEPLOY_ROLE_NAME = 'budget-helper-github-deploy';

/** The fields of a gitleaks JSON report this script uses. `Match` and `Secret` are deliberately not read. */
const GitleaksFinding = z.object({
  RuleID: z.string(),
  File: z.string(),
  StartLine: z.number().int(),
  Commit: z.string().optional().default(''),
});
export type GitleaksFinding = z.infer<typeof GitleaksFinding>;

export function parseGitleaksReport(json: string): GitleaksFinding[] {
  return z.array(GitleaksFinding).parse(JSON.parse(json));
}

/** One line per finding: `<rule> <where>`, where is `<commit8> <file>` for git scans, `<file>:<line>` for folders. */
export function describeFindings(findings: readonly GitleaksFinding[], baseDir?: string): string[] {
  return findings.map((f) => {
    const file = baseDir && f.File.startsWith(baseDir) ? f.File.slice(baseDir.length).replace(/^\/+/, '') : f.File;
    return f.Commit ? `${f.RuleID} ${f.Commit.slice(0, 8)} ${file}` : `${f.RuleID} ${file}:${String(f.StartLine)}`;
  });
}

/** Findings the owner reviewed and accepted (false positives), one per line, as `describeFindings` prints them. */
export const ACCEPTED_FILE = 'scripts/public-preflight-accepted.txt';

/** Accepted findings: `<rule> <where>`, a `#` and a reason after it; blank and comment lines skipped. */
export function parseAccepted(text: string): Set<string> {
  return new Set(
    text
      .split(/\r?\n/)
      .map((l) => l.replace(/#.*$/, '').trim().replace(/\s+/g, ' '))
      .filter((l) => l.length > 0),
  );
}

export function splitAccepted(lines: readonly string[], accepted: ReadonlySet<string>) {
  return { open: lines.filter((l) => !accepted.has(l)), accepted: lines.filter((l) => accepted.has(l)) };
}

/** `git rev-list --objects` lines (`<sha> <path>`; the path may contain spaces) with an image extension. */
export function imageObjects(revListObjects: string): { sha: string; path: string }[] {
  return revListObjects.split('\n').flatMap((line) => {
    const space = line.indexOf(' ');
    if (space < 0) return [];
    const path = line.slice(space + 1);
    return IMAGE_EXTENSIONS.test(path) ? [{ sha: line.slice(0, space), path }] : [];
  });
}

/** How many connections in a GraphQL answer hold more items (`totalCount`) than the query asked for (`limit`). */
export function truncatedConnections(value: unknown, limit: number): number {
  if (Array.isArray(value)) return value.reduce((n: number, v) => n + truncatedConnections(v, limit), 0);
  if (value === null || typeof value !== 'object') return 0;
  return Object.entries(value).reduce(
    (n, [k, v]) =>
      n + (k === 'totalCount' && typeof v === 'number' ? (v > limit ? 1 : 0) : truncatedConnections(v, limit)),
    0,
  );
}

/** The "before" commits of force-pushes and deleted branches in a page of the repository activity API. */
const ActivityPage = z.array(z.object({ before: z.string(), activity_type: z.string() }));

export function activityBefores(json: string): string[] {
  return ActivityPage.parse(JSON.parse(json))
    .filter(
      (a) => (a.activity_type === 'force_push' || a.activity_type === 'branch_deletion') && !/^0+$/.test(a.before),
    )
    .map((a) => a.before);
}

/** Every `diff` string anywhere in a GraphQL answer: the earlier versions of edited issue/PR text (`userContentEdits`). */
export function editDiffs(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(editDiffs);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => (k === 'diff' && typeof v === 'string' ? [v] : editDiffs(v)));
}

/** The "before" commits of every force-push in a GraphQL `HeadRefForcePushedEvent` page. */
const ForcePushPage = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        timelineItems: z.object({
          nodes: z.array(z.object({ beforeCommit: z.object({ oid: z.string() }).nullable().optional() })),
        }),
      }),
    }),
  }),
});

export function forcePushedBefores(json: string): string[] {
  const page = ForcePushPage.parse(JSON.parse(json));
  return page.data.repository.pullRequest.timelineItems.nodes.flatMap((n) =>
    n.beforeCommit ? [n.beforeCommit.oid] : [],
  );
}

export const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|heic|pdf|svg)$/i;

export interface PngMetadata {
  /** Metadata chunk types present (text, EXIF, time), in file order, once each. */
  chunks: string[];
  /** The EXIF block has a GPS directory (a location). */
  gps: boolean;
  /** EXIF tags other than colour space and pixel size (camera, dates, owner, software...). */
  exifExtraTags: number;
  /** Text or XMP metadata names a location, a camera or when the photo was taken. */
  sensitiveText: boolean;
}

/** XMP/text keys for a location, a camera or the capture time. */
const SENSITIVE_TEXT =
  /GPS|tiff:Make|tiff:Model|exif:Make|exif:Model|DateTimeOriginal|DateTimeDigitized|xmp:CreateDate|photoshop:DateCreated|photoshop:City|Iptc4xmpCore:Location/i;

/** The text of a tEXt/zTXt/iTXt chunk (keyword included), decompressed where the chunk says so. */
function chunkText(type: string, data: Buffer): string {
  try {
    if (type === 'zTXt') {
      const nul = data.indexOf(0);
      return data.toString('latin1', 0, nul) + inflateSync(data.subarray(nul + 2)).toString('utf8');
    }
    if (type === 'iTXt') {
      const nul = data.indexOf(0);
      const compressed = data[nul + 1] === 1;
      // keyword \0 flag method language \0 translated \0 text
      let rest = nul + 3;
      for (let n = 0; n < 2; n++) rest = data.indexOf(0, rest) + 1;
      const text = data.subarray(rest);
      return data.toString('latin1', 0, nul) + (compressed ? inflateSync(text) : text).toString('utf8');
    }
    return data.toString('latin1');
  } catch {
    return 'unreadable text chunk: GPS?'; // fail closed: an unreadable chunk counts as sensitive
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const METADATA_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME']);
/** ExifIFD pointer, ColorSpace, PixelXDimension, PixelYDimension: what a plain export writes. */
const HARMLESS_EXIF_TAGS = new Set([0x8769, 0xa001, 0xa002, 0xa003]);
const GPS_IFD_TAG = 0x8825;

/** Metadata in a PNG, by chunk type and EXIF tag number only. Not a PNG → undefined. */
export function pngMetadata(png: Buffer): PngMetadata | undefined {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  const chunks: string[] = [];
  let gps = false;
  let exifExtraTags = 0;
  let sensitiveText = false;
  let offset = 8;
  while (offset + 8 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('latin1', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, Math.min(offset + 8 + length, png.length));
    if (METADATA_CHUNKS.has(type) && !chunks.includes(type)) chunks.push(type);
    if (type === 'eXIf') {
      const tags = exifTags(data);
      gps ||= tags.includes(GPS_IFD_TAG);
      exifExtraTags += tags.filter((t) => !HARMLESS_EXIF_TAGS.has(t)).length;
    }
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt')
      sensitiveText ||= SENSITIVE_TEXT.test(chunkText(type, data));
    offset += 12 + length;
  }
  return { chunks, gps, exifExtraTags, sensitiveText };
}

/** Tag numbers in a TIFF-structured EXIF block (IFD0 and the Exif and GPS directories it points to). */
function exifTags(block: Buffer): number[] {
  // Some writers keep JPEG's `Exif\0\0` prefix in front of the TIFF header.
  const exif = block.toString('latin1', 0, 6) === 'Exif\0\0' ? block.subarray(6) : block;
  if (exif.length < 8) return [];
  const le = exif.toString('latin1', 0, 2) === 'II';
  const u16 = (i: number) => (le ? exif.readUInt16LE(i) : exif.readUInt16BE(i));
  const u32 = (i: number) => (le ? exif.readUInt32LE(i) : exif.readUInt32BE(i));
  const tags: number[] = [];
  const seen = new Set<number>();
  const walk = (ifd: number) => {
    // A directory can't start inside the 8-byte header: a pointer there is broken, not a directory.
    if (ifd < 8 || seen.has(ifd) || ifd + 2 > exif.length) return;
    seen.add(ifd);
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12;
      if (entry + 12 > exif.length) return;
      const tag = u16(entry);
      tags.push(tag);
      if (tag === 0x8769 || tag === GPS_IFD_TAG) walk(u32(entry + 8));
    }
  };
  walk(u32(4));
  return tags;
}

/** Workflow triggers that run with secrets on code or text from a fork, unsafe in a public repo. */
const RISKY_TRIGGERS = ['pull_request_target', 'workflow_run', 'issue_comment'] as const;

/** Any mention outside a comment counts (`on: [pull_request_target]`, `pull_request_target:`, `- workflow_run`). */
export function riskyTriggers(workflowYaml: string): string[] {
  const code = workflowYaml.replace(/(^|\s)#.*$/gm, '$1');
  return RISKY_TRIGGERS.filter((t) => new RegExp(`\\b${t}\\b`).test(code));
}

const TrustPolicy = z.object({
  Statement: z.array(
    z.object({
      Effect: z.string(),
      Action: z.union([z.string(), z.array(z.string())]),
      Principal: z.record(z.string(), z.unknown()).optional(),
      Condition: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    }),
  ),
});

/**
 * Problems with the deploy role's trust policy (DEPLOY, `infra/src/deploy-stack.ts`): it must have one statement that
 * trusts GitHub's OIDC token only with an exact subject on `main` of this repository, in either subject form. Returns
 * reasons without values; empty means OK.
 */
export function trustPolicyProblems(policyJson: string, acceptedSubjects: readonly string[]): string[] {
  const policy = TrustPolicy.parse(JSON.parse(policyJson));
  const problems: string[] = [];
  if (policy.Statement.length !== 1) problems.push(`${String(policy.Statement.length)} statements (expected 1)`);
  for (const [i, s] of policy.Statement.entries()) {
    const label = `statement ${String(i + 1)}`;
    if (s.Effect !== 'Allow') continue;
    const conditions = s.Condition ?? {};
    const operators = Object.keys(conditions);
    if (operators.some((o) => o !== 'StringEquals'))
      problems.push(`${label}: uses ${operators.join(', ')} (expected StringEquals only)`);
    const sub = conditions.StringEquals?.['token.actions.githubusercontent.com:sub'];
    if (typeof sub !== 'string') problems.push(`${label}: no single exact subject`);
    else if (!acceptedSubjects.includes(sub))
      problems.push(`${label}: the subject is not this repository's main branch`);
    if (conditions.StringEquals?.['token.actions.githubusercontent.com:aud'] !== 'sts.amazonaws.com')
      problems.push(`${label}: audience is not sts.amazonaws.com`);
  }
  return problems;
}

/** The two subject forms GitHub may send for workflows on `main` (plain names, or immutable IDs). */
export function mainSubjects(owner: string, repo: string, ownerId: number, repoId: number): string[] {
  return [
    `repo:${owner}/${repo}:ref:refs/heads/main`,
    `repo:${owner}@${String(ownerId)}/${repo}@${String(repoId)}:ref:refs/heads/main`,
  ];
}
