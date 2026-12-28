const COMPARISON =
  /(?<field>(?:github|steps)\.[a-z_.-]+) (?<operator>[!=]=) (?<operand>'[^']*'|github\.[a-z_.]+)/gu;
const CONTAINS =
  /contains\((?<field>github\.[a-z_.]+)\.\*\.name, '(?<value>[^']*)'\)/gu;
const BARE_FIELD = /github\.[a-z_.]+/gu;
const BOOLEAN_TOKEN = /true|false|&&|\|\||!|\(|\)/gu;

// Evaluates a condition made of `<field> == '<value>'` and
// `<field> == <field>` clauses, `!=`, `contains(<field>.*.name, '<value>')`,
// boolean fields, `!`, `&&`, `||`, and parentheses, the only forms the tested
// workflow conditions use. The context gives a list of names separated by
// commas. A field it lacks equals the empty string, as in GitHub Actions.
export const evaluateCondition = (
  condition: string,
  context: Readonly<Record<string, string>>,
): boolean => {
  const read = (field: string): string => context[field] ?? '';
  const booleans = condition
    .replace(CONTAINS, (_match, field: string, value: string) =>
      String(read(field).split(',').includes(value)),
    )
    .replace(
      COMPARISON,
      (_match, field: string, operator: string, operand: string) => {
        const expected = operand.startsWith("'")
          ? operand.slice(1, -1)
          : read(operand);
        return String((read(field) === expected) === (operator === '=='));
      },
    )
    .replace(BARE_FIELD, (field) => String(read(field) === 'true'));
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
    if (token === '!') {
      return !primary();
    }
    if (token !== '(') {
      return token === 'true';
    }
    const value = either();
    position += 1;
    return value;
  };
  return either();
};
