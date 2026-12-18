# Security policy

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub's
[security advisory form](https://github.com/batuyilmazer/birapizza-mail/security/advisories/new).
Include what is affected, how to reproduce it, and the impact you expect.

You should get an answer within a week. Once a fix is released, the advisory is published with
credit to you unless you prefer otherwise.

## Supported versions

Only the latest release (the `main` branch and its container image) gets security fixes.
Update with `biramail update`.

## Scope

biramail's security boundary is isolation between apps (tenants) on one server, plus the usual
protections of a public mail and HTTP server: authentication, open relay prevention, rate
limits and input handling. Issues where one app can read or change another app's data, send as
another app's addresses, or where an unauthenticated client can do so, are in scope.

The operator (holder of `ADMIN_TOKEN` or root on the server) is fully trusted.
