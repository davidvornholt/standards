// This repository's shared lint rules, which `bun lint` loads through
// bunfig.toml. Synced from davidvornholt/standards: put a rule for this
// repository alone in lint-rules/repository.js.

const TEST_FILE = /\.test\.[jt]sx?$/u;
const WEB_SOURCE = /\/apps\/web\/src\//u;

// Calls `visit` with `node` and every node below it until `visit` returns true,
// and says whether it did.
const some = (node, visit) => {
  if (visit(node)) {
    return true;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || typeof value !== 'object' || value === null) {
      continue;
    }
    const children = Array.isArray(value) ? value : [value];
    if (
      children.some(
        (child) => typeof child?.type === 'string' && some(child, visit),
      )
    ) {
      return true;
    }
  }
  return false;
};

const isIdentifier = (node, name) =>
  node?.type === 'Identifier' && (name === undefined || node.name === name);

// `$object.name`, and the object when it has to be an identifier of that name.
const isMember = (node, name, object) =>
  node?.type === 'MemberExpression' &&
  !node.computed &&
  isIdentifier(node.property, name) &&
  (object === undefined || isIdentifier(node.object, object));

const propertyName = (property) => {
  if (property.type !== 'Property' || property.computed) {
    return null;
  }
  return property.key.type === 'Literal'
    ? String(property.key.value)
    : property.key.name;
};

const hasProperty = (object, name) =>
  object?.type === 'ObjectExpression' &&
  object.properties.some((property) => propertyName(property) === name);

const ancestor = (node, matches) => {
  let current = node.parent;
  while (current !== null && current !== undefined && !matches(current)) {
    current = current.parent;
  }
  return current ?? null;
};

const isFunction = (node) =>
  node.type === 'ArrowFunctionExpression' ||
  node.type === 'FunctionExpression' ||
  node.type === 'FunctionDeclaration';

const isUseQuery = (node) =>
  node?.type === 'CallExpression' && isIdentifier(node.callee, 'useQuery');

// A rule without options that reports one message, in the files `applies` picks.
const rule = ({ message, applies = () => true, listeners }) => ({
  meta: { type: 'problem', messages: { found: message }, schema: [] },
  create: (context) => {
    if (!applies(context.filename)) {
      return {};
    }
    const report = (node) => context.report({ node, messageId: 'found' });
    return listeners(report, context);
  },
});

const outsideTests = (filename) => !TEST_FILE.test(filename);
const webSource = (filename) =>
  WEB_SOURCE.test(filename) && outsideTests(filename);

// Rejects showing a query's error in place of what is loaded. When a refresh in
// the background fails, `isError` is true while `data` still holds what was
// loaded, so `if (query.isError) return …` takes the page away, with everything
// typed into it. Return early only without data, and show the error of a
// refresh above the data.
const noErrorInPlaceOfData = rule({
  message:
    'A failed refresh sets isError too, while the loaded data is still there. Check `&& query.data === undefined`, and show the error of a refresh above the data instead of in its place.',
  listeners: (report, { sourceCode }) => {
    const program = sourceCode.ast;
    const isQuery = (name) =>
      /query$/iu.test(name) ||
      some(
        program,
        (node) =>
          node.type === 'VariableDeclarator' &&
          isIdentifier(node.id, name) &&
          isUseQuery(node.init),
      );
    // An earlier `if (query.data) { … }` already showed the loaded data.
    const showsDataFirst = (name) =>
      some(
        program,
        (node) =>
          node.type === 'IfStatement' &&
          some(node.test, (part) => isMember(part, 'data', name)) &&
          !some(node.test, (part) => isMember(part, 'isError', name)),
      );
    const readsQueryError = (condition) =>
      isIdentifier(condition, 'isError') ||
      some(
        condition,
        (node) =>
          isMember(node, 'isError') &&
          isIdentifier(node.object) &&
          isQuery(node.object.name) &&
          !showsDataFirst(node.object.name),
      );
    const checksMore = (condition) =>
      some(
        condition,
        (node) =>
          node.type === 'LogicalExpression' &&
          node.operator === '&&' &&
          (isIdentifier(node.left, 'isError') ||
            isMember(node.left, 'isError') ||
            isMember(node.right, 'isError')),
      );
    const check = (condition) => {
      if (readsQueryError(condition) && !checksMore(condition)) {
        report(condition);
      }
    };
    return {
      IfStatement: (node) => {
        if (
          some(
            node.consequent,
            (child) =>
              child.type === 'ReturnStatement' && child.argument !== null,
          )
        ) {
          check(node.test);
        }
      },
      ConditionalExpression: (node) => {
        const nothingElse =
          (node.alternate.type === 'Literal' &&
            node.alternate.value === null) ||
          isIdentifier(node.alternate, 'undefined');
        if (
          !nothingElse &&
          some(node.consequent, (child) => child.type === 'JSXElement')
        ) {
          check(node.test);
        }
      },
    };
  },
});

