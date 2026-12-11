import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/.wrangler/**", "**/dist/**", "packages/client/src/generated/**"] },
  tseslint.configs.recommended,
  {
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs" },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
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
