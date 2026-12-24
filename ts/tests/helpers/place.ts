/**
 * Two things a test needs from the machine that some machines keep elsewhere. Unset, nothing changes.
 *
 * STRATUM_TEST_SHORT_TMP: the folder for Unix sockets. Their paths hold about 104 characters, so the usual
 * temporary folder of macOS is too long and `/tmp` is the default. A test runner whose sandbox allows
 * sockets only under its own folder names a short one here.
 *
 * STRATUM_TEST_TOOL_DIR: a folder put before the system folders where a test builds a PATH of its own. macOS
 * starts no setuid program inside a sandbox, and `ps` is one; a runner with a sandbox puts its own `ps` here.
 */
export function shortTmp(prefix: string): string {
  return `${(process.env.STRATUM_TEST_SHORT_TMP || "/tmp").replace(/\/+$/, "")}/${prefix}`;
}

export function systemPath(): string {
  const tools = process.env.STRATUM_TEST_TOOL_DIR;
  return tools ? `${tools}:/usr/bin:/bin` : "/usr/bin:/bin";
}
