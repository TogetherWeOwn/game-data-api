import tseslint from "typescript-eslint";
import { providerReads } from "./scripts/provider-reads.mjs";

const arrayViaUnknown =
  'TSAsExpression[typeAnnotation.type="TSArrayType"] > TSAsExpression[typeAnnotation.type="TSUnknownKeyword"]';
const resultsMember = 'MemberExpression[computed=false][property.name="results"]';

const upsertGuard = {
  meta: {
    messages: {
      rewrite:
        "Upsert rewrites the row on every conflict. Add WHERE <table>.<col> IS NOT excluded.<col> (write only on change) and, for observations, excluded.<observed_at> > <table>.<observed_at> (newest wins). If every conflict must overwrite, put `// eslint-disable-next-line local/upsert-guard -- <reason>` above it.",
    },
  },
  create(context) {
    const check = (node, sql) => {
      const update = sql.search(/DO\s+UPDATE\s+SET/i);
      if (update < 0 || !/ON\s+CONFLICT/i.test(sql)) return;
      const set = sql.slice(update);
      if (/\bWHERE\b/i.test(set) || /\b(\w+)\s*=\s*(?:\1\s*\+|max\s*\()/i.test(set)) return;
      context.report({ node, messageId: "rewrite" });
    };
    return {
      Literal: (node) => typeof node.value === "string" && check(node, node.value),
      TemplateLiteral: (node) => check(node, context.sourceCode.getText(node)),
    };
  },
};

export default tseslint.config(
  { ignores: ["**/.wrangler/**", "**/dist/**", "packages/client/src/generated/**"] },
  tseslint.configs.recommended,
  {
    files: [
      "src/**/{parse*,*provider*,sources}.ts",
      "src/stores/*/{adapter,index}.ts",
      "src/global/{steam,twitch,popularity,sampler}.ts",
      "src/{metering,d1-serve,subscriptions/routes,status/metrics,stores/shared,prices/money}.ts",
      "scripts/board-rating-pages.mjs",
    ],
    plugins: { provider: { rules: { "explicit-read": providerReads } } },
    rules: { "provider/explicit-read": "error" },
  },
  {
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs" },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    files: ["src/**/*.ts"],
    plugins: { local: { rules: { "upsert-guard": upsertGuard } } },
    rules: {
      "local/upsert-guard": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector: `${arrayViaUnknown} > ${resultsMember}, ${arrayViaUnknown} > ChainExpression > ${resultsMember}`,
          message:
            "Use result.results as Row[] without the intermediate cast to unknown. For mixed D1 queries, omit the type argument to db.batch().",
        },
        {
          selector:
            'CallExpression[callee.property.name=/^replace(All)?$/][arguments.1.value=""]:matches([arguments.0.value=","], [arguments.0.regex.pattern=/^\\[?[^\\w.^]*,[^\\w.^]*\\]?$/])',
          message:
            'Removing commas first turns "$37,99" into $3,799 (#362, #364, #366). Use groupedNumber() from src/stores/shared.ts, which returns null unless every comma groups thousands.',
        },
        {
          selector: 'Property[key.name="redirect"][value.value="error"]',
          message:
            'Workers fetch throws on redirect: "error" (#29, #150, #182). Use redirect: "manual" and treat any 3xx as a failure.',
        },
        {
          selector:
            'ObjectExpression > Property > Identifier.value[name="fetch"], ObjectExpression > Property > LogicalExpression > Identifier.right[name="fetch"], PropertyDefinition > Identifier.value[name="fetch"]',
          message:
            "Workers fetch throws Illegal invocation when called as a method (#95). Store (input, init) => fetch(input, init) instead.",
        },
      ],
    },
  },
);
