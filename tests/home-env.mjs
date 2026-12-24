// The environment of a CLI a test starts in a home folder of its own:
//
//   import { homeEnv } from "../../../tests/home-env.mjs";
//   const env = { ...homeEnv(home), OPENQODEX_HOME: join(home, ".openqodex") };
//
// HOME names the home on Linux and macOS. On Windows Node's homedir() reads
// USERPROFILE, so a test that set only HOME would run in the developer's real
// profile (#207). HOMEDRIVE and HOMEPATH, the other Windows names for the
// home, are dropped. Each of the four is matched in any case, since a Windows
// variable's name has none.

const HOME_NAMES = ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"];

/**
 * `base` without its home variables, then HOME and USERPROFILE set to `home`.
 * @param {string} home
 * @param {NodeJS.ProcessEnv} [base]
 * @returns {NodeJS.ProcessEnv}
 */
export function homeEnv(home, base = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  for (const [key, value] of Object.entries(base)) if (!HOME_NAMES.includes(key.toUpperCase())) out[key] = value;
  return { ...out, HOME: home, USERPROFILE: home };
}
