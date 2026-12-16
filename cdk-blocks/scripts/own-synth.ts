// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * npm run own-synth
 *
 * Synthesizes Baseplate itself (`npx cdk synth`, no AWS credentials needed) and writes two files:
 *
 * - cdk-blocks/own-synth.json: the resources in its own CloudFormation template counted by type, and
 *   the Blocks constructed in cdk-blocks/index.ts. `getApp()` returns that file, and the "what this
 *   page runs on" panel shows it.
 * - cdk-blocks/own-template.json: the template itself, with the values that differ from one synth
 *   to the next replaced by placeholders (see `normalizeTemplate`). It's a record to compare a later
 *   synth with, not a template to deploy. `npm run test:template` synthesizes again and fails when
 *   a resource id, type or property differs from it.
 *
 * Run it after any change under cdk-blocks/, and after a change to a CDK package, and commit the
 * result. Neither file has a timestamp, so a re-run with no change writes the same bytes.
 *
 * It isn't part of `npm run build`: the Hosting construct runs `npm run build`
 * during synth, so hooking it in there would make synth call itself.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OwnSynth } from '../shared.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

/**
 * The Blocks constructed in a source file: `new Kind(scope, 'id'`, grouped by kind in first-seen
 * order. `parent` is the first argument's name: `scope` in the app's backend, `this` inside a
 * custom Block's CDK entry, where the Block constructs the Blocks it's built from.
 */
export function constructedBlocks(source: string, parent: 'scope' | 'this' = 'scope'): { kind: string; ids: string[] }[] {
  const found: { kind: string; ids: string[] }[] = [];
  // `parent` is one of two literals, so the pattern holds no outside input.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  for (const m of source.matchAll(new RegExp(`\\bnew\\s+([A-Z][A-Za-z]+)\\s*(?:<[^>]*>)?\\(\\s*${parent}\\s*,\\s*'([^']+)'`, 'g'))) {
    const [, kind, id] = m;
    if (kind === 'ApiNamespace') continue; // the API surface, not a Block
    const entry = found.find((f) => f.kind === kind);
    if (entry) entry.ids.push(id);
    else found.push({ kind, ids: [id] });
  }
  return found;
}

/**
 * The custom Blocks among them: a kind whose import in the backend source comes from a package in
 * this app's workspace (listed under "workspaces" in package.json), not from AWS. For each, the
 * Blocks it constructs inside itself, read from its package's src/index.cdk.ts.
 */
export function customBlocks(
  source: string,
  blocks: { kind: string; ids: string[] }[],
  workspaces: { name: string; dir: string }[],
  readFile: (path: string) => string,
): { kind: string; package: string; ids: string[]; inside: { kind: string; ids: string[] }[] }[] {
  const out = [];
  for (const m of source.matchAll(/^import\s*\{([^}]+)\}\s*from\s*'([^']+)';/gm)) {
    const ws = workspaces.find((w) => w.name === m[2]);
    if (!ws) continue;
    const names = m[1].split(',').map((n) => n.trim());
    for (const b of blocks)
      if (names.includes(b.kind))
        out.push({ kind: b.kind, package: ws.name, ids: b.ids, inside: constructedBlocks(readFile(`${ws.dir}/src/index.cdk.ts`), 'this') });
  }
  return out;
}

// ─── The template and its snapshot ───────────────────────────────────────────

export interface Template {
  Resources: Record<string, { Type: string; Properties?: Record<string, unknown> }>;
  Outputs?: Record<string, { Value?: unknown }>;
  [section: string]: unknown;
}

export const OWN_SYNTH_FILE = 'cdk-blocks/own-synth.json';
export const OWN_TEMPLATE_FILE = 'cdk-blocks/own-template.json';

/**
 * `cdk synth` of this app as a clone with nothing set deploys it: every `BASEPLATE_*` deploy option
 * is taken out of the environment first, so a shell that sets one can't change the result. Returns
 * the one stack's template and name. The synth output goes to a temporary folder, removed afterwards.
 */
export function synthesize(): { stackName: string; template: Template } {
  const out = mkdtempSync(join(tmpdir(), 'baseplate-own-synth-'));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BASEPLATE_')));
    execFileSync('npx', ['cdk', 'synth', '--quiet', '-o', out], { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] });
    const templates = readdirSync(out).filter((f) => f.endsWith('.template.json'));
    if (templates.length !== 1) throw new Error(`expected one stack template, found ${templates.length}: ${templates.join(', ')}`);
    return {
      stackName: templates[0].slice(0, -'.template.json'.length),
      template: JSON.parse(readFileSync(join(out, templates[0]), 'utf8')) as Template,
    };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** What own-synth.json holds: the Blocks in the source, and the template's resources counted by type. */
