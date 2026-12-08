// Reads a Dockerfile or Containerfile into build stages: where each starts,
// whether it runs `bun install`, and what its COPY and ADD instructions copy
// from the build context.

export type Instruction = {
  readonly keyword: string;
  readonly args: string;
  // The first and last line of the instruction, counting continuation lines.
  readonly first: number;
  readonly last: number;
};

export type Copy = {
  readonly instruction: Instruction;
  // Build-context sources without a leading `./` or trailing `/`; `.` is ''.
  readonly sources: ReadonlyArray<string>;
};

export type Stage = {
  readonly line: number;
  readonly installs: boolean;
  readonly copies: ReadonlyArray<Copy>;
};

const CONTINUATION = /\\\s*$/u;
const COMMENT = /^\s*#/u;
const HEREDOC = /<<-?(?<quote>["']?)(?<delimiter>\w+)\k<quote>/u;
const INSTRUCTION = /^\s*(?<keyword>\S+)\s*(?<args>.*)$/su;
const BUN_INSTALL = /(?:^|[\s;&|(])bun\s+(?:install|i|ci)(?=$|[\s;&|)])/u;
const FLAG = /^--\S+\s*/u;
const LEADING_DOT_SLASH = /^(?:\.\/)+/u;
const TRAILING_SLASH = /\/+$/u;
const WHITESPACE = /\s+/u;

const isBlank = (line: string): boolean =>
  line.trim() === '' || COMMENT.test(line);

// Reads the instruction that starts on line `first`: its text with
// continuation lines joined, and its last line, including a heredoc body.
const readInstruction = (
  lines: ReadonlyArray<string>,
  first: number,
): { readonly text: string; readonly last: number } => {
  let last = first;
  let text = lines[first] ?? '';
  while (CONTINUATION.test(text) && last + 1 < lines.length) {
    text = text.replace(CONTINUATION, ' ');
    last += 1;
    while (last + 1 < lines.length && COMMENT.test(lines[last] ?? '')) {
      last += 1;
    }
    text += lines[last] ?? '';
  }
  const delimiter = HEREDOC.exec(text)?.groups?.delimiter;
  if (delimiter !== undefined) {
    last += 1;
    while (last < lines.length && (lines[last] ?? '').trim() !== delimiter) {
      last += 1;
    }
  }
  return { text, last: Math.min(last, lines.length - 1) };
};

const parseInstructions = (
  lines: ReadonlyArray<string>,
): ReadonlyArray<Instruction> => {
  const instructions: Array<Instruction> = [];
  let index = 0;
  while (index < lines.length) {
    if (isBlank(lines[index] ?? '')) {
      index += 1;
    } else {
      const { text, last } = readInstruction(lines, index);
      const groups = INSTRUCTION.exec(text)?.groups ?? {};
      instructions.push({
        keyword: (groups.keyword ?? '').toUpperCase(),
        args: groups.args ?? '',
        first: index,
        last,
      });
      index = last + 1;
    }
  }
  return instructions;
};

const normalize = (source: string): string => {
  const path = source
    .replace(LEADING_DOT_SLASH, '')
    .replace(TRAILING_SLASH, '');
  return path === '.' ? '' : path;
};

const listedPaths = (rest: string): ReadonlyArray<string> => {
  if (!rest.startsWith('[')) {
    return rest.split(WHITESPACE).filter((path) => path !== '');
  }
  try {
    const parsed: unknown = JSON.parse(rest);
    return Array.isArray(parsed)
      ? parsed.filter((path) => typeof path === 'string')
      : [];
  } catch {
    return [];
  }
};

// The build-context sources of a COPY or ADD, or none for `--from`, which
// copies from another stage or image.
const copySources = (args: string): ReadonlyArray<string> => {
  let rest = args.trim();
  let fromStage = false;
  for (let flag = FLAG.exec(rest); flag !== null; flag = FLAG.exec(rest)) {
    fromStage ||= flag[0].startsWith('--from');
    rest = rest.slice(flag[0].length);
  }
  return fromStage ? [] : listedPaths(rest).slice(0, -1).map(normalize);
};

export const parseStages = (
  lines: ReadonlyArray<string>,
): ReadonlyArray<Stage> => {
  const stages: Array<{
    line: number;
    installs: boolean;
    copies: Array<Copy>;
  }> = [];
  for (const instruction of parseInstructions(lines)) {
    const { keyword, args, first } = instruction;
    if (keyword === 'FROM' || stages.length === 0) {
      stages.push({ line: first + 1, installs: false, copies: [] });
    }
    const stage = stages.at(-1);
    if (stage !== undefined && keyword === 'RUN') {
      stage.installs ||= BUN_INSTALL.test(args);
    }
    if (stage !== undefined && (keyword === 'COPY' || keyword === 'ADD')) {
      stage.copies.push({ instruction, sources: copySources(args) });
    }
  }
  return stages;
};
