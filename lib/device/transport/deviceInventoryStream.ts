import { StringDecoder } from 'node:string_decoder';

const duplicateCollectionKey = new Error('Collection has a duplicate key');
const indexedCollectionKey = new Error('Collection has an array index key');

/** These keys require JSON.parse's buffered object enumeration semantics. */
export function resolveBufferedCollectionReason(error: unknown): 'duplicate_key' | 'index_key' | undefined {
  if (error === duplicateCollectionKey) return 'duplicate_key';
  if (error === indexedCollectionKey) return 'index_key';
  return undefined;
}

/** Keyed readers only recognize a registry object. Other valid responses yield no entries. */
export type DeviceInventoryShape = 'collection' | 'keyed';

type State = 'root' | 'first' | 'entry' | 'key' | 'colon' | 'value' | 'scalar' | 'done';
type Boundary = 'none' | 'start' | 'after-colon' | 'key' | 'value';

const whitespace = (char: string): boolean => char === ' ' || char === '\t' || char === '\r' || char === '\n';
const invalidInventory = (): SyntaxError => new SyntaxError('Invalid JSON device inventory');

const QUOTE_CODE = 34;
const BACKSLASH_CODE = 92;

/** Scan only collection structure. JSON.parse validates each key and each complete entry. */
class CollectionScanner<Entry> {
  private state: State = 'root';
  private close = '';
  private key = '';
  private readonly keys = new Set<string>();
  private parts: string[] = [];
  private inString = false;
  private escaped = false;
  private depth = 0;

  constructor(
    private readonly shape: DeviceInventoryShape,
    private readonly project: (key: string, value: unknown) => Entry,
    private readonly onRoot?: (keyed: boolean) => void,
  ) {}

  *read(chunk: string): Generator<Entry> {
    let start = this.state === 'key' || this.state === 'value' || this.state === 'scalar' ? 0 : -1;
    for (let index = 0; index < chunk.length; index += 1) {
      if (this.inString) {
        index = this.skipStringRun(chunk, index);
        if (index === chunk.length) break;
      }
      switch (this.scan(chunk.charAt(index))) {
        case 'start':
          start = index;
          break;
        case 'after-colon':
          start = index + 1;
          break;
        case 'key':
          this.readKey(chunk.slice(start, index + 1));
          start = -1;
          break;
        case 'value': {
          const entry = this.parse(chunk.slice(start, index));
          if (this.shape === 'collection' || this.close === '}') yield this.project(this.key, entry);
          start = -1;
          break;
        }
        default:
          break;
      }
    }
    if (start >= 0 && start < chunk.length) this.parts.push(chunk.slice(start));
  }

  private skipStringRun(chunk: string, index: number): number {
    if (this.escaped) return index;
    // Keep the text for JSON.parse. Only quotes and escapes can change the scanner state here.
    let end = index;
    while (end < chunk.length) {
      const code = chunk.charCodeAt(end);
      if (code === QUOTE_CODE || code === BACKSLASH_CODE) break;
      end += 1;
    }
    return end;
  }

  private scan(char: string): Boundary {
    if (this.inString) return this.scanString(char);
    if (this.state === 'value') return this.scanValue(char);
    if (whitespace(char)) return 'none';
    switch (this.state) {
      case 'root':
        return this.startCollection(char);
      case 'scalar':
        return 'none';
      case 'colon':
        if (char !== ':') throw invalidInventory();
        this.state = 'value';
        return 'after-colon';
      case 'first':
        if (char === this.close) {
          this.state = 'done';
          return 'none';
        }
        return this.startEntry(char);
      case 'entry':
        return this.startEntry(char);
      default:
        throw invalidInventory();
    }
  }

  private startCollection(char: string): Boundary {
    this.onRoot?.(char === '{');
    if (char !== '{' && char !== '[') {
      if (this.shape === 'collection') throw invalidInventory();
      this.state = 'scalar';
      return 'start';
    }
    this.close = char === '{' ? '}' : ']';
    this.state = 'first';
    return 'none';
  }

  private startEntry(char: string): Boundary {
    if (this.close === '}') {
      if (char !== '"') throw invalidInventory();
      this.state = 'key';
      this.inString = true;
    } else {
      if (char === ',' || char === ']') throw invalidInventory();
      this.state = 'value';
      this.scanValue(char);
    }
    return 'start';
  }

  private scanString(char: string): Boundary {
    if (this.escaped) {
      this.escaped = false;
      return 'none';
    }
    if (char === '\\') this.escaped = true;
    if (char !== '"') return 'none';
    this.inString = false;
    if (this.state !== 'key') return 'none';
    this.state = 'colon';
    return 'key';
  }

  private scanValue(char: string): Boundary {
    if (this.depth === 0 && (char === ',' || char === this.close)) {
      this.state = char === ',' ? 'entry' : 'done';
      return 'value';
    }
    if (char === '"') this.inString = true;
    else if (char === '{' || char === '[') this.depth += 1;
    else if (char === '}' || char === ']') this.depth -= 1;
    return 'none';
  }

  finish(): void {
    if (this.state === 'scalar') {
      this.parse('');
      return;
    }
    if (this.shape === 'keyed' && this.state === 'root') return;
    if (this.state !== 'done') throw invalidInventory();
  }

  private parse(lastPart: string): unknown {
    const text = this.parts.length === 0 ? lastPart : [...this.parts, lastPart].join('');
    this.parts = [];
    try { return JSON.parse(text); } catch { throw invalidInventory(); }
  }

  private readKey(lastPart: string): void {
    const key = this.parse(lastPart);
    if (typeof key !== 'string') throw invalidInventory();
    // Object.values sorts array indices; JSON.parse keeps the final value for duplicate keys.
    const index = Number(key) >>> 0;
    if (this.keys.has(key)) throw duplicateCollectionKey;
    if (index !== 0xffffffff && String(index) === key) throw indexedCollectionKey;
    this.keys.add(key);
    this.key = key;
  }
}

async function* readCollection<Entry>(
  chunks: AsyncIterable<Buffer>, scanner: CollectionScanner<Entry>,
): AsyncGenerator<Entry> {
  const decoder = new StringDecoder('utf8');
  for await (const chunk of chunks) yield* scanner.read(decoder.write(chunk));
  yield* scanner.read(decoder.end());
  scanner.finish();
}

/** Accept Homey's ID-keyed object and its older array representation. */
export function readDeviceInventoryEntries(
  chunks: AsyncIterable<Buffer>, shape: DeviceInventoryShape = 'collection', onRoot?: (keyed: boolean) => void,
): AsyncGenerator<unknown> {
  return readCollection(chunks, new CollectionScanner(shape, (_key, value) => value, onRoot));
}

/** Visit keyed entries in JSON object enumeration order, or request a buffered read. */
export function readKeyedCollectionEntries(
  chunks: AsyncIterable<Buffer>, onRoot: (keyed: boolean) => void,
): AsyncGenerator<readonly [string, unknown]> {
  return readCollection(chunks, new CollectionScanner('keyed', (key, value) => [key, value] as const, onRoot));
}