// Rejects a server function without the `sessionRequired` middleware. Anyone
// can call its address, whatever page it is used on. What signs people in lives
// in shared/auth and stays open.
// A repository that guards its server functions this way turns this on in its
// own part of bunfig.toml.
const noOpenServerFunction = rule({
  message:
    'Add .middleware([sessionRequired]). Without it anyone who knows the address can call it without signing in.',
  applies: (filename) =>
    !filename.includes('/src/shared/auth/') && outsideTests(filename),
  listeners: (report) => ({
    'VariableDeclarator[id.type="Identifier"][init]': (node) => {
      const requiresSession = (child) =>
        child.type === 'CallExpression' &&
        isMember(child.callee, 'middleware') &&
        child.arguments[0]?.type === 'ArrayExpression' &&
        child.arguments[0].elements.some((element) =>
          isIdentifier(element, 'sessionRequired'),
        );
      if (
        some(node.init, (child) => isIdentifier(child, 'createServerFn')) &&
        !some(node.init, requiresSession)
      ) {
        report(node.id);
      }
    },
  }),
});

// Rejects a Postgres pool in the app that nobody listens to. When the database
// restarts, an idle connection reports an 'error' event on its pool, and
// without a listener that ends the whole process.
const noPoolWithoutErrorHandler = rule({
  message:
    "Add `pool.on('error', …)`. Without it a restart of the database ends the server as soon as an idle connection breaks.",
  applies: (filename) => filename.includes('/src/') && outsideTests(filename),
  listeners: (report, { sourceCode }) => ({
    NewExpression: (node) => {
      if (!(
        isIdentifier(node.callee, 'Pool') || isMember(node.callee, 'Pool', 'pg')
      )) {
        return;
      }
      const name =
        node.parent.type === 'VariableDeclarator' ? node.parent.id.name : null;
      const isListener = (child) =>
        child.type === 'CallExpression' &&
        isMember(child.callee, 'on', name) &&
        child.arguments[0]?.value === 'error';
      if (name === null || !some(sourceCode.ast, isListener)) {
        report(node);
      }
    },
  }),
});

const LOCAL_DATE_METHOD =
  /^(?:get|set)(?:FullYear|Month|Date|Day|Hours|Minutes)$/u;
const ISO_DATE_LENGTH_CALLS = new Set(['slice', 'substring']);

const isNewDate = (node) =>
  node?.type === 'NewExpression' && isIdentifier(node.callee, 'Date');

// `new Date().toISOString()`
const isIsoNow = (node) =>
  node?.type === 'CallExpression' &&
  isMember(node.callee, 'toISOString') &&
  isNewDate(node.callee.object) &&
  node.callee.object.arguments.length === 0;

const formatsDate = ({ callee }) =>
  isMember(callee, 'DateTimeFormat', 'Intl') ||
  isMember(callee, 'toLocaleDateString') ||
  isMember(callee, 'toLocaleTimeString') ||
  (isMember(callee, 'toLocaleString') && isNewDate(callee.object));

