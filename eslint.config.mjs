import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/.wrangler/**", "**/dist/**", "packages/client/src/generated/**"] },
  tseslint.configs.recommended,
  // The repo blueprint's CI scripts under .github/scripts are CommonJS run by plain Node.
  {
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs" },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
);
