export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Input = Record<string, unknown>;
export type Role = 'developer' | 'reviewer' | 'planner' | 'offer' | 'engineer' | 'finance' | 'commissioner';
export type Actor = { id: string; role: Role; organization?: string };
export type Power = { importKw: number; exportKw: number };
export type Period = 'peak' | 'offPeak';
export const periods: readonly Period[] = ['peak', 'offPeak'];
export const directions = ['importKw', 'exportKw'] as const;

export class Fault extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function ensure(condition: unknown, status: number, code: string, message: string,
  details?: unknown): asserts condition {
  if (!condition) {
    throw new Fault(status, code, message, details);
  }
}

export function object(value: unknown, label = '请求体'): Input {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value),
    400, 'INVALID_OBJECT', `${label}应为对象`);
  return value as Input;
}

export function fields(input: Input, allowed: readonly string[]) {
  const unexpected = Object.keys(input).filter(key => !allowed.includes(key));
  ensure(unexpected.length === 0, 400, 'UNKNOWN_FIELDS', '存在未定义的字段', unexpected);
}

export function string(value: unknown, label: string, max = 240): string {
  ensure(typeof value === 'string' && value.trim().length > 0 && value.length <= max,
    400, 'INVALID_TEXT', `${label}应为不超过 ${max} 字符的非空文本`);
  return value.trim();
}

export function id(value: unknown, label = '标识'): string {
  ensure(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value),
    400, 'INVALID_ID', `${label}仅允许字母、数字、连字符与下划线`);
  return value;
}

export function integer(value: unknown, label: string, min: number, max: number): number {
  ensure(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
    400, 'INVALID_INTEGER', `${label}应为 ${min} 至 ${max} 的整数`);
  return value;
}

export function oneOf<T extends string>(value: unknown, options: readonly T[], label: string): T {
  ensure(typeof value === 'string' && (options as readonly string[]).includes(value),
    400, 'INVALID_CHOICE', `${label}有以下选项 ${options.join('、')}`);
  return value as T;
}

export function list<T>(value: unknown, label: string, parse: (item: unknown) => T,
  max = 200): T[] {
  ensure(Array.isArray(value) && value.length <= max, 400, 'INVALID_LIST',
    `${label}应为不超过 ${max} 项的数组`);
  return value.map(parse);
}

export function unique<T>(items: T[], getKey: (item: T) => string, label: string): T[] {
  const keys = new Set(items.map(getKey));
  ensure(keys.size === items.length, 400, 'DUPLICATE_INPUT', `${label}包含重复标识`);
  return items;
}

export function day(value: unknown, label: string): string {
  ensure(typeof value === 'string' && /^20\d\d-\d\d-\d\d$/.test(value),
    400, 'INVALID_DATE', `${label}应为 2000 至 2099 年内的 UTC 日历日`);
  const date = new Date(value);
  ensure(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value,
    400, 'INVALID_DATE', `${label}不是有效日历日`);
  return value;
}

export function power(value: unknown, label: string): Power {
  const input = object(value, label);
  fields(input, directions);
  return {
    importKw: integer(input.importKw, `${label}进口 kW`, 0, 1_000_000),
    exportKw: integer(input.exportKw, `${label}出口 kW`, 0, 1_000_000),
  };
}

export function utcDay(epoch: number) {
  return new Date(epoch).toISOString().slice(0, 10);
}

export function compareText(left: string, right: string) {
  return left < right ? -1 : Number(left > right);
}

export function poundsPence(value: unknown, label: string, min = 0) {
  return integer(value, label, min, 1_000_000_000);
}
