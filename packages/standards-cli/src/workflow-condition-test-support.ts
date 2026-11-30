const CONTEXT_CLAUSE =
  /(?<context>(?:github|steps)\.[a-z_.-]+) (?<operator>[!=]=) '(?<value>[^']*)'/gu;
const BOOLEAN_TOKEN = /true|false|&&|\|\||\(|\)/gu;

// Evaluates a condition made of `github.<field> == '<value>'` and
// `steps.<id>.<field> == '<value>'` clauses, `!=`, `&&`, `||`, and
// parentheses, the only forms the tested workflow conditions use.
export const evaluateCondition = (
  condition: string,
  context: Readonly<Record<string, string>>,
): boolean => {
  const booleans = condition.replace(
    CONTEXT_CLAUSE,
    (_match, field: string, operator: string, value: string) =>
      String((context[field] === value) === (operator === '==')),
  );
  if (booleans.replace(BOOLEAN_TOKEN, '').trim() !== '') {
    throw new Error(`unsupported condition: ${condition}`);
  }
  const tokens = booleans.match(BOOLEAN_TOKEN) ?? [];
  let position = 0;
  const either = (): boolean => {
    let value = both();
    while (tokens[position] === '||') {
      position += 1;
      const right = both();
      value = value || right;
    }
    return value;
  };
  const both = (): boolean => {
    let value = primary();
    while (tokens[position] === '&&') {
      position += 1;
      const right = primary();
      value = value && right;
    }
    return value;
  };
  const primary = (): boolean => {
    const token = tokens[position];
    position += 1;
    if (token !== '(') {
      return token === 'true';
    }
    const value = either();
    position += 1;
    return value;
  };
  return either();
};
