// Reads a Dockerfile or Containerfile into build stages: where each starts,
// whether it runs `bun install`, what its COPY and ADD instructions copy from
// the build context, and which of those copies, its own or a parent stage's,
// are in place when the install runs.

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
  // The stage's own COPY and ADD instructions.
  readonly copies: ReadonlyArray<Copy>;
  // The copies in place when the stage first runs `bun install`: those of the
  // stage it starts `FROM`, and its own before the install. Without an
  // install, all of them.
  readonly available: ReadonlyArray<Copy>;
  // Every copy in place at the end of the stage, which a child stage starts
  // with.
  readonly all: ReadonlyArray<Copy>;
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
const FROM_ARGS = /^(?:--\S+\s+)*(?<base>\S+)(?:\s+as\s+(?<name>\S+))?/iu;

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

// The sources of a COPY or ADD, and whether `--from` takes them from another
// stage or image instead of the build context.
export const copiedPaths = (
  args: string,
): { readonly fromStage: boolean; readonly paths: ReadonlyArray<string> } => {
  let rest = args.trim();
  let fromStage = false;
  for (let flag = FLAG.exec(rest); flag !== null; flag = FLAG.exec(rest)) {
    fromStage ||= flag[0].startsWith('--from');
    rest = rest.slice(flag[0].length);
  }
  return { fromStage, paths: listedPaths(rest).slice(0, -1) };
};

const copySources = (args: string): ReadonlyArray<string> => {
  const { fromStage, paths } = copiedPaths(args);
  return fromStage ? [] : paths.map(normalize);
};

type OpenStage = {
  line: number;
  name: string;
  installs: boolean;
  copies: Array<Copy>;
  available: Array<Copy>;
  all: Array<Copy>;
};

const openStage = (
  stages: ReadonlyArray<OpenStage>,
  args: string,
  line: number,
): OpenStage => {
  const groups = FROM_ARGS.exec(args)?.groups ?? {};
  const base = (groups.base ?? '').toLowerCase();
  const parent = stages.findLast((stage) => stage.name === base);
  const inherited = parent === undefined ? [] : parent.all;
  return {
    line,
    name: (groups.name ?? '').toLowerCase(),
    installs: false,
    copies: [],
    available: [...inherited],
    all: [...inherited],
  };
};

const addInstruction = (stage: OpenStage, instruction: Instruction): void => {
  const { keyword, args } = instruction;
  if (keyword === 'RUN') {
    stage.installs ||= BUN_INSTALL.test(args);
  }
  if (keyword === 'COPY' || keyword === 'ADD') {
    const copy = { instruction, sources: copySources(args) };
    stage.copies.push(copy);
    stage.all.push(copy);
    if (!stage.installs) {
      stage.available.push(copy);
    }
  }
};

export const parseStages = (
  lines: ReadonlyArray<string>,
): ReadonlyArray<Stage> => {
  const stages: Array<OpenStage> = [];
  for (const instruction of parseInstructions(lines)) {
    const { keyword, args, first } = instruction;
    if (keyword === 'FROM' || stages.length === 0) {
      stages.push(openStage(stages, keyword === 'FROM' ? args : '', first + 1));
    }
    const stage = stages.at(-1);
    if (stage !== undefined) {
      addInstruction(stage, instruction);
    }
  }
  return stages;
};
