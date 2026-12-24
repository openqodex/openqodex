// Generated lockfiles whose lines are produced by package managers rather than
// hand-edited manifests (go.mod, pom.xml and requirements*.txt are excluded).
const GENERATED_LOCKFILE =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|go\.sum|mix\.lock|pubspec\.lock|packages\.lock\.json|flake\.lock|uv\.lock)$|\.lock$/;

export function isGeneratedLockfilePath(path: string): boolean {
  return GENERATED_LOCKFILE.test(path);
}
