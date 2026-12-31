// Only a complete tracked tree can establish the platform-only policy.
export function tlsPolicyError({ status, stdout }) {
  const files = stdout?.split("\0");
  if (status !== 0 || files?.at(-1) !== "" || !files.includes("scripts/pqc-release-check.mjs")) {
    return "Cannot verify the complete committed tree";
  }
  for (const path of files) {
    const name = path.split("/").at(-1).toLowerCase();
    if (
      ["cargo.lock", "cargo.toml", "dockerfile"].includes(name) ||
      name.startsWith("dockerfile.") ||
      name.endsWith(".dockerfile") ||
      name.endsWith(".rs")
    ) {
      return "Native TLS inputs require review";
    }
  }
  return null;
}
