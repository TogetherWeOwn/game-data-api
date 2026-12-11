import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/.wrangler/**", "**/dist/**", "packages/client/src/generated/**"] },
  tseslint.configs.recommended,
  {
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs" },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
);
