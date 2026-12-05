import { expect, test } from 'bun:test';
import { normalizeForm, quickOptions, validateContent } from '../scripts/lib/elicitation-form';

function form(field: unknown) {
  const result = normalizeForm({ type: 'object', properties: { answer: field }, required: ['answer'] });
  if (result === 'unsupported') throw new Error('test form must be supported');
  return result;
}

test.each([
  [{ type: 'string', minLength: 1, maxLength: 1 }, '😀'],
  [{ type: 'string', format: 'email' }, 'a@example.com'],
  [{ type: 'string', format: 'uri' }, 'urn:example:abc'],
  [{ type: 'string', format: 'date' }, '2024-02-29'],
  [{ type: 'string', format: 'date-time' }, '2024-02-29T14:00:00+01:00'],
  [{ type: 'number', minimum: 1, maximum: 2 }, 1.5],
  [{ type: 'integer', minimum: 1, maximum: 2 }, 2],
  [{ type: 'boolean' }, false],
  [{ type: 'string', enum: ['a'] }, 'a'],
  [{ type: 'string', oneOf: [{ const: 'a', title: 'A' }] }, 'a'],
  [{ type: 'array', items: { type: 'string', enum: ['a'] } }, ['a']],
  [{ type: 'array', items: { anyOf: [{ const: 'a', title: 'A' }] } }, ['a']],
])('validates %j', (field, value) => {
  expect(validateContent(form(field), { answer: value })).toEqual({ ok: true, content: { answer: value } });
});

test.each([
  [{ type: 'integer' }, { answer: 1.5 }, 'wrong_type', 'answer'],
  [{ type: 'string', enum: ['a'] }, { answer: 'b' }, 'not_in_options', 'answer'],
  [{ type: 'number', minimum: 1 }, { answer: 0 }, 'below_minimum', 'answer'],
  [{ type: 'number', maximum: 1 }, { answer: 2 }, 'above_maximum', 'answer'],
  [{ type: 'string', minLength: 1 }, { answer: '' }, 'too_short', 'answer'],
  [{ type: 'string', maxLength: 1 }, { answer: 'ab' }, 'too_long', 'answer'],
  [{ type: 'string', format: 'date' }, { answer: '2023-02-29' }, 'bad_format', 'answer'],
  [{ type: 'boolean' }, {}, 'missing_required', 'answer'],
  [{ type: 'array', minItems: 1, items: { type: 'string', enum: ['a'] } }, { answer: [] }, 'too_few', 'answer'],
  [{ type: 'array', maxItems: 1, items: { type: 'string', enum: ['a', 'b'] } }, { answer: ['a', 'b'] }, 'too_many', 'answer'],
  [{ type: 'boolean' }, { extra: true }, 'unknown_field', 'extra'],
])('returns %s with validation failure', (field, input, reason, name) => {
  expect(validateContent(form(field), input)).toEqual({ ok: false, field: name, reason });
});

test('rejects nested and unsupported validation keywords', () => {
  for (const field of [{ type: 'object', properties: {} }, { type: 'string', pattern: 'a' }, { type: 'boolean', default: 'false' }]) {
    expect(normalizeForm({ type: 'object', properties: { answer: field } })).toBe('unsupported');
  }
});

test('fills defaults and exposes quick options', () => {
  const flag = form({ type: 'boolean', default: false });
  expect(validateContent(flag, {})).toEqual({ ok: true, content: { answer: false } });
  expect(quickOptions(flag)).toEqual(['yes', 'no']);
  expect(quickOptions(form({ type: 'string', oneOf: [{ const: 'a', title: 'A' }] }))).toEqual(['A', 'decline']);
  expect(quickOptions(form({ type: 'string' }))).toBeUndefined();
});