export function summarize(template: Template): OwnSynth {
  const byType: Record<string, number> = {};
  for (const r of Object.values(template.Resources)) byType[r.Type] = (byType[r.Type] ?? 0) + 1;
  const sorted = Object.fromEntries(Object.entries(byType).sort(([a], [b]) => a.localeCompare(b)));

  const source = read('cdk-blocks/index.ts');
  const blocks = constructedBlocks(source);
  const workspaces = (JSON.parse(read('package.json')).workspaces as string[])
    .filter((dir) => dir !== 'cdk-blocks')
    .map((dir) => ({ name: JSON.parse(read(`${dir}/package.json`)).name as string, dir }));
  const hostingConstruct = /\bnew\s+Hosting\s*\(/.test(read('cdk-blocks/index.cdk.ts'));
  const version = (name: string) => JSON.parse(read(`node_modules/${name}/package.json`)).version as string;

  return {
    // How N is counted: Block kinds. Three KVStore stores are one Block kind used three times.
    blockKinds: blocks.length,
    blocks,
    customBlocks: customBlocks(source, blocks, workspaces, read),
    hostingConstruct,
    resourceCount: Object.keys(template.Resources).length,
    resourcesByType: sorted,
    packages: {
      'aws-cdk-blocks': version('aws-cdk-blocks'),
      'aws-cdk-lib': version('aws-cdk-lib'),
    },
  };
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The template with every value that differs between two synths of the same source replaced by a
 * placeholder, so that what's left changes only when a resource, a property or a policy does:
 *
 * - this clone's stack id, in each spelling the template uses, and the hashes that CDK derives from
 *   a construct path that starts with the stack's name;
 * - asset hashes, which follow the bytes of the bundled function and the built page;
 * - the page's build id, which is new on every build;
 * - the `Analytics` value of `AWS::CDK::Metadata`, which encodes the aws-cdk-lib version.
 *
 * The result sits under a `template` key next to a note, so that neither a deploy command nor a
 * scanner of CloudFormation templates takes the file for a template. What such a scanner reports on
 * the template is listed under "Known findings that stay" in docs/threat-model.tc.json, and
 * `npm run nag` prints cdk-nag's report. `stackName` is the synthesized stack's name, `<stack id>-prod`.
 */
export function normalizeTemplate(template: Template, stackName: string): { about: string; template: unknown } {
  const stackId = stackName.replace(/-prod$/, '');
  const copy = structuredClone(template);
  const metadata = copy.Resources.CDKMetadata?.Properties;
  if (metadata && 'Analytics' in metadata) metadata.Analytics = '<cdk-analytics>';
  const buildId = Object.entries(copy.Outputs ?? {}).find(([id]) => /BuildId/.test(id))?.[1].Value;

  const compact = stackName.replace(/[^A-Za-z0-9]/g, '');
  const mask = (text: string) => {
    let out = text
      // An id that CDK builds from the stack's name and a construct path ends in a hash of that path. An API
      // permission's id holds two: the API's own id, which comes before the HTTP method, and its own.
      .replace(new RegExp(`[A-Za-z0-9]*${literal(compact)}[A-Za-z0-9]*`, 'g'), (id) =>
        id
          .replace(compact, 'STACK')
          .replace(/[0-9A-F]{8}$/, 'HASH')
          .replace(/^(.*STACK[A-Za-z0-9]+?)[0-9A-F]{8}(?=GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ANY)/, '$1HASH'),
      )
      // The API deployment's id ends in a hash of the API's definition, which names the stack.
      .replace(/(Deployment[0-9A-F]{8})[0-9a-f]{32}/g, '$1HASH')
      // The tag a bucket deployment leaves on its bucket ends in a hash of the deployment's path.
      .replace(/(aws-cdk:cr-owned:(?:[^":]*:)?)[0-9a-f]{8}(?=")/g, '$1<hash>')
      // A generated name: the stack id, the end of the construct path, then a hash of the whole path.
      .replace(new RegExp(`${literal(stackId)}([A-Za-z0-9]+?)[0-9A-F]{8}(?![A-Za-z0-9])`, 'g'), '<stack-id>$1<hash>')
      .replaceAll(stackId.toUpperCase().replace(/[^A-Z0-9]/g, '_'), '<STACK_ID>')
      .replaceAll(stackId, '<stack-id>')
      .replace(/[0-9a-f]{64}/g, '<asset-hash>');
    if (typeof buildId === 'string' && buildId.length > 0) out = out.replaceAll(buildId, '<build-id>');
    return out;
  };
  // CloudFormation doesn't order tags. CDK sorts them by key, and the masked hashes decided that order.
  const sortTags = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(sortTags);
    if (typeof node !== 'object' || node === null) return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => {
        const sorted = sortTags(value);
        if (key !== 'Tags' || !Array.isArray(sorted)) return [key, sorted];
        return [
          key,
          sorted
            .map((tag) => JSON.stringify(tag))
            .sort()
            .map((tag) => JSON.parse(tag)),
        ];
      }),
    );
  };
  return {
    about:
      "This app's own synthesized stack, written by `npm run own-synth` and compared with a new synth by `npm run test:template`. Asset hashes, the page's build id, the stack id and the CDK version data are placeholders. It's a record to compare with, not a template to deploy.",
    template: sortTags(JSON.parse(mask(JSON.stringify(copy)))),
  };
}

/** The text of a JSON file as this script writes it. */
export const fileText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { stackName, template } = synthesize();
  const result = summarize(template);
  writeFileSync(join(root, OWN_SYNTH_FILE), fileText(result));
  writeFileSync(join(root, OWN_TEMPLATE_FILE), fileText(normalizeTemplate(template, stackName)));
  console.log(
    `own-synth: ${result.blockKinds} Block kinds (${result.customBlocks.length} custom)${result.hostingConstruct ? ' and the Hosting construct' : ''}, ${result.resourceCount} resources, written to ${OWN_SYNTH_FILE} and ${OWN_TEMPLATE_FILE}`,
  );
}