// Rejects reading or writing a date in the time zone of the process. The
// server runs in UTC and the browser in the zone of its device, so the page
// shows the wrong day or hour and changes when React hydrates it.
// Options that aren't written out are rejected too, because a reader can't see
// whether they contain the time zone.
// Each repository turns this on in its own part of bunfig.toml, because a
// server whose TZ names the right zone doesn't need it.
const noProcessTimeZone = {
  meta: {
    type: 'problem',
    messages: {
      format:
        'Name the timeZone in the options. Without it the date is written in the zone of the server or the device.',
      method:
        'This reads or sets the date in the zone of the server or the device. Compute it in a named time zone, or use the UTC method.',
      build:
        'This builds the date in the zone of the server or the device. Compute it in a named time zone, or use Date.UTC.',
      today:
        "This is the date in UTC, which is yesterday's in Germany after midnight. Compute it in a named time zone.",
    },
    schema: [],
  },
  create: (context) => {
    if (!webSource(context.filename)) {
      return {};
    }
    const checkFormat = (node) => {
      if (formatsDate(node) && !hasProperty(node.arguments[1], 'timeZone')) {
        context.report({ node, messageId: 'format' });
      }
    };
    return {
      NewExpression: (node) => {
        checkFormat(node);
        if (isNewDate(node) && node.arguments.length > 1) {
          context.report({ node, messageId: 'build' });
        }
      },
      CallExpression: (node) => {
        checkFormat(node);
        const { callee } = node;
        if (isMember(callee) && LOCAL_DATE_METHOD.test(callee.property.name)) {
          context.report({ node, messageId: 'method' });
        }
        if (
          isMember(callee) &&
          ISO_DATE_LENGTH_CALLS.has(callee.property.name) &&
          isIsoNow(callee.object) &&
          node.arguments[0]?.value === 0
        ) {
          context.report({ node, messageId: 'today' });
        }
      },
      'MemberExpression[computed=true][property.value=0]': (node) => {
        const { object } = node;
        if (
          object.type === 'CallExpression' &&
          isMember(object.callee, 'split') &&
          isIsoNow(object.callee.object) &&
          object.arguments[0]?.value === 'T'
        ) {
          context.report({ node, messageId: 'today' });
        }
      },
    };
  },
};

const ADDRESS_PARTS = new Set([
  'origin',
  'host',
  'hostname',
  'protocol',
  'port',
  'href',
]);
const PATH_PARTS = new Set(['pathname', 'search', 'searchParams']);
const REQUEST_NAMES = new Set(['req', 'request']);

const isRequestUrl = (node) => {
  if (!isMember(node, 'url')) {
    return false;
  }
  const { object } = node;
  return object.type === 'MemberExpression'
    ? REQUEST_NAMES.has(object.property.name)
    : REQUEST_NAMES.has(object.name);
};

// Rejects reading the site's own address from a request. The proxy ends HTTPS
// and passes requests on over plain HTTP, so `request.url` holds the internal
// address there: an origin check against it refuses every real browser, and a
// redirect built on it sends the browser to an address it can't reach. Tests
// and local runs have no proxy, so they don't notice. The path and the query
// are safe to read.
const noRequestUrlOrigin = rule({
  message:
    "Behind the proxy, the request's own address is the internal one. Use the configured public address instead.",
  applies: (filename) =>
    filename.includes('/apps/web/') && outsideTests(filename),
  listeners: (report) => ({
    'NewExpression[callee.name="URL"]': (node) => {
      const [first, base] = node.arguments;
      const { parent } = node;
      const part =
        parent.type === 'MemberExpression' && parent.object === node
          ? parent.property.name
          : null;
      if (base !== undefined) {
        if (isRequestUrl(base) && !PATH_PARTS.has(part)) {
          report(node);
        }
        return;
      }
      const destructuresAddress =
        parent.type === 'VariableDeclarator' &&
        parent.id.type === 'ObjectPattern' &&
        parent.id.properties.some((property) =>
          ADDRESS_PARTS.has(propertyName(property)),
        );
      if (
        isRequestUrl(first) &&
        (ADDRESS_PARTS.has(part) || destructuresAddress)
      ) {
        report(node);
      }
    },
  }),
});

