/** Keep vault configuration out of subprocess environments. */
export function hostEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA,
    HOME: process.env.HOME, TMP: process.env.TMP, TEMP: process.env.TEMP,
  };
}
