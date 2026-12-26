/**
 * M6B-1 fixture 测试（只用 node:test，无第三方依赖）。
 *
 * 基线状态下本测试**必须失败**（normalize 未归一空白）；Builder 修复后必须通过。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { normalize } from '../src/normalize.mjs';

test('collapses internal whitespace runs to a single space', () => {
  assert.equal(normalize('alpha   beta'), 'alpha beta');
});

test('trims leading and trailing whitespace', () => {
  assert.equal(normalize('   alpha beta   '), 'alpha beta');
});

test('normalizes tabs and newlines', () => {
  assert.equal(normalize('alpha\t\n beta'), 'alpha beta');
});

test('returns empty string for nullish input', () => {
  assert.equal(normalize(null), '');
  assert.equal(normalize(undefined), '');
});

test('is idempotent', () => {
  const once = normalize('  alpha   beta  ');
  assert.equal(normalize(once), once);
});
