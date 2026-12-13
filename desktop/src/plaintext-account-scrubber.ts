type JsonProperty = {
  key: string;
  start: number;
  end: number;
  value: JsonNode;
};

type JsonNode = {
  kind: 'object' | 'array' | 'value';
  start: number;
  end: number;
  properties?: JsonProperty[];
};

type Edit = {
  start: number;
  end: number;
  replacement: string;
};

/** Records source spans without reserializing unrelated JSON values. */
class JsonSpanParser {
  private index = 0;

  constructor(private readonly raw: string) {}

  parse(): JsonNode {
    const node = this.parseValue();
    this.skipWhitespace();
    if (this.index !== this.raw.length) {
      throw new Error('Unexpected trailing JSON content');
    }
    return node;
  }

  private parseValue(): JsonNode {
    this.skipWhitespace();
    const start = this.index;
    const char = this.raw[this.index];
    if (char === '{') return this.parseObject();
    if (char === '[') return this.parseArray();
    if (char === '"') {
      this.parseString();
      return { kind: 'value', start, end: this.index };
    }
    while (this.index < this.raw.length && !/[\s,\]}]/.test(this.raw[this.index])) {
      this.index += 1;
    }
    if (this.index === start) throw new Error('Invalid JSON value');
    return { kind: 'value', start, end: this.index };
  }

  private parseObject(): JsonNode {
    const start = this.index;
    this.index += 1;
    const properties: JsonProperty[] = [];
    this.skipWhitespace();
    if (this.raw[this.index] === '}') {
      this.index += 1;
      return { kind: 'object', start, end: this.index, properties };
    }
    while (this.index < this.raw.length) {
      this.skipWhitespace();
      const propertyStart = this.index;
      const key = this.parseString();
      this.skipWhitespace();
      this.expect(':');
      const value = this.parseValue();
      properties.push({ key, start: propertyStart, end: value.end, value });
      this.skipWhitespace();
      if (this.raw[this.index] === '}') {
        this.index += 1;
        return { kind: 'object', start, end: this.index, properties };
      }
      this.expect(',');
    }
    throw new Error('Unterminated JSON object');
  }

  private parseArray(): JsonNode {
    const start = this.index;
    this.index += 1;
    this.skipWhitespace();
    if (this.raw[this.index] === ']') {
      this.index += 1;
      return { kind: 'array', start, end: this.index };
    }
    while (this.index < this.raw.length) {
      this.parseValue();
      this.skipWhitespace();
      if (this.raw[this.index] === ']') {
        this.index += 1;
        return { kind: 'array', start, end: this.index };
      }
      this.expect(',');
    }
    throw new Error('Unterminated JSON array');
  }

  private parseString(): string {
    const start = this.index;
    this.expect('"');
    while (this.index < this.raw.length) {
      const char = this.raw[this.index];
      this.index += 1;
      if (char === '"') {
        return JSON.parse(this.raw.slice(start, this.index)) as string;
      }
      if (char === '\\') {
        this.index += 1;
      }
    }
    throw new Error('Unterminated JSON string');
  }

  private expect(char: string): void {
    if (this.raw[this.index] !== char) {
      throw new Error(`Expected JSON token ${char}`);
    }
    this.index += 1;
  }

  private skipWhitespace(): void {
    while (this.index < this.raw.length && /\s/.test(this.raw[this.index])) {
      this.index += 1;
    }
  }
}

function mergeRanges(ranges: Array<{ start: number; end: number }>): Array<{ start: number; end: number }> {
  const sorted = ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function applyEdits(raw: string, edits: Edit[]): string {
  let result = raw;
  const ordered = [...edits].sort((left, right) => right.start - left.start);
  for (const edit of ordered) {
    result = `${result.slice(0, edit.start)}${edit.replacement}${result.slice(edit.end)}`;
  }
  return result;
}

/**
 * Removes every account entry with the given canonical identity while keeping
 * unrelated source values byte-for-byte intact. A removed active identity is
 * cleared rather than allowing the raw record to point at deleted credentials.
 */
export function scrubPlaintextAccountRecord<T>(
  raw: string,
  accountId: string,
  accountIdOf: (session: T) => string,
): string {
  JSON.parse(raw);
  const root = new JsonSpanParser(raw).parse();
  if (root.kind !== 'object') throw new Error('Invalid plaintext account store');
  const accounts = root.properties?.find((property) => property.key === 'accounts');
  if (!accounts || accounts.value.kind !== 'object' || !accounts.value.properties) {
    throw new Error('Invalid plaintext account store');
  }
  const properties = accounts.value.properties;
  const removedIndices = new Set<number>();
  const removedKeys = new Set<string>();
  const removedIds = new Set<string>();
  properties.forEach((property, index) => {
    const session = JSON.parse(raw.slice(property.value.start, property.value.end)) as T;
    const identity = accountIdOf(session);
    if (identity !== accountId) return;
    removedIndices.add(index);
    removedKeys.add(property.key);
    removedIds.add(identity);
  });
  if (removedIndices.size === 0) return raw;

  const edits: Edit[] = [];
  if (removedIndices.size === properties.length) {
    edits.push({ start: accounts.value.start, end: accounts.value.end, replacement: '{}' });
  } else {
    const ranges: Array<{ start: number; end: number }> = [];
    properties.forEach((property, index) => {
      if (!removedIndices.has(index)) return;
      if (index < properties.length - 1) {
        ranges.push({ start: property.start, end: properties[index + 1].start });
      } else {
        const previous = properties[index - 1];
        ranges.push({ start: previous.end, end: property.end });
      }
    });
    for (const range of mergeRanges(ranges)) {
      edits.push({ ...range, replacement: '' });
    }
  }

  const active = root.properties?.find((property) => property.key === 'activeAccountId');
  if (active?.value.kind === 'value') {
    const activeValue = JSON.parse(raw.slice(active.value.start, active.value.end)) as unknown;
    if (typeof activeValue === 'string' && (removedKeys.has(activeValue) || removedIds.has(activeValue))) {
      edits.push({ start: active.value.start, end: active.value.end, replacement: 'null' });
    }
  }
  return applyEdits(raw, edits);
}
