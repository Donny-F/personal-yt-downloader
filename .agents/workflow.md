# Branch, test, and merge workflow

1. **Discussion:** If the user asks for an opinion or says to wait, discuss the approach and wait for approval before editing.
2. **New issue:** Start from up-to-date `main` and create a dedicated branch (e.g. `fix/<issue>`). Preserve unrelated local changes.
3. **Implement and push:** Verify the change, commit only the relevant files, and push the branch to GitHub. Report the branch, checks, and how to test locally (`start.bat` on Windows).
4. **User testing:** Leave the branch checked out and wait. For feedback on the same issue, update that branch, verify, push, and wait again.
5. **Approval:** “Looks good” alone is not a request to open a PR or merge. On “PR and merge,” open the PR against `main`, merge it, confirm GitHub reports it merged, then switch back to `main` and fast-forward to `origin/main`. Start a separate branch for the next issue.
