type Format = 'email' | 'uri' | 'date' | 'date-time';
type Choice = { const: string; title: string };
type Field = {
  title?: string;
  description?: string;
} & (
  | { type: 'string'; minLength?: number; maxLength?: number; format?: Format; enum?: string[]; oneOf?: Choice[]; default?: string }
  | { type: 'number' | 'integer'; minimum?: number; maximum?: number; default?: number }
  | { type: 'boolean'; default?: boolean }
  | { type: 'array'; minItems?: number; maxItems?: number; items: { type: 'string'; enum: string[] } | { anyOf: Choice[] }; default?: string[] }
);
export type ElicitationForm = { type: 'object'; properties: Record<string, Field>; required?: string[] };
export type ElicitationContent = Record<string, string | number | boolean | string[]>;

const formats = ['email', 'uri', 'date', 'date-time'];
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const count = (value: unknown) => finite(value) && Number.isInteger(value) && value >= 0;
const unique = (values: string[]) => new Set(values).size === values.length;
const choices = (value: unknown) => Array.isArray(value) && value.length > 0 && value.every(item =>
  object(item) && only(item, ['const', 'title']) && typeof item.const === 'string' && typeof item.title === 'string')
  && unique(value.map(item => item.const));
const enumeration = (value: unknown) => strings(value) && value.length > 0 && unique(value);

function bounds(field: Record<string, unknown>, low: string, high: string, valid: (n: unknown) => boolean): boolean {
  const min = field[low];
  const max = field[high];
  return (min === undefined || valid(min)) && (max === undefined || valid(max)) &&
    (min === undefined || max === undefined || Number(min) <= Number(max));
}

function supportedField(field: unknown): field is Field {
  if (!object(field)) return false;
  const common = ['type', 'title', 'description', 'default'];
  if (['title', 'description'].some(key => key in field && typeof field[key] !== 'string')) return false;
  switch (field.type) {
    case 'string':
      if ('enum' in field) return only(field, [...common, 'enum']) && enumeration(field.enum);
      if ('oneOf' in field) return only(field, [...common, 'oneOf']) && choices(field.oneOf);
      return only(field, [...common, 'minLength', 'maxLength', 'format']) &&
        bounds(field, 'minLength', 'maxLength', count) &&
        (!('format' in field) || formats.some(format => format === field.format));
    case 'number':
    case 'integer':
      return only(field, [...common, 'minimum', 'maximum']) && bounds(field, 'minimum', 'maximum', finite);
    case 'boolean':
      return only(field, common);
    case 'array': {
      const items = field.items;
      return only(field, [...common, 'items', 'minItems', 'maxItems']) && bounds(field, 'minItems', 'maxItems', count) &&
        object(items) && ('anyOf' in items
          ? only(items, ['anyOf']) && choices(items.anyOf)
          : only(items, ['type', 'enum']) && items.type === 'string' && enumeration(items.enum));
    }
    default:
      return false;
  }
}

export function normalizeForm(schema: unknown): ElicitationForm | 'unsupported' {
  if (!object(schema) || schema.type !== 'object' || !only(schema, ['type', 'properties', 'required'])) return 'unsupported';
  const { properties, required } = schema;
  if (!object(properties)) return 'unsupported';
  if ('required' in schema && (!strings(required) || !unique(required) ||
      !required.every(name => Object.hasOwn(properties, name)))) return 'unsupported';
  for (const field of Object.values(properties)) {
    if (!supportedField(field) || ('default' in field && fieldError(field, field.default))) return 'unsupported';
  }
  return schema as ElicitationForm;
}

export function singleChoices(field: Field): Choice[] | undefined {
  if (field.type !== 'string') return undefined;
  return field.oneOf ?? field.enum?.map(value => ({ const: value, title: value }));
}

export function quickOptions(form: ElicitationForm): string[] | undefined {
  const fields = Object.values(form.properties);
  if (fields.length !== 1) return undefined;
  if (fields[0].type === 'boolean') return ['yes', 'no'];
  const options = singleChoices(fields[0]);
  return options && [...options.map(option => option.title), 'decline'];
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validFormat(value: string, format: Format): boolean {
  switch (format) {
    case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case 'uri':
      return /^[A-Za-z][A-Za-z\d+.-]*:/.test(value) && !/\s|%(?![\da-f]{2})/i.test(value) && URL.canParse(value);
    case 'date': return validDate(value);
    case 'date-time':
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
        validDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value)) && Number(value.slice(11, 13)) < 24;
  }
}

function fieldError(field: Field, value: unknown): string | undefined {
  switch (field.type) {
    case 'string': {
      if (typeof value !== 'string') return 'wrong_type';
      const options = singleChoices(field);
      if (options && !options.some(option => option.const === value)) return 'not_in_options';
      if (field.minLength !== undefined || field.maxLength !== undefined) {
        let length = 0;
        for (const _ of value) length++;
        if (field.minLength !== undefined && length < field.minLength) return 'too_short';
        if (field.maxLength !== undefined && length > field.maxLength) return 'too_long';
      }
      if (field.format && !validFormat(value, field.format)) return 'bad_format';
      return;
    }
    case 'number':
    case 'integer':
      if (!finite(value) || (field.type === 'integer' && !Number.isInteger(value))) return 'wrong_type';
      if (field.minimum !== undefined && value < field.minimum) return 'below_minimum';
      if (field.maximum !== undefined && value > field.maximum) return 'above_maximum';
      return;
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'wrong_type';
    case 'array': {
      if (!strings(value)) return 'wrong_type';
      const options = 'enum' in field.items ? field.items.enum : field.items.anyOf.map(option => option.const);
      if (value.some(item => !options.includes(item))) return 'not_in_options';
      if (field.minItems !== undefined && value.length < field.minItems) return 'too_few';
      if (field.maxItems !== undefined && value.length > field.maxItems) return 'too_many';
      return;
    }
  }
}

export function validateContent(form: ElicitationForm, content: unknown):
  { ok: true; content: ElicitationContent } | { ok: false; field: string; reason: string } {
  if (!object(content)) return { ok: false, field: '', reason: 'wrong_type' };
  const unknown = Object.keys(content).find(name => !Object.hasOwn(form.properties, name));
  if (unknown !== undefined) return { ok: false, field: unknown, reason: 'unknown_field' };
  const entries = [];
  for (const [name, field] of Object.entries(form.properties)) {
    const value = Object.hasOwn(content, name) ? content[name] : field.default;
    if (value === undefined) {
      if (form.required?.includes(name)) return { ok: false, field: name, reason: 'missing_required' };
      continue;
    }
    const reason = fieldError(field, value);
    if (reason) return { ok: false, field: name, reason };
    entries.push([name, value]);
  }
  return { ok: true, content: Object.fromEntries(entries) };
}
