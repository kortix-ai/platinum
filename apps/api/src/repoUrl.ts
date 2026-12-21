/**
 * A repository URL without a user, a password, a query or a fragment: how one is
 * kept wherever it is only shown. A clone address needs none of the four, and a
 * parameter's name does not have to say that it carries a credential. Unchanged
 * when it has none, so comparing the two says whether it does.
 */
export function plainRepoUrl(repo: string): string {
  // As a URL parser reads it: it drops tabs and line breaks, and takes any
  // number of slashes of either kind before the host.
  return repo.replace(/[\t\r\n]/g, '').replace(/[?#].*$/s, '').replace(/:\/\/[/\\]*[^/\\]*@/g, '://');
}
