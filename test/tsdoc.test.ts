import './support/trap';

// What an IDE hover shows is what the built declarations carry. These checks
// read dist/cjs/*.d.ts (internals already stripped) and fail when an entry
// point loses a tag: typedoc proves that a comment exists, not that it
// describes every parameter.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as ts from 'typescript';

import { DEFAULTS } from '../src/config';
import { packageRoot } from './support/paths';

function parse(file: string): ts.SourceFile {
  const path = join(packageRoot, 'dist', 'cjs', file);
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true);
}

function find<T extends ts.Node>(root: ts.Node, pick: (n: ts.Node) => n is T): T[] {
  const out: T[] = [];
  const walk = (n: ts.Node): void => {
    if (pick(n)) out.push(n);
    ts.forEachChild(n, walk);
  };
  walk(root);
  return out;
}

const tagNames = (n: ts.Node): string[] => ts.getJSDocTags(n).map((t) => t.tagName.text);
const paramNames = (n: ts.SignatureDeclaration): string[] => n.parameters.map((p) => p.name.getText());
const documentedParams = (n: ts.Node): string[] =>
  ts.getJSDocTags(n).filter(ts.isJSDocParameterTag).map((t) => t.name.getText());

const ENTRY_POINTS = ['track', 'identify', 'groupIdentify', 'groupLink', 'groupUnlink', 'deleteUserProfile', 'deleteGroupProfile', 'flush', 'close', 'stats'];

test('Shahin: the constructor and every entry point carry @param, @returns, @throws and @example', () => {
  const cls = find(parse('client.d.ts'), ts.isClassDeclaration).find((c) => c.name?.text === 'Shahin');
  assert.ok(cls, 'class Shahin');
  const ctor = cls.members.find(ts.isConstructorDeclaration);
  assert.ok(ctor, 'constructor');
  assert.deepEqual(documentedParams(ctor), paramNames(ctor), 'constructor @param');
  assert.ok(tagNames(ctor).includes('throws'), 'constructor @throws');
  assert.ok(tagNames(ctor).includes('example'), 'constructor @example');
  const methods = cls.members.filter(ts.isMethodDeclaration);
  assert.deepEqual(
    ENTRY_POINTS.filter((name) => !methods.some((m) => m.name.getText() === name)),
    [],
    'every listed entry point exists',
  );
  for (const m of methods) {
    const name = m.name.getText();
    assert.deepEqual(documentedParams(m), paramNames(m), `${name}: one @param per parameter, in order`);
    assert.ok(tagNames(m).includes('returns'), `${name}: @returns`);
    assert.ok(tagNames(m).includes('example'), `${name}: @example`);
  }
});

test('the error classes document their constructors', () => {
  const classes = find(parse('errors.d.ts'), ts.isClassDeclaration);
  assert.deepEqual(classes.map((c) => c.name?.text).sort(), ['ShahinConfigError', 'ShahinDropError']);
  for (const c of classes) {
    const ctor = c.members.find(ts.isConstructorDeclaration);
    assert.ok(ctor, `${c.name?.text ?? '?'} constructor`);
    assert.deepEqual(documentedParams(ctor), paramNames(ctor), `${c.name?.text ?? '?'} constructor @param`);
  }
});

test('DropCode: every code carries its own comment', () => {
  const text = readFileSync(join(packageRoot, 'dist', 'cjs', 'errors.d.ts'), 'utf8');
  const block = /export type DropCode =([^;]*);/.exec(text)?.[1];
  assert.ok(block, 'the DropCode union');
  const codes = [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  const documented = [...block.matchAll(/\/\*\*[^]*?\*\/\s*\|?\s*'([a-z_]+)'/g)].map((m) => m[1]);
  assert.equal(codes.length, 14);
  assert.deepEqual(documented, codes);
});

test('ShahinOptions: every option has a @default, and the numeric ones equal DEFAULTS', () => {
  const iface = find(parse('config.d.ts'), ts.isInterfaceDeclaration).find((i) => i.name.text === 'ShahinOptions');
  assert.ok(iface, 'interface ShahinOptions');
  const required = new Set(['collectorUrl', 'apiKey', 'privateKey']);
  const defaults: Readonly<Record<string, number>> = DEFAULTS;
  let numeric = 0;
  for (const member of iface.members.filter(ts.isPropertySignature)) {
    const name = member.name.getText();
    if (required.has(name)) continue;
    const tag = ts.getJSDocTags(member).find((t) => t.tagName.text === 'default');
    assert.ok(tag, `${name}: @default`);
    const want = defaults[name];
    if (want !== undefined) {
      numeric++;
      assert.equal(ts.getTextOfJSDocComment(tag.comment)?.trim(), String(want), `${name}: @default equals DEFAULTS`);
    }
  }
  assert.equal(numeric, Object.keys(DEFAULTS).length, 'every DEFAULTS key has an option');
});
