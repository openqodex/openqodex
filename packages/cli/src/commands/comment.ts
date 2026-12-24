// `openqodex comment [--remote <name>]`: post or edit the one local-check
// comment on the current branch's open GitHub pull request after a push lands.
import { EXIT_OK } from "../exit-codes.js";
import { parseFlags } from "../flags.js";
import { openqodexHomeDir } from "../launcher.js";
import { loadRepo } from "../pipeline.js";
import { runPrComment } from "../pr-comment.js";

export async function run(args: string[]): Promise<number> {
  const { global, values } = parseFlags(args, {
    values: ["--remote"],
    globals: ["--cwd", "--config", "--offline", "--no-color", "--quiet", "--verbose"],
  });
  const remote = values.get("--remote");
  const { repoRoot, config } = await loadRepo(global, true);
  await runPrComment({
    repoRoot,
    home: openqodexHomeDir(),
    config,
    remote,
    offline: global.offline,
  });
  return EXIT_OK;
}
