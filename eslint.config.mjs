import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/.wrangler/**", "dist/**"] },
  tseslint.configs.recommended,
);