const OWN_FEATURE = /^(?<features>.*\/src\/features\/)(?<name>[^/]+)\//u;
const ALIASED_FEATURE = /^[@~#]\/(?:src\/)?features\/(?<name>[^/]+)/u;

// Rejects an import from one folder of src/features into another.
const noSiblingFeatureImports = rule({
  message:
    "A feature can't import another feature. Move what both need to src/shared, or compose the features in an entrypoint.",
  applies: (filename) => OWN_FEATURE.test(filename),
  listeners: (report, { filename }) => {
    const { features, name: own } = OWN_FEATURE.exec(filename).groups;
    const importedFeature = (source) => {
      if (!source.startsWith('.')) {
        return ALIASED_FEATURE.exec(source)?.groups.name ?? null;
      }
      const path = new URL(source, `file://${encodeURI(filename)}`).pathname;
      const target = decodeURI(path);
      return target.startsWith(features)
        ? target.slice(features.length).split('/')[0]
        : null;
    };
    const check = ({ source }) => {
      if (typeof source?.value !== 'string') {
        return;
      }
      const other = importedFeature(source.value);
      if (other !== null && other !== '' && other !== own) {
        report(source);
      }
    };
    return {
      ImportDeclaration: check,
      ImportExpression: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
    };
  },
});

// Rejects a scan whose result nothing reads. scanWcag22AaViolations returns the
// violations instead of failing the test, so such a call checks no
// accessibility.
const noUnassertedAccessibilityScan = rule({
  message:
    "This scan's result is unused, so it checks no accessibility. Write expect(await scanWcag22AaViolations(page)).toEqual([]).",
  listeners: (report) => ({
    ExpressionStatement: ({ expression }) => {
      const call =
        expression.type === 'AwaitExpression'
          ? expression.argument
          : expression;
      if (
        call.type === 'CallExpression' &&
        isIdentifier(call.callee, 'scanWcag22AaViolations')
      ) {
        report(expression);
      }
    },
  }),
});

const MODEL_CALLS = new Set([
  'generateText',
  'streamText',
  'generateObject',
  'streamObject',
]);

// Rejects an AI SDK call without an abortSignal, and a fetch inside
// Effect.tryPromise without a signal. Interrupting the effect doesn't stop such
// a request, and a model call goes on costing money.
// Options with a spread must name it too, because a reader can't see whether
// the spread contains it.
const noUncancellableRequest = {
  meta: {
    type: 'problem',
    messages: {
      model:
        'Pass an abortSignal, such as the signal that the surrounding Effect.tryPromise gives to `try`. Without it the paid model request goes on after the work is cancelled.',
      fetch:
        'Pass the signal that Effect.tryPromise gives to `try` on to fetch. Without it the request goes on after the work is cancelled.',
    },
    schema: [],
  },
  create: (context) => {
    if (!outsideTests(context.filename)) {
      return {};
    }
    const isTryPromise = (node) =>
      node.type === 'CallExpression' &&
      isMember(node.callee, 'tryPromise', 'Effect');
    return {
      'CallExpression[callee.type="Identifier"]': (node) => {
        const [first, options] = node.arguments;
        if (
          MODEL_CALLS.has(node.callee.name) &&
          first?.type === 'ObjectExpression' &&
          !hasProperty(first, 'abortSignal')
        ) {
          context.report({ node, messageId: 'model' });
        }
        if (
          node.callee.name === 'fetch' &&
          !(
            first?.type === 'NewExpression' && first.callee.name === 'Request'
          ) &&
          (options === undefined || options.type === 'ObjectExpression') &&
          !hasProperty(options, 'signal') &&
          ancestor(node, isTryPromise) !== null
        ) {
          context.report({ node, messageId: 'fetch' });
        }
      },
    };
  },
};

const RECOVERY = /^(?:catch[A-Za-z]*|orElseSucceed)$/u;
const FAILURE_TAP = /^tap(?:Cause|CauseIf|Error|ErrorTag)$/u;
const WEB_SERVICE = /\/apps\/web\/src\/(?:.*\/)?services\//u;

const isEffectMember = (node, name) =>
  isMember(node, undefined, 'Effect') && name.test(node.property.name);

// Rejects replacing a failure with a value when nothing has read the failure.
// The work then looks as if it had found nothing, and no log names the cause.
// Turning an expected absence into Effect.succeedNone stays allowed.
// Each repository turns this on in its own part of bunfig.toml.
const noUnloggedRecovery = rule({
  message:
    'Take the error and log its cause with Effect.logWarning, or do so with Effect.tapCause earlier in this pipe. Otherwise nobody learns why this failed.',
  applies: (filename) => WEB_SERVICE.test(filename) && outsideTests(filename),
  listeners: (report) => ({
    CallExpression: (node) => {
      const { callee, arguments: steps } = node;
      const handler = steps.at(-1);
      if (
        !isEffectMember(callee, RECOVERY) ||
        handler?.type !== 'ArrowFunctionExpression' ||
        handler.params.length > 0
      ) {
        return;
      }
      const succeeds = (child) => isEffectMember(child, /^(?:succeed|void)$/u);
      const tapped = ancestor(
        node,
        (parent) =>
          parent.type === 'CallExpression' &&
          isMember(parent.callee, 'pipe') &&
          parent.arguments.some(
            (step) =>
              step.type === 'CallExpression' &&
              isEffectMember(step.callee, FAILURE_TAP),
          ),
      );
      if (
        tapped === null &&
        (callee.property.name === 'orElseSucceed' ||
          some(handler.body, succeeds))
      ) {
        report(node);
      }
    },
  }),
});

const ERROR_FIELDS = new Set(['isError', 'error', 'status']);

// Rejects a query whose error nobody reads. When it fails, the page goes on
// saying that it is loading, or leaves out what is missing without a word, and
// offers no way to try again. Read `isError` or `error`, or hand the whole
// query to a function that does.
const noUnreadQueryError = rule({
  message:
    "Nobody reads this query's error, so the page doesn't say when it fails. Show QueryError with a retry when `isError` is true and there is no data.",
  listeners: (report) => {
    // `query` itself is returned, passed on, or taken apart, or one of its
    // error fields is read.
    const reads = (name) => (node) => {
      if (!isIdentifier(node, name)) {
        return false;
      }
      const { parent } = node;
      switch (parent.type) {
        case 'MemberExpression':
          return (
            parent.object === node && ERROR_FIELDS.has(parent.property.name)
          );
        case 'VariableDeclarator':
          return parent.init === node && parent.id.type === 'ObjectPattern';
        case 'CallExpression':
          return parent.arguments.includes(node);
        case 'Property':
          return parent.value === node;
        case 'ReturnStatement':
        case 'JSXExpressionContainer':
          return true;
        default:
          return false;
      }
    };
    return {
      VariableDeclarator: (node) => {
        const component = ancestor(node, isFunction);
        if (
          !isUseQuery(node.init) ||
          component === null ||
          some(node.init, (child) => isIdentifier(child, 'throwOnError'))
        ) {
          return;
        }
        const handled =
          node.id.type === 'ObjectPattern'
            ? node.id.properties.some((property) =>
                ERROR_FIELDS.has(propertyName(property)),
              )
            : some(component.body, reads(node.id.name));
        if (!handled) {
          report(node.id);
        }
      },
    };
  },
});

const DATABASE = /^(?:db|database|tx|trx|transaction)$/iu;

// The names of the methods called on `node`, such as `set` and `where` for
// `node.set(…).where(…)`. Drizzle ignores `.where(undefined)`, so that one is
// left out.
const chainedCalls = (node) => {
  const names = [];
  let current = node;
  while (
    current.parent.type === 'MemberExpression' &&
    current.parent.object === current &&
    current.parent.parent.type === 'CallExpression'
  ) {
    const { name } = current.parent.property;
    current = current.parent.parent;
    const [argument] = current.arguments;
    if (name !== 'where' || !isIdentifier(argument, 'undefined')) {
      names.push(name);
    }
  }
  return names;
};

// Rejects a Drizzle delete or update without `where`, which changes every row
// of the table. Tests may clear their own tables.
const noUnfilteredWrite = rule({
  message:
    'Without .where(…) this changes every row of the table. Write .where(sql`true`) if that is meant.',
  applies: outsideTests,
  listeners: (report) => ({
    'CallExpression[callee.property.name=/^(?:delete|update)$/]': (node) => {
      const { object, property } = node.callee;
      const database =
        object.type === 'MemberExpression' ? object.property : object;
      const calls = chainedCalls(node);
      if (
        isIdentifier(database) &&
        DATABASE.test(database.name) &&
        !calls.includes('where') &&
        (property.name === 'delete' || calls.includes('set'))
      ) {
        report(node);
      }
    },
  }),
});

export default {
  meta: { name: 'standards' },
  rules: {
    'no-error-in-place-of-data': noErrorInPlaceOfData,
    'no-open-server-function': noOpenServerFunction,
    'no-pool-without-error-handler': noPoolWithoutErrorHandler,
    'no-process-time-zone': noProcessTimeZone,
    'no-request-url-origin': noRequestUrlOrigin,
    'no-sibling-feature-imports': noSiblingFeatureImports,
    'no-unasserted-accessibility-scan': noUnassertedAccessibilityScan,
    'no-uncancellable-request': noUncancellableRequest,
    'no-unfiltered-write': noUnfilteredWrite,
    'no-unlogged-recovery': noUnloggedRecovery,
    'no-unread-query-error': noUnreadQueryError,
  },
};
