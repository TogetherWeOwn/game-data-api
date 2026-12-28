// Git hooks (the pre-push run of `npm test`) export GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE.
// Inherited, they would point a throwaway repository's git calls at the real checkout.
export const withoutGitEnv = (env) =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
