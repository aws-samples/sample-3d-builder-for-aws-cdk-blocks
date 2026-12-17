// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * The stack this app synthesizes, compared with the record in git.
 *
 * It runs `cdk synth` once (about half a minute, no AWS credentials, nothing deployed) and compares the
 * result with cdk-blocks/own-template.json and cdk-blocks/own-synth.json. A dependency update that
 * changes a resource, a property or an IAM policy fails here, and so does a change under cdk-blocks/
 * that wasn't followed by `npm run own-synth`. The threat model cites own-template.json for what
 * it says about the template, so a difference is something to read before the record is written again.
 *
 * Run:  npm run test:template   (with the dev server stopped: synth builds the page and rewrites cdk-blocks/client.js)
 */
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  fileText,
  normalizeTemplate,
  OWN_SYNTH_FILE,
  OWN_TEMPLATE_FILE,
  summarize,
  synthesize,
  type Template,
} from '../cdk-blocks/scripts/own-synth.js';

/** Every leaf of a JSON value as "path = value" lines, for a failure message a person can read. */
function leaves(node: unknown, path = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof node === 'object' && node !== null) {
    for (const [key, value] of Object.entries(node)) for (const [p, v] of leaves(value, `${path}/${key}`)) out.set(p, v);
  } else out.set(path, JSON.stringify(node));
  return out;
}

/** The first few places where two JSON values differ. */
function differences(recorded: unknown, fresh: unknown, limit = 20): string {
  const a = leaves(recorded);
  const b = leaves(fresh);
  const lines: string[] = [];
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(path) === b.get(path)) continue;
    lines.push(`${path}\n    recorded: ${a.get(path) ?? '(absent)'}\n    now:      ${b.get(path) ?? '(absent)'}`);
  }
  const shown = lines.slice(0, limit).join('\n');
  return lines.length > limit ? `${shown}\n... and ${lines.length - limit} more` : shown;
}

// One stack with a second id, as the normalizer sees it: two spellings of the id, a logical id and a
// generated name that carry hashes of a path under the stack, a deployment tag, an asset and the build id.
const sample = (id: string, hash: string, build: string): Template => ({
  Resources: {
    [`ApiPermission${id.replaceAll('-', '')}prodApi${hash}POSTapi${hash}`]: {
      Type: 'AWS::Lambda::Permission',
      Properties: { FunctionName: `${id}-prod-app`, Code: `${hash.toLowerCase().repeat(8)}.zip` },
    },
    Function: {
      Type: 'AWS::CloudFront::Function',
      Properties: {
        Name: `${id}RouterRequest${hash}`,
        OriginId: `${id.replaceAll('-', '')}prodHostingOrigin2${hash}`,
        Env: { [`ARN_${id.toUpperCase().replaceAll('-', '_')}_PROD_CODE`]: 1 },
        Tags: [
          { Key: `aws-cdk:cr-owned:${hash.toLowerCase()}`, Value: 'true' },
          { Key: `aws-cdk:cr-owned:builds/${build}/:${hash.toLowerCase()}`, Value: 'true' },
          { Key: 'project', Value: 'baseplate' },
        ],
      },
    },
    CDKMetadata: { Type: 'AWS::CDK::Metadata', Properties: { Analytics: `v2:${hash}` } },
  },
  Outputs: { HostingBuildId: { Value: build } },
});

test('template: two clones with different stack ids, builds and hashes normalize to the same record, and a changed property does not', () => {
  const one = normalizeTemplate(sample('baseplate-0a1b2c', 'BB7CD57B', 'mxqkyld5-f87a4e84'), 'baseplate-0a1b2c-prod');
  const two = normalizeTemplate(sample('baseplate-ffeedd', '0123ABCD', 'mxqpgcgg-ad5ce665'), 'baseplate-ffeedd-prod');
  assert.deepStrictEqual(one, two);
  const text = JSON.stringify(one);
  for (const gone of ['0a1b2c', '0A1B2C', 'BB7CD57B', 'bb7cd57b', 'mxqkyld5'])
    assert.ok(!text.includes(gone), `${gone} is still in the record`);
  // The resource's type and its other properties are kept as they are.
  assert.match(text, /"Type":"AWS::Lambda::Permission"/);
  assert.match(text, /"Key":"project","Value":"baseplate"/);

  const changed = sample('baseplate-ffeedd', '0123ABCD', 'mxqpgcgg-ad5ce665');
  (changed.Resources.Function.Properties as { Env: Record<string, number> }).Env.EXTRA = 1;
  assert.notDeepStrictEqual(normalizeTemplate(changed, 'baseplate-ffeedd-prod'), one);
});

test('template: a new synth equals the record in git, apart from asset hashes, the build id, the stack id and the CDK version data', () => {
  const { stackName, template } = synthesize();

  const fresh = normalizeTemplate(template, stackName);
  const recorded = JSON.parse(readFileSync(OWN_TEMPLATE_FILE, 'utf8'));
  assert.ok(
    fileText(fresh) === readFileSync(OWN_TEMPLATE_FILE, 'utf8'),
    `The synthesized template differs from ${OWN_TEMPLATE_FILE}. Read the differences, then run \`npm run own-synth\` and commit both files it writes.\n${differences(recorded, fresh)}`,
  );

  // The counts the page shows come from the same synth.
  assert.deepStrictEqual(
    summarize(template),
    JSON.parse(readFileSync(OWN_SYNTH_FILE, 'utf8')),
    `${OWN_SYNTH_FILE} is stale: run \`npm run own-synth\``,
  );
});
