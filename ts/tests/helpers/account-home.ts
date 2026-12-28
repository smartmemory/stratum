/** A made-up account folder. The switch for Devin is read from the account's real home, whatever HOME says,
 *  so a test that did not replace it would read (or write) the file of whoever runs the tests. Use:
 *    vi.mock("node:os", async original => (await import("../helpers/account-home.js")).withAccountHome(original));
 */
const account: { home?: string | undefined } = {};

export function setAccountHome(home: string | undefined): void { account.home = home; }

export async function withAccountHome(original: () => Promise<unknown>): Promise<typeof import("node:os")> {
  const os = await original() as typeof import("node:os");
  const userInfo = () => {
    if (account.home === undefined) throw new Error("this test has no account folder");
    return { ...os.userInfo(), homedir: account.home };
  };
  return { ...os, userInfo, default: { ...os, userInfo } } as unknown as typeof import("node:os");
}
