# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue, pull request, or discussion.

Open the repository's **Security** tab and choose **Report a vulnerability**, or go straight to the [private report form](https://github.com/MortredVigoss/Melo/security/advisories/new). You need a GitHub account. Only you, the maintainer, and people added to the report can read it.

If the form is not available, open an issue that only says you have a security report to share. Leave out every detail until a private channel is open.

A useful report has:

- the commit and the platform (macOS, iPhone, Android, or the terminal);
- what an attacker needs first, such as access to the same network, a web page that Melo reads, or a file it opens;
- the steps to reproduce it, and what the attacker gains;
- logs with credentials, conversations, and personal files removed.

Test only on your own data and devices.

## What happens next

One person maintains Melo, so no reply time is promised. The report is the place for questions, the fix, and its publication. Please keep the details private until a fix is on `master` or a date has been agreed there. You will be credited in the advisory unless you prefer not to be.

## Supported versions

Melo is built from source. Fixes go to the latest `master` only.

## What counts

Reports are especially useful when they show a way to:

- run a command, or read, change, or delete a file, without the approval that Melo should have asked for;
- reach the local service or workspace sync without permission;
- expose an API key, a conversation, memory, or a file to someone who should not see it;
- make Melo act on instructions hidden in a web page, document, or tool result beyond what the user allowed.

A model giving a wrong or unwanted answer is not a vulnerability by itself. Please use a normal issue for that.

## Dependencies

Every change to an npm lock file is compared with published advisories, and all lock files are checked again every week. `npm run scan:dependencies` runs the same check locally. For a known vulnerability in a dependency, report it here only if Melo is affected in a way the public advisory does not already describe. Android libraries are not part of this check yet.
