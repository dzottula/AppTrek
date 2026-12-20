# Security Policy

AppTrek is an experimental project in early development. It is not hardened for
production use and no security maintenance commitment is made.

## Reporting a vulnerability

Please report security issues privately, using the repository's **Report a
vulnerability** button (GitHub private vulnerability reporting, under the
Security tab). Do not open a public issue for a vulnerability.

Include:

- affected version or commit and the deployment mode (local Compose stack or
  something else);
- a short reproduction or description of the impact;
- any logs or requests that help to reproduce it, with secrets removed.

Please remove credentials, tokens, personal data and internal hostnames from
reports and screenshots.

## Scope

In scope: authentication and authorization, session and CSRF handling, token
scopes, project and installation isolation, the Policy Engine and approval
gates, encryption of stored secrets, model gateway egress controls, the REST
harness API, and the public parts of the web interface.

Out of scope for this project: vulnerabilities in your own deployment
configuration, missing infrastructure hardening (TLS, firewalls, backups) and
denial of service on an instance you deliberately expose to public traffic.

Open source disclosure is not an invitation to attack any running AppTrek
instance. Do not test against instances you do not own or administer.
